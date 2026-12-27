import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Dexie from 'dexie'
import {
  isValidBackup,
  hasValidBackupClientLinks,
  buildCSV,
  exportBackup,
  restoreBackup,
  mergeBackup,
  buildSharpeningCSV,
  performOPFSBackup,
  getOPFSBackupMeta,
  getOPFSBackupErrors,
  readOPFSBackup,
  readFolderBackup,
  readFolderPrevBackup,
  getDailyBackupMeta,
  readDailyBackup,
  createPreRestoreSnapshot,
  getPreRestoreSnapshotMeta,
  readPreRestoreSnapshot,
  StaleRecoveryPointError,
  type BackupFile,
} from './backup'
import { parseBackup } from './backupImport'
import { MockFileHandle, mockOPFS } from '../test-fixtures/mockOPFS'
import duplicateClientBackup from '../test-fixtures/backup-duplicate-client.json'
import { AppTochiteDB } from '../db/db'
import { fromJis } from '../data/gritTable'
import { readAutoBackupFromIDB } from './autoBackupSnapshot'
import { SHARPENING_PHOTOS_STORE, type StoredSharpening } from '../db/sharpeningPhotos'
import { commitOPFSBackup } from './opfsBackupFile'
import { purgeBatch, restoreBatch, softDeleteSharpening } from './trash'

vi.mock('../services/analytics', () => ({ track: async () => {} }))

