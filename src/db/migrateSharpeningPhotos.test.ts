import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppTochiteDB, type Sharpening } from './db'
import { migrateSharpeningPhotoBatch } from './migrateSharpeningPhotos'
import { getSharpeningWithPhotos, SHARPENING_PHOTOS_STORE } from './sharpeningPhotos'

describe('migration of embedded sharpening photos', () => {
  let name: string
  let db: AppTochiteDB
  beforeEach(() => {
    name = `photo-migration-${crypto.randomUUID()}`
    db = new AppTochiteDB(name, 11)
  })

  afterEach(async () => { await db.delete() })

  it('resumes after a failed batch and concurrent calls keep the checkpoint monotonic', async () => {
    const date = new Date('2026-01-03T10:00:00Z')
    const rows = Array.from({ length: 19 }, (_, i) => ({
      id: i + 1, guid: `guid-${i}`, clientId: 4, knifeBrand: 'Тест', receivedAt: date,
      updatedAt: date, status: 'done' as const, photosBefore: [`before-${i}`], photosAfter: [`after-${i}`],
      ...(i === 8 ? { deletedAt: date, deletedBatchId: 'batch' } : {}),
    }))
    await db.clients.put({ id: 4, guid: 'self-4', isSelf: true, name: 'Я', createdAt: date })
    await db.sharpenings.bulkPut(rows)
    db.close()

    db = new AppTochiteDB(name)
    expect(await migrateSharpeningPhotoBatch(db)).toBe(true)
    expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(16)
    expect((await db.sharpenings.get(8))?.photosBefore).toBeUndefined()
    const fail = (_key: unknown, row: { sharpeningId: number }) => {
      if (row.sharpeningId === 10) throw new DOMException('Injected quota failure', 'QuotaExceededError')
    }
    db.table(SHARPENING_PHOTOS_STORE).hook('creating', fail)
    await expect(migrateSharpeningPhotoBatch(db)).rejects.toMatchObject({ name: 'QuotaExceededError' })
    expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(16)
    expect((await db.settings.get('sharpeningPhotoMigration'))?.value).toBe(8)
    expect(await db.sharpenings.get(9)).toEqual(rows[8])
    db.close()

    db = new AppTochiteDB(name)
    const otherTab = new AppTochiteDB(name)
    try {
      expect(await Promise.all([migrateSharpeningPhotoBatch(db), migrateSharpeningPhotoBatch(otherTab)])).toEqual([true, true])
    } finally {
      otherTab.close()
    }
    expect(await migrateSharpeningPhotoBatch(db)).toBe(false)
    expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(38)
    expect(await Promise.all(rows.map(row => getSharpeningWithPhotos(db, row.id)))).toEqual(rows)
  })

  it.each([
    { photosAfter: null }, { photosAfter: 'unexpected' },
    { photosAfter: ['valid', null] }, { photosAfter: Array(2) },
  ])('keeps old rows intact if a photo field has unexpected content (%j)', async ({ photosAfter }) => {
    const base = { clientId: 1, knifeBrand: 'Тест', receivedAt: new Date(), status: 'done' as const }
    const valid = { ...base, id: 1, photosBefore: ['before'] }
    const malformed = { ...base, id: 2, photosAfter } as Sharpening
    await db.sharpenings.bulkPut([valid, malformed])
    db.close()

    db = new AppTochiteDB(name)
    await expect(migrateSharpeningPhotoBatch(db)).rejects.toThrow('Invalid sharpening photo array')
    expect(await db.settings.get('sharpeningPhotoMigration')).toBeUndefined()
    expect(await db.table(SHARPENING_PHOTOS_STORE).count()).toBe(0)
    expect(await db.sharpenings.toArray()).toEqual([valid, malformed])
  })
})
