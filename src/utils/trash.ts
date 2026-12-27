import type { AppTochiteDB, Client, Sharpening } from '../db/instance'
import { getSharpeningPhotoTable, photosForSharpening } from '../db/sharpeningPhotos'
import { uuid } from './uuid'

export const TRASH_TTL_MS = 3 * 24 * 60 * 60 * 1000

export async function softDeleteClient(database: AppTochiteDB, clientId: number): Promise<string> {
  const batchId = uuid()
  const now = new Date()
  await database.transaction('rw', [database.clients, database.sharpenings], async () => {
    // Инвариант БД: нулевой клиент «Я» (isSelf) не удаляется. UI прячет кнопку
    // удаления для него — это защита на случай прямого вызова (например, voice-пути).
    const client = await database.clients.get(clientId)
    if (!client || client.isSelf) return
    await database.clients.update(clientId, { deletedAt: now, deletedBatchId: batchId, updatedAt: now })
    const ids = await database.sharpenings.where('clientId').equals(clientId).primaryKeys()
    for (const id of ids) {
      await database.sharpenings.where(':id').equals(id).modify(sh => {
        if (sh.deletedAt) return false
        sh.deletedAt = sh.updatedAt = now
        sh.deletedBatchId = batchId
      })
    }
  })
  return batchId
}

export async function softDeleteSharpening(database: AppTochiteDB, sharpeningId: number): Promise<string> {
  const batchId = uuid()
  const now = new Date()
  await database.sharpenings.update(sharpeningId, { deletedAt: now, deletedBatchId: batchId, updatedAt: now })
  return batchId
}

// deletedBatchId не индексирован. Не меняем индекс deletedAt во время обхода.
// Список ключей собирается внутри той же транзакции, что и запись.
async function batchKeys(database: AppTochiteDB, batchId: string) {
  const clients: number[] = []
  const sharpenings: { id: number; clientId: number }[] = []
  await database.clients.where('deletedAt').above(new Date(0)).each(c => {
    if (c.deletedBatchId === batchId && c.id != null) clients.push(c.id)
  })
  await database.sharpenings.where('deletedAt').above(new Date(0)).each(s => {
    if (s.deletedBatchId === batchId && s.id != null) sharpenings.push({ id: s.id, clientId: s.clientId })
  })
  return { clients, sharpenings }
}

export async function restoreBatch(database: AppTochiteDB, batchId: string): Promise<{ blocked: number }> {
  const changes = { deletedAt: undefined, deletedBatchId: undefined, updatedAt: new Date() }
  return database.transaction('rw', [database.clients, database.sharpenings], async () => {
    const { clients, sharpenings } = await batchKeys(database, batchId)
    for (const id of clients) await database.clients.update(id, changes)
    let blocked = 0
    const active = new Map<number, boolean>()
    for (const { id, clientId } of sharpenings) {
      if (!active.has(clientId)) {
        const client = await database.clients.get(clientId)
        active.set(clientId, !!client && !client.deletedAt)
      }
      if (!active.get(clientId)) blocked++
      else await database.sharpenings.update(id, changes)
    }
    return { blocked }
  })
}

async function purgeRecords(
  database: AppTochiteDB,
  select: () => Promise<{ clients: number[]; sharpenings: number[] }>,
) {
  const photos = getSharpeningPhotoTable(database)
  const tables = [database.clients, database.sharpenings]
  return database.transaction('rw', photos ? [...tables, photos] : tables, async () => {
    const { clients, sharpenings } = await select()
    if (photos) for (const id of sharpenings) await photosForSharpening(photos, id).delete()
    await database.sharpenings.bulkDelete(sharpenings)

    const removableClients: number[] = []
    for (const id of clients) {
      if (await database.sharpenings.where('clientId').equals(id).limit(1).count() === 0) removableClients.push(id)
    }
    await database.clients.bulkDelete(removableClients)
    return {
      clientsRetained: clients.length - removableClients.length,
      deleted: removableClients.length + sharpenings.length,
    }
  })
}

export async function purgeBatch(database: AppTochiteDB, batchId: string): Promise<{ clientsRetained: number }> {
  const { clientsRetained } = await purgeRecords(database, async () => {
    const { clients, sharpenings } = await batchKeys(database, batchId)
    return { clients, sharpenings: sharpenings.map(row => row.id) }
  })
  return { clientsRetained }
}

export async function purgeExpired(database: AppTochiteDB, now: Date = new Date()): Promise<number> {
  const threshold = new Date(now.getTime() - TRASH_TTL_MS)
  const { deleted } = await purgeRecords(database, async () => {
    const clients = await database.clients.where('deletedAt').between(new Date(0), threshold, true, true).primaryKeys()
    const expired: { id: number; clientId: number }[] = []
    await database.sharpenings.where('deletedAt').between(new Date(0), threshold, true, true).each(row => {
      if (row.id != null) expired.push({ id: row.id, clientId: row.clientId })
    })
    // Keep legacy orphans available for recovery until the user acts.
    const clientIds = [...new Set(expired.map(row => row.clientId))]
    const existing = new Set(await database.clients.where(':id').anyOf(clientIds).primaryKeys())
    return { clients, sharpenings: expired.filter(row => existing.has(row.clientId)).map(row => row.id) }
  })
  return deleted
}

export interface TrashGroup {
  batchId: string
  deletedAt: Date
  expiresAt: Date
  client?: Pick<Client, 'name'>
  sharpenings: Pick<Sharpening, 'knifeBrand'>[]
}

export async function listTrashGroups(database: AppTochiteDB): Promise<TrashGroup[]> {
  const map = new Map<string, TrashGroup>()
  await database.clients.where('deletedAt').above(new Date(0)).each(c => {
    if (!c.deletedBatchId || !c.deletedAt) return
    const g: TrashGroup = map.get(c.deletedBatchId) ?? {
      batchId: c.deletedBatchId,
      deletedAt: c.deletedAt,
      expiresAt: new Date(c.deletedAt.getTime() + TRASH_TTL_MS),
      sharpenings: [],
    }
    g.client = { name: c.name }
    if (c.deletedAt < g.deletedAt) g.deletedAt = c.deletedAt
    map.set(c.deletedBatchId, g)
  })
  await database.sharpenings.where('deletedAt').above(new Date(0)).each(s => {
    if (!s.deletedBatchId || !s.deletedAt) return
    const g: TrashGroup = map.get(s.deletedBatchId) ?? {
      batchId: s.deletedBatchId,
      deletedAt: s.deletedAt,
      expiresAt: new Date(s.deletedAt.getTime() + TRASH_TTL_MS),
      sharpenings: [],
    }
    g.sharpenings.push({ knifeBrand: s.knifeBrand })
    if (s.deletedAt < g.deletedAt) g.deletedAt = s.deletedAt
    map.set(s.deletedBatchId, g)
  })
  for (const g of map.values()) {
    g.expiresAt = new Date(g.deletedAt.getTime() + TRASH_TTL_MS)
  }
  return Array.from(map.values()).sort((a, b) => b.deletedAt.getTime() - a.deletedAt.getTime())
}
