import { countLive, clientNames } from '../db/sharpeningReads'
import type { AppTochiteDB, Client, Sharpening, Stone, Steel, Knife, Meta } from '../db/instance'
import type { Table } from 'dexie'
import { GRIT_TABLE } from '../data/gritTable'
import { ru } from '../i18n/dict'
import { queryDirectoryPermission, requestDirectoryPermission, pickDirectory } from './fileSystemAccess'
import { normSteel } from './steelMatch'
import { uuid } from './uuid'
import { track } from '../services/analytics'
import { commitOPFSBackup, openOPFSBackupDirectory, getCommittedOPFSFile, getOPFSBackupDirectory, OPFSVerificationError, readCommittedOPFSFiles, withOPFSBackupLock, writeOPFSFile, type OPFSSlotFailure } from './opfsBackupFile'
import { AUTO_BACKUP_STORES, createAutoBackupSnapshot } from './autoBackupSnapshot'
import { CURRENT_SCHEMA_VERSION } from '../db/db'
import { assembleSharpeningPhotos, getSharpeningPhotoTable, photosForSharpening, SHARPENING_PHOTOS_SCHEMA_VERSION, writeSharpening, type SharpeningPhoto, type StoredSharpening } from '../db/sharpeningPhotos'
import { BackupValidationError, getUnlinkedSharpenings, parseBackup, validateBackup } from './backupImport'

function normalizeStoneFromBackup(raw: Stone): Stone {
  if (raw.gritSource != null) return raw
  const r = raw as unknown as Record<string, unknown>
  const grit = r['grit'] as number | undefined
  const gritUnit = r['gritUnit'] as string | undefined
  if (gritUnit === 'fepa' && grit != null) {
    const row = GRIT_TABLE.find(r => r.fepa === grit)
    return { ...raw, gritFepa: grit, gritJis: row?.jis, gritMicrons: row?.microns, gritMk: row?.gost, gritSource: 'fepa' }
  }
  if (gritUnit === 'jis' && grit != null) {
    const row = GRIT_TABLE.find(r => r.jis === grit)
    return { ...raw, gritJis: grit, gritFepa: row?.fepa, gritMicrons: row?.microns, gritMk: row?.gost, gritSource: 'jis' }
  }
  if (gritUnit === 'mk') {
    if (raw.gritMk) {
      const row = GRIT_TABLE.find(r => r.gost === raw.gritMk)
      return { ...raw, gritFepa: row?.fepa, gritJis: row?.jis, gritMicrons: row?.microns, gritSource: 'mk' }
    }
    return raw
  }
  if (grit != null) {
    const jisRow = GRIT_TABLE.find(r => r.jis === grit)
    if (jisRow) return { ...raw, gritJis: grit, gritFepa: jisRow.fepa, gritMicrons: jisRow.microns, gritMk: jisRow.gost, gritSource: 'jis' }
    const fepaRow = GRIT_TABLE.find(r => r.fepa === grit)
    if (fepaRow) return { ...raw, gritFepa: grit, gritJis: fepaRow.jis, gritMicrons: fepaRow.microns, gritMk: fepaRow.gost, gritSource: 'fepa' }
  }
  return raw
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export async function getLastBackupAt(database: AppTochiteDB): Promise<Date | null> {
  const entry = await database.settings.get('lastBackupAt')
  if (!entry) return null
  return new Date(entry.value as string)
}

export async function updateLastBackupAt(database: AppTochiteDB): Promise<void> {
  await database.settings.put({ key: 'lastBackupAt', value: new Date().toISOString() })
}

// День в формате YYYY-MM-DD по локальному времени устройства.
// Используется дневными гейтами авто-бэкапа (облако и папка).
export function localDayStr(): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}


async function forEachBackupSharpening(
  database: AppTochiteDB,
  photoTable: Table<SharpeningPhoto> | undefined,
  consumeRow: (row: Sharpening, photoCount: number) => void,
) {
  if (!photoTable) {
    await database.sharpenings.each(row => consumeRow(row, 0))
    return
  }
  // Тот же порядок, что у each(). Ограничиваем чтение старых строк со встроенными фото.
  let afterId = -Infinity
  for (;;) {
    const batch = await database.sharpenings.where(':id').above(afterId).limit(8).toArray()
    if (!batch.length) return
    for (const row of batch as StoredSharpening[]) {
      if (row.id === undefined) throw new Error('Sharpening has no local ID')
      const photos = await photosForSharpening(photoTable, row.id).toArray()
      consumeRow(assembleSharpeningPhotos(row, photos), photos.length)
      afterId = row.id
    }
  }
}

// Внутри транзакции ждём только Dexie и сериализуем по одной записи.
async function scanAutoBackup(db: AppTochiteDB, encode: boolean) {
  const photoTable = getSharpeningPhotoTable(db)
  const tables = AUTO_BACKUP_STORES.map(name => db[name])
  return db.transaction('r', photoTable ? [...tables, photoTable] : tables, async () => {
    const snapshot = createAutoBackupSnapshot(encode, true)
    for (const name of AUTO_BACKUP_STORES) {
      snapshot.start(name)
      if (name === 'sharpenings') await forEachBackupSharpening(db, photoTable, snapshot.sharpening)
      else await db[name].each(snapshot.row)
      if (snapshot.end() && name === 'clients') return null
    }
    return snapshot.finish()
  })
}

const externalScans = {
  check: new WeakMap<AppTochiteDB, ReturnType<typeof scanAutoBackup>>(),
  encode: new WeakMap<AppTochiteDB, ReturnType<typeof scanAutoBackup>>(),
}

function scanExternalBackup(database: AppTochiteDB, encode: boolean) {
  const scans = encode ? externalScans.encode : externalScans.check
  const running = scans.get(database)
  if (running) return running
  const scan = scanAutoBackup(database, encode).finally(() => scans.delete(database))
  scans.set(database, scan)
  return scan
}

export async function getExternalBackupSnapshot(database: AppTochiteDB, signatureKey?: string) {
  if (signatureKey) {
    const saved = (await database.settings.get(signatureKey))?.value
    // A legacy signature cannot confirm that the contents match.
    if (typeof saved === 'string' && saved.startsWith('content-v1:')) {
      const current = await scanExternalBackup(database, false)
      if (!current) return null
      if (current.signature === saved) return undefined
    }
  }
  const snapshot = await scanExternalBackup(database, true)
  return snapshot?.file ? { file: snapshot.file, signature: snapshot.signature } : null
}

type ExternalBackupSnapshot = NonNullable<Awaited<ReturnType<typeof getExternalBackupSnapshot>>>
const pendingExternalWrites = new Map<string, Promise<unknown>>()

