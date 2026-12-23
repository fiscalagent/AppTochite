import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Dexie from 'dexie'
import { Blob as NodeBlob } from 'node:buffer'
import { AppTochiteDB, CURRENT_SCHEMA_VERSION } from './db'
import { maybeCreatePreMigrationSnapshot, type PreMigrationSnapshot } from './preMigrationSnapshot'
import { exportBackup, isValidBackup, performOPFSBackup, readOPFSBackup, restoreBackup, reviveDates } from '../utils/backup'
import { getCommittedOPFSFile, openOPFSBackupDirectory } from '../utils/opfsBackupFile'
import { getSharpeningWithPhotos } from './sharpeningPhotos'

// ─── OPFS mock ───────────────────────────────────────────────────────────────

class MockWritable {
  private chunks: string[] = []
  async write(data: string | NodeBlob) {
    this.chunks.push(typeof data === 'string' ? data : await data.text())
  }
  async close() {}
  get content() { return this.chunks.join('') }
}

class MockFileHandle {
  kind = 'file' as const
  name = ''
  private _content = ''
  private lastModified = 0
  constructor(name: string) { this.name = name }
  async createWritable() {
    const w = new MockWritable()
    const origClose = w.close.bind(w)
    w.close = async () => {
      await origClose()
      this._content = w.content
      this.lastModified = Date.now()
    }
    return w
  }
  async getFile() {
    // Байтовый (UTF-8) размер, а не длина JS-строки — как у реального File System
    // Access/OPFS API.
    return { text: async () => this._content, size: new TextEncoder().encode(this._content).length, lastModified: this.lastModified } as unknown as File
  }
  get content() { return this._content }
}

class MockOPFSRoot {
  files = new Map<string, MockFileHandle>()
  directories = new Map<string, MockOPFSRoot>()
  readonly name: string

  constructor(name = '') { this.name = name }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
    if (!this.directories.has(name)) {
      if (opts?.create) this.directories.set(name, new MockOPFSRoot(name))
      else throw new DOMException('NotFoundError', 'NotFoundError')
    }
    return this.directories.get(name)!
  }

  async getFileHandle(name: string, opts?: { create?: boolean }) {
    if (!this.files.has(name)) {
      if (opts?.create) this.files.set(name, new MockFileHandle(name))
      else throw new DOMException('NotFoundError', 'NotFoundError')
    }
    return this.files.get(name)!
  }

  async removeEntry(name: string) {
    if (!this.files.delete(name)) throw new DOMException('NotFoundError', 'NotFoundError')
  }

  async *values() {
    for (const handle of this.files.values()) yield handle
  }
}

