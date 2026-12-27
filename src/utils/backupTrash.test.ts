import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppTochiteDB, type Client, type Sharpening } from '../db/db'
import { getSharpeningPhotoTable } from '../db/sharpeningPhotos'
import { exportBackup, mergeBackup, restoreBackup, type BackupFile } from './backup'
import { parseBackup } from './backupImport'
import { purgeBatch, purgeExpired, restoreBatch, TRASH_TTL_MS } from './trash'

const created = new Date('2026-01-01')
const deleted = new Date('2026-02-01')
const newer = new Date('2026-02-02')
const expires = new Date(+deleted + TRASH_TTL_MS)
const trash = { deletedAt: deleted, deletedBatchId: 'client-batch', updatedAt: deleted }
const client = { id: 1, guid: 'client-a', name: 'Client A', isSelf: false, createdAt: created, updatedAt: created }
const otherClient = { ...client, id: 2, guid: 'client-b', name: 'Client B' }
const sharpening: Sharpening & { id: number } = {
  id: 1, guid: 'sharpening-a', clientId: client.id, knifeBrand: 'Mora', receivedAt: created, doneAt: created,
  status: 'done', updatedAt: created,
  photosBefore: ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'],
  photosAfter: ['data:image/jpeg;base64,CCCC', 'data:image/jpeg;base64,DDDD'],
}
const otherSharpening = { ...sharpening, id: 2, guid: 'sharpening-b', clientId: otherClient.id }
const initial: BackupFile['data'] = {
  clients: [client, otherClient], sharpenings: [sharpening, otherSharpening], stones: [],
  steels: [{ id: 1, name: 'VG10', isCustom: true, updatedAt: created }],
  knives: [], meta: [{ key: 'seedVersion', value: 10 }],
}

function backup(data: Partial<BackupFile['data']>): BackupFile {
  return { version: 2, exportedAt: newer.toISOString(), data: { ...initial, ...data } }
}

let db: AppTochiteDB
let clean: AppTochiteDB
beforeEach(() => {
  db = new AppTochiteDB(`test-trash-source-${crypto.randomUUID()}`)
  clean = new AppTochiteDB(`test-trash-restore-${crypto.randomUUID()}`)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all([db.delete(), clean.delete()])
})

async function expectRoundTrip(expected: BackupFile['data']) {
  const exported = parseBackup(JSON.stringify(await exportBackup(db)))
  await restoreBackup(clean, exported)
  expect(exported.data).toEqual(expected)
  expect((await exportBackup(clean)).data).toEqual(expected)
}

describe('merge and trash round trip', () => {
  const incomingClient = { ...client, id: otherClient.id, ...trash }
  const incomingSharpening = { ...sharpening, id: otherSharpening.id, clientId: incomingClient.id, ...trash }
  const incomingData = {
    clients: [incomingClient],
    steels: [{ ...initial.steels[0], id: 25, updatedAt: deleted }],
    meta: [{ key: 'remote-only', value: true }],
  }

  it.each(['missing', 'newer'] as const)('rolls back deletion with a %s local sharpening', async scenario => {
    const local = scenario === 'newer' ? { ...sharpening, updatedAt: newer } : sharpening
    const expected = { ...initial, sharpenings: [local, otherSharpening] }
    await restoreBackup(db, backup(expected))
    const photos = getSharpeningPhotoTable(db)!
    const beforePhotos = await photos.toArray()
    const incoming = backup({
      ...incomingData,
      sharpenings: [...(scenario === 'missing' ? [] : [incomingSharpening]),
        { ...otherSharpening, id: 3, clientId: 3, ...trash, photosAfter: ['data:image/jpeg;base64,EEEE'] }],
      clients: [...incomingData.clients, { ...otherClient, id: 3, updatedAt: deleted }],
    })

    const failure = await mergeBackup(db, incoming).catch((error: unknown) => error)
    await purgeExpired(db, expires)
    await expectRoundTrip(expected)
    expect(await photos.toArray()).toEqual(beforePhotos)
    expect(failure).toMatchObject({ reason: 'clientDeletionConflict' })
    await expect(mergeBackup(db, incoming)).rejects.toMatchObject({ reason: 'clientDeletionConflict' })
    await expectRoundTrip(expected)
  })

  it('merges a complete deletion with colliding IDs, repeats it and restores the local group', async () => {
    await restoreBackup(db, backup(initial))
    const incoming = backup({ ...incomingData, sharpenings: [incomingSharpening] })
    const expected = {
      ...initial,
      clients: [{ ...client, ...trash }, otherClient],
      sharpenings: [{ ...sharpening, ...trash }, otherSharpening],
      steels: [{ ...initial.steels[0], updatedAt: deleted }],
      meta: [...incomingData.meta, ...initial.meta!],
    }

    await expect(mergeBackup(db, incoming)).resolves.toEqual({ added: 0, updated: 3, skipped: 0 })
    await expectRoundTrip(expected)
    await expect(mergeBackup(db, incoming)).resolves.toEqual({ added: 0, updated: 0, skipped: 3 })
    await expectRoundTrip(expected)
    expect(await restoreBatch(db, trash.deletedBatchId)).toEqual({ blocked: 0 })
    const snapshot = (await exportBackup(db)).data
    expect(snapshot.clients[0]).toEqual({ ...client, updatedAt: expect.any(Date) })
    expect(snapshot.sharpenings[0]).toEqual({ ...sharpening, updatedAt: expect.any(Date) })
    await expectRoundTrip({
      ...expected,
      clients: [{ ...client, updatedAt: snapshot.clients[0].updatedAt }, otherClient],
      sharpenings: [{ ...sharpening, updatedAt: snapshot.sharpenings[0].updatedAt }, otherSharpening],
    })
  })

  it('skips an approved conflicting deletion and its sharpening batch while merging other records', async () => {
    const sibling = { ...sharpening, id: 3, guid: 'sharpening-sibling' }
    const incomingOtherClient = { ...otherClient, ...trash }
    const base = { ...initial, sharpenings: [...initial.sharpenings, sibling] }
    await restoreBackup(db, backup(base))
    const incoming = backup({
      ...incomingData,
      clients: [{ ...incomingClient, id: 5 }, incomingOtherClient],
      sharpenings: [
        { ...sibling, clientId: 5, ...trash },
        { ...otherSharpening, ...trash },
      ],
    })

    await expect(mergeBackup(db, incoming)).rejects.toMatchObject({
      reason: 'clientDeletionConflict', keepClientIds: [5], clients: [{ id: 1, name: client.name }],
    })
    await expectRoundTrip(base)
    await expect(mergeBackup(db, incoming, undefined, [5])).resolves.toEqual({
      added: 0, updated: 3, skipped: 2, keptClients: 1,
    })
    await expectRoundTrip({
      ...base,
      clients: [client, incomingOtherClient],
      sharpenings: [sharpening, { ...otherSharpening, ...trash }, sibling],
      steels: [{ ...base.steels[0], updatedAt: deleted }],
      meta: [...incomingData.meta, ...base.meta!],
    })
  })

  it('cannot keep a client who exists only as a deleted record in the incoming backup', async () => {
    await restoreBackup(db, backup(initial))
    const incoming = backup({
      clients: [{ ...incomingClient, id: 3, guid: 'new-deleted-client' }],
      sharpenings: [{ ...sharpening, id: 3, clientId: 3, guid: 'new-active-sharpening' }],
    })
    await expect(mergeBackup(db, incoming, undefined, [3])).rejects.toMatchObject({
      reason: 'clientDeletionConflict', keepClientIds: [], clients: [{ id: 3, name: incomingClient.name }],
    })
    await expectRoundTrip(initial)
  })
})

