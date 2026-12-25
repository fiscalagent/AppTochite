import { Filesystem } from '@capacitor/filesystem'
import { liveQuery } from 'dexie'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppTochiteDB } from '../db/db'
import { SafFolder } from '../plugins/safFolder'
import duplicateClientBackup from '../test-fixtures/backup-duplicate-client.json'
import { exportBackup } from './backup'
import { getLastAutoSkip, readNativeFolderBackup, saveNativeFolderBackupNow } from './nativeFolderBackup'

vi.mock('@capacitor/filesystem', async importOriginal => ({
  ...await importOriginal<typeof import('@capacitor/filesystem')>(),
  Filesystem: { writeFile: vi.fn(), appendFile: vi.fn(), deleteFile: vi.fn() },
}))

vi.mock('../plugins/safFolder', () => ({
  SafFolder: {
    checkAccess: vi.fn(),
    publishBackup: vi.fn(),
    clearPendingFolder: vi.fn(),
    stageBackupForRead: vi.fn(),
  },
}))

let database: AppTochiteDB
const treeUri = 'content://test/folder'

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(Filesystem.deleteFile).mockResolvedValue(undefined)
  vi.mocked(SafFolder.clearPendingFolder).mockResolvedValue(undefined)
  database = new AppTochiteDB(`saf-${Math.random().toString(36).slice(2)}`)
  await database.settings.put({ key: 'nativeFolderUri', value: treeUri })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await database.delete()
})

it('stages bounded UTF-8 chunks and records the save only after SAF publication', async () => {
  const id = await database.clients.add({ name: '😀', isSelf: true, createdAt: new Date(0) })
  const prefixLength = JSON.stringify(await exportBackup(database)).indexOf('😀')
  const name = 'x'.repeat(256 * 1024 - 1 - prefixLength) + '😀'
  await database.clients.update(id, { name })
  vi.mocked(SafFolder.checkAccess).mockResolvedValue({ granted: true })
  const chunks: Buffer[] = []
  const recordChunk = (data: string | Blob) => {
    if (typeof data !== 'string') throw new Error('Expected a UTF-8 string chunk')
    expect(data.length).toBeLessThanOrEqual(256 * 1024)
    chunks.push(Buffer.from(data, 'utf8'))
  }
  vi.mocked(Filesystem.writeFile).mockImplementation(async ({ data }) => {
    recordChunk(data)
    return { uri: 'file:///cache/test.json' }
  })
  vi.mocked(Filesystem.appendFile).mockImplementation(async ({ data }) => recordChunk(data))
  vi.mocked(SafFolder.publishBackup).mockRejectedValueOnce(new Error('Provider refused write'))
  expect(await saveNativeFolderBackupNow(database)).toMatchObject({ status: 'error' })
  expect(await database.settings.get('nativeFolderLastAt')).toBeUndefined()
  expect(Filesystem.deleteFile).toHaveBeenCalledOnce()

  chunks.length = 0
  vi.mocked(SafFolder.publishBackup).mockImplementation(async ({ cacheName }) => {
    expect(await database.settings.get('nativeFolderLastAt')).toBeUndefined()
    expect(Filesystem.writeFile).toHaveBeenLastCalledWith(expect.objectContaining({ path: cacheName }))
    expect(chunks.length).toBeGreaterThan(1)
    expect(JSON.parse(Buffer.concat(chunks).toString('utf8')).data.clients[0].name).toBe(name)
  })
  expect(await saveNativeFolderBackupNow(database)).toEqual({ status: 'ok' })
  expect(await database.settings.get('nativeFolderLastAt')).toBeDefined()
  expect(Filesystem.deleteFile).toHaveBeenCalledTimes(2)
})

it('reads the previous backup when the current cached copy is truncated', async () => {
  vi.mocked(SafFolder.stageBackupForRead).mockImplementation(async ({ name }) => ({
    uri: `file:///cache/${name}`,
  }))
  const backup = {
    version: 2,
    exportedAt: '2026-01-01T00:00:00.000Z',
    data: { clients: [{ id: 1, name: 'Previous', createdAt: '2026-01-01T00:00:00.000Z' }], sharpenings: [], steels: [], stones: [], knives: [] },
  }
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('{"version":2,'))
    .mockResolvedValueOnce(new Response(JSON.stringify(backup))))

  expect(await readNativeFolderBackup(database, true)).toMatchObject({
    ...backup,
    data: { ...backup.data, clients: [{ ...backup.data.clients[0], createdAt: new Date(backup.exportedAt) }] },
  })
  expect(vi.mocked(SafFolder.stageBackupForRead).mock.calls.map(([options]) => options.name))
    .toEqual(['apptochite-auto.json', 'apptochite-auto-prev.json'])
  expect(Filesystem.deleteFile).toHaveBeenCalledTimes(2)
})

it('reports ambiguous current SAF data and clears its staged cache', async () => {
  vi.mocked(SafFolder.stageBackupForRead).mockResolvedValue({ uri: 'file:///cache/current.json' })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(duplicateClientBackup))))

  await expect(readNativeFolderBackup(database, true)).rejects.toMatchObject({ reason: 'duplicateId', table: 'clients' })
  expect(SafFolder.stageBackupForRead).toHaveBeenCalledOnce()
  expect(Filesystem.deleteFile).toHaveBeenCalledOnce()
})

it('updates the observed warning only after a successful folder save', async () => {
  await database.clients.add({ name: 'Self', isSelf: true, createdAt: new Date(0) })
  await database.settings.put({ key: 'nativeFolderSkipMark', value: '2026-12-24:no_access' })
  vi.mocked(SafFolder.checkAccess).mockResolvedValue({ granted: true })
  vi.mocked(Filesystem.writeFile).mockResolvedValue({ uri: 'file:///cache/test.json' })
  vi.mocked(SafFolder.publishBackup).mockRejectedValueOnce(new Error('write failed')).mockResolvedValueOnce(undefined)
  const observed = vi.fn()
  const subscription = liveQuery(() => getLastAutoSkip(database)).subscribe(observed)
  try {
    await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith({ day: '2026-12-24', reason: 'no_access' }))
    expect(await saveNativeFolderBackupNow(database)).toMatchObject({ status: 'error' })
    expect(await getLastAutoSkip(database)).toEqual({ day: '2026-12-24', reason: 'no_access' })
    expect(await saveNativeFolderBackupNow(database)).toEqual({ status: 'ok' })
    await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith(null))
    await database.settings.put({ key: 'nativeFolderSkipMark', value: '2026-12-24:no_access' })
    await vi.waitFor(() => expect(observed).toHaveBeenLastCalledWith({ day: '2026-12-24', reason: 'no_access' }))
  } finally {
    subscription.unsubscribe()
  }
})
