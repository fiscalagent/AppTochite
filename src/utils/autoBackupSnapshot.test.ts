import { Blob as NodeBlob } from 'node:buffer'
import Dexie from 'dexie'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SHARPENING_PHOTOS_KEY, SHARPENING_PHOTOS_STORE } from '../db/sharpeningPhotos'
import { AUTO_BACKUP_STORES, readAutoBackupFromIDB } from './autoBackupSnapshot'

describe('snapshot during photo separation', () => {
  let db: Dexie
  const date = '2026-01-03T10:00:00Z'
  const legacy = { id: 2, guid: 'legacy', clientId: 1, photosBefore: ['legacy-before'], receivedAt: date }
  const moved = { id: 3, guid: 'moved', clientId: 1, receivedAt: date, deletedAt: date, deletedBatchId: 'batch' }

  beforeEach(async () => {
    vi.stubGlobal('Blob', NodeBlob)
    db = new Dexie(`mixed-snapshot-${crypto.randomUUID()}`)
    const stores = Object.fromEntries(AUTO_BACKUP_STORES.map(name => [name, name === 'meta' ? 'key' : 'id']))
    db.version(12).stores({ ...stores, [SHARPENING_PHOTOS_STORE]: SHARPENING_PHOTOS_KEY })
    await db.table('clients').add({ id: 1, isSelf: true })
    await db.table('sharpenings').bulkAdd([
      legacy,
      { ...moved, photoCounts: { photosBefore: 0, photosAfter: 2 } },
      { id: 4, guid: 'empty', clientId: 1 },
    ])
    await db.table(SHARPENING_PHOTOS_STORE).bulkAdd([
      { sharpeningId: 3, group: 'photosAfter', position: 1, value: 'second' },
      { sharpeningId: 3, group: 'photosAfter', position: 0, value: 'first' },
    ])
  })

  afterEach(async () => {
    await db.delete()
    vi.unstubAllGlobals()
  })

  it.each([undefined, 12])('preserves both layouts in JSON v2 (schemaVersion %s)', async schemaVersion => {
    const file = await readAutoBackupFromIDB(db.backendDB(), schemaVersion) as unknown as NodeBlob
    const snapshot = JSON.parse(await file.text())
    expect(snapshot.version).toBe(2)
    expect(snapshot.schemaVersion).toBe(schemaVersion)
    expect(snapshot.data.sharpenings).toEqual([
      legacy,
      { ...moved, photosBefore: [], photosAfter: ['first', 'second'] },
      { id: 4, guid: 'empty', clientId: 1 },
    ])
    expect(snapshot.data).not.toHaveProperty(SHARPENING_PHOTOS_STORE)
  })

  it('rejects a snapshot if a separated photo is missing', async () => {
    await db.table(SHARPENING_PHOTOS_STORE).delete([3, 'photosAfter', 0])
    await expect(readAutoBackupFromIDB(db.backendDB())).rejects.toThrow('Missing separated sharpening photo')
  })

  it('takes a consistent snapshot while another transaction moves photos', async () => {
    const snapshotBefore = readAutoBackupFromIDB(db.backendDB())
    const sharpenings = db.table('sharpenings')
    const photos = db.table(SHARPENING_PHOTOS_STORE)
    await db.transaction('rw', sharpenings, photos, async () => {
      await photos.add({ sharpeningId: legacy.id, group: 'photosBefore', position: 0, value: 'legacy-before' })
      await sharpenings.update(legacy.id, { photosBefore: undefined, photoCounts: { photosBefore: 1 } })
    })
    const snapshotAfter = await readAutoBackupFromIDB(db.backendDB())
    const before = await snapshotBefore as unknown as NodeBlob
    const after = snapshotAfter as unknown as NodeBlob
    expect(JSON.parse(await before.text()).data).toEqual(JSON.parse(await after.text()).data)
  })

  it('rejects a snapshot if one sharpening contains both layouts', async () => {
    await db.table('sharpenings').update(3, { photosAfter: ['conflict'] })
    await expect(readAutoBackupFromIDB(db.backendDB())).rejects.toThrow('Mixed photo storage for one sharpening')
  })
})
