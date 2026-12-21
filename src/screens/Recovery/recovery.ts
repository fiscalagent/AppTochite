import Dexie from 'dexie'
import { CURRENT_SCHEMA_VERSION, type AppTochiteDB } from '../../db/db'
import { hasValidBackupClientLinks, isValidBackup, reviveDates, type BackupFile } from '../../utils/backup'

// Emergency replacement has no internal snapshot. Reject ambiguous identities
// before bulkPut could silently overwrite an earlier row with the same key.
export function parseRecovery(text: string): BackupFile {
  const backup: unknown = JSON.parse(text, reviveDates)
  if (!isValidBackup(backup)) throw new Error('format')
  const { clients, sharpenings, stones, steels, knives, meta } = backup.data
  if (!clients.length || !sharpenings.length) throw new Error('empty')
  for (const table of [clients, sharpenings, stones, steels, knives]) {
    const ids = new Set<number>()
    const guids = new Set<string>()
    for (const item of table) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('row')
      if (item.id == null) {
        if (table === clients || table === sharpenings) throw new Error('missing id')
      } else {
        if (!Number.isSafeInteger(item.id) || ids.has(item.id)) throw new Error('id')
        ids.add(item.id)
      }
      if ('guid' in item && item.guid != null) {
        if (typeof item.guid !== 'string' || !item.guid || guids.has(item.guid)) throw new Error('guid')
        guids.add(item.guid)
      }
    }
  }
  if (meta !== undefined && (!Array.isArray(meta) || meta.some(m => typeof m?.key !== 'string') ||
      new Set(meta.map(m => m.key)).size !== meta.length)) throw new Error('meta')
  if (clients.some(c => typeof c.name !== 'string') || !hasValidBackupClientLinks(backup)) throw new Error('links')
  for (const row of sharpenings) {
    if (typeof row.knifeBrand !== 'string' || !(row.receivedAt instanceof Date) ||
        !Number.isFinite(row.receivedAt.getTime())) throw new Error('sharpening')
    for (const list of [row.photosBefore, row.photosAfter]) {
      if (list !== undefined && (!Array.isArray(list) ||
          list.some(photo => typeof photo !== 'string' || !photo.startsWith('data:image/')))) throw new Error('photo')
    }
  }
  return backup
}

export async function inspectDevice(db: AppTochiteDB) {
  // Dynamic Dexie open does not create an absent DB or apply the app migrations.
  const existing = new Dexie(db.name)
  try {
    await existing.open()
    if (existing.verno !== CURRENT_SCHEMA_VERSION) throw new Error('schema')
    return await Promise.all([existing.table('clients').count(), existing.table('sharpenings').count()])
  } finally {
    existing.close()
  }
}