export function withExternalBackupLock<T>(database: AppTochiteDB, channel: string, task: () => Promise<T>): Promise<T> {
  const name = `apptochite-backup:${database.name}:${channel}`
  if (navigator.locks) return navigator.locks.request(name, task)
  const write = (pendingExternalWrites.get(name) ?? Promise.resolve()).catch(() => {}).then(task)
  pendingExternalWrites.set(name, write)
  return write.finally(() => {
    if (pendingExternalWrites.get(name) === write) pendingExternalWrites.delete(name)
  })
}

const OPFS_LAST_SIG_KEY = 'autoBackupOpfsLastSig' // сигнатура данных последней записи в OPFS
const OPFS_LAST_SIZE_KEY = 'autoBackupOpfsLastSize'
const OPFS_LAST_MODIFIED_KEY = 'autoBackupOpfsLastModified'
const DAILY_PREFIX = 'apptochite-daily-'
const DAILY_FILENAME_KEY = 'dailyBackupFilename'
const LAST_AUTO_DATE_KEY = 'lastAutoBackupDate'
const OPFS_DAILY_ERROR_KEY = 'autoBackupOpfsDailyError'
const OPFS_CURRENT_ERROR_KEY = 'autoBackupOpfsCurrentError'

function ymd(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function dailyFilename(snapshotDate: string): string {
  return `${DAILY_PREFIX}${snapshotDate}.json`
}

function parseDailyDate(filename: string): string | null {
  if (!filename.startsWith(DAILY_PREFIX) || !filename.endsWith('.json')) return null
  const date = filename.slice(DAILY_PREFIX.length, -'.json'.length)
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null
}

async function getDailyFilename(database: AppTochiteDB): Promise<string | null> {
  const entry = await database.settings.get(DAILY_FILENAME_KEY)
  return entry ? (entry.value as string) : null
}

async function setDailyFilename(database: AppTochiteDB, name: string): Promise<void> {
  await database.settings.put({ key: DAILY_FILENAME_KEY, value: name })
}

async function rotateDailyIfNeeded(
  root: FileSystemDirectoryHandle,
  database: AppTochiteDB,
  autoDirectory: FileSystemDirectoryHandle,
): Promise<boolean> {
  const today = ymd(new Date())
  const currentName = await getDailyFilename(database)
  const currentDay = currentName ? parseDailyDate(currentName) : null
  for await (const autoContent of readCommittedOPFSFiles(autoDirectory)) {
    // После частичного успеха снимок нужного дня может остаться в предыдущем слоте.
    const snapshotDay = ymd(new Date(autoContent.lastModified))
    if (snapshotDay >= today || (currentDay && snapshotDay <= currentDay)) continue
    const newName = dailyFilename(snapshotDay)
    await writeOPFSFile(root, newName, autoContent)
    await setDailyFilename(database, newName)
    if (currentName && currentDay) {
      try { await root.removeEntry(currentName) } catch { /* Новая копия уже подтверждена. */ }
    }
    return true
  }
  return false
}

async function getAutoBackupFileStamp(
  root: FileSystemDirectoryHandle,
): Promise<{ size: number; lastModified: number } | null> {
  const file = await getCommittedOPFSFile(root)
  return file && { size: file.size, lastModified: file.lastModified }
}

// ─── Folder backup (File System Access API) ──────────────────────────────────
// Хранит FileSystemDirectoryHandle прямо в IndexedDB (structured clone).
// Файл apptochite-auto.json пишется в реальную папку пользователя —
// Chrome не трогает её при очистке своего хранилища.

const FOLDER_HANDLE_KEY = 'autoBackupFolderHandle'
const FOLDER_LAST_AT_KEY = 'autoBackupFolderLastAt'
const FOLDER_LAST_SIG_KEY = 'autoBackupFolderLastSig'        // сигнатура данных последней записи
const FOLDER_FILENAME = 'apptochite-auto.json'
const FOLDER_FILENAME_PREV = 'apptochite-auto-prev.json'
const FOLDER_NAME_LS_KEY = 'bk_folderName'

export function getFolderNameHint(): string | null {
  try { return localStorage.getItem(FOLDER_NAME_LS_KEY) } catch { return null }
}

const SENTINEL_KEY = 'bk_sentinel'

export async function writeSentinel(database: AppTochiteDB): Promise<void> {
  try {
    const count = await countLive(database, 'sharpenings')
    localStorage.setItem(SENTINEL_KEY, JSON.stringify({ sharpenings: count, updatedAt: new Date().toISOString() }))
  } catch { /* localStorage not available */ }
}

export function readSentinel(): { sharpenings: number; updatedAt: string } | null {
  try {
    const raw = localStorage.getItem(SENTINEL_KEY)
    return raw ? JSON.parse(raw) : null
  } catch { return null }
}

export interface FolderBackupMeta {
  folderName: string
  lastAt: Date | null
  size?: number   // размер текущего файла в папке (если доступ granted)
}

export async function getFolderBackupMeta(database: AppTochiteDB): Promise<FolderBackupMeta | null> {
  const entry = await database.settings.get(FOLDER_HANDLE_KEY)
  if (!entry) return null
  const handle = entry.value as FileSystemDirectoryHandle
  const lastEntry = await database.settings.get(FOLDER_LAST_AT_KEY)
  // Размер текущего файла — только если доступ к папке уже выдан (без запроса).
  let size: number | undefined
  try {
    if (await queryDirectoryPermission(handle, 'read') === 'granted') {
      const fh = await handle.getFileHandle(FOLDER_FILENAME)
      const file = await fh.getFile()
      if (file.size > 0) size = file.size
    }
  } catch { /* нет файла/доступа — размер неизвестен */ }
  return {
    folderName: handle.name,
    lastAt: lastEntry ? new Date(lastEntry.value as string) : null,
    size,
  }
}

async function writeFolderBlob(handle: FileSystemDirectoryHandle, name: string, file: Blob): Promise<void> {
  const target = await handle.getFileHandle(name, { create: true })
  const writable = await target.createWritable()
  try {
    await writable.write(file)
    await writable.close()
  } catch (error) {
    try { await writable.abort() } catch { /* поток уже закрыт или прерван */ }
    throw error
  }
}

async function writeFolderFile(
  handle: FileSystemDirectoryHandle, database: AppTochiteDB, snapshot: ExternalBackupSnapshot,
): Promise<void> {
  let current: FileSystemFileHandle | undefined
  try {
    current = await handle.getFileHandle(FOLDER_FILENAME)
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
  }
  if (current) {
    const file = await current.getFile()
    if (file.size > 0) await writeFolderBlob(handle, FOLDER_FILENAME_PREV, file)
  }

  await writeFolderBlob(handle, FOLDER_FILENAME, snapshot.file)
  const savedAt = new Date().toISOString()
  await database.transaction('rw', database.settings, () => database.settings.bulkPut([
    { key: FOLDER_LAST_AT_KEY, value: savedAt },
    { key: FOLDER_LAST_SIG_KEY, value: snapshot.signature },
    { key: 'lastBackupAt', value: savedAt },
  ]))
  writeSentinel(database).catch(() => {})
}

export async function performFolderBackup(database: AppTochiteDB): Promise<void> {
  await withExternalBackupLock(database, 'folder', async () => {
    const entry = await database.settings.get(FOLDER_HANDLE_KEY)
    if (!entry) return
    const handle = entry.value as FileSystemDirectoryHandle
    if (await queryDirectoryPermission(handle) !== 'granted') return

    const snapshot = await getExternalBackupSnapshot(database, FOLDER_LAST_SIG_KEY)
    if (snapshot) await writeFolderFile(handle, database, snapshot)
  })
}

// Вызывается по кнопке (есть жест) — может показать диалог разрешения.
// Гейт/сигнатуру не проверяет: пользователь явно просит записать сейчас.
// Возвращает 'ok' | 'no-folder' | 'no-permission' | 'error'
export async function saveFolderBackupNow(database: AppTochiteDB): Promise<'ok' | 'no-folder' | 'no-permission' | 'error'> {
  const entry = await database.settings.get(FOLDER_HANDLE_KEY)
  if (!entry) return 'no-folder'
  const handle = entry.value as FileSystemDirectoryHandle
  let perm = await queryDirectoryPermission(handle)
  if (perm !== 'granted') perm = await requestDirectoryPermission(handle)
  if (perm !== 'granted') return 'no-permission'
  try {
    return await withExternalBackupLock(database, 'folder', async () => {
      const snapshot = await getExternalBackupSnapshot(database)
      if (!snapshot) return 'error'
      await writeFolderFile(handle, database, snapshot)
      return 'ok'
    })
  } catch {
    return 'error'
  }
}

// Пользователь выбирает папку: сохраняем handle, имя в LS и сразу пишем первый бэкап.
// Тихо регистрируем Periodic Background Sync — пользователю не нужно делать ничего лишнего.
export async function pickAndConnectFolder(database: AppTochiteDB): Promise<FolderBackupMeta> {
  const handle = await pickDirectory()
  // Только подключаем папку — не пишем (handle получен с доступом read).
  // Первую запись делает «Сохранить сейчас»: там requestPermission(readwrite)
  // в свежем жесте надёжно выдаёт доступ на запись.
  await withExternalBackupLock(database, 'folder', () => database.transaction('rw', database.settings, async () => {
    await database.settings.put({ key: FOLDER_HANDLE_KEY, value: handle })
    await database.settings.bulkDelete([FOLDER_LAST_AT_KEY, FOLDER_LAST_SIG_KEY])
  }))
  try { localStorage.setItem(FOLDER_NAME_LS_KEY, handle.name) } catch { /* silent */ }
  enablePeriodicSync().catch(() => {})
  return { folderName: handle.name, lastAt: null }
}

export async function disconnectFolder(database: AppTochiteDB): Promise<void> {
  await withExternalBackupLock(database, 'folder', () => database.settings.bulkDelete([
    FOLDER_HANDLE_KEY,
    FOLDER_LAST_AT_KEY,
    FOLDER_LAST_SIG_KEY,        // иначе при переподключении сигнатура была бы устаревшей
  ]))
  try { localStorage.removeItem(FOLDER_NAME_LS_KEY) } catch { /* silent */ }
}

export interface FolderPrevMeta { date: Date; size: number }

// Для чтения нужен ровно read-доступ (не readwrite). Разрешение File System Access
// после завершения жеста (и почти всегда на мобильном/после перезагрузки) сваливается
// в 'prompt'. Поэтому при interactive=true (вызов под тапом «Восстановить») повышаем
// его через requestPermission — иначе чтение молча вернёт null, хотя файл на месте.
// При interactive=false (фоновая загрузка метаданных) только запрашиваем статус.
async function getFolderHandleForRead(
  database: AppTochiteDB,
  interactive: boolean,
): Promise<FileSystemDirectoryHandle | null> {
  const entry = await database.settings.get(FOLDER_HANDLE_KEY)
  if (!entry) return null
  const handle = entry.value as FileSystemDirectoryHandle
  let perm = await queryDirectoryPermission(handle, 'read')
  if (perm !== 'granted' && interactive) perm = await requestDirectoryPermission(handle, 'read')
  return perm === 'granted' ? handle : null
}

export async function getFolderPrevMeta(database: AppTochiteDB): Promise<FolderPrevMeta | null> {
  try {
    const handle = await getFolderHandleForRead(database, false)
    if (!handle) return null
    const fh = await handle.getFileHandle(FOLDER_FILENAME_PREV)
    const file = await fh.getFile()
    if (file.size === 0) return null
    return { date: new Date(file.lastModified), size: file.size }
  } catch { return null }
}

export async function readFolderPrevBackup(database: AppTochiteDB, reportInvalid = false): Promise<BackupFile | null> {
  try {
    const handle = await getFolderHandleForRead(database, true)
    if (!handle) return null
    const fh = await handle.getFileHandle(FOLDER_FILENAME_PREV)
    const file = await fh.getFile()
    if (file.size === 0) return null
    return parseBackup(await file.text(), true)
  } catch (error) {
    if (reportInvalid && error instanceof BackupValidationError) throw error
    return null
  }
}

// Чтение текущего файла из подключённой папки — для прямого «Восстановить из папки».
// Вызывается под тапом пользователя → можно повысить разрешение (interactive=true).
export async function readFolderBackup(database: AppTochiteDB, reportInvalid = false): Promise<BackupFile | null> {
  try {
    const handle = await getFolderHandleForRead(database, true)
    if (!handle) return null
    const fh = await handle.getFileHandle(FOLDER_FILENAME)
    const file = await fh.getFile()
    if (file.size === 0) return null
    return parseBackup(await file.text(), true)
  } catch (error) {
    if (reportInvalid && error instanceof BackupValidationError) throw error
    return null
  }
}

export async function checkOPFSIntegrity(): Promise<boolean> {
  const backup = await readOPFSBackup()
  return backup !== null
}

// ─── Pre-restore snapshot ────────────────────────────────────────────────────
const PRE_RESTORE_FILENAME = 'apptochite-before-restore.json'
const PRE_RESTORE_DIRECTORY = 'apptochite-recovery-points'

export interface PreRestoreSnapshotMeta { date: Date; size: number }

type PreRestoreSnapshot =
  | { status: 'created'; meta: PreRestoreSnapshotMeta; checkCurrent: () => Promise<void> }
  | { status: 'empty'; checkCurrent: () => Promise<void> }
  | { status: 'error'; reason: 'unavailable' | 'space' | 'verification' | 'write' }

export class StaleRecoveryPointError extends Error {}

function backupTables(database: AppTochiteDB, photoTable = getSharpeningPhotoTable(database)) {
  const tables = AUTO_BACKUP_STORES.map(name => database[name])
  return photoTable ? [...tables, photoTable] : tables
}

export async function createPreRestoreSnapshot(database: AppTochiteDB): Promise<PreRestoreSnapshot> {
  let reason: Extract<PreRestoreSnapshot, { status: 'error' }>['reason'] = 'verification'
  try {
    return await withOPFSBackupLock(async () => {
      const photoTable = getSharpeningPhotoTable(database)
      const backup = await database.transaction('r', backupTables(database, photoTable), () =>
        readBackupData(database, photoTable, true))
      // Проверка вызывается внутри той же транзакции, которая меняет эти таблицы.
      async function checkCurrent() {
        for (const name of AUTO_BACKUP_STORES) {
          const expected = backup.data[name] ?? []
          let index = 0
          let photoCount = 0
          let matches = true
          const compare = (row: unknown, count = 0) => {
            try {
              matches &&= index < expected.length && JSON.stringify(row) === JSON.stringify(expected[index])
            } catch {
              matches = false
            }
            index++
            photoCount += count
          }
          if (name === 'sharpenings') {
            try {
              await forEachBackupSharpening(database, photoTable, compare)
            } catch (error) {
              throw new StaleRecoveryPointError('Could not verify current sharpenings', { cause: error })
            }
            if (photoTable && await photoTable.count() !== photoCount) throw new StaleRecoveryPointError()
          } else {
            await database[name].each(row => compare(row))
          }
          if (!matches || index !== expected.length) throw new StaleRecoveryPointError()
        }
      }

      if (AUTO_BACKUP_STORES.every(name => !backup.data[name]?.length)) return { status: 'empty', checkCurrent }
      validateBackup(backup)
      const encoder = createAutoBackupSnapshot(true, false)
      for (const name of AUTO_BACKUP_STORES) {
        encoder.start(name)
        backup.data[name]?.forEach(encoder.row)
        encoder.end()
      }
      const file = encoder.finish().file!
      reason = 'unavailable'
      const root = await navigator.storage.getDirectory()
      const directory = await root.getDirectoryHandle(PRE_RESTORE_DIRECTORY, { create: true })
      reason = 'write'
      const stamp = await commitOPFSBackup(directory, file, { allowLegacy: false, verifyContents: true })
      return { status: 'created', meta: { date: new Date(stamp.lastModified), size: stamp.size }, checkCurrent }
    })
  } catch (error) {
    if (error instanceof OPFSVerificationError) reason = 'verification'
    if ((error instanceof Error || error instanceof DOMException) && error.name === 'QuotaExceededError') reason = 'space'
    return { status: 'error', reason }
  }
}

type PreRestoreReadFailure = OPFSSlotFailure | 'missing' | 'storage'

async function* preRestoreFiles(onSkipped: (reason: OPFSSlotFailure) => void) {
  const root = await navigator.storage.getDirectory()
  let directory: FileSystemDirectoryHandle | undefined
  try {
    directory = await root.getDirectoryHandle(PRE_RESTORE_DIRECTORY)
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
  }
  if (directory) yield* readCommittedOPFSFiles(directory, false, onSkipped)
  try {
    const legacy = await (await root.getFileHandle(PRE_RESTORE_FILENAME)).getFile()
    if (legacy.size) yield legacy
    else onSkipped('invalid')
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') onSkipped('unreadable')
  }
}

type PreRestoreReadResult<T> =
  | ({ status: 'opened'; meta: PreRestoreSnapshotMeta; fallback: OPFSSlotFailure | null } & T)
  | { status: 'error'; reason: PreRestoreReadFailure }

async function scanPreRestoreFiles<T>(open: (file: File) => T | Promise<T>): Promise<PreRestoreReadResult<T>> {
  let fallback: OPFSSlotFailure | null = null
  const onSkipped = (reason: OPFSSlotFailure) => { fallback ??= reason }
  try {
    for await (const file of preRestoreFiles(onSkipped)) {
      try {
        return { status: 'opened', meta: { date: new Date(file.lastModified), size: file.size }, fallback, ...await open(file) }
      } catch (error) {
        onSkipped(error instanceof BackupValidationError ? 'invalid' : 'unreadable')
      }
    }
  } catch {
    return { status: 'error', reason: 'storage' }
  }
  return { status: 'error', reason: fallback ?? 'missing' }
}

export function readPreRestoreSnapshot() {
  return scanPreRestoreFiles(async file => ({ backup: parseBackup(await file.text()) }))
}

export function getPreRestoreSnapshotMeta() {
  return scanPreRestoreFiles(() => ({}))
}

// ─── Heal folder backup ───────────────────────────────────────────────────────
// При старте приложения: если handle есть и разрешение granted, но файл
// отсутствует или пуст — пересоздаём без участия пользователя.

export async function healFolderBackupIfNeeded(database: AppTochiteDB): Promise<void> {
  try {
    await withExternalBackupLock(database, 'folder', async () => {
      const entry = await database.settings.get(FOLDER_HANDLE_KEY)
      if (!entry) return
      const handle = entry.value as FileSystemDirectoryHandle
      if (await queryDirectoryPermission(handle) !== 'granted') return
      try {
        const fh = await handle.getFileHandle(FOLDER_FILENAME)
        if ((await fh.getFile()).size > 0) return
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
      }
      const snapshot = await getExternalBackupSnapshot(database)
      if (snapshot) await writeFolderFile(handle, database, snapshot)
    })
  } catch { /* Хранилище недоступно, повторим при следующей проверке. */ }
}

// ─── Periodic Background Sync ─────────────────────────────────────────────────
// Регистрирует периодический фоновый бэкап через Periodic Background Sync API.
// Требует разрешения periodic-background-sync (Chrome Android).
// Тег 'backup-sync' обрабатывается в src/sw.ts.

const PERIODIC_SYNC_TAG = 'backup-sync'
const PERIODIC_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000 // 1 раз в сутки

type SWWithPeriodicSync = ServiceWorkerRegistration & {
  periodicSync: {
    register(tag: string, opts: { minInterval: number }): Promise<void>
    unregister(tag: string): Promise<void>
    getTags(): Promise<string[]>
  }
}

export async function getPeriodicSyncStatus(): Promise<'on' | 'off' | 'unsupported'> {
  try {
    if (!('serviceWorker' in navigator)) return 'unsupported'
    const sw = await navigator.serviceWorker.ready as SWWithPeriodicSync
    if (!('periodicSync' in sw)) return 'unsupported'
    const tags = await sw.periodicSync.getTags()
    return tags.includes(PERIODIC_SYNC_TAG) ? 'on' : 'off'
  } catch { return 'unsupported' }
}

export async function enablePeriodicSync(): Promise<'ok' | 'denied' | 'unsupported'> {
  try {
    if (!('serviceWorker' in navigator)) return 'unsupported'
    const sw = await navigator.serviceWorker.ready as SWWithPeriodicSync
    if (!('periodicSync' in sw)) return 'unsupported'
    const status = await navigator.permissions.query({ name: 'periodic-background-sync' as PermissionName })
    if (status.state === 'denied') return 'denied'
    await sw.periodicSync.register(PERIODIC_SYNC_TAG, { minInterval: PERIODIC_SYNC_INTERVAL_MS })
    return 'ok'
  } catch { return 'unsupported' }
}

export async function disablePeriodicSync(): Promise<void> {
  try {
    if (!('serviceWorker' in navigator)) return
    const sw = await navigator.serviceWorker.ready as SWWithPeriodicSync
    if (!('periodicSync' in sw)) return
    await sw.periodicSync.unregister(PERIODIC_SYNC_TAG)
  } catch { /* silent */ }
}

// ─── OPFS backup ─────────────────────────────────────────────────────────────

function errDetail(e: unknown): string {
  const err = e as { message?: string }
  return String(err?.message ?? e ?? 'unknown').slice(0, 200)
}

// Доступность OPFS в APK зависит от WebView устройства. Контекст автобэкапа
// продолжает работу с другими местами хранения даже при ошибке OPFS.
export async function performOPFSBackup(database: AppTochiteDB): Promise<void> {
  await withOPFSBackupLock(async () => {
    try {
      if (!navigator.storage?.getDirectory) {
        track('opfs_unsupported').catch(() => {})
        throw new Error('OPFS unsupported: navigator.storage.getDirectory is missing')
      }
      const root = await navigator.storage.getDirectory()
      const autoDirectory = await getOPFSBackupDirectory(root, Boolean(getSharpeningPhotoTable(database)))
      try {
        if (await rotateDailyIfNeeded(root, database, autoDirectory)) {
          await database.settings.delete(OPFS_DAILY_ERROR_KEY).catch(() => {})
        }
      } catch (error) {
        await recordOPFSBackupError(database, OPFS_DAILY_ERROR_KEY, error)
      }

      await saveCurrentOPFSBackup(database, autoDirectory)
      await database.settings.delete(OPFS_CURRENT_ERROR_KEY).catch(() => {})
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('DB appears empty')) {
        await recordOPFSBackupError(database, OPFS_CURRENT_ERROR_KEY, error)
      }
      throw error
    }
  })
}

