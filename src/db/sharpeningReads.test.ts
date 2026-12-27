import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AppTochiteDB, type Sharpening } from './db'
import {
  clientCounts, clientHistoryIds, clientNames, countLive, historyCounts, historyKeys,
  knifeFrequency, readPage, searchHistory, stonePositions,
} from './sharpeningReads'
import { buildSharpeningCSV, loadSharpeningCSV } from '../utils/backup'
import { loadBackupState } from '../components/BackupReminder/loadBackupState'
import { listTrashGroups, purgeBatch, purgeExpired, restoreBatch, softDeleteClient, TRASH_TTL_MS } from '../utils/trash'

let db: AppTochiteDB
const date = new Date('2026-01-01')
const base: Sharpening = {
  clientId: 1, knifeBrand: 'K', status: 'done', receivedAt: date,
  photosBefore: ['before', 'other'], photosAfter: ['after'], updatedAt: date,
}
const records: Sharpening[] = [
  { ...base, id: 1, guid: 'first', comment: 'A;"B"', stones: [{ name: 'X', order: 1 }, { name: 'Y', order: 2 }] },
  { ...base, id: 2, steel: 'VG10', photosAfter: [], stones: [{ name: 'X', order: 6 }] },
  { ...base, id: 3, knifeBrand: 'Other', status: 'accepted', receivedAt: new Date(1) },
  { ...base, id: 4, deletedAt: date, deletedBatchId: 'old', stones: [{ name: 'Z', order: 1 }] },
  { ...base, id: 5, clientId: 2, receivedAt: new Date(2), updatedAt: new Date(2) },
]

beforeEach(async () => {
  db = new AppTochiteDB('test-reads-' + crypto.randomUUID())
  await db.clients.bulkAdd([
    { id: 1, name: 'Name', createdAt: date, isSelf: false, avatar: 'avatar' },
    { id: 2, name: 'Hidden', createdAt: date, isSelf: false, deletedAt: date },
  ])
  await db.sharpenings.bulkAdd(records)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete()
})

it('counts and orders live keys without materializing sharpenings', async () => {
  const read = vi.fn((sh: Sharpening) => sh)
  db.sharpenings.hook('reading', read)
  expect(await countLive(db, 'sharpenings')).toBe(4)
  expect(await countLive(db, 'clients')).toBe(1)
  expect(await historyCounts(db)).toEqual({ all: 4, done: 3, accepted: 1 })
  expect((await clientCounts(db)).get(1)).toEqual({ count: 3, done: 2, accepted: 1 })
  expect([...(await knifeFrequency(db, 1))]).toEqual([['K', 2], ['Other', 1]])
  expect(await clientHistoryIds(db, 1, null)).toEqual([2, 1, 3])
  expect(await clientHistoryIds(db, 1, 'K')).toEqual([1, 2])
  expect((await historyKeys(db, 'all', 3)).map(k => k.id)).toEqual([2, 1, 5])
  expect((await historyKeys(db, 'done', 2)).map(k => k.id)).toEqual([2, 1])
  expect(read).not.toHaveBeenCalled()
  const page = await readPage(db, [2, 1])
  expect(page.map(r => r.thumb)).toEqual(['before', 'after'])
  expect(page[0]).not.toHaveProperty('photosBefore')
  expect(page[0]).not.toHaveProperty('photosAfter')
  expect(read).toHaveBeenCalledTimes(2)
})

it('searches names, brand, steel and comments in status order with one extra match', async () => {
  const names = await clientNames(db)
  expect(names).toEqual(new Map([[1, 'Name']]))
  const search = (q: string) => searchHistory(db, 'done', q, names, 1)
  expect(await search('name')).toMatchObject({ rows: [{ id: 2 }], hasMore: true })
  expect(await search('vg10')).toMatchObject({ rows: [{ id: 2 }], hasMore: false })
  expect(await search('a;')).toMatchObject({ rows: [{ id: 1 }], hasMore: false })
  expect((await search('other')).rows).toEqual([])
  expect((await searchHistory(db, 'all', 'other', names, 1)).rows[0].id).toBe(3)
})

it('preserves stone positions, CSV bytes, missing client fallback and chronological order', async () => {
  expect(await stonePositions(db)).toEqual({ 1: { X: 1 }, 5: { X: 1, Y: 1 } })
  const ordered = [...records].sort((a, b) => +a.receivedAt - +b.receivedAt)
  expect(await loadSharpeningCSV(db)).toBe(buildSharpeningCSV(ordered, new Map([[1, 'Name']])))
})

