import { Filesystem } from '@capacitor/filesystem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppTochiteDB } from '../db/db'
import { modifySharpeningWithPhotos } from '../db/sharpeningPhotos'
import { SafFolder } from '../plugins/safFolder'
import { mockOPFS } from '../test-fixtures/mockOPFS'
import { exportBackup, performFolderBackup, readFolderBackup, readFolderPrevBackup, saveFolderBackupNow } from './backup'
import { performCloudBackup, uploadToYandex } from './cloudBackup'
import { performNativeFolderBackup, readNativeFolderBackup, saveNativeFolderBackupNow } from './nativeFolderBackup'

vi.mock('../services/analytics', () => ({ track: async () => {} }))
vi.mock('@capacitor/filesystem', async importOriginal => ({
  ...await importOriginal<typeof import('@capacitor/filesystem')>(),
  Filesystem: { writeFile: vi.fn(), appendFile: vi.fn(), deleteFile: vi.fn() },
}))
vi.mock('../plugins/safFolder', () => ({
  SafFolder: {
    checkAccess: vi.fn(),
    publishBackup: vi.fn(),
    stageBackupForRead: vi.fn(),
    clearPendingFolder: vi.fn(),
  },
}))

const currentName = 'apptochite-auto.json'
const previousName = 'apptochite-auto-prev.json'
const channels = {
  PWA: ['autoBackupFolderLastSig', 'autoBackupFolderLastAt'],
  SAF: ['nativeFolderLastSig', 'nativeFolderLastAt'],
  Yandex: ['yandexLastBackupSig', 'yandexLastBackupAt'],
} as const
type Channel = keyof typeof channels

async function setupPwaFolder(db: AppTochiteDB) {
  const root = Object.assign(mockOPFS(), { queryPermission: async () => 'granted' })
  const key = 'autoBackupFolderHandle'
  await db.settings.put({ key, value: 'stub' })
  db.settings.hook('reading', setting => setting?.key === key ? { ...setting, value: root } : setting)
  return root
}

async function setupChannel(db: AppTochiteDB, channel: Channel) {
  if (channel === 'PWA') {
    const root = await setupPwaFolder(db)
    return {
      auto: () => performFolderBackup(db),
      manual: () => saveFolderBackupNow(db),
      current: () => root.files.get(currentName)?.lastContent,
      writes: () => root.files.get(currentName)?.writables.length ?? 0,
    }
  }
  if (channel === 'SAF') {
    await db.settings.bulkPut([
      { key: 'nativeFolderEnabled', value: true },
      { key: 'nativeFolderUri', value: 'content://test/folder' },
    ])
    let staged = ''
    let current = ''
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ data }) => {
      staged = String(data)
      return { uri: 'file:///cache/test.json' }
    })
    vi.mocked(Filesystem.appendFile).mockImplementation(async ({ data }) => { staged += data })
    vi.mocked(Filesystem.deleteFile).mockResolvedValue(undefined)
    vi.mocked(SafFolder.checkAccess).mockResolvedValue({ granted: true })
    vi.mocked(SafFolder.clearPendingFolder).mockResolvedValue(undefined)
    vi.mocked(SafFolder.publishBackup).mockImplementation(async () => { current = staged })
    return {
      auto: () => performNativeFolderBackup(db),
      manual: async () => (await saveNativeFolderBackupNow(db)).status,
      current: () => current,
      writes: () => vi.mocked(SafFolder.publishBackup).mock.calls.length,
    }
  }
  await db.settings.bulkPut([
    { key: 'yandexAutoBackup', value: true },
    { key: 'yandexToken', value: 'synthetic-token' },
  ])
  let current = ''
  let writes = 0
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/resources/upload')) return Response.json({ href: 'https://upload.test/backup' })
    if (url.includes('/resources?path=')) return Response.json({ _embedded: { items: [] } })
    if (url === 'https://upload.test/backup' && init?.body instanceof Blob) {
      current = await init.body.text()
      writes++
      return new Response(null, { status: 201 })
    }
    throw new Error('Unexpected mocked request')
  }))
  return {
    auto: () => performCloudBackup(db),
    manual: () => uploadToYandex(db, 'synthetic-token'),
    current: () => current,
    writes: () => writes,
  }
}