async function recordOPFSBackupError(database: AppTochiteDB, key: string, error: unknown) {
  const detail = errDetail(error)
  const value = error instanceof DOMException ? `${error.name}: ${detail}` : detail
  track('opfs_backup_error', { detail, operation: key === OPFS_DAILY_ERROR_KEY ? 'daily' : 'current' }).catch(() => {})
  await database.settings.put({ key, value }).catch(() => {})
}

export async function getOPFSBackupErrors(database: AppTochiteDB) {
  const [daily, current] = await database.settings.bulkGet([OPFS_DAILY_ERROR_KEY, OPFS_CURRENT_ERROR_KEY])
  return {
    daily: typeof daily?.value === 'string' ? daily.value : null,
    current: typeof current?.value === 'string' ? current.value : null,
  }
}

async function saveCurrentOPFSBackup(database: AppTochiteDB, autoDirectory: FileSystemDirectoryHandle): Promise<void> {
  const sigEntry = await database.settings.get(OPFS_LAST_SIG_KEY)
  const signature = typeof sigEntry?.value === 'string' && sigEntry.value.startsWith('content-v1:')
    ? (await scanAutoBackup(database, false))?.signature ?? null
    : null
  let existingFileIsValid = false
  if (signature !== null && signature === sigEntry?.value) {
    const [sizeEntry, modifiedEntry] = await Promise.all([
      database.settings.get(OPFS_LAST_SIZE_KEY),
      database.settings.get(OPFS_LAST_MODIFIED_KEY),
    ])
    const stamp = await getAutoBackupFileStamp(autoDirectory)
    existingFileIsValid = stamp !== null &&
      stamp.size === sizeEntry?.value && stamp.lastModified === modifiedEntry?.value
  }

  // Сохранённая сигнатура в IndexedDB не доказывает, что файл OPFS всё ещё
  // существует и содержит этот бэкап: файл мог быть удалён или повреждён.
  if (!existingFileIsValid) {
    const snapshot = await scanAutoBackup(database, true)
    if (!snapshot?.file) throw new Error('OPFS backup aborted: DB appears empty')
    const stamp = await commitOPFSBackup(autoDirectory, snapshot.file)
    const savedAt = new Date(stamp.lastModified)

    await database.settings.bulkPut([
      { key: OPFS_LAST_SIG_KEY, value: snapshot.signature },
      { key: OPFS_LAST_SIZE_KEY, value: stamp.size },
      { key: OPFS_LAST_MODIFIED_KEY, value: stamp.lastModified },
      { key: LAST_AUTO_DATE_KEY, value: ymd(savedAt) },
      { key: 'lastBackupAt', value: savedAt.toISOString() },
    ])
  }

  writeSentinel(database).catch(() => {})
}

