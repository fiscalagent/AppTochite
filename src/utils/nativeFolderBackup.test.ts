import { Filesystem } from '@capacitor/filesystem'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppTochiteDB } from '../db/db'
import { SafFolder } from '../plugins/safFolder'
import { exportBackup } from './backup'
import { readNativeFolderBackup, saveNativeFolderBackupNow } from './nativeFolderBackup'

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
    data: { clients: [{ id: 1, name: 'Previous' }], sharpenings: [], steels: [], stones: [], knives: [] },
  }
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('{"version":2,'))
    .mockResolvedValueOnce(new Response(JSON.stringify(backup))))

  expect(await readNativeFolderBackup(database)).toMatchObject({
    ...backup,
    exportedAt: new Date(backup.exportedAt),
  })
  expect(vi.mocked(SafFolder.stageBackupForRead).mock.calls.map(([options]) => options.name))
    .toEqual(['apptochite-auto.json', 'apptochite-auto-prev.json'])
  expect(Filesystem.deleteFile).toHaveBeenCalledTimes(2)
})
