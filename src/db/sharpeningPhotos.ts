import type { Table } from 'dexie'
import type { AppTochiteDB, Sharpening } from './db'

export const SHARPENING_PHOTOS_STORE = 'sharpeningPhotos'
export const SHARPENING_PHOTOS_KEY = '[sharpeningId+group+position]'
export const SHARPENING_PHOTOS_SCHEMA_VERSION = 12
const GROUPS = ['photosBefore', 'photosAfter'] as const
export type PhotoGroup = typeof GROUPS[number]
type PhotoCounts = Partial<Record<PhotoGroup, number>>

export interface StoredSharpening extends Sharpening {
  photoCounts?: PhotoCounts
}

export interface SharpeningPhoto {
  sharpeningId: number
  group: PhotoGroup
  position: number
  value: string
}

export function getSharpeningPhotoTable(database: AppTochiteDB) {
  return database.tables.find(table => table.name === SHARPENING_PHOTOS_STORE) as Table<SharpeningPhoto> | undefined
}

export function photosForSharpening(table: Table<SharpeningPhoto>, id: number) {
  return table.where(SHARPENING_PHOTOS_KEY).between([id], [id, []], true, false)
}

export function assertSharpeningPhotoArrays(row: Sharpening): void {
  for (const group of GROUPS) {
    const list = row[group]
    if (list === undefined) continue
    // Проверяем и разреженные массивы, которые при записи JSON получили бы null.
    if (!Array.isArray(list) || Array.from(list).some(value => typeof value !== 'string')) {
      throw new Error('Invalid sharpening photo array')
    }
  }
}

async function loadSharpening(database: AppTochiteDB, photoTable: Table<SharpeningPhoto> | undefined, id: number) {
  const row = await database.sharpenings.get(id)
  return row && photoTable
    ? assembleSharpeningPhotos(row, await photosForSharpening(photoTable, id).toArray())
    : row
}

export function getSharpeningWithPhotos(database: AppTochiteDB, id: number) {
  const photoTable = getSharpeningPhotoTable(database)
  return photoTable
    ? database.transaction('r', database.sharpenings, photoTable, () => loadSharpening(database, photoTable, id))
    : database.sharpenings.get(id)
}

export async function modifySharpeningWithPhotos(
  database: AppTochiteDB,
  id: number,
  changes: Partial<Sharpening> | ((current: Sharpening) => Partial<Sharpening> | undefined),
) {
  const photoTable = getSharpeningPhotoTable(database)
  const records = database.sharpenings
  if (!photoTable && typeof changes !== 'function') return records.update(id, changes)
  return database.transaction('rw', photoTable ? [records, photoTable] : [records], async () => {
    const row = await loadSharpening(database, photoTable, id)
    if (!row) return 0
    const update = typeof changes === 'function' ? changes(row) : changes
    if (!update) return 0
    await writeSharpening(records, photoTable, { ...row, ...update, id }, 'put')
    return 1
  })
}

// Вызывается внутри общей транзакции для обеих таблиц.
export async function writeSharpening(
  records: Table<Sharpening>,
  photos: Table<SharpeningPhoto> | undefined,
  row: StoredSharpening,
  operation: 'add' | 'put',
) {
  if (!photos) return Number(await records[operation](row))
  assertSharpeningPhotoArrays(row)
  const { photosBefore, photosAfter, photoCounts: _photoCounts, ...fields } = row
  const values = { photosBefore, photosAfter }
  const counts: PhotoCounts = {}
  for (const group of GROUPS) {
    const list = values[group]
    if (list === undefined) continue
    counts[group] = list.length
  }
  const stored: StoredSharpening = { ...fields, photoCounts: counts }
  const id = Number(await records[operation](stored))
  if (operation === 'put' && row.id !== undefined) await photosForSharpening(photos, id).delete()
  const entries = GROUPS.flatMap(group => values[group]?.map((value, position) => ({
    sharpeningId: id, group, position, value,
  })) ?? [])
  if (entries.length) await photos.bulkAdd(entries)
  return id
}

export function assembleSharpeningPhotos(row: StoredSharpening, photos: readonly SharpeningPhoto[]): Sharpening {
  const { photoCounts, ...record } = row
  if (!photoCounts) {
    if (photos.length) throw new Error('Separated sharpening photos have no counts')
    return record
  }

  const groups: Partial<Record<PhotoGroup, Map<number, string>>> = {}
  for (const { sharpeningId, group, position, value } of photos) {
    if (sharpeningId !== record.id || !GROUPS.includes(group) ||
        !Number.isSafeInteger(position) || position < 0 ||
        position >= (photoCounts[group] ?? 0) || typeof value !== 'string') {
      throw new Error('Invalid separated sharpening photo')
    }
    const positions = groups[group] ??= new Map()
    if (positions.has(position)) throw new Error('Duplicate separated sharpening photo')
    positions.set(position, value)
  }

  for (const group of GROUPS) {
    if (record[group] !== undefined) throw new Error('Mixed photo storage for one sharpening')
    const count = photoCounts[group]
    if (count === undefined) continue
    const positions = groups[group]
    if (!Number.isSafeInteger(count) || count !== (positions?.size ?? 0)) {
      throw new Error('Missing separated sharpening photo')
    }
    record[group] = Array.from({ length: count }, (_, position) => positions!.get(position)!)
  }
  return record
}