export interface OPFSBackupMeta {
  date: Date
  size: number
}

export async function getOPFSBackupMeta(schemaVersion = CURRENT_SCHEMA_VERSION): Promise<OPFSBackupMeta | null> {
  try {
    const root = await openOPFSBackupDirectory(await navigator.storage.getDirectory(), schemaVersion >= SHARPENING_PHOTOS_SCHEMA_VERSION)
    const file = await getCommittedOPFSFile(root)
    if (!file) return null
    return { date: new Date(file.lastModified), size: file.size }
  } catch {
    return null
  }
}

export async function readOPFSBackup(schemaVersion = CURRENT_SCHEMA_VERSION, reportInvalid = false): Promise<BackupFile | null> {
  let invalid: BackupValidationError | undefined
  try {
    const root = await openOPFSBackupDirectory(await navigator.storage.getDirectory(), schemaVersion >= SHARPENING_PHOTOS_SCHEMA_VERSION)
    for await (const file of readCommittedOPFSFiles(root)) {
      try {
        return parseBackup(await file.text(), true)
      } catch (error) {
        if (error instanceof BackupValidationError) {
          if (reportInvalid && error.ambiguous) throw error
          invalid ??= error
        }
      }
    }
  } catch (error) {
    if (reportInvalid && error instanceof BackupValidationError) throw error
    return null
  }
  if (reportInvalid && invalid) throw invalid
  return null
}

