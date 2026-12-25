import Dexie from 'dexie'
import { CURRENT_SCHEMA_VERSION, type AppTochiteDB } from '../../db/db'
import type { BackupFile } from '../../utils/backup'
import { BackupValidationError, parseBackup } from '../../utils/backupImport'

export function parseRecovery(text: string): BackupFile {
  const backup = parseBackup(text)
  const { clients, sharpenings } = backup.data
  if (!clients.length || !sharpenings.length) throw new Error('empty')
  if (clients.some(row => row.id === undefined)) throw new BackupValidationError('id', 'clients')
  if (sharpenings.some(row => row.id === undefined)) throw new BackupValidationError('id', 'sharpenings')
  for (const row of sharpenings) {
    for (const list of [row.photosBefore, row.photosAfter]) {
      if (list?.some(photo => !photo.startsWith('data:image/'))) throw new BackupValidationError('photo')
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