function mockOPFS(): MockOPFSRoot {
  const root = new MockOPFSRoot()
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('navigator', {
    ...navigator,
    storage: { getDirectory: async () => root },
  })
  return root
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function randomDbName(): string {
  return `test-premigr-${Math.random().toString(36).slice(2)}`
}

async function deleteRawDb(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
    req.onblocked = () => resolve()
  })
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('maybeCreatePreMigrationSnapshot', () => {
  let dbName: string

  beforeEach(() => {
    dbName = randomDbName()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await deleteRawDb(dbName)
  })

  it('восстанавливает из защитной копии фото, связи, даты и корзину', async () => {
    const root = mockOPFS()
    const db = new AppTochiteDB(dbName)
    const date = new Date('2026-01-03T10:00:00Z')
    const client = { id: 8, guid: 'self-8', isSelf: true, name: 'Тест', createdAt: date }
    const sharpening = {
      id: 11,
      guid: 'sharpening-11',
      clientId: client.id,
      knifeBrand: 'Тест',
      status: 'done' as const,
      receivedAt: date,
      updatedAt: date,
      deletedAt: date,
      deletedBatchId: 'batch-11',
      photosBefore: ['data:image/jpeg;base64,' + 'A'.repeat(540 * 1024), 'data:image/jpeg;base64,Qg=='],
      photosAfter: ['data:image/jpeg;base64,Qw=='],
    }

    await db.clients.put(client)
    await db.sharpenings.put(sharpening)
    await db.settings.put({ key: 'device', value: true })
    db.close()
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION + 1)

    const [file] = root.files.values()
    const backup: unknown = JSON.parse(file.content, reviveDates)
    expect(backup).not.toHaveProperty('data.meta')
    expect(backup).not.toHaveProperty('data.settings')
    if (!isValidBackup(backup)) throw new Error('Invalid snapshot')
    const restored = new AppTochiteDB(randomDbName(), 11)
    try {
      await restoreBackup(restored, backup)
      expect(await restored.clients.toArray()).toEqual([client])
      expect((await exportBackup(restored)).data.sharpenings).toEqual([sharpening])
      expect(await restored.settings.count()).toBe(0)
    } finally {
      await restored.delete()
    }
  })

  it('дополняет копию пустыми массивами для таблиц, которых раньше не было', async () => {
    const db = new Dexie(dbName)
    db.version(1).stores({ clients: '++id', sharpenings: '++id', stones: '++id', steels: '++id', knives: '++id' })
    await db.open()
    db.close()

    const root = mockOPFS()
    await maybeCreatePreMigrationSnapshot(dbName, 11)
    const [file] = root.files.values()
    const backup = JSON.parse(file.content) as PreMigrationSnapshot
    expect(backup.schemaVersion).toBe(1)
    expect(backup.data).toEqual({ clients: [], sharpenings: [], stones: [], steels: [], knives: [] })
  })

  it('публикует полную копию v11 в защищённом каталоге до открытия v12', async () => {
    const root = mockOPFS()
    const db = new AppTochiteDB(dbName, 11)
    const date = new Date('2026-01-03T10:00:00Z')
    await db.clients.put({ id: 8, guid: 'self-8', isSelf: true, name: 'Тест', createdAt: date })
    await db.sharpenings.put({
      id: 1, guid: 'sh-1', clientId: 8, knifeBrand: 'Нож', receivedAt: date,
      status: 'accepted', photosBefore: ['before'],
    })
    db.close()
    await Promise.all([maybeCreatePreMigrationSnapshot(dbName), maybeCreatePreMigrationSnapshot(dbName)])
    const directory = await openOPFSBackupDirectory(root as unknown as FileSystemDirectoryHandle, true)
    const file = await getCommittedOPFSFile(directory)
    expect(file).not.toBeNull()
    const snapshot = JSON.parse(await file!.text())
    expect(snapshot.schemaVersion).toBe(11)
    expect(snapshot.data.sharpenings[0].photosBefore).toEqual(['before'])
    expect([...root.directories.values()][0].files.size).toBe(2)
    await db.open()
    expect(db.verno).toBe(11)
    expect(db.tables.some(table => table.name === 'sharpeningPhotos')).toBe(false)
    db.close()
  })

  it('сохраняет v11 при сбое публикации защитной копии и записывает полную копию после возврата OPFS', async () => {
    const root = mockOPFS()
    const legacy = new AppTochiteDB(dbName, 11)
    const date = new Date('2026-01-03T10:00:00Z')
    const client = { id: 8, guid: 'self-8', isSelf: true, name: 'Тест', createdAt: date }
    const sharpening = {
      id: 11, guid: 'sh-11', clientId: client.id, knifeBrand: 'Нож', status: 'done' as const,
      receivedAt: date, updatedAt: date, deletedAt: date, deletedBatchId: 'batch-11',
      photosBefore: ['before-1', 'before-2'], photosAfter: ['after-1'],
    }
    await legacy.clients.put(client)
    await legacy.sharpenings.put(sharpening)
    await performOPFSBackup(legacy)
    const previous = await readOPFSBackup(legacy.verno)
    legacy.close()
    expect(previous?.data.sharpenings).toEqual([sharpening])

    const protectedRoot = await root.getDirectoryHandle('apptochite-auto-separated-photos', { create: true })
    const commit = await protectedRoot.getFileHandle('apptochite-auto-alt.json.commit', { create: true })
    // Оставляем частично выполненную публикацию: данные слота уже записаны, метки нет.
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const getHandle = protectedRoot.getFileHandle.bind(protectedRoot)
    const failCommit = vi.spyOn(protectedRoot, 'getFileHandle').mockImplementation(async (name, opts) => {
      if (opts?.create && name === commit.name) throw new DOMException('Quota', 'QuotaExceededError')
      return getHandle(name, opts)
    })
    const upgraded = new AppTochiteDB(dbName)
    const restored = new AppTochiteDB(randomDbName(), 11)
    try {
      await maybeCreatePreMigrationSnapshot(dbName)
      expect(log).toHaveBeenCalledOnce()
      failCommit.mockRestore()
      expect(protectedRoot.files.get('apptochite-auto-alt.json')?.content).toContain('before-2')
      expect(await readOPFSBackup()).toBeNull()
      expect(await readOPFSBackup(legacy.verno)).toEqual(previous)

      const getDirectory = vi.spyOn(navigator.storage, 'getDirectory')
        .mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
      await upgraded.open()
      await expect(performOPFSBackup(upgraded)).rejects.toMatchObject({ name: 'NotAllowedError' })
      expect(await upgraded.sharpenings.get(sharpening.id)).toEqual(sharpening)
      expect(await upgraded.settings.get('sharpeningPhotoMigration')).toBeUndefined()
      getDirectory.mockRestore()

      await performOPFSBackup(upgraded)
      const backup = await readOPFSBackup()
      if (!backup) throw new Error('Missing compatible backup')
      await restoreBackup(restored, backup)
      expect(await restored.clients.get(client.id)).toEqual(client)
      expect(await getSharpeningWithPhotos(restored, sharpening.id)).toEqual(sharpening)
    } finally {
      failCommit.mockRestore()
      log.mockRestore()
      upgraded.close()
      await restored.delete()
    }
  })

  it('сохраняет предыдущую копию при исчерпании квоты и оставляет базу доступной', async () => {
    const root = mockOPFS()
    const db = new AppTochiteDB(dbName)
    await db.clients.put({ id: 8, name: 'Первая копия', isSelf: true, createdAt: new Date() })
    db.close()
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION + 1)
    const [file] = root.files.values()
    const previous = file.content

    await db.open()
    await db.clients.update(8, { name: 'Свежие данные' })
    db.close()
    const writable = await file.createWritable()
    const abort = vi.fn(async () => {})
    vi.spyOn(file, 'createWritable').mockResolvedValue(Object.assign(writable, {
      write: async () => { throw new DOMException('Injected quota failure', 'QuotaExceededError') },
      abort,
    }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION + 1)
      expect(abort).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledOnce()
      expect(file.content).toBe(previous)
      await db.open()
      expect((await db.clients.get(8))?.name).toBe('Свежие данные')
    } finally {
      db.close()
      log.mockRestore()
    }
  })

  it('не создаёт снапшот, если БД ещё не существует (чистая установка)', async () => {
    const root = mockOPFS()
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION)
    expect(root.files.size).toBe(0)
  })

  it('не создаёт снапшот, если БД уже на текущей версии', async () => {
    // Подготовка: открываем БД на текущей версии.
    const db = new AppTochiteDB(dbName)
    await db.open()
    db.close()

    const root = mockOPFS()
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION)
    expect(root.files.size).toBe(0)
  })

  it('создаёт снапшот, если кодовая версия выше БД, и сохраняет данные', async () => {
    // Подготовка: БД на CURRENT_SCHEMA_VERSION с данными.
    const db = new AppTochiteDB(dbName)
    await db.open()
    await db.clients.add({ name: 'Тест-клиент', isSelf: false, createdAt: new Date() })
    await db.sharpenings.add({
      clientId: 1,
      knifeBrand: 'Тест-нож',
      receivedAt: new Date(),
      status: 'accepted',
    })
    db.close()

    const root = mockOPFS()
    // Симулируем «новую кодовую версию» — на 1 выше реальной.
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION + 1)

    const snapshotFiles = [...root.files.keys()].filter(n => n.startsWith('apptochite-pre-migration-'))
    expect(snapshotFiles.length).toBe(1)
    const filename = snapshotFiles[0]
    expect(filename).toMatch(/^apptochite-pre-migration-v\d+-\d{4}-\d{2}-\d{2}\.json$/)

    const handle = root.files.get(filename)!
    const parsed: PreMigrationSnapshot = JSON.parse(handle.content)
    expect(parsed.version).toBe(2)
    expect(parsed.schemaVersion).toBe(CURRENT_SCHEMA_VERSION)
    expect(parsed.data.clients).toHaveLength(1)
    expect((parsed.data.clients[0] as { name: string }).name).toBe('Тест-клиент')
    expect(parsed.data.sharpenings).toHaveLength(1)
  })

  it('включает meta, если она непустая', async () => {
    const db = new AppTochiteDB(dbName)
    await db.open()
    await db.meta.put({ key: 'seedVersion', value: 1 })
    db.close()

    const root = mockOPFS()
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION + 1)

    const snapshotFile = [...root.files.values()][0]
    const parsed: PreMigrationSnapshot = JSON.parse(snapshotFile.content)
    expect(parsed.data.meta).toBeDefined()
    expect(parsed.data.meta).toHaveLength(1)
  })

  it('удаляет снапшоты старше 15 дней', async () => {
    const root = mockOPFS()

    // Старый снапшот (20 дней назад) — должен исчезнуть.
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10)
    const oldName = `apptochite-pre-migration-v5-${old}.json`
    const oldHandle = await root.getFileHandle(oldName, { create: true })
    const oldWritable = await oldHandle.createWritable()
    await oldWritable.write('{}')
    await oldWritable.close()

    // Свежий снапшот (5 дней назад) — должен остаться.
    const fresh = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10)
    const freshName = `apptochite-pre-migration-v6-${fresh}.json`
    const freshHandle = await root.getFileHandle(freshName, { create: true })
    const freshWritable = await freshHandle.createWritable()
    await freshWritable.write('{}')
    await freshWritable.close()

    // На текущей версии БД нет — попадёт в ветку «cleanup only».
    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION)

    expect(root.files.has(oldName)).toBe(false)
    expect(root.files.has(freshName)).toBe(true)
  })

  it('не трогает посторонние файлы в OPFS', async () => {
    const root = mockOPFS()
    const otherHandle = await root.getFileHandle('apptochite-auto.json', { create: true })
    const w = await otherHandle.createWritable()
    await w.write('{}')
    await w.close()

    await maybeCreatePreMigrationSnapshot(dbName, CURRENT_SCHEMA_VERSION)

    expect(root.files.has('apptochite-auto.json')).toBe(true)
  })
})