export interface DailyBackupMeta {
  date: Date
  size: number
  snapshotDate: string
}

export async function getDailyBackupMeta(database: AppTochiteDB): Promise<DailyBackupMeta | null> {
  const name = await getDailyFilename(database)
  if (!name) return null
  const snapshotDate = parseDailyDate(name)
  if (!snapshotDate) return null
  try {
    const root = await navigator.storage.getDirectory()
    const fileHandle = await root.getFileHandle(name)
    const file = await fileHandle.getFile()
    if (file.size === 0) return null
    return { date: new Date(file.lastModified), size: file.size, snapshotDate }
  } catch {
    return null
  }
}

export async function readDailyBackup(database: AppTochiteDB, reportInvalid = false): Promise<BackupFile | null> {
  const name = await getDailyFilename(database)
  if (!name) return null
  try {
    const root = await navigator.storage.getDirectory()
    const fileHandle = await root.getFileHandle(name)
    const file = await fileHandle.getFile()
    if (file.size === 0) return null
    return parseBackup(await file.text(), true)
  } catch (error) {
    if (reportInvalid && error instanceof BackupValidationError) throw error
    return null
  }
}

export interface BackupFile {
  version: 1 | 2
  exportedAt: string
  data: {
    clients: Client[]
    sharpenings: Sharpening[]
    stones: Stone[]
    steels: Steel[]
    knives: Knife[]
    // meta появилось во v2, в старых файлах отсутствует — isValidBackup такие принимает.
    meta?: Meta[]
  }
}