it('counts only live updates strictly after backup', async () => {
  await db.settings.put({ key: 'firstLaunchAt', value: new Date(1).toISOString() })
  expect((await loadBackupState(db)).newRecords).toBe(5)
  await db.settings.put({ key: 'lastBackupAt', value: new Date(2).toISOString() })
  expect((await loadBackupState(db)).newRecords).toBe(3)
})

it('rolls back failed restore and purge and preserves photos, identity and the older batch', async () => {
  const batch = await softDeleteClient(db, 1)
  const group = (await listTrashGroups(db)).find(g => g.batchId === batch)!
  expect(group.client).toEqual({ name: 'Name' })
  expect(group.sharpenings).toHaveLength(3)
  expect(group.sharpenings[0]).toEqual({ knifeBrand: 'K' })
  vi.spyOn(db.sharpenings, 'update').mockRejectedValueOnce(new Error('restore'))
  await expect(restoreBatch(db, batch)).rejects.toThrow('restore')
  expect((await db.clients.get(1))?.deletedBatchId).toBe(batch)
  vi.spyOn(db.sharpenings, 'bulkDelete').mockRejectedValueOnce(new Error('purge'))
  await expect(purgeBatch(db, batch)).rejects.toThrow('purge')
  expect((await db.clients.get(1))?.deletedBatchId).toBe(batch)
  await restoreBatch(db, batch)
  const restored = await db.sharpenings.get(1)
  expect(restored).toMatchObject({ ...records[0], updatedAt: expect.any(Date) })
  expect(restored?.deletedAt).toBeUndefined()
  expect(restored?.deletedBatchId).toBeUndefined()
  expect(await db.sharpenings.get(4)).toEqual(records[3])
})

it('rolls back expiry on failure and purges only tombstones at or beyond the TTL', async () => {
  const now = new Date(+date + TRASH_TTL_MS)
  const fresh = { ...base, id: 6, deletedAt: new Date(+date + 1), deletedBatchId: 'fresh' }
  await db.sharpenings.add(fresh)
  vi.spyOn(db.sharpenings, 'bulkDelete').mockRejectedValueOnce(new Error('expiry'))
  await expect(purgeExpired(db, now)).rejects.toThrow('expiry')
  expect((await db.clients.get(2))?.deletedAt).toEqual(date)
  expect(await db.sharpenings.get(4)).toEqual(records[3])
  expect(await purgeExpired(db, now)).toBe(1)
  expect((await db.clients.get(2))?.deletedAt).toEqual(date)
  expect(await db.sharpenings.get(4)).toBeUndefined()
  expect(await db.sharpenings.toArray()).toEqual([...records.filter(r => !r.deletedAt), fresh])
})

it('rolls back the client and previous photo updates when soft deletion fails mid-batch', async () => {
  db.sharpenings.hook('updating', (_, id) => {
    if (id === 2) throw new Error('interrupted')
  })
  await expect(softDeleteClient(db, 1)).rejects.toThrow('interrupted')
  expect((await db.clients.get(1))?.deletedAt).toBeUndefined()
  expect(await db.sharpenings.toArray()).toEqual(records)
})

it('reads only one page for a frequently used knife on a synthetic photo dataset', async () => {
  const size = 240
  await db.sharpenings.bulkAdd(Array.from({ length: size }, (_, i) => ({
    ...base, clientId: 3, receivedAt: new Date(i), photosAfter: ['A'.repeat(65532) + String(i).padStart(4, '0')],
    deletedAt: i % 8 === 0 ? date : undefined,
  })))
  let reads = 0
  db.sharpenings.hook('reading', sh => { reads++; return sh })
  // Прежний запрос карточки клиента, включая сортировку перед пагинацией.
  const matches = await db.sharpenings.where('[clientId+knifeBrand]').equals([3, 'K']).primaryKeys()
  const expected = (await db.sharpenings.bulkGet(matches))
    .filter((sh): sh is Sharpening => !!sh && !sh.deletedAt)
    .sort((a, b) => +b.receivedAt - +a.receivedAt)
    .slice(100, 110).map(sh => sh.id)
  expect(reads).toBe(240)
  reads = 0
  const ids = await clientHistoryIds(db, 3, 'K')
  expect(ids).toHaveLength(210)
  const rows = await readPage(db, ids.slice(100, 110))
  expect(rows.map(sh => sh.id)).toEqual(expected)
  expect(reads).toBe(10)
})
