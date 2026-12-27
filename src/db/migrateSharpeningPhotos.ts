import type { AppTochiteDB } from './db'
import { getSharpeningPhotoTable, photosForSharpening, writeSharpening, type StoredSharpening } from './sharpeningPhotos'

const MIGRATION_KEY = 'sharpeningPhotoMigration'
const BATCH_SIZE = 8
let running: Promise<void> | undefined

// Called only after a complete automatic copy has been published.
export function resumeSharpeningPhotoMigration(database: AppTochiteDB): Promise<void> {
  if (!getSharpeningPhotoTable(database)) return Promise.resolve()
  running ??= (async () => {
    while (await migrateSharpeningPhotoBatch(database)) {
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  })().finally(() => { running = undefined })
  return running
}

// Each committed batch advances the checkpoint with the metadata and the photos.
// Read the checkpoint within the write transaction so multiple tabs can resume safely.
export async function migrateSharpeningPhotoBatch(database: AppTochiteDB): Promise<boolean> {
  const photoTable = getSharpeningPhotoTable(database)
  if (!photoTable) return false
  const { sharpenings, settings } = database
  return database.transaction('rw', sharpenings, photoTable, settings, async () => {
    const checkpoint = (await settings.get(MIGRATION_KEY))?.value
    if (checkpoint === 'complete') return false
    const start = typeof checkpoint === 'number' ? checkpoint : -Infinity
    const ids = await sharpenings.where(':id').above(start).limit(BATCH_SIZE).primaryKeys()
    if (!ids.length) {
      await settings.put({ key: MIGRATION_KEY, value: 'complete' })
      return false
    }

    for (const id of ids) {
      const row = await sharpenings.get(id) as StoredSharpening | undefined
      if (!row || row.photoCounts !== undefined ||
          (row.photosBefore === undefined && row.photosAfter === undefined)) continue
      if (await photosForSharpening(photoTable, id).count()) {
        throw new Error('Cannot migrate a sharpening with conflicting photos')
      }
      await writeSharpening(sharpenings, photoTable, row, 'put')
    }
    await settings.put({ key: MIGRATION_KEY, value: ids.at(-1) })
    return true
  })
}