export function isValidBackup(obj: unknown): obj is BackupFile {
  if (!obj || typeof obj !== 'object') return false
  const b = obj as Record<string, unknown>
  if ((b.version !== 1 && b.version !== 2) || !b.exportedAt || !b.data || typeof b.data !== 'object') return false
  const d = b.data as Record<string, unknown>
  return ['clients', 'sharpenings', 'stones', 'steels', 'knives'].every(
    k => Array.isArray(d[k])
  )
}

export function hasValidBackupClientLinks(backup: BackupFile): boolean {
  return getUnlinkedSharpenings(backup).length === 0
}

export function buildCSV(rows: (string | number | null | undefined)[][]): string {
  const escape = (v: string | number | null | undefined) =>
    `"${String(v ?? '').replace(/"/g, '""')}"`
  return '﻿' + rows.map(r => r.map(escape).join(';')).join('\r\n')
}

// Ручной экспорт собирает объект со всеми фотографиями в памяти.
// Параллельные вызовы для одной БД переиспользуют один промис.
let inFlightExport: { db: AppTochiteDB; promise: Promise<BackupFile> } | null = null

export function exportBackup(database: AppTochiteDB): Promise<BackupFile> {
  if (inFlightExport && inFlightExport.db === database) return inFlightExport.promise
  const photoTable = getSharpeningPhotoTable(database)
  const promise = database.transaction('r', backupTables(database, photoTable), () =>
    readBackupData(database, photoTable)).finally(() => {
    if (inFlightExport?.promise === promise) inFlightExport = null
  })
  inFlightExport = { db: database, promise }
  return promise
}

async function readBackupData(
  database: AppTochiteDB, photoTable: Table<SharpeningPhoto> | undefined, verifyPhotos = false,
): Promise<BackupFile> {
  const collectSharpenings = async () => {
    if (!photoTable) return database.sharpenings.toArray()
    const result: Sharpening[] = []
    let photoCount = 0
    await forEachBackupSharpening(database, photoTable, (row, count) => {
      result.push(row)
      photoCount += count
    })
    if (verifyPhotos && await photoTable.count() !== photoCount) throw new Error('Unlinked sharpening photos')
    return result
  }
  const [clients, sharpenings, stones, steels, knives, meta] = await Promise.all([
    database.clients.toArray(),
    collectSharpenings(),
    database.stones.toArray(),
    database.steels.toArray(),
    database.knives.toArray(),
    database.meta.toArray(),
  ])
  return { version: 2, exportedAt: new Date().toISOString(), data: { clients, sharpenings, stones, steels, knives, meta } }
}

export interface MergeStats {
  added: number
  updated: number
  skipped: number
  keptClients?: number
}

function newerInFile<T extends { id?: number; updatedAt?: Date }>(device: T, file: T): boolean {
  const fileTs = file.updatedAt ? new Date(file.updatedAt).getTime() : 0
  const deviceTs = device.updatedAt ? new Date(device.updatedAt).getTime() : 0
  return fileTs > deviceTs
}

// Для clients/sharpenings: tombstone устройства sticky — не воскрешаем удалённую
// запись свежей версией из файла, если в файле нет deletedAt. Гарантирует 3-дневное
// окно корзины: восстановление из неё возможно только вручную через TrashScreen.
function shouldTakeFileSoftDeletable<T extends { updatedAt?: Date; deletedAt?: Date }>(
  device: T,
  file: T,
): boolean {
  if (device.deletedAt && !file.deletedAt) return false
  return newerInFile(device, file)
}

// ─── Natural keys справочников ────────────────────────────────────────────────
// У справочных записей id тоже автоинкрементный (свой на устройстве), но есть
// естественный ключ содержимого — по нему merge и сопоставляет записи, поэтому
// одинаковые камни/стали/ножи двух устройств не плодят дубли и не перетирают
// чужие записи по совпавшему id.

// Нормализация поля-ключа: терпима к null/undefined и нестроковым значениям
// (кривой импорт мог записать число/пусто). natKey НЕ должен бросать — иначе одна
// битая справочная запись роняет весь mergeBackup (строится для каждой записи).
function lcKey(v: unknown): string {
  return String(v ?? '').trim().toLowerCase()
}

function stoneNatKey(s: Stone): string {
  const grit = s.gritMk ? `mk:${s.gritMk}` : String(s.gritMicrons ?? s.gritFepa ?? s.gritJis ?? '')
  return `${lcKey(s.brand)}|${grit}`
}

export function steelNatKey(s: { name?: unknown }): string {
  return normSteel(String(s.name ?? ''))
}

export function knifeNatKey(k: { brand?: unknown; steel?: unknown }): string {
  return `${lcKey(k.brand)}|${lcKey(k.steel)}`
}

// Merge одного справочника: совпадение по natural key → LWW; новая запись —
// со своим id, если он свободен, иначе с новым автоинкрементным.
async function mergeRefTable<T extends { id?: number; updatedAt?: Date }>(
  table: Table<T>,
  records: T[],
  natKey: (r: T) => string,
  stats: MergeStats,
): Promise<void> {
  const deviceByKey = new Map<string, T>()
  await table.toCollection().each(rec => {
    const k = natKey(rec)
    if (!deviceByKey.has(k)) deviceByKey.set(k, rec)
  })

  for (const fileRecord of records) {
    if (!fileRecord.id) continue
    const k = natKey(fileRecord)
    const device = deviceByKey.get(k)
    if (device?.id != null) {
      if (newerInFile(device, fileRecord)) {
        await table.put({ ...fileRecord, id: device.id })
        stats.updated++
      } else {
        stats.skipped++
      }
    } else {
      const occupant = await table.get(fileRecord.id)
      let savedId = fileRecord.id
      if (occupant) {
        savedId = Number(await table.add({ ...fileRecord, id: undefined }))
      } else {
        await table.put(fileRecord)
      }
      deviceByKey.set(k, { ...fileRecord, id: savedId })
      stats.added++
    }
  }
}