describe('pre-import recovery point', () => {
  let database: AppTochiteDB
  const savedAt = new Date('2026-01-15T12:00:00Z')
  const stored = parseBackup(JSON.stringify(makeValidBackup({
    clients: [{ id: 1, name: 'Пробный', isSelf: false, createdAt: savedAt }],
    sharpenings: [
      { id: 1, clientId: 1, knifeBrand: 'Test knife', receivedAt: savedAt, status: 'accepted',
        photosBefore: ['two', 'one'], photosAfter: ['four', 'three'] },
      { id: 2, clientId: 1, knifeBrand: 'Trash', receivedAt: savedAt, status: 'done', deletedAt: savedAt },
    ],
    meta: [{ key: 'test', value: true }],
  })))

  beforeEach(() => { database = makeDB(12) })
  afterEach(async () => {
    await database.delete()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function apply(mode: 'replace' | 'merge', checkCurrent: () => Promise<void>) {
    const incoming = makeValidBackup({
      clients: [{ id: 2, name: 'Incoming', isSelf: false, createdAt: savedAt }],
      meta: [{ key: 'imported', value: true }],
    })
    if (mode === 'replace') await restoreBackup(database, incoming, undefined, { checkCurrent })
    else await mergeBackup(database, incoming, checkCurrent)
  }

  it.each(['replace', 'merge'] as const)('checks writes from another connection and restores the state before %s', async mode => {
    mockOPFS()
    await restoreBackup(database, stored, undefined, { recoveryPoint: true })
    if (mode === 'merge') await database.meta.clear()
    const first = await createPreRestoreSnapshot(database)
    if (first.status !== 'created') throw new Error(JSON.stringify(first))
    const other = new AppTochiteDB(database.name, 12)
    try {
      // Photo-only change with identical size and timestamps.
      await other.table(SHARPENING_PHOTOS_STORE).update([1, 'photosBefore', 1], { value: 'new' })
      const current = (await exportBackup(database)).data
      await expect(apply(mode, first.checkCurrent)).rejects.toBeInstanceOf(StaleRecoveryPointError)
      expect((await exportBackup(database)).data).toEqual(current)
      const fresh = await createPreRestoreSnapshot(database)
      if (fresh.status !== 'created') throw new Error(JSON.stringify(fresh))
      await apply(mode, fresh.checkCurrent)
      expect((await exportBackup(database)).data).not.toEqual(current)
      database.close()
      expect(await getPreRestoreSnapshotMeta()).toMatchObject({ status: 'opened', meta: fresh.meta })
      const copy = await readPreRestoreSnapshot()
      if (copy.status !== 'opened') throw new Error(copy.reason)
      expect(copy.meta).toEqual(fresh.meta)
      expect(copy.fallback).toBeNull()
      expect(copy.backup.data).toEqual(current)
      const target = makeDB(12)
      try {
        await target.meta.put({ key: 'imported', value: true })
        await restoreBackup(target, copy.backup, undefined, { recoveryPoint: true })
        expect((await exportBackup(target)).data).toEqual(current)
      } finally {
        await target.delete()
      }
    } finally {
      other.close()
    }
  })

  it.each(['quota', 'write', 'corruption', 'read', 'marker'] as const)('keeps the previous point on %s failure', async failure => {
    const root = mockOPFS()
    await database.meta.put({ key: 'test', value: 1 })
    expect(await createPreRestoreSnapshot(database)).toMatchObject({ status: 'created' })
    const previous = await readPreRestoreSnapshot()
    await database.meta.put({ key: 'test', value: 2 })
    const directory = [...root.directories.values()][0]
    const slot = await directory.getFileHandle('apptochite-auto.json', { create: true })
    const next = slot.createWritable.bind(slot)
    if (failure === 'marker') {
      const get = directory.getFileHandle.bind(directory)
      vi.spyOn(directory, 'getFileHandle').mockImplementation((name, options) => {
        if (name === 'apptochite-auto.json.commit' && options?.create) throw new DOMException('Full', 'QuotaExceededError')
        return get(name, options)
      })
    } else if (failure === 'read') {
      vi.spyOn(slot, 'getFile').mockRejectedValueOnce(new Error('Read failed'))
    } else {
      vi.spyOn(slot, 'createWritable').mockImplementationOnce(async () => {
        const writer = await next()
        if (failure === 'quota') writer.close = async () => { throw new DOMException('Full', 'QuotaExceededError') }
        if (failure === 'write') writer.write = async () => { throw new Error('Write failed') }
        if (failure === 'corruption') {
          const write = writer.write.bind(writer)
          writer.write = async input => write((await (input as Blob).text()).replace('"value":2', '"value":3'))
        }
        return writer
      })
    }
    const reason = { quota: 'space', marker: 'space', write: 'write', corruption: 'verification', read: 'verification' }
    expect(await createPreRestoreSnapshot(database)).toEqual({ status: 'error', reason: reason[failure] })
    expect(await readPreRestoreSnapshot()).toEqual(previous)
    expect(await database.meta.get('test')).toEqual({ key: 'test', value: 2 })
  })

  it.each(['json', 'read', 'text', 'stamp', 'brokenStamp', 'emptyStamp', 'duplicateId', 'duplicateGuid', 'links'] as const)(
    'opens the previous point after a %s failure without modifying OPFS or the database', async failure => {
      const root = mockOPFS()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(savedAt.getTime())
      await restoreBackup(database, stored, undefined, { recoveryPoint: true })
      const previous = await createPreRestoreSnapshot(database)
      if (previous.status !== 'created') throw new Error(previous.status)
      await database.meta.put({ key: 'test', value: false })
      const before = (await exportBackup(database)).data
      clock.mockReturnValue(savedAt.getTime() + 86_400_000)
      const directory = [...root.directories.values()][0]
      const contents = structuredClone(stored)
      const rows = contents.data.clients
      if (failure === 'duplicateId') rows.push({ ...rows[0] })
      if (failure === 'duplicateGuid') {
        rows[0].guid = 'duplicate'
        rows.push({ ...rows[0], id: 2 })
      }
      if (failure === 'links') contents.data.sharpenings[0].clientId = 99
      await commitOPFSBackup(directory as unknown as FileSystemDirectoryHandle, new Blob([
        failure === 'json' ? '{broken' : JSON.stringify(contents),
      ]), { allowLegacy: false })
      const slot = directory.files.get('apptochite-auto.json')!
      if (failure === 'read') vi.spyOn(slot, 'getFile').mockRejectedValue(new DOMException('Read failed', 'NotReadableError'))
      if (failure === 'text') {
        const file = await slot.getFile()
        vi.spyOn(file, 'text').mockRejectedValue(new DOMException('Read failed', 'NotReadableError'))
        vi.spyOn(slot, 'getFile').mockResolvedValue(file)
      }
      if (failure === 'stamp') {
        const writer = await slot.createWritable()
        await writer.write('modified after confirmation')
        await writer.close()
      }
      if (failure === 'brokenStamp' || failure === 'emptyStamp') {
        const pointer = directory.files.get('apptochite-auto.json.commit')!
        const writer = await pointer.createWritable()
        await writer.write(failure === 'brokenStamp' ? '{broken' : '')
        await writer.close()
      }
      clock.mockRestore()
      const files = () => [...directory.files].map(([name, file]) => [name, file.lastContent, file.writables.length])
      const committed = files()
      database.close()
      expect(await readPreRestoreSnapshot()).toMatchObject({
        status: 'opened', meta: previous.meta, backup: { data: stored.data },
        fallback: failure === 'read' || failure === 'text' ? 'unreadable' : 'invalid',
      })
      expect(files()).toEqual(committed)
      await database.open()
      expect((await exportBackup(database)).data).toEqual(before)
    },
  )

  it('distinguishes missing, damaged and inaccessible points and supports the legacy file', async () => {
    const root = mockOPFS()
    expect(await readPreRestoreSnapshot()).toEqual({ status: 'error', reason: 'missing' })
    await restoreBackup(database, stored, undefined, { recoveryPoint: true })
    const point = await createPreRestoreSnapshot(database)
    if (point.status !== 'created') throw new Error(point.status)
    const directory = [...root.directories.values()][0]
    const slot = directory.files.get('apptochite-auto-alt.json')!
    const slotFile = await slot.getFile()
    vi.spyOn(slotFile, 'text').mockResolvedValue('{broken')
    vi.spyOn(slot, 'getFile').mockResolvedValue(slotFile)
    expect(await readPreRestoreSnapshot()).toEqual({ status: 'error', reason: 'invalid' })
    const legacy = await root.getFileHandle('apptochite-before-restore.json', { create: true })
    const writer = await legacy.createWritable()
    await writer.write(JSON.stringify(stored))
    await writer.close()
    const file = await legacy.getFile()
    expect(await readPreRestoreSnapshot()).toMatchObject({
      status: 'opened', backup: { data: stored.data }, fallback: 'invalid',
      meta: { date: new Date(file.lastModified), size: file.size },
    })
    vi.spyOn(navigator.storage, 'getDirectory').mockRejectedValue(new DOMException('Denied', 'SecurityError'))
    expect(await readPreRestoreSnapshot()).toEqual({ status: 'error', reason: 'storage' })
  })

  it('only skips OPFS for an empty database and checks that it is still empty on import', async () => {
    const root = mockOPFS()
    vi.spyOn(navigator.storage, 'getDirectory').mockRejectedValue(new DOMException('Denied', 'SecurityError'))
    const empty = await createPreRestoreSnapshot(database)
    if (empty.status !== 'empty') throw new Error(JSON.stringify(empty))
    expect(navigator.storage.getDirectory).not.toHaveBeenCalled()
    await database.meta.put({ key: 'test', value: 0 })
    await expect(apply('replace', empty.checkCurrent)).rejects.toBeInstanceOf(StaleRecoveryPointError)
    expect(await createPreRestoreSnapshot(database)).toEqual({ status: 'error', reason: 'unavailable' })
    await database.meta.clear()
    const fresh = await createPreRestoreSnapshot(database)
    if (fresh.status !== 'empty') throw new Error(JSON.stringify(fresh))
    await apply('replace', fresh.checkCurrent)
    expect(await database.clients.count()).toBe(1)
    expect(root.directories.size).toBe(0)
  })
})

// ─── Helpers ────────────────────────────────────────────────────────────────

function makeDB(schemaVersion = 11): AppTochiteDB {
  // Каждый тест получает свою изолированную БД с уникальным именем
  return new AppTochiteDB(`test-backup-${Math.random().toString(36).slice(2)}`, schemaVersion)
}

function makeValidBackup(overrides: Partial<BackupFile['data']> = {}): BackupFile {
  return {
    version: 1,
    exportedAt: '2026-01-15T12:00:00.000Z',
    data: {
      clients: [],
      sharpenings: [],
      stones: [],
      steels: [],
      knives: [],
      meta: [],
      ...overrides,
    },
  }
}

// ─── isValidBackup ───────────────────────────────────────────────────────────

describe('isValidBackup', () => {
  it('принимает корректный бэкап', () => {
    expect(isValidBackup(makeValidBackup())).toBe(true)
  })

  it('отклоняет null', () => {
    expect(isValidBackup(null)).toBe(false)
  })

  it('отклоняет строку', () => {
    expect(isValidBackup('hello')).toBe(false)
  })

  it('отклоняет пустой объект', () => {
    expect(isValidBackup({})).toBe(false)
  })

  it('отклоняет если version не 1 и не 2', () => {
    expect(isValidBackup({ version: 3, exportedAt: '2026-01-01T00:00:00.000Z', data: { clients: [], sharpenings: [], stones: [], steels: [], knives: [] } })).toBe(false)
  })

  it('принимает version 2 (с tombstones)', () => {
    expect(isValidBackup({ version: 2, exportedAt: '2026-01-01T00:00:00.000Z', data: { clients: [], sharpenings: [], stones: [], steels: [], knives: [] } })).toBe(true)
  })

  it('отклоняет если data отсутствует', () => {
    expect(isValidBackup({ version: 1 })).toBe(false)
  })

  it('отклоняет если одно из полей data не массив', () => {
    const bad = { version: 1, exportedAt: '', data: { clients: 'not-array', sharpenings: [], stones: [], steels: [], knives: [] } }
    expect(isValidBackup(bad)).toBe(false)
  })

  it('отклоняет если exportedAt отсутствует', () => {
    expect(isValidBackup({ version: 1, data: { clients: [], sharpenings: [], stones: [], steels: [], knives: [] } })).toBe(false)
  })

  it('принимает бэкап без поля meta (обратная совместимость)', () => {
    const withoutMeta = {
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      data: { clients: [], sharpenings: [], stones: [], steels: [], knives: [] },
    }
    expect(isValidBackup(withoutMeta)).toBe(true)
  })
})

// ─── buildCSV ────────────────────────────────────────────────────────────────

describe('buildCSV', () => {
  it('начинается с UTF-8 BOM', () => {
    const result = buildCSV([['a', 'b']])
    expect(result.startsWith('﻿')).toBe(true)
  })

  it('использует точку с запятой как разделитель', () => {
    const result = buildCSV([['a', 'b', 'c']])
    expect(result).toContain('"a";"b";"c"')
  })

  it('использует CRLF между строками', () => {
    const result = buildCSV([['a'], ['b']])
    expect(result).toContain('\r\n')
  })

  it('экранирует двойные кавычки внутри значений', () => {
    const result = buildCSV([['say "hello"']])
    expect(result).toContain('"say ""hello"""')
  })

  it('обрабатывает null и undefined как пустую строку', () => {
    const result = buildCSV([[null, undefined]])
    expect(result.replace('﻿', '')).toBe('"";""')
  })

  it('обрабатывает числа', () => {
    const result = buildCSV([[42, 1500]])
    expect(result).toContain('"42";"1500"')
  })
})

// ─── buildSharpeningCSV ──────────────────────────────────────────────────────

describe('buildSharpeningCSV', () => {
  it('первая строка — заголовки', () => {
    const csv = buildSharpeningCSV([], new Map())
    const firstLine = csv.replace('﻿', '').split('\r\n')[0]
    expect(firstLine).toContain('№ заточки')
    expect(firstLine).toContain('Клиент')
    expect(firstLine).toContain('Нож')
  })

  it('заточка без камней — одна строка данных', () => {
    const sharpenings = [{
      id: 1,
      clientId: 10,
      knifeBrand: 'Victorinox',
      receivedAt: new Date('2026-01-01'),
      status: 'done' as const,
      doneAt: new Date('2026-01-02'),
    }]
    const clientMap = new Map([[10, 'Иванов']])
    const csv = buildSharpeningCSV(sharpenings, clientMap)
    const lines = csv.replace('﻿', '').split('\r\n')
    expect(lines).toHaveLength(2) // заголовок + 1 строка
    expect(lines[1]).toContain('Иванов')
    expect(lines[1]).toContain('Victorinox')
    expect(lines[1]).toContain('готов')
  })

  it('заточка с 2 камнями — 2 строки данных', () => {
    const sharpenings = [{
      id: 2,
      clientId: 10,
      knifeBrand: 'Mora',
      receivedAt: new Date('2026-01-01'),
      status: 'accepted' as const,
      stones: [
        { name: 'Shapton 1000', order: 1 },
        { name: 'Shapton 3000', order: 2 },
      ],
    }]
    const csv = buildSharpeningCSV(sharpenings, new Map([[10, 'Петров']]))
    const lines = csv.replace('﻿', '').split('\r\n')
    expect(lines).toHaveLength(3) // заголовок + 2 строки
    expect(lines[1]).toContain('Shapton 1000')
    expect(lines[2]).toContain('Shapton 3000')
  })

  it('статус accepted → "принят"', () => {
    const sharpenings = [{
      id: 3, clientId: 1, knifeBrand: 'X',
      receivedAt: new Date(), status: 'accepted' as const,
    }]
    const csv = buildSharpeningCSV(sharpenings, new Map([[1, 'Клиент']]))
    expect(csv).toContain('принят')
  })

  it('удалённые заточки (deletedAt) не попадают в отчёт', async () => {
    const sharpenings = [
      { id: 1, clientId: 1, knifeBrand: 'Активная', receivedAt: new Date(), status: 'done' as const },
      { id: 2, clientId: 1, knifeBrand: 'Удалённая', receivedAt: new Date(), status: 'done' as const, deletedAt: new Date() },
    ]
    const csv = buildSharpeningCSV(sharpenings, new Map([[1, 'Клиент']]))
    expect(csv).toContain('Активная')
    expect(csv).not.toContain('Удалённая')
  })
})

// ─── exportBackup / restoreBackup (полный цикл) ──────────────────────────────

describe('exportBackup + restoreBackup', () => {
  let db: AppTochiteDB

  beforeEach(async () => {
    db = makeDB()
    await db.open()
  })

  afterEach(async () => {
    db.close()
    await db.delete()
  })

  it('exports a consistent snapshot while a related write is queued', async () => {
    const createdAt = new Date()
    const clientId = await db.clients.add({ name: 'Before', isSelf: false, createdAt })
    const readClients = db.clients.toArray.bind(db.clients)
    const readSharpenings = db.sharpenings.toArray.bind(db.sharpenings)
    let writer: Promise<unknown> | undefined
    let readTransaction: typeof Dexie.currentTransaction | undefined = undefined
    const clientsRead = vi.spyOn(db.clients, 'toArray').mockImplementationOnce(() => {
      readTransaction = Dexie.currentTransaction
      writer = db.transaction('rw!', [db.clients, db.sharpenings], async () => {
        await db.clients.update(clientId, { name: 'After' })
        await db.sharpenings.add({ clientId, knifeBrand: 'Mora', receivedAt: createdAt, status: 'accepted' })
      })
      return readClients()
    })
    const sharpeningsRead = vi.spyOn(db.sharpenings, 'toArray').mockImplementationOnce(() => {
      expect(Dexie.currentTransaction).toBe(readTransaction)
      return readSharpenings()
    })
    try {
      const backup = await exportBackup(db)
      await writer
      expect(readTransaction).toBeTruthy()
      expect(backup.data.clients[0].name).toBe('Before')
      expect(backup.data.sharpenings).toEqual([])
      const next = await exportBackup(db)
      expect(next.data.clients[0].name).toBe('After')
      expect(next.data.sharpenings).toHaveLength(1)
    } finally {
      clientsRead.mockRestore()
      sharpeningsRead.mockRestore()
      await writer
    }
  })

  it('shares an export error and allows a fresh attempt', async () => {
    const failure = new Error('read failed')
    const read = vi.spyOn(db.clients, 'toArray').mockImplementationOnce(() => { throw failure })
    try {
      const first = exportBackup(db)
      expect(exportBackup(db)).toBe(first)
      await expect(first).rejects.toBe(failure)
      await expect(exportBackup(db)).resolves.toMatchObject({ version: 2, data: { clients: [] } })
    } finally {
      read.mockRestore()
    }
  })

  it('rejects an active sharpening with a missing client before replacement', async () => {
    const createdAt = new Date()
    await db.clients.add({ name: 'Original', isSelf: false, createdAt })
    const backup = makeValidBackup({
      sharpenings: [{ clientId: 99, knifeBrand: 'Mora', receivedAt: createdAt, status: 'accepted' }],
    })
    expect(hasValidBackupClientLinks(backup)).toBe(false)
    await expect(restoreBackup(db, backup)).rejects.toThrow('Invalid backup client links')
    expect(await db.clients.toArray()).toMatchObject([{ name: 'Original' }])
  })

  it.each([restoreBackup, mergeBackup])('%s validates ambiguous copies before opening a transaction', async apply => {
    const date = new Date('2026-01-01T00:00:00Z')
    const client = { id: 1, guid: 'shared-by-different-tables', name: 'Original', isSelf: false, createdAt: date }
    const row = { id: 1, guid: client.guid, clientId: 1, knifeBrand: 'Original', receivedAt: date,
      deletedAt: date, status: 'done' as const, photosBefore: ['one', 'two'], photosAfter: ['three'] }
    const meta = { key: 'seedVersion', value: 3 }
    const original = makeValidBackup({ clients: [client], sharpenings: [row], meta: [meta] })
    await restoreBackup(db, original)
    const readTables = () => Promise.all(db.tables.map(table => table.toArray()))
    const before = await readTables()
    const transaction = vi.spyOn(db, 'transaction')
    try {
      const cases: [Partial<BackupFile['data']>, string][] = [
        [{ clients: [client, { ...client, guid: 'other' }] }, 'duplicateId'],
        [{ clients: [client, { ...client, id: 2, deletedAt: date }] }, 'duplicateGuid'],
        [{ sharpenings: [row, { ...row, guid: 'other' }] }, 'duplicateId'],
        [{ sharpenings: [row, { ...row, id: 2 }] }, 'duplicateGuid'],
        [{ stones: [{ id: 1, brand: 'A', isCustom: false }, { id: 1, brand: 'B', isCustom: false }] }, 'duplicateId'],
        [{ meta: [meta, { ...meta, value: 4 }] }, 'duplicateMeta'],
        [{ sharpenings: [{ ...row, receivedAt: new Date(NaN) }] }, 'date'],
      ]
      for (const [changes, reason] of cases) {
        const invalid = { ...original, data: { ...original.data, ...changes } }
        await expect(apply(db, invalid)).rejects.toMatchObject({ reason })
      }
      expect(transaction).not.toHaveBeenCalled()
    } finally { transaction.mockRestore() }
    expect(await readTables()).toEqual(before)
  })

  it('rejects corrupt fields in JSON before producing an import preview', () => {
    const date = new Date('2026-01-01T00:00:00Z')
    const original = makeValidBackup({
      clients: [{ id: 1, name: 'Original', isSelf: false, createdAt: date }],
      sharpenings: [{ id: 1, clientId: 1, knifeBrand: 'Original', receivedAt: date, status: 'accepted' }],
    })
    const client = original.data.clients[0]
    const row = original.data.sharpenings[0]
    for (const [changes, reason] of [
      [{ clients: [{ ...client, createdAt: '2026-02-30T00:00:00Z' }] }, 'date'],
      [{ clients: [{ ...client, createdAt: undefined }] }, 'date'],
      [{ clients: [{ ...client, id: '1' }] }, 'id'],
      [{ clients: [{ ...client, guid: 12 }] }, 'guid'],
      [{ sharpenings: [{ ...row, clientId: '1' }] }, 'links'],
      [{ sharpenings: [{ ...row, receivedAt: 0 }] }, 'date'],
      [{ sharpenings: [{ ...row, deletedAt: 'invalid' }] }, 'date'],
      [{ meta: [{ key: 'missing-value' }] }, 'meta'],
      [{ meta: {} }, 'meta'],
    ] as const) {
      expect(() => parseBackup(JSON.stringify({ ...original, data: { ...original.data, ...changes } }), true))
        .toThrow(expect.objectContaining({ reason }))
    }
    expect(() => parseBackup(JSON.stringify({ ...original, exportedAt: 'invalid' }))).toThrow(expect.objectContaining({
      reason: 'date', field: 'exportedAt',
    }))
  })

  it('rejects an unlinked active sharpening during merge even if its client ID exists locally', async () => {
    const createdAt = new Date()
    await db.clients.add({ id: 42, name: 'Unrelated local client', isSelf: false, createdAt })
    const backup = makeValidBackup({
      clients: [{ id: 7, name: 'Imported', isSelf: false, createdAt }],
      sharpenings: [{ id: 5, clientId: 42, knifeBrand: 'Mora', receivedAt: createdAt, status: 'accepted' }],
    })
    await expect(mergeBackup(db, backup)).rejects.toThrow('Invalid backup client links')
    expect(await db.clients.get(7)).toBeUndefined()
    expect(await db.sharpenings.count()).toBe(0)
  })

  it('only applies an unlinked deletion to a matching sharpening GUID and keeps its local client', async () => {
    const createdAt = new Date('2026-01-01')
    const deletedAt = new Date('2026-02-01')
    await db.clients.bulkAdd([
      { id: 2, name: 'Actual client', isSelf: false, createdAt },
      { id: 42, name: 'Unrelated local client', isSelf: false, createdAt },
    ])
    await db.sharpenings.add({ id: 8, guid: 'same-sharpening', clientId: 2, knifeBrand: 'Mora', receivedAt: createdAt, status: 'accepted' })
    const tombstone = { clientId: 42, knifeBrand: 'Mora', receivedAt: createdAt, status: 'accepted' as const, deletedAt, updatedAt: deletedAt }
    const backup = makeValidBackup({ sharpenings: [
      { ...tombstone, id: 5, guid: 'same-sharpening' },
      { ...tombstone, id: 6, guid: 'unknown-sharpening' },
      { ...tombstone, id: 7 },
    ] })

    expect(await mergeBackup(db, backup)).toMatchObject({ added: 0, updated: 1, skipped: 2 })
    expect(await db.sharpenings.toArray()).toMatchObject([{ id: 8, clientId: 2, deletedAt }])
  })

  it('restores legacy links without GUIDs and retains deleted sharpenings from purged clients', async () => {
    const createdAt = new Date()
    const backup = makeValidBackup({
      clients: [{ id: 7, name: 'Legacy', isSelf: false, createdAt }],
      sharpenings: [
        { clientId: 7, knifeBrand: 'Mora', receivedAt: createdAt, status: 'accepted' },
        { clientId: 99, knifeBrand: 'Deleted', receivedAt: createdAt, status: 'accepted', deletedAt: createdAt },
      ],
    })
    delete backup.data.meta
    expect(hasValidBackupClientLinks(backup)).toBe(true)
    await restoreBackup(db, backup)
    expect(await db.clients.get(7)).toMatchObject({ guid: expect.any(String) })
    expect(await db.sharpenings.toArray()).toMatchObject([
      { clientId: 7, guid: expect.any(String) },
      { clientId: 99, deletedAt: createdAt },
    ])
  })

  it('экспортирует пустую БД с правильной структурой', async () => {
    const backup = await exportBackup(db)
    expect(backup.version).toBe(2)
    expect(backup.exportedAt).toBeTruthy()
    expect(Array.isArray(backup.data.clients)).toBe(true)
    expect(Array.isArray(backup.data.sharpenings)).toBe(true)
    expect(Array.isArray(backup.data.stones)).toBe(true)
    expect(Array.isArray(backup.data.steels)).toBe(true)
    expect(Array.isArray(backup.data.knives)).toBe(true)
    expect(Array.isArray(backup.data.meta)).toBe(true)
  })

  it('экспортирует созданные данные', async () => {
    await db.clients.add({ name: 'Тестовый клиент', isSelf: false, createdAt: new Date() })
    await db.stones.add({ brand: 'Shapton 1000', ...fromJis(1000), type: 'ao', isCustom: true })

    const backup = await exportBackup(db)
    expect(backup.data.clients).toHaveLength(1)
    expect(backup.data.clients[0].name).toBe('Тестовый клиент')
    expect(backup.data.stones).toHaveLength(1)
    expect(backup.data.stones[0].brand).toBe('Shapton 1000')
  })

  it('восстанавливает данные из бэкапа (полный цикл)', async () => {
    // Наполняем БД
    const clientId = await db.clients.add({ name: 'Иванов', isSelf: false, createdAt: new Date() })
    await db.sharpenings.add({
      clientId,
      knifeBrand: 'Victorinox',
      receivedAt: new Date('2026-01-01'),
      status: 'done',
      doneAt: new Date('2026-01-02'),
      stones: [{ name: 'Naniwa 2000', order: 1 }],
      price: 500,
    })
    await db.stones.add({ brand: 'Naniwa Chosera', ...fromJis(2000), type: 'ao', isCustom: false })

    // Экспортируем
    const backup = await exportBackup(db)

    // Очищаем БД и добавляем мусор, чтобы убедиться что restore всё затирает
    await db.clients.clear()
    await db.clients.add({ name: 'Мусор', isSelf: false, createdAt: new Date() })

    // Восстанавливаем
    await restoreBackup(db, backup)

    // Проверяем результат
    const clients = await db.clients.toArray()
    expect(clients).toHaveLength(1)
    expect(clients[0].name).toBe('Иванов')

    const sharpenings = await db.sharpenings.toArray()
    expect(sharpenings).toHaveLength(1)
    expect(sharpenings[0].knifeBrand).toBe('Victorinox')
    expect(sharpenings[0].price).toBe(500)
    expect(sharpenings[0].stones).toEqual([{ name: 'Naniwa 2000', order: 1 }])

    const stones = await db.stones.toArray()
    expect(stones).toHaveLength(1)
    expect(stones[0].gritJis).toBe(2000)
    expect(stones[0].gritSource).toBe('jis')
  })

  it('после восстановления isSelf сохраняется', async () => {
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    const backup = await exportBackup(db)

    await db.clients.clear()
    await restoreBackup(db, backup)

    const self = await db.clients.filter(c => c.isSelf).first()
    expect(self).toBeDefined()
    expect(self!.name).toBe('Я')
  })

  it('rolls back earlier photo batches when a later batch fails', async () => {
    const clientId = await db.clients.add({ name: 'Original', isSelf: false, createdAt: new Date() })
    const backup = await exportBackup(db)
    backup.data.clients[0].name = 'Replacement'
    backup.data.sharpenings = Array.from({ length: 33 }, (_, i) => ({
      id: i + 1, clientId, knifeBrand: 'Test', receivedAt: new Date(), status: 'accepted',
      photosBefore: ['data:image/jpeg;base64,AAAA'],
    })) as BackupFile['data']['sharpenings']
    const progress: number[] = []
    await expect(restoreBackup(db, backup, count => {
      progress.push(count)
      if (count > 16) throw new Error('Interrupted')
    })).rejects.toThrow('Interrupted')
    expect(progress).toEqual([16, 32])
    expect(await db.sharpenings.count()).toBe(0)
    expect((await db.clients.get(clientId))?.name).toBe('Original')
    await restoreBackup(db, backup)
    expect(await db.sharpenings.count()).toBe(33)
    expect((await db.sharpenings.get(33))?.photosBefore).toEqual(backup.data.sharpenings[32].photosBefore)
  })

  it('восстановление в транзакции: при ошибке данные не затираются', async () => {
    await db.clients.add({ name: 'Оригинал', isSelf: false, createdAt: new Date() })

    // Повреждённая запись справочника вызывает ошибку внутри транзакции.
    const badBackup: BackupFile = {
      version: 1,
      exportedAt: new Date().toISOString(),
      data: {
        clients: [{ name: 'Новый', isSelf: false, createdAt: new Date() }],
        sharpenings: [],
        stones: [null as never],
        steels: [],
        knives: [],
        meta: [],
      },
    }

    await expect(restoreBackup(db, badBackup)).rejects.toThrow()

    // Данные должны остаться нетронутыми (транзакция откатилась)
    const clients = await db.clients.toArray()
    expect(clients.some(c => c.name === 'Оригинал')).toBe(true)
  })

  it('старый бэкап без meta не сбрасывает meta устройства (seedVersion сохраняется)', async () => {
    // Имитируем устройство, у которого seedVersion=1 уже стоит.
    await db.meta.put({ key: 'seedVersion', value: 1 })
    // Бэкап старого формата v1 — поле meta вообще отсутствует.
    const oldBackup: BackupFile = {
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      data: { clients: [], sharpenings: [], stones: [], steels: [], knives: [] },
    }
    await restoreBackup(db, oldBackup)
    const seed = await db.meta.get('seedVersion')
    expect(seed?.value).toBe(1)
  })

  it('восстанавливает фото в base64', async () => {
    const clientId = await db.clients.add({ name: 'Клиент', isSelf: false, createdAt: new Date() })
    await db.sharpenings.add({
      clientId,
      knifeBrand: 'Нож',
      receivedAt: new Date(),
      status: 'done',
      photosBefore: ['data:image/jpeg;base64,/9j/fake'],
      photosAfter: ['data:image/jpeg;base64,/9j/fake2'],
    })

    const backup = await exportBackup(db)
    await db.sharpenings.clear()
    await restoreBackup(db, backup)

    const sharpenings = await db.sharpenings.toArray()
    expect(sharpenings[0].photosBefore).toEqual(['data:image/jpeg;base64,/9j/fake'])
    expect(sharpenings[0].photosAfter).toEqual(['data:image/jpeg;base64,/9j/fake2'])
  })
})

// ─── mergeBackup ─────────────────────────────────────────────────────────────

describe('mergeBackup', () => {
  let db: AppTochiteDB

  beforeEach(async () => { db = makeDB(); await db.open() })
  afterEach(async () => { db.close(); await db.delete() })

  it('добавляет новые записи из файла', async () => {
    const backup = makeValidBackup({
      clients: [{ id: 1, name: 'Иванов', isSelf: false, createdAt: new Date() }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.added).toBe(1)
    expect(stats.updated).toBe(0)
    expect(stats.skipped).toBe(0)
    expect(await db.clients.count()).toBe(1)
  })

  it('оставляет запись только на устройстве нетронутой', async () => {
    await db.clients.add({ id: 1, name: 'Оригинал', isSelf: false, createdAt: new Date() })
    const stats = await mergeBackup(db, makeValidBackup())
    expect(stats.added).toBe(0)
    expect(stats.updated).toBe(0)
    const clients = await db.clients.toArray()
    expect(clients[0].name).toBe('Оригинал')
  })

  it('конфликт: updatedAt файла новее → победила версия из файла', async () => {
    await db.clients.add({ id: 1, guid: 'client', name: 'Старый', isSelf: false, createdAt: new Date(), updatedAt: new Date('2026-01-01') })
    const backup = makeValidBackup({
      clients: [{ id: 1, guid: 'client', name: 'Новый', isSelf: false, createdAt: new Date(), updatedAt: new Date('2026-06-01') }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.updated).toBe(1)
    expect((await db.clients.get(1))!.name).toBe('Новый')
  })

  it('конфликт: updatedAt устройства новее → остаётся версия устройства', async () => {
    await db.clients.add({ id: 1, guid: 'client', name: 'Новый', isSelf: false, createdAt: new Date(), updatedAt: new Date('2026-06-01') })
    const backup = makeValidBackup({
      clients: [{ id: 1, guid: 'client', name: 'Старый', isSelf: false, createdAt: new Date(), updatedAt: new Date('2026-01-01') }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.skipped).toBe(1)
    expect((await db.clients.get(1))!.name).toBe('Новый')
  })

  it('бэкап без updatedAt трактуется как epoch — устройство побеждает', async () => {
    await db.clients.add({ id: 1, guid: 'client', name: 'Устройство', isSelf: false, createdAt: new Date(), updatedAt: new Date('2026-01-01') })
    const backup = makeValidBackup({
      clients: [{ id: 1, guid: 'client', name: 'Файл', isSelf: false, createdAt: new Date() }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.skipped).toBe(1)
    expect((await db.clients.get(1))!.name).toBe('Устройство')
  })

  it('tombstone из файла (deletedAt) побеждает активную запись на устройстве', async () => {
    await db.clients.add({ id: 1, guid: 'client', name: 'Активный', isSelf: false, createdAt: new Date(), updatedAt: new Date('2026-01-01') })
    const backup = makeValidBackup({
      clients: [{
        id: 1, guid: 'client', name: 'Активный', isSelf: false, createdAt: new Date(),
        updatedAt: new Date('2026-06-01'),
        deletedAt: new Date('2026-06-01'),
        deletedBatchId: 'b-1',
      }],
    })
    await mergeBackup(db, backup)
    const c = await db.clients.get(1)
    expect(c!.deletedAt).toBeDefined()
    expect(c!.deletedBatchId).toBe('b-1')
  })

  it('клиент в корзине: свежий файл без deletedAt НЕ воскрешает запись', async () => {
    // Сценарий: на устройстве A клиент удалён, на другом устройстве B (с устаревшим
    // знанием) клиента переименовали уже после момента удаления. Merge файла B
    // не должен возвращать удалённого клиента до истечения 3-дневного окна.
    await db.clients.add({
      id: 1, guid: 'client', name: 'Удалён на A', isSelf: false, createdAt: new Date(),
      updatedAt: new Date('2026-05-10'),
      deletedAt: new Date('2026-05-10'),
      deletedBatchId: 'b-A',
    })
    const backup = makeValidBackup({
      clients: [{
        id: 1, guid: 'client', name: 'Переименован на B', isSelf: false, createdAt: new Date(),
        updatedAt: new Date('2026-05-20'),
      }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.updated).toBe(0)
    expect(stats.skipped).toBe(1)
    const c = await db.clients.get(1)
    expect(c!.name).toBe('Удалён на A')
    expect(c!.deletedAt).toBeDefined()
    expect(c!.deletedBatchId).toBe('b-A')
  })

  it('заточка в корзине: свежий файл без deletedAt НЕ воскрешает запись', async () => {
    const client = { id: 10, guid: 'client', name: 'Клиент', isSelf: false, createdAt: new Date('2026-05-01') }
    await db.clients.add(client)
    await db.sharpenings.add({
      id: 1, guid: 'sharpening', clientId: 10, knifeBrand: 'Victorinox',
      receivedAt: new Date('2026-05-01'), status: 'done',
      updatedAt: new Date('2026-05-10'),
      deletedAt: new Date('2026-05-10'),
      deletedBatchId: 'b-A',
    })
    const backup = makeValidBackup({
      clients: [client],
      sharpenings: [{
        id: 1, guid: 'sharpening', clientId: 10, knifeBrand: 'Victorinox PRO',
        receivedAt: new Date('2026-05-01'), status: 'done',
        updatedAt: new Date('2026-05-20'),
      }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.updated).toBe(0)
    expect(stats.skipped).toBe(2)
    const sh = await db.sharpenings.get(1)
    expect(sh!.knifeBrand).toBe('Victorinox')
    expect(sh!.deletedAt).toBeDefined()
  })

  it('оба с deletedAt: LWW по updatedAt продолжает работать (файл новее → файл побеждает)', async () => {
    // Если на обоих устройствах запись в корзине, последнее удаление выигрывает —
    // например, может смениться deletedBatchId на более позднем удалении.
    await db.clients.add({
      id: 1, guid: 'client', name: 'X', isSelf: false, createdAt: new Date(),
      updatedAt: new Date('2026-05-10'),
      deletedAt: new Date('2026-05-10'),
      deletedBatchId: 'b-old',
    })
    const backup = makeValidBackup({
      clients: [{
        id: 1, guid: 'client', name: 'X', isSelf: false, createdAt: new Date(),
        updatedAt: new Date('2026-05-15'),
        deletedAt: new Date('2026-05-15'),
        deletedBatchId: 'b-new',
      }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.updated).toBe(1)
    const c = await db.clients.get(1)
    expect(c!.deletedBatchId).toBe('b-new')
  })

  it('мерж нескольких таблиц одновременно', async () => {
    const backup = makeValidBackup({
      clients: [{ id: 1, name: 'Клиент', isSelf: false, createdAt: new Date() }],
      stones: [{ id: 1, brand: 'Shapton 1000', ...fromJis(1000), type: 'ao' as const, isCustom: false }],
    })
    const stats = await mergeBackup(db, backup)
    expect(stats.added).toBe(2)
    expect(await db.clients.count()).toBe(1)
    expect(await db.stones.count()).toBe(1)
  })

  it('restoreBackup нормализует камни из старого бэкапа (grit + gritUnit)', async () => {
    const oldSchemaBackup = makeValidBackup({
      stones: [
        { id: 1, brand: 'Shapton Glass', grit: 2000, gritUnit: 'jis', type: 'ao' as const, isCustom: false } as never,
        { id: 2, brand: 'DMT Fine', grit: 600, gritUnit: 'fepa', type: 'galvanic' as const, isCustom: false } as never,
        { id: 3, brand: 'Эльбор', gritUnit: 'mk', gritMk: '7/5', type: 'elbor' as const, isCustom: false } as never,
      ],
    })
    await restoreBackup(db, oldSchemaBackup)
    const stones = await db.stones.toArray()
    const shapton = stones.find(s => s.brand === 'Shapton Glass')!
    expect(shapton.gritJis).toBe(2000)
    expect(shapton.gritSource).toBe('jis')
    expect(shapton.gritMicrons).toBeDefined()
    const dmt = stones.find(s => s.brand === 'DMT Fine')!
    expect(dmt.gritFepa).toBe(600)
    expect(dmt.gritSource).toBe('fepa')
    const elbor = stones.find(s => s.brand === 'Эльбор')!
    expect(elbor.gritMk).toBe('7/5')
    expect(elbor.gritSource).toBe('mk')
    expect(elbor.gritMicrons).toBeDefined()
  })

  it('mergeBackup нормализует камни из старого бэкапа', async () => {
    const oldSchemaBackup = makeValidBackup({
      stones: [
        { id: 10, brand: 'King KW-65', grit: 1000, gritUnit: 'jis', type: 'ao' as const, isCustom: false } as never,
      ],
    })
    await mergeBackup(db, oldSchemaBackup)
    const stone = await db.stones.get(10)
    expect(stone).toBeDefined()
    expect(stone!.gritJis).toBe(1000)
    expect(stone!.gritSource).toBe('jis')
  })
})

// ─── getOPFSBackupMeta ────────────────────────────────────────────────────────

describe('getOPFSBackupMeta', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('возвращает null если файл не существует', async () => {
    mockOPFS()
    const meta = await getOPFSBackupMeta()
    expect(meta).toBeNull()
  })

  it('изолирует актуальную копию смешанной базы от записей старого Service Worker', async () => {
    const root = mockOPFS()
    const db = makeDB(12)
    try {
      await db.clients.add({ id: 1, name: 'Я', isSelf: true, createdAt: new Date() })
      const base = { clientId: 1, knifeBrand: 'Тест', receivedAt: new Date(), status: 'done' as const }
      const embedded = { ...base, id: 2, photosBefore: ['old-before'] }
      const moved: StoredSharpening = { ...base, id: 3, photoCounts: { photosAfter: 1 } }
      await db.sharpenings.bulkAdd([embedded, moved])
      await db.table(SHARPENING_PHOTOS_STORE).add({ sharpeningId: 3, group: 'photosAfter', position: 0, value: 'new-after' })

      const expected = [embedded, { ...base, id: 3, photosAfter: ['new-after'] }]
      const manual = await exportBackup(db)
      expect(manual.data.sharpenings).toEqual(expected)
      await performOPFSBackup(db)
      expect((await readOPFSBackup())?.data.sharpenings).toEqual(expected)

      const malformed = ['old-before', null] as unknown as string[]
      await db.sharpenings.update(2, { photosBefore: malformed })
      await expect(performOPFSBackup(db)).rejects.toThrow('Invalid sharpening photo array')
      await expect(readAutoBackupFromIDB(db.backendDB())).rejects.toThrow('Invalid sharpening photo array')
      expect((await db.sharpenings.get(2))?.photosBefore).toEqual(malformed)
      expect((await readOPFSBackup())?.data.sharpenings).toEqual(expected)

      // Старый worker считал только исходные таблицы и публиковал слоты в корне.
      const incomplete = makeValidBackup({ ...manual.data, sharpenings: [embedded, { ...base, id: 3 }] })
      for (let i = 0; i < 3; i++) {
        await commitOPFSBackup(root as unknown as FileSystemDirectoryHandle, new Blob([JSON.stringify(incomplete)]))
      }
      expect((await readOPFSBackup())?.data.sharpenings).toEqual(expected)

      const [protectedRoot] = root.directories.values()
      for (const name of protectedRoot.files.keys()) {
        if (name.endsWith('.commit')) await protectedRoot.removeEntry(name)
      }
      expect(await readOPFSBackup()).toBeNull()
      expect(await getOPFSBackupMeta()).toBeNull()

      root.directories.clear()
      expect(await readOPFSBackup(11)).not.toBeNull()
      expect(await readOPFSBackup()).toBeNull()
      expect(await getOPFSBackupMeta()).toBeNull()

      vi.spyOn(root, 'getDirectoryHandle').mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
      expect(await readOPFSBackup()).toBeNull()
      expect(await getOPFSBackupMeta()).toBeNull()
    } finally {
      await db.delete()
    }
  })

  it('возвращает { date, size } после записи бэкапа', async () => {
    mockOPFS()
    const db = makeDB(); await db.open()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)
    db.close(); await db.delete()

    const meta = await getOPFSBackupMeta(db.verno)
    expect(meta).not.toBeNull()
    expect(meta!.size).toBeGreaterThan(0)
    expect(meta!.date).toBeInstanceOf(Date)
  })

  it('возвращает null если файл пустой (size === 0)', async () => {
    const root = mockOPFS()
    // Создаём файл вручную с пустым содержимым
    const handle = new MockFileHandle()
    // Переопределяем getFile чтобы вернуть size=0
    handle.getFile = async () => ({ text: async () => '', size: 0, lastModified: Date.now() } as unknown as File)
    root.files.set('apptochite-auto.json', handle)

    const meta = await getOPFSBackupMeta(11)
    expect(meta).toBeNull()
  })
})

describe('restore and merge with separated photos', () => {
  it('restores legacy photos, remaps merge collisions and rolls back an invalid replacement', async () => {
    const db = makeDB(12)
    const date = new Date('2026-01-03T10:00:00Z')
    const client = { id: 1, guid: 'self-1', isSelf: true, name: 'Я', createdAt: date }
    const embedded = {
      id: 1, guid: 'sh-1', clientId: 1, knifeBrand: 'Тест', receivedAt: date,
      updatedAt: date, status: 'done' as const, photosBefore: ['a', 'b'], photosAfter: [],
    }
    try {
      await restoreBackup(db, makeValidBackup({ clients: [client], sharpenings: [embedded] }))
      expect((await exportBackup(db)).data.sharpenings).toEqual([embedded])
      expect((await db.sharpenings.get(1))?.photosBefore).toBeUndefined()

      const later = new Date('2026-01-04T10:00:00Z')
      const replacement = { ...embedded, updatedAt: later, photosBefore: ['new'] }
      const collision = { ...embedded, guid: 'sh-2', photosAfter: ['different'] }
      await mergeBackup(db, makeValidBackup({ clients: [client], sharpenings: [{ ...replacement, id: 3 }, collision] }))
      const updated = (await exportBackup(db)).data.sharpenings
      expect(updated).toEqual([replacement, { ...collision, id: 2 }])
      expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(4)

      const malformed = { ...embedded, photosBefore: [null] as unknown as string[] }
      await expect(restoreBackup(db, makeValidBackup({ clients: [client], sharpenings: [malformed] })))
        .rejects.toThrow('Invalid sharpening photo array')
      expect((await exportBackup(db)).data.sharpenings).toEqual(updated)

      const restoredBatch = await softDeleteSharpening(db, 2)
      expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(4)
      await restoreBatch(db, restoredBatch)
      expect((await exportBackup(db)).data.sharpenings[1].photosAfter).toEqual(['different'])
      await purgeBatch(db, await softDeleteSharpening(db, 2))
      expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(1)
      expect((await exportBackup(db)).data.sharpenings).toEqual([replacement])
    } finally {
      await db.delete()
    }
  })
})

// ─── readOPFSBackup ───────────────────────────────────────────────────────────

describe('readOPFSBackup', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('возвращает null если файл не существует', async () => {
    mockOPFS()
    expect(await readOPFSBackup()).toBeNull()
  })

  it('возвращает BackupFile после записи performOPFSBackup', async () => {
    mockOPFS()
    const db = makeDB(); await db.open()
    await db.clients.add({ name: 'Тест', isSelf: false, createdAt: new Date() })
    await performOPFSBackup(db)
    db.close(); await db.delete()

    const result = await readOPFSBackup(db.verno)
    expect(result).not.toBeNull()
    expect(isValidBackup(result)).toBe(true)
    expect(result!.data.clients[0].name).toBe('Тест')
  })

  it('возвращает null при невалидном JSON-содержимом', async () => {
    const root = mockOPFS()
    const handle = new MockFileHandle()
    handle.getFile = async () => ({ text: async () => 'not json at all', size: 14, lastModified: Date.now() } as unknown as File)
    root.files.set('apptochite-auto.json', handle)

    expect(await readOPFSBackup(11)).toBeNull()
  })

  it('возвращает null при файле с невалидной структурой', async () => {
    const root = mockOPFS()
    const handle = new MockFileHandle()
    const bad = JSON.stringify({ version: 2, data: {} })
    handle.getFile = async () => ({ text: async () => bad, size: bad.length, lastModified: Date.now() } as unknown as File)
    root.files.set('apptochite-auto.json', handle)

    expect(await readOPFSBackup(11)).toBeNull()
  })

  it('reports an ambiguous selected OPFS backup even with an older valid generation', async () => {
    const root = mockOPFS()
    const directory = await root.getDirectoryHandle('apptochite-auto-separated-photos', { create: true })
    const target = directory as unknown as FileSystemDirectoryHandle
    await commitOPFSBackup(target, new Blob([JSON.stringify(makeValidBackup())]))
    await commitOPFSBackup(target, new Blob([JSON.stringify(duplicateClientBackup)]))
    await expect(readOPFSBackup(undefined, true)).rejects.toMatchObject({ reason: 'duplicateId', table: 'clients' })
    await expect(readOPFSBackup()).resolves.toMatchObject({ data: { clients: [] } })
  })
})

it.each([readFolderBackup, readFolderPrevBackup])('%s reports ambiguous folder data', async read => {
  const db = makeDB()
  const file = { size: 10, text: async () => JSON.stringify(duplicateClientBackup) }
  const folder = { queryPermission: async () => 'granted', getFileHandle: async () => ({ getFile: async () => file }) }
  const settings = vi.spyOn(db.settings, 'get').mockResolvedValue({ key: 'autoBackupFolderHandle', value: folder })
  try {
    await expect(read(db, true)).rejects.toMatchObject({ reason: 'duplicateId', table: 'clients' })
  } finally {
    settings.mockRestore()
    await db.delete()
  }
})

// ─── performOPFSBackup ───────────────────────────────────────────────────────

describe('performOPFSBackup', () => {
  let db: AppTochiteDB

  beforeEach(async () => { db = makeDB(); await db.open() })
  afterEach(async () => { vi.unstubAllGlobals(); db.close(); await db.delete() })

  it('фоновый снимок читает связанные таблицы в одной транзакции и пропускает базу без живых клиентов', async () => {
    const now = new Date()
    const clientId = await db.clients.add({ name: 'Я', isSelf: true, createdAt: now })
    const id = await db.sharpenings.add({
      clientId, knifeBrand: 'До', receivedAt: now, status: 'done',
      photosBefore: ['data:image/jpeg;base64,AAAA'],
    })
    const original = await exportBackup(db)
    const reading = readAutoBackupFromIDB(db.backendDB())
    const updating = db.transaction('rw', db.clients, db.sharpenings, async () => {
      await db.clients.update(clientId, { deletedAt: now })
      await db.sharpenings.update(id, { knifeBrand: 'После' })
    })
    const file = (await reading)!
    await updating
    expect(parseBackup(await file.text()).data).toEqual(original.data)
    expect(await readAutoBackupFromIDB(db.backendDB())).toBeNull()
  })

  it.each(['write', 'close', 'size', 'commit'] as const)(
    'сохраняет подтверждённый снимок при сбое %s и публикует новый при повторе',
    async (failure) => {
      const root = mockOPFS()
      await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
      await performOPFSBackup(db)
      const before = await readOPFSBackup(db.verno)
      const timestamp = await db.settings.get('lastBackupAt')
      await db.clients.add({ name: 'Второй', isSelf: false, createdAt: new Date() })

      const name = 'apptochite-auto.json' + (failure === 'commit' ? '.commit' : '')
      const getHandle = root.getFileHandle.bind(root)
      const spy = vi.spyOn(root, 'getFileHandle').mockImplementation(async (filename, opts) => {
        const handle = await getHandle(filename, opts)
        if (filename === name && opts?.create) {
          const create = handle.createWritable.bind(handle)
          vi.spyOn(handle, 'createWritable').mockImplementationOnce(async () => {
            const writer = await create()
            if (failure === 'close') {
              writer.close = async () => { throw new Error('close failed') }
            } else if (failure === 'write') {
              writer.write = async () => { throw new DOMException('quota', 'QuotaExceededError') }
            } else {
              const write = writer.write.bind(writer)
              writer.write = async () => write('truncated')
            }
            return writer
          })
        }
        return handle
      })

      await expect(performOPFSBackup(db)).rejects.toThrow()
      spy.mockRestore()
      expect(await readOPFSBackup(db.verno)).toEqual(before)
      expect(await db.settings.get('lastBackupAt')).toEqual(timestamp)
      await performOPFSBackup(db)
      expect((await readOPFSBackup(db.verno))?.data.clients.map(c => c.name)).toEqual(['Я', 'Второй'])
    },
  )

  it('читает старый файл без указателя и сохраняет его как предыдущий снимок при обновлении', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    const legacy = await root.getFileHandle('apptochite-auto.json', { create: true })
    const writer = await legacy.createWritable()
    await writer.write(JSON.stringify(await exportBackup(db)))
    await writer.close()
    const before = await readOPFSBackup(db.verno)
    expect(before?.data.clients).toHaveLength(1)

    await db.clients.add({ name: 'Второй', isSelf: false, createdAt: new Date() })
    await performOPFSBackup(db)
    expect((await readOPFSBackup(db.verno))?.data.clients).toHaveLength(2)
    root.files.delete('apptochite-auto-alt.json')
    expect(await readOPFSBackup(db.verno)).toEqual(before)
  })

  it('сериализует одновременные запросы и повторно использует готовый снимок', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await Promise.all([performOPFSBackup(db), performOPFSBackup(db)])
    expect(root.files.get('apptochite-auto-alt.json')?.writables).toHaveLength(1)
    expect((await readOPFSBackup(db.verno))?.data.clients).toHaveLength(1)
  })

  it('собирает JSON v2 по частям без toArray заточек и восстанавливает его без потерь', async () => {
    const root = mockOPFS()
    const date = new Date('2026-03-01T10:00:00Z')
    await db.clients.put({ id: 8, guid: 'self', name: 'Я 🗡', isSelf: true, createdAt: date })
    await db.meta.put({ key: 'seedVersion', value: 42 })
    const photo = 'data:image/jpeg;base64,' + 'A'.repeat(540000)
    for (const id of [3, 1, 5]) {
      await db.sharpenings.put({
        id, guid: 's-' + id, clientId: 8, knifeBrand: 'Тест', status: 'done',
        receivedAt: date, updatedAt: date, photosBefore: [photo + id], photosAfter: [photo],
        ...(id === 3 ? { deletedAt: date, deletedBatchId: 'batch' } : {}),
      })
    }
    const original = await exportBackup(db)
    const readAll = vi.spyOn(db.sharpenings, 'toArray')
    await performOPFSBackup(db)
    await performOPFSBackup(db)
    expect(readAll).not.toHaveBeenCalled()
    expect(root.files.get('apptochite-auto-alt.json')!.writables).toHaveLength(1)
    const file = (await readOPFSBackup(db.verno))!
    expect(file.version).toBe(2)
    expect(file.data).toEqual(original.data)
    expect((await db.settings.get('autoBackupOpfsLastSig'))?.value).toMatch(/^content-v1:/)
    const target = makeDB()
    try {
      await restoreBackup(target, file)
      expect((await exportBackup(target)).data).toEqual(original.data)
    } finally { target.close(); await target.delete() }
  })

  it('обновляет OPFS при изменении фотографии без изменения updatedAt, а затем при правке только meta', async () => {
    mockOPFS()
    const now = new Date()
    const clientId = await db.clients.add({ name: 'Я', isSelf: true, createdAt: now })
    const id = await db.sharpenings.add({
      clientId, knifeBrand: 'Тест', receivedAt: now, updatedAt: now, status: 'done',
      photosBefore: ['data:image/jpeg;base64,AAAA'],
    })
    await performOPFSBackup(db)
    await db.sharpenings.update(id, { photosBefore: ['data:image/jpeg;base64,BBBB'] })
    await performOPFSBackup(db)
    expect((await readOPFSBackup(db.verno))?.data.sharpenings[0].photosBefore).toEqual(['data:image/jpeg;base64,BBBB'])
    await db.meta.put({ key: 'seedVersion', value: 42 })
    await performOPFSBackup(db)
    expect((await readOPFSBackup(db.verno))?.data.meta).toEqual([{ key: 'seedVersion', value: 42 }])
  })

  it('не заменяет исправный файл при сбое подготовки нового снимка', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)
    const file = root.files.get('apptochite-auto-alt.json')!
    const before = file.lastContent
    const timestamp = await db.settings.get('lastBackupAt')
    await db.clients.add({ name: 'Второй', isSelf: false, createdAt: new Date() })
    vi.spyOn(db.meta, 'each').mockRejectedValueOnce(new Error('read failed'))
    await expect(performOPFSBackup(db)).rejects.toThrow('read failed')
    expect(file.lastContent).toBe(before)
    expect(file.writables).toHaveLength(1)
    expect(await db.settings.get('lastBackupAt')).toEqual(timestamp)
  })

  it('записывает apptochite-auto-alt.json с валидным содержимым', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Тест', isSelf: false, createdAt: new Date() })
    await performOPFSBackup(db)
    const handle = root.files.get('apptochite-auto-alt.json')
    expect(handle).toBeDefined()
    const parsed = JSON.parse(handle!.lastContent)
    expect(isValidBackup(parsed)).toBe(true)
    expect(parsed.data.clients).toHaveLength(1)
    expect(parsed.data.clients[0].name).toBe('Тест')
  })

  it('обновляет lastBackupAt в settings', async () => {
    mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    const before = Date.now()
    await performOPFSBackup(db)
    const entry = await db.settings.get('lastBackupAt')
    expect(entry).toBeDefined()
    expect(new Date(entry!.value as string).getTime()).toBeGreaterThanOrEqual(before)
  })

  it('пересоздаёт файл, если он отсутствует при совпадающей сигнатуре', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)
    root.files.delete('apptochite-auto-alt.json')

    await performOPFSBackup(db)

    const handle = root.files.get('apptochite-auto-alt.json')
    expect(handle).toBeDefined()
    expect(isValidBackup(JSON.parse(handle!.lastContent))).toBe(true)
  })

  it('перезаписывает повреждённый файл при совпадающей сигнатуре', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)

    const handle = root.files.get('apptochite-auto-alt.json')!
    const writable = await handle.createWritable()
    await writable.write('{invalid json')
    await writable.close()

    await performOPFSBackup(db)

    expect(isValidBackup(JSON.parse(handle.lastContent))).toBe(true)
    expect(await readOPFSBackup(db.verno)).not.toBeNull()
  })

  it('не перезаписывает корректный файл, если данные не изменились', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)
    const handle = root.files.get('apptochite-auto-alt.json')!
    const writeCount = handle.writables.length
    const savedContent = handle.lastContent

    await performOPFSBackup(db)

    expect(handle.writables).toHaveLength(writeCount)
    expect(handle.lastContent).toBe(savedContent)
  })

  it('бэкап восстанавливается корректно', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Иванов', isSelf: false, createdAt: new Date() })
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)

    const handle = root.files.get('apptochite-auto-alt.json')!
    const backup = parseBackup(handle.lastContent)
    expect(isValidBackup(backup)).toBe(true)

    const db2 = makeDB()
    await db2.open()
    await restoreBackup(db2, backup)
    const names = (await db2.clients.toArray()).map(c => c.name).sort()
    db2.close(); await db2.delete()

    expect(names).toContain('Иванов')
    expect(names).toContain('Я')
  })
})