describe.each(['manual', 'automatic'] as const)('%s trash purge and round trip', mode => {
  const purge = () => mode === 'manual' ? purgeBatch(db, trash.deletedBatchId) : purgeExpired(db, expires)

  it.each(['active', 'ineligible'] as const)('keeps the client and photos while an %s sharpening remains', async state => {
    const trashedClient: Client = { ...client, ...trash }
    const ready = { ...sharpening, ...trash }
    const remaining = { ...otherSharpening, clientId: client.id, ...(state === 'active' ? {} : {
      ...trash,
      ...(mode === 'manual' ? { deletedBatchId: 'other-batch' } : { deletedAt: newer, updatedAt: newer }),
    }) }
    const expected = { ...initial, clients: [trashedClient, otherClient], sharpenings: [ready, remaining] }
    await restoreBackup(db, backup(expected))
    const photos = getSharpeningPhotoTable(db)!
    const beforePhotos = await photos.toArray()

    const result = await purge()
    expect(result).toEqual(mode === 'manual' ? { clientsRetained: 1 } : 1)
    expect(await photos.toArray()).toEqual(beforePhotos.filter(photo => photo.sharpeningId === remaining.id))
    await expectRoundTrip({ ...expected, sharpenings: [remaining] })

    await db.sharpenings.update(remaining.id, trash)
    const readyData = { ...expected, sharpenings: [{ ...remaining, ...trash }] }
    vi.spyOn(db.clients, 'bulkDelete').mockRejectedValueOnce(new Error('interrupted purge'))
    await expect(purge()).rejects.toThrow('interrupted purge')
    expect(await photos.toArray()).toEqual(beforePhotos.filter(photo => photo.sharpeningId === remaining.id))
    await expectRoundTrip(readyData)

    await purge()
    expect(await photos.count()).toBe(0)
    await expectRoundTrip({ ...expected, clients: [otherClient], sharpenings: [] })
  })
})

it('preserves legacy orphans through expiry and recovers links from a verified client record', async () => {
  const expected = {
    ...initial,
    sharpenings: [sharpening, { ...otherSharpening, clientId: client.id, ...trash }],
  }
  await restoreBackup(db, backup(expected))
  // Simulate an earlier version having already purged the client.
  await db.clients.delete(client.id)
  expect(await purgeExpired(db, expires)).toBe(0)
  expect(await restoreBatch(db, trash.deletedBatchId)).toEqual({ blocked: 1 })

  const original = JSON.stringify(await exportBackup(db))
  expect(() => parseBackup(original)).toThrow('Invalid backup client links')
  const repaired = parseBackup(original, true)
  expect(repaired.data.sharpenings).toEqual(expected.sharpenings)
  expect(repaired.data.clients).toEqual([otherClient])
  // The user has identified the original client in a known-good older copy.
  repaired.data.clients.push(client)
  await restoreBackup(clean, parseBackup(JSON.stringify(repaired)))
  expect((await exportBackup(clean)).data).toEqual(expected)
  expect((await exportBackup(db)).data).toEqual(parseBackup(original, true).data)
})