interface MergeConflictClient {
  id: number
  name: string
}

export class BackupMergeConflict extends Error {
  readonly reason: 'legacyIdCollision' | 'ambiguousSelf' | 'clientDeletionConflict'
  readonly keepClientIds: readonly number[]
  readonly clients: readonly MergeConflictClient[]

  constructor(
    reason: BackupMergeConflict['reason'], keepClientIds: readonly number[] = [],
    clients: readonly MergeConflictClient[] = [],
  ) {
    super(reason)
    this.reason = reason
    this.keepClientIds = keepClientIds
    this.clients = clients
  }
}

async function hasLegacyIdCollision<T extends { id?: number; guid?: string }>(table: Table<T>, rows: T[]) {
  const ids = rows.flatMap(row => row.id !== undefined && !row.guid ? [row.id] : [])
  if (!ids.length) return false
  const [occupied] = await table.where(':id').anyOf(ids).limit(1).primaryKeys()
  return occupied !== undefined
}

async function checkMergeIdentity(database: AppTochiteDB, backup: BackupFile) {
  const localSelfs = await database.clients.filter(client => client.isSelf).limit(2).toArray()
  const fileSelfs = backup.data.clients.filter(client => client.isSelf)
  if (localSelfs.length > 1 || fileSelfs.length > 1) throw new BackupMergeConflict('ambiguousSelf')

  const [localSelf] = localSelfs
  const clients = localSelf ? backup.data.clients.filter(client => !client.isSelf) : backup.data.clients
  if (await hasLegacyIdCollision(database.clients, clients) ||
      await hasLegacyIdCollision(database.sharpenings, backup.data.sharpenings)) {
    throw new BackupMergeConflict('legacyIdCollision')
  }
  return localSelf
}

// Предпросмотр получает уже проверенный файл, включая возможные несвязанные строки.
export async function checkBackupMerge(database: AppTochiteDB, backup: BackupFile): Promise<void> {
  await database.transaction('r', database.clients, database.sharpenings, async () => {
    await checkMergeIdentity(database, backup)
  })
}

export async function mergeBackup(
  database: AppTochiteDB, input: BackupFile, checkCurrent?: () => Promise<void>,
  keepClientIds: readonly number[] = [],
): Promise<MergeStats> {
  const backup = validateBackup(input)
  const stats: MergeStats = { added: 0, updated: 0, skipped: 0 }
  const photoTable = getSharpeningPhotoTable(database)

  await database.transaction(
    'rw',
    backupTables(database, photoTable),
    async () => {
      const localSelf = await checkMergeIdentity(database, backup)
      if (checkCurrent) await checkCurrent()
      // ── Клиенты ────────────────────────────────────────────────────────────
      // fileId → deviceId для всех клиентов из файла (нужно заточкам ниже).
      const clientIdMap = new Map<number, number>()
      const deletedClients = new Map<number, { fileId?: number; previousName?: string }>()
      const approved = new Set(keepClientIds)
      const skippedClientDeletions = new Map<number, { batchId?: string; client: MergeConflictClient }>()
      // Занимаем свободные входные ID до выдачи автоинкрементных ключей.
      const remappedClients: (Client & { id: number })[] = []

      for (const fileClient of backup.data.clients) {
        if (fileClient.id == null) continue

        let device: Client | undefined
        if (fileClient.isSelf && localSelf) {
          device = localSelf
        } else if (fileClient.guid) {
          device = await database.clients.where('guid').equals(fileClient.guid).first()
        }

        if (device?.id != null) {
          clientIdMap.set(fileClient.id, device.id)
          if (shouldTakeFileSoftDeletable(device, fileClient)) {
            if (fileClient.deletedAt && !device.deletedAt && approved.has(fileClient.id)) {
              skippedClientDeletions.set(fileClient.id, {
                batchId: fileClient.deletedBatchId,
                client: { id: device.id, name: device.name },
              })
              stats.skipped++
              continue
            }
            await database.clients.put({
              ...fileClient,
              id: device.id,
              guid: device.guid ?? fileClient.guid ?? uuid(),
            })
            if (fileClient.deletedAt) {
              deletedClients.set(device.id, {
                fileId: device.deletedAt ? undefined : fileClient.id,
                previousName: device.name,
              })
            }
            stats.updated++
          } else {
            stats.skipped++
          }
        } else {
          const record = { ...fileClient, id: fileClient.id, guid: fileClient.guid ?? uuid() }
          if (await database.clients.where(':id').equals(fileClient.id).count()) {
            remappedClients.push(record)
          } else {
            await database.clients.add(record)
            clientIdMap.set(fileClient.id, fileClient.id)
            if (record.deletedAt) deletedClients.set(fileClient.id, {})
          }
          stats.added++
        }
      }
      for (const record of remappedClients) {
        const newId = Number(await database.clients.add({ ...record, id: undefined }))
        clientIdMap.set(record.id, newId)
        if (record.deletedAt) deletedClients.set(newId, {})
      }

      // ── Заточки ────────────────────────────────────────────────────────────
      const remappedSharpenings: Sharpening[] = []
      for (const fileSh of backup.data.sharpenings) {
        if (fileSh.id == null) continue
        const skippedBatch = skippedClientDeletions.get(fileSh.clientId)?.batchId
        if (fileSh.deletedAt && skippedBatch && fileSh.deletedBatchId === skippedBatch) {
          stats.skipped++
          continue
        }
        const mappedClientId = clientIdMap.get(fileSh.clientId)
        let device: Sharpening | undefined
        if (fileSh.guid) {
          device = await database.sharpenings.where('guid').equals(fileSh.guid).first()
        }

        // Unlinked tombstones can update a known sharpening by GUID only.
        const clientId = mappedClientId ?? device?.clientId
        if (clientId == null) {
          stats.skipped++
          continue
        }
        const candidate: Sharpening = { ...fileSh, clientId }

        if (device?.id != null) {
          if (shouldTakeFileSoftDeletable(device, candidate)) {
            await writeSharpening(database.sharpenings, photoTable, {
              ...candidate,
              id: device.id,
              guid: device.guid ?? candidate.guid ?? uuid(),
            }, 'put')
            stats.updated++
          } else {
            stats.skipped++
          }
        } else {
          const record: Sharpening = { ...candidate, guid: candidate.guid ?? uuid() }
          if (await database.sharpenings.where(':id').equals(fileSh.id).count()) {
            remappedSharpenings.push(record)
          } else {
            await writeSharpening(database.sharpenings, photoTable, record, 'add')
          }
          stats.added++
        }
      }
      for (const record of remappedSharpenings) {
        await writeSharpening(database.sharpenings, photoTable, { ...record, id: undefined }, 'add')
      }

      // ── Справочники ────────────────────────────────────────────────────────
      await mergeRefTable(database.stones, backup.data.stones.map(normalizeStoneFromBackup), stoneNatKey, stats)
      await mergeRefTable(database.steels, backup.data.steels, steelNatKey, stats)
      await mergeRefTable(database.knives, backup.data.knives, knifeNatKey, stats)

      if (backup.data.meta) {
        for (const entry of backup.data.meta) {
          const existing = await database.meta.get(entry.key)
          if (!existing) await database.meta.put(entry)
        }
      }

      // Check the final local links after GUID remapping and last-write-wins.
      const conflicts: MergeConflictClient[] = []
      const keepIds = [...skippedClientDeletions.keys()]
      let canKeepClients = true
      for (const [id, { fileId, previousName }] of deletedClients) {
        const client = await database.clients.get(id)
        if (!client?.deletedAt) continue
        const active = await database.sharpenings.where('clientId').equals(id).and(row => !row.deletedAt).first()
        if (!active) continue
        conflicts.push({ id, name: previousName ?? client.name })
        if (fileId === undefined) canKeepClients = false
        else keepIds.push(fileId)
      }
      if (conflicts.length) {
        const clients = new Map(conflicts.map(client => [client.id, client]))
        if (canKeepClients) {
          for (const { client } of skippedClientDeletions.values()) clients.set(client.id, client)
        }
        throw new BackupMergeConflict('clientDeletionConflict', canKeepClients ? keepIds : [], [...clients.values()])
      }
      if (skippedClientDeletions.size) stats.keptClients = skippedClientDeletions.size
    }
  )

  return stats
}

