import type { Sharpening } from '../db/db'
import type { Dict } from '../i18n/dict'
import type { BackupFile } from './backup'

const tables = ['clients', 'sharpenings', 'stones', 'steels', 'knives'] as const
type TableName = typeof tables[number]
type FieldMap = Record<string, unknown>
type Reason = 'format' | 'row' | 'id' | 'guid' | 'duplicateId' | 'duplicateGuid' | 'date' | 'links' | 'meta' | 'duplicateMeta' | 'photo'

export class BackupValidationError extends Error {
  readonly reason: Reason
  readonly table?: TableName
  readonly field?: string

  constructor(reason: Reason, table?: TableName, field?: string) {
    super(reason === 'links' ? 'Invalid backup client links' :
      reason === 'photo' ? 'Invalid sharpening photo array' : ['Invalid backup', reason, table, field].filter(Boolean).join(' '))
    this.reason = reason
    this.table = table
    this.field = field
  }

  get ambiguous() {
    return this.reason === 'duplicateId' || this.reason === 'duplicateGuid' || this.reason === 'duplicateMeta'
  }
}

export function backupValidationMessage(error: BackupValidationError, t: Dict['backup']['validation']): string {
  const reason = error.reason
  const table = error.table
  const message = (reason === 'id' || reason === 'guid' || reason === 'duplicateId' || reason === 'duplicateGuid') && table
    ? t[reason](t.tables[table])
    : reason === 'date'
      ? t.date(error.field ?? '')
      : reason === 'row' && table
        ? t.row(t.tables[table], error.field ?? '')
        : reason === 'links' || reason === 'meta' || reason === 'duplicateMeta' || reason === 'photo'
          ? t[reason]
          : t.format
  return `${message} ${t.unchanged}`
}

function isRecord(value: unknown): value is FieldMap {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

// Wire timestamps use ISO 8601. Check the calendar before Date can normalize
// an impossible day (for example February 30).
function readDate(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : undefined
  if (typeof value !== 'string') return
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!parts) return
  const [, year, month, day] = parts.map(Number)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) return
  const date = new Date(value)
  if (Number.isFinite(date.getTime())) return date
}

const rowFields = {
  clients: { text: 'name', requiredDate: 'createdAt', optionalDates: ['updatedAt', 'deletedAt'] },
  sharpenings: { text: 'knifeBrand', requiredDate: 'receivedAt', optionalDates: ['updatedAt', 'deletedAt', 'doneAt'] },
  stones: { text: 'brand', requiredDate: undefined, optionalDates: ['updatedAt'] },
  steels: { text: 'name', requiredDate: undefined, optionalDates: ['updatedAt'] },
  knives: { text: 'brand', requiredDate: undefined, optionalDates: ['updatedAt'] },
}

function validateRows(rows: unknown[], table: TableName): FieldMap[] {
  const ids = new Set<number>()
  const guids = new Set<string>()
  const { text, requiredDate, optionalDates } = rowFields[table]
  const dates = requiredDate ? [requiredDate, ...optionalDates] : optionalDates
  return Array.from(rows, row => {
    if (!isRecord(row) || typeof row[text] !== 'string') throw new BackupValidationError('row', table, text)
    if (row.id !== undefined) {
      if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id)) throw new BackupValidationError('id', table)
      if (ids.has(row.id)) throw new BackupValidationError('duplicateId', table)
      ids.add(row.id)
    }
    if ((table === 'clients' || table === 'sharpenings') && row.guid !== undefined) {
      if (typeof row.guid !== 'string' || !row.guid.trim()) throw new BackupValidationError('guid', table)
      if (guids.has(row.guid)) throw new BackupValidationError('duplicateGuid', table)
      guids.add(row.guid)
    }
    if (table === 'sharpenings') {
      if (!Number.isSafeInteger(row.clientId)) throw new BackupValidationError('links')
      if (row.status !== 'accepted' && row.status !== 'done') throw new BackupValidationError('row', table, 'status')
      for (const field of ['photosBefore', 'photosAfter']) {
        const photos = row[field]
        if (photos !== undefined && (!Array.isArray(photos) || Array.from(photos).some(photo => typeof photo !== 'string'))) {
          throw new BackupValidationError('photo', table, field)
        }
      }
    }
    let normalized = row
    for (const field of dates) {
      const value = row[field]
      if (value === undefined && field !== requiredDate) continue
      const date = readDate(value)
      if (!date) throw new BackupValidationError('date', table, field)
      if (date !== value) {
        if (normalized === row) normalized = { ...row }
        normalized[field] = date
      }
    }
    return normalized
  })
}

export function getUnlinkedSharpenings(backup: BackupFile): Sharpening[] {
  const clientIds = new Set(backup.data.clients.map(client => client.id))
  // A purged client can leave a deleted sharpening from a different trash batch.
  return backup.data.sharpenings.filter(row => !row.deletedAt && !clientIds.has(row.clientId))
}

export function validateBackup(input: unknown, allowUnlinked = false): BackupFile {
  if (!isRecord(input) || (input.version !== 1 && input.version !== 2) || !isRecord(input.data)) {
    throw new BackupValidationError('format')
  }
  if (typeof input.exportedAt !== 'string' || !readDate(input.exportedAt)) {
    throw new BackupValidationError('date', undefined, 'exportedAt')
  }
  const data = { ...input.data }
  for (const table of tables) {
    const rows = data[table]
    if (!Array.isArray(rows)) throw new BackupValidationError('format', table)
    data[table] = validateRows(rows, table)
  }
  if (data.meta !== undefined) {
    if (!Array.isArray(data.meta)) throw new BackupValidationError('meta')
    const keys = new Set<string>()
    for (const row of data.meta) {
      if (!isRecord(row) || typeof row.key !== 'string' || !row.key.trim() ||
          (typeof row.value !== 'string' && typeof row.value !== 'boolean' &&
            (typeof row.value !== 'number' || !Number.isFinite(row.value)))) {
        throw new BackupValidationError('meta')
      }
      if (keys.has(row.key)) throw new BackupValidationError('duplicateMeta')
      keys.add(row.key)
    }
  }
  const backup = { ...input, data } as unknown as BackupFile
  if (!allowUnlinked && getUnlinkedSharpenings(backup).length) throw new BackupValidationError('links')
  return backup
}

export function parseBackup(text: string, allowUnlinked = false): BackupFile {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch (error) {
    if (error instanceof SyntaxError) throw new BackupValidationError('format')
    throw error
  }
  return validateBackup(input, allowUnlinked)
}