// ─── Daily backup rotation ───────────────────────────────────────────────────

describe('daily backup rotation', () => {
  let db: AppTochiteDB

  beforeEach(async () => { db = makeDB(); await db.open() })
  afterEach(async () => { vi.unstubAllGlobals(); vi.useRealTimers(); db.close(); await db.delete() })

  function ymd(d: Date) { return d.toISOString().slice(0, 10) }

  it.each([false, true])('tries the current backup after daily quota failure (current failure: %s)', async failCurrent => {
    const root = mockOPFS()
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = new Date('2026-05-29T10:00:00Z')
    const previous = new Date('2026-05-30T10:00:00Z')
    const today = new Date('2026-05-31T10:00:00Z')
    vi.setSystemTime(first)
    const clientId = await db.clients.add({ guid: 'self', name: 'Test', isSelf: true, createdAt: first })
    const id = await db.sharpenings.add({
      guid: 'active', clientId, knifeBrand: 'Original', status: 'done',
      receivedAt: first, updatedAt: first, photosBefore: ['data:image/jpeg;base64,AAAA'],
    })
    await db.sharpenings.add({
      guid: 'deleted', clientId, knifeBrand: 'Trash', status: 'done',
      receivedAt: first, updatedAt: first, deletedAt: first, deletedBatchId: 'batch',
    })
    await db.meta.put({ key: 'seedVersion', value: 42 })
    await performOPFSBackup(db)

    vi.setSystemTime(previous)
    await db.sharpenings.update(id, { knifeBrand: 'Previous', updatedAt: previous })
    await performOPFSBackup(db)
    const oldDaily = await readDailyBackup(db)
    const oldCurrent = await readOPFSBackup(db.verno)
    const oldTimestamp = await db.settings.get('lastBackupAt')
    const oldPointer = root.files.get('apptochite-auto.json.commit')!.lastContent

    vi.setSystemTime(today)
    await db.sharpenings.update(id, {
      knifeBrand: 'Fresh', updatedAt: today,
      photosBefore: ['data:image/jpeg;base64,BBBB', 'data:image/jpeg;base64,CCCC'],
      photosAfter: ['data:image/jpeg;base64,DDDD', 'data:image/jpeg;base64,EEEE'],
    })
    const freshData = (await exportBackup(db)).data
    const attempts: string[] = []
    const getHandle = root.getFileHandle.bind(root)
    const spy = vi.spyOn(root, 'getFileHandle').mockImplementation(async (name, opts) => {
      const handle = await getHandle(name, opts)
      if (opts?.create) {
        attempts.push(name)
        if (name.startsWith('apptochite-daily-') || (failCurrent && name.endsWith('.commit'))) {
          const create = handle.createWritable.bind(handle)
          vi.spyOn(handle, 'createWritable').mockImplementationOnce(async () => {
            const writer = await create()
            writer.write = async () => { throw new DOMException('test quota', 'QuotaExceededError') }
            return writer
          })
        }
      }
      return handle
    })

    const attempt = performOPFSBackup(db)
    if (failCurrent) await expect(attempt).rejects.toMatchObject({ name: 'QuotaExceededError' })
    else await attempt
    expect(attempts).toEqual([
      'apptochite-daily-2026-05-30.json', 'apptochite-auto-alt.json', 'apptochite-auto-alt.json.commit',
    ])
    expect(oldDaily).not.toBeNull()
    expect(await readDailyBackup(db)).toEqual(oldDaily)
    expect((await db.settings.get('dailyBackupFilename'))?.value).toBe('apptochite-daily-2026-05-29.json')
    expect(await getOPFSBackupErrors(db)).toEqual({
      daily: 'QuotaExceededError: test quota',
      current: failCurrent ? 'QuotaExceededError: test quota' : null,
    })
    if (failCurrent) {
      expect(await readOPFSBackup(db.verno)).toEqual(oldCurrent)
      expect(root.files.get('apptochite-auto.json.commit')?.lastContent).toBe(oldPointer)
      expect(await db.settings.get('lastBackupAt')).toEqual(oldTimestamp)
      expect((await db.settings.get('lastAutoBackupDate'))?.value).toBe(ymd(previous))
    } else {
      expect((await readOPFSBackup(db.verno))?.data).toEqual(freshData)
      expect((await db.settings.get('lastBackupAt'))?.value).toBe(today.toISOString())
      expect((await db.settings.get('lastAutoBackupDate'))?.value).toBe(ymd(today))
    }

    spy.mockRestore()
    db.close()
    await db.open()
    await Promise.all([performOPFSBackup(db), performOPFSBackup(db)])
    expect(await readDailyBackup(db)).toEqual(oldCurrent)
    expect((await getDailyBackupMeta(db))?.snapshotDate).toBe(ymd(previous))
    expect(await getOPFSBackupErrors(db)).toEqual({ daily: null, current: null })
    expect(root.files.has('apptochite-daily-2026-05-29.json')).toBe(false)

    const fresh = (await readOPFSBackup(db.verno))!
    const restored = makeDB()
    try {
      await restoreBackup(restored, fresh)
      expect((await exportBackup(restored)).data).toEqual(freshData)
    } finally { restored.close(); await restored.delete() }
  })

  it('первый прогон не создаёт daily (нет ещё auto)', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)
    const dailyFiles = [...root.files.keys()].filter(n => n.startsWith('apptochite-daily-'))
    expect(dailyFiles).toHaveLength(0)
    expect(await getDailyBackupMeta(db)).toBeNull()
  })

  it('второй прогон в тот же день не создаёт daily', async () => {
    const root = mockOPFS()
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)
    await performOPFSBackup(db)
    const dailyFiles = [...root.files.keys()].filter(n => n.startsWith('apptochite-daily-'))
    expect(dailyFiles).toHaveLength(0)
  })

  it('повышает auto в daily при первом прогоне нового дня (имя — вчерашняя дата)', async () => {
    const root = mockOPFS()
    const day1 = new Date('2026-05-30T10:00:00Z')
    const day2 = new Date('2026-05-31T10:00:00Z')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(day1)

    // День 1: запустили auto.
    await db.clients.add({ name: 'День1', isSelf: false, createdAt: new Date() })
    await performOPFSBackup(db)
    const day1AutoContent = root.files.get('apptochite-auto-alt.json')!.lastContent

    // День 2: добавили клиента, запустили auto. Должен появиться daily с датой «День 1».
    vi.setSystemTime(day2)
    await db.clients.add({ name: 'День2', isSelf: false, createdAt: new Date() })
    await performOPFSBackup(db)

    const expectedDaily = `apptochite-daily-${ymd(day1)}.json`
    expect(root.files.has(expectedDaily)).toBe(true)
    expect(root.files.get(expectedDaily)!.lastContent).toBe(day1AutoContent)

    const meta = await getDailyBackupMeta(db)
    expect(meta?.snapshotDate).toBe(ymd(day1))

    // А auto содержит уже свежее состояние с обоими клиентами.
    const freshAuto = JSON.parse(root.files.get('apptochite-auto.json')!.lastContent) as BackupFile
    expect(freshAuto.data.clients).toHaveLength(2)

    // Восстановление из daily возвращает только клиента «День1».
    const restored = await readDailyBackup(db)
    expect(restored?.data.clients.map(c => c.name)).toEqual(['День1'])
  })

  it('заменяет daily только снимком за более свежий день', async () => {
    const root = mockOPFS()
    const day1 = new Date('2026-05-30T10:00:00Z')
    const day2 = new Date('2026-05-31T10:00:00Z')
    const day3 = new Date('2026-06-01T10:00:00Z')
    const day4 = new Date('2026-06-02T10:00:00Z')
    vi.useFakeTimers({ toFake: ['Date'] })

    vi.setSystemTime(day1)
    await db.clients.add({ name: 'Я', isSelf: true, createdAt: new Date() })
    await performOPFSBackup(db)

    vi.setSystemTime(day2)
    await performOPFSBackup(db)
    const day2Daily = [...root.files.keys()].filter(n => n.startsWith('apptochite-daily-'))
    expect(day2Daily).toEqual([`apptochite-daily-${ymd(day1)}.json`])
    expect((await db.settings.get('lastBackupAt'))?.value).toBe(day1.toISOString())

    vi.setSystemTime(day3)
    await performOPFSBackup(db)
    expect([...root.files.keys()].filter(n => n.startsWith('apptochite-daily-'))).toEqual(day2Daily)

    await db.clients.add({ name: 'Другой клиент', isSelf: false, createdAt: day3 })
    await performOPFSBackup(db)

    vi.setSystemTime(day4)
    await performOPFSBackup(db)
    const day4Daily = [...root.files.keys()].filter(n => n.startsWith('apptochite-daily-'))
    expect(day4Daily).toEqual([`apptochite-daily-${ymd(day3)}.json`])
  })
})
