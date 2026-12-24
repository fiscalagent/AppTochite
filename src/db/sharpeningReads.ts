import Dexie from 'dexie'
import type { AppTochiteDB, SharpeningStatus } from './db'
import type { PhotoGroup, StoredSharpening } from './sharpeningPhotos'

// Индекс содержит только записи с заданной датой удаления.
export function countLive(db: AppTochiteDB, name: 'clients' | 'sharpenings') {
  const table = db.table(name)
  return db.transaction('r', table, async () =>
    await table.count() - await table.orderBy('deletedAt').count())
}

async function deletedIds(db: AppTochiteDB) {
  return new Set<number>(await db.sharpenings.orderBy('deletedAt').primaryKeys())
}

export function clientCounts(db: AppTochiteDB) {
  return db.transaction('r', db.sharpenings, async () => {
    const deleted = await deletedIds(db)
    const counts = new Map<number, { count: number; accepted: number; done: number }>()
    await db.sharpenings.orderBy('[clientId+status]').eachKey((key, cursor) => {
      if (deleted.has(cursor.primaryKey)) return
      const [id, status] = key as [number, SharpeningStatus]
      const c = counts.get(id) ?? { count: 0, accepted: 0, done: 0 }
      c.count++
      if (status === 'accepted' || status === 'done') c[status]++
      counts.set(id, c)
    })
    return counts
  })
}

export function knifeFrequency(db: AppTochiteDB, clientId: number) {
  return db.transaction('r', db.sharpenings, async () => {
    const deleted = await deletedIds(db)
    const freq = new Map<string, number>()
    await db.sharpenings.where('[clientId+knifeBrand]')
      .between([clientId, Dexie.minKey], [clientId, Dexie.maxKey])
      .eachKey((key, cursor) => {
        if (deleted.has(cursor.primaryKey)) return
        const [, brand] = key as [number, string]
        freq.set(brand, (freq.get(brand) ?? 0) + 1)
      })
    return freq
  })
}

export function clientHistoryIds(db: AppTochiteDB, clientId: number, knife: string | null) {
  return db.transaction('r', db.sharpenings, async () => {
    const deleted = await deletedIds(db)
    const dates = db.sharpenings.where('[clientId+receivedAt]')
      .between([clientId, Dexie.minKey], [clientId, Dexie.maxKey])
    if (!knife) return (await dates.primaryKeys()).reverse().filter(id => !deleted.has(id))

    // При равных датах прежняя стабильная сортировка по ножу сохраняла
    // возрастающий id из индекса брендов. Без фильтра порядок обратный.
    const matches = new Set(await db.sharpenings.where('[clientId+knifeBrand]')
      .equals([clientId, knife]).primaryKeys())
    const rows: { id: number; time: number }[] = []
    if (matches.size) {
      await dates.eachKey((key, cursor) => {
        const id = cursor.primaryKey
        if (matches.has(id) && !deleted.has(id)) {
          const [, date] = key as [number, Date]
          rows.push({ id, time: new Date(date).getTime() })
        }
      })
    }
    return rows.sort((a, b) => b.time - a.time || a.id - b.id).map(r => r.id)
  })
}

function summary(sh: StoredSharpening) {
  const { id, clientId, knifeBrand, receivedAt, price, status } = sh
  let thumbGroup: PhotoGroup | undefined
  if (sh.photoCounts?.photosAfter) thumbGroup = 'photosAfter'
  else if (sh.photoCounts?.photosBefore) thumbGroup = 'photosBefore'
  return { id, clientId, knifeBrand, receivedAt, price, status,
    thumb: sh.photosAfter?.[0] ?? sh.photosBefore?.[0], thumbGroup }
}

export async function readPage(db: AppTochiteDB, ids: number[]) {
  if (!ids.length) return []
  const rows = await db.sharpenings.bulkGet(ids)
  return rows.flatMap(sh => sh && !sh.deletedAt ? [summary(sh)] : [])
}

export async function clientNames(db: AppTochiteDB) {
  const names = new Map<number, string>()
  await db.clients.each(c => {
    if (!c.deletedAt) names.set(c.id!, c.name)
  })
  return names
}

export async function stonePositions(db: AppTochiteDB) {
  const byPos: Record<number, Record<string, number>> = {}
  await db.sharpenings.each(sh => {
    if (sh.deletedAt || !sh.stones?.length) return
    const maxOrder = Math.max(...sh.stones.map(s => s.order))
    for (const stone of sh.stones) {
      const pos = stone.order === maxOrder || stone.order >= 5 ? 5 : stone.order
      const counts = byPos[pos] ??= Object.create(null)
      counts[stone.name] = (counts[stone.name] ?? 0) + 1
    }
  })
  return byPos
}

type Filter = 'all' | SharpeningStatus

function historyOrder(db: AppTochiteDB, filter: Filter) {
  return filter === 'all'
    ? db.sharpenings.orderBy('receivedAt').reverse()
    : db.sharpenings.where('[status+receivedAt]')
      .between([filter, Dexie.minKey], [filter, Dexie.maxKey]).reverse()
}

export function historyCounts(db: AppTochiteDB) {
  return db.transaction('r', db.sharpenings, async () => {
    const deleted = await deletedIds(db)
    const all = await db.sharpenings.count() - deleted.size
    const doneQuery = db.sharpenings.where('status').equals('done')
    const done = deleted.size
      ? (await doneQuery.primaryKeys()).filter(id => !deleted.has(id)).length
      : await doneQuery.count()
    return { all, done, accepted: all - done }
  })
}

export function historyKeys(db: AppTochiteDB, filter: Filter, limit: number) {
  return db.transaction('r', db.sharpenings, async () => {
    const deleted = await deletedIds(db)
    const keys: { id: number; receivedAt: Date }[] = []
    // Даже если вся корзина попала в начало индекса, живых ключей хватит.
    await historyOrder(db, filter).limit(limit + deleted.size).eachKey((key, cursor) => {
      if (keys.length >= limit || deleted.has(cursor.primaryKey)) return
      const receivedAt = (filter === 'all' ? key : (key as [string, Date])[1]) as Date
      keys.push({ id: cursor.primaryKey, receivedAt })
    })
    return keys
  })
}

export async function searchHistory(
  db: AppTochiteDB, filter: Filter, query: string, names: Map<number, string>, limit: number,
) {
  const rows: (ReturnType<typeof summary> & { comment?: string })[] = []
  let hasMore = false
  await historyOrder(db, filter).filter(sh => !sh.deletedAt && (
    sh.knifeBrand.toLowerCase().includes(query) ||
    (names.get(sh.clientId) ?? '—').toLowerCase().includes(query) ||
    !!sh.steel?.toLowerCase().includes(query) ||
    !!sh.comment?.toLowerCase().includes(query)
  )).limit(limit + 1).each(sh => {
    if (rows.length === limit) hasMore = true
    else rows.push({ ...summary(sh), comment: sh.comment })
  })
  return { rows, hasMore }
}