function explicitIdsFirst<T extends { id?: number }>(rows: T[]): T[] {
  // An auto-generated key must not collide with an explicit key later in the file.
  if (rows.every(row => row.id !== undefined)) return rows
  return [...rows.filter(row => row.id !== undefined), ...rows.filter(row => row.id === undefined)]
}

export async function restoreBackup(
  database: AppTochiteDB, input: BackupFile, onWritten?: (count: number) => void,
  { checkCurrent, recoveryPoint = false }: { checkCurrent?: () => Promise<void>; recoveryPoint?: boolean } = {},
): Promise<void> {
  const backup = validateBackup(input)
  const photoTable = getSharpeningPhotoTable(database)
  await database.transaction(
    'rw',
    backupTables(database, photoTable),
    async () => {
      if (checkCurrent) await checkCurrent()
      // meta трогаем только если в файле он есть. Иначе старый бэкап без meta
      // сбросит seedVersion → seed зальётся заново поверх восстановленных справочников.
      const meta = backup.data.meta
      const hasMeta = meta !== undefined && (recoveryPoint || meta.length > 0)
      const clearTasks = [
        database.clients.clear(),
        database.sharpenings.clear(),
        database.stones.clear(),
        database.steels.clear(),
        database.knives.clear(),
      ]
      if (hasMeta) clearTasks.push(database.meta.clear())
      if (photoTable) clearTasks.push(photoTable.clear())
      await Promise.all(clearTasks)
      // Записям из старых бэкапов (до v9) присваиваем guid прямо при восстановлении:
      // после restore в базе не должно быть записей без кросс-устройственной идентичности.
      const withGuid = <T extends { guid?: string }>(arr: T[]): T[] =>
        recoveryPoint ? arr : arr.map(r => (r.guid ? r : { ...r, guid: uuid() }))
      const stones = explicitIdsFirst(backup.data.stones)
      const putTasks = [
        database.clients.bulkPut(withGuid(explicitIdsFirst(backup.data.clients))),
        database.stones.bulkPut(recoveryPoint ? stones : stones.map(normalizeStoneFromBackup)),
        database.steels.bulkPut(explicitIdsFirst(backup.data.steels)),
        database.knives.bulkPut(explicitIdsFirst(backup.data.knives)),
      ]
      if (hasMeta) putTasks.push(database.meta.bulkPut(meta))
      await Promise.all(putTasks)

      // Ограничиваем число одновременных запросов с фото. Все порции остаются в одной транзакции.
      const rows = explicitIdsFirst(backup.data.sharpenings)
      const batchSize = 16
      for (let offset = 0; offset < rows.length; offset += batchSize) {
        const batch = withGuid(rows.slice(offset, offset + batchSize))
        if (photoTable) {
          for (const row of batch) await writeSharpening(database.sharpenings, photoTable, row, 'put')
        } else {
          await database.sharpenings.bulkPut(batch)
        }
        onWritten?.(offset + batch.length)
      }
    }
  )
}

export function loadSharpeningCSV(db: AppTochiteDB) {
  return db.transaction('r', db.clients, db.sharpenings, async () => {
    const names = await clientNames(db)
    const csv = sharpeningCSVWriter(names)
    await db.sharpenings.orderBy('receivedAt').each(csv.append)
    return csv.finish()
  })
}

export function buildSharpeningCSV(
  sharpenings: Sharpening[],
  clientMap: Map<number, string>
): string {
  const csv = sharpeningCSVWriter(clientMap)
  sharpenings.forEach(csv.append)
  return csv.finish()
}

function sharpeningCSVWriter(clientMap: Map<number, string>) {
  const toDate = (d: Date | string | undefined) =>
    d ? (d instanceof Date ? d : new Date(d)).toLocaleDateString('ru') : ''

  const headers = [
    '№ заточки', 'Дата приёмки', 'Дата готовности', 'Клиент', 'Нож', 'Сталь', 'HRC',
    'Тип работы', 'Угол °', 'Угол МП °', 'Порядок камня', 'Камень', 'Комментарий', 'Цена', 'Статус',
  ]

  const rows: (string | number | null | undefined)[][] = []

  // Защита: даже если коллер забыл отфильтровать, удалённые заточки в отчёт не попадут.
  function append(sh: Sharpening) {
    if (sh.deletedAt) return
    const base = [
      sh.id,
      toDate(sh.receivedAt),
      toDate(sh.doneAt),
      clientMap.get(sh.clientId) ?? '',
      sh.knifeBrand,
      sh.steel ?? '',
      sh.hrc ?? '',
      sh.condition?.join(', ') ?? '',
      sh.angle ?? '',
      sh.microbevelAngle ?? '',
    ]
    const suffix = [sh.comment ?? '', sh.price ?? '', ru.enums.status[sh.status] ?? sh.status]

    if (sh.stones && sh.stones.length > 0) {
      for (const st of sh.stones) {
        rows.push([...base, st.order, st.name, ...suffix])
      }
    } else {
      rows.push([...base, '', '', ...suffix])
    }
  }

  return { append, finish: () => buildCSV([headers, ...rows]) }
}