describe('external backup publication', () => {
  let db: AppTochiteDB
  afterEach(async () => {
    await db.delete()
    vi.restoreAllMocks()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['PWA', 'SAF', 'Yandex'] as const)('%s uses full JSON content and preserves manual saves', async channel => {
    db = new AppTochiteDB(`external-${crypto.randomUUID()}`)
    const store = await setupChannel(db, channel)
    const [signatureKey, timestampKey] = channels[channel]
    const date = new Date(0)
    const clientId = await db.clients.add({ name: 'Self', createdAt: date, updatedAt: date, isSelf: true })
    const id = await db.sharpenings.add({
      clientId, knifeBrand: 'Test', receivedAt: date, updatedAt: date, status: 'done',
      deletedAt: date, deletedBatchId: 'batch',
    })
    await modifySharpeningWithPhotos(db, id, { photosAfter: ['data:image/jpeg;base64,QQ=='] })
    await db.meta.put({ key: 'seed-test', value: 1 })
    const legacy = `1:0:${clientId}|1:0:${id}|0:0:0|0:0:0|0:0:0`
    await db.settings.put({ key: signatureKey, value: legacy })

    await store.auto()
    expect(store.writes()).toBe(1)
    expect((await db.settings.get(signatureKey))?.value).toMatch(/^content-v1:/)
    const firstSavedAt = await db.settings.get(timestampKey)
    expect(firstSavedAt).toBeDefined()
    await store.auto()
    expect(store.writes()).toBe(1)
    expect(await db.settings.get(timestampKey)).toEqual(firstSavedAt)

    await modifySharpeningWithPhotos(db, id, { photosAfter: ['data:image/jpeg;base64,Qg=='] })
    await store.auto()
    expect(store.writes()).toBe(2)
    expect(JSON.parse(store.current()!).data.sharpenings[0].photosAfter).toEqual(['data:image/jpeg;base64,Qg=='])
    await db.meta.put({ key: 'seed-test', value: 2 })
    await store.auto()
    expect(store.writes()).toBe(3)
    expect(JSON.parse(store.current()!).data).toEqual(JSON.parse(JSON.stringify((await exportBackup(db)).data)))
    await store.auto()
    expect(store.writes()).toBe(3)

    expect(await store.manual()).toBe('ok')
    expect(store.writes()).toBe(4)
    await store.auto()
    expect(store.writes()).toBe(4)
  })

  it.each([previousName, currentName])('PWA can retry a failed close of %s', async failName => {
    db = new AppTochiteDB(`folder-${crypto.randomUUID()}`)
    const root = await setupPwaFolder(db)
    await db.clients.add({ name: 'Self', isSelf: true, createdAt: new Date(0) })
    await performFolderBackup(db)
    const confirmed = await readFolderBackup(db, false)
    const keys = [...channels.PWA, 'lastBackupAt']
    const marks = await db.settings.bulkGet(keys)

    const handle = await root.getFileHandle(failName, { create: true })
    const create = handle.createWritable.bind(handle)
    const abort = vi.fn()
    vi.spyOn(handle, 'createWritable').mockImplementationOnce(async () => {
      const writer = await create()
      writer.close = async () => { throw new DOMException('Full', 'QuotaExceededError') }
      writer.abort = abort
      return writer
    })
    await db.meta.put({ key: 'change', value: true })
    await expect(performFolderBackup(db)).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(abort).toHaveBeenCalledOnce()
    expect(await readFolderBackup(db, false)).toEqual(confirmed)
    expect(await db.settings.bulkGet(keys)).toEqual(marks)
    if (failName === previousName) expect(root.files.get(currentName)?.writables).toHaveLength(1)

    await performFolderBackup(db)
    expect((await readFolderBackup(db, false))?.data.meta).toEqual([{ key: 'change', value: true }])
    expect(await readFolderPrevBackup(db)).toEqual(confirmed)
  })

  it.each(['rotation', 'write'])('SAF retries after a failed provider %s and keeps the confirmed copy readable', async phase => {
    db = new AppTochiteDB(`saf-retry-${crypto.randomUUID()}`)
    let staged = ''
    let current = ''
    let previous = ''
    let fail = false
    const store = await setupChannel(db, 'SAF')
    vi.mocked(Filesystem.writeFile).mockImplementation(async ({ data }) => {
      staged = String(data)
      return { uri: 'file:///cache/test.json' }
    })
    vi.mocked(SafFolder.publishBackup).mockImplementation(async () => {
      if (fail && phase === 'rotation') throw new Error('Provider refused previous copy')
      if (current.endsWith('}}')) previous = current
      if (fail) {
        current = staged.slice(0, 15)
        throw new Error('Provider interrupted current copy')
      }
      current = staged
    })
    vi.mocked(SafFolder.stageBackupForRead).mockImplementation(async ({ name }) => ({ uri: `https://saf.test/${name}` }))
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(url.endsWith(currentName) ? current : previous)))
    await db.clients.add({ name: 'Self', isSelf: true, createdAt: new Date(0) })
    const keys = [...channels.SAF, 'lastBackupAt']
    const legacy = { key: keys[0], value: '1:0:1|0:0:0|0:0:0|0:0:0|0:0:0' }
    current = JSON.stringify(await exportBackup(db))
    await db.settings.put(legacy)
    const confirmed = await readNativeFolderBackup(db)
    const marks = await db.settings.bulkGet(keys)
    await db.meta.put({ key: 'change', value: true })
    fail = true
    await store.auto()
    expect(await readNativeFolderBackup(db)).toEqual(confirmed)
    expect(await db.settings.bulkGet(keys)).toEqual(marks)

    fail = false
    await store.auto()
    expect((await readNativeFolderBackup(db))?.data.meta).toEqual([{ key: 'change', value: true }])
    expect((await db.settings.get(keys[0]))?.value).toMatch(/^content-v1:/)
  })
})
