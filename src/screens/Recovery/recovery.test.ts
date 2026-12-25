import { describe, expect, it } from 'vitest'
import { AppTochiteDB } from '../../db/db'
import { getSharpeningWithPhotos } from '../../db/sharpeningPhotos'
import { restoreBackup } from '../../utils/backup'
import { inspectDevice, parseRecovery } from './recovery'

const date = '2026-02-01T10:00:00.000Z'
const row = { id: 1, clientId: 7, knifeBrand: 'Test', receivedAt: date, status: 'accepted', photosBefore: ['data:image/jpeg;base64,AAAA'] }
const data = { clients: [{ id: 7, name: 'Test', createdAt: date, isSelf: false }], sharpenings: [row], stones: [], steels: [], knives: [] }
function parse(changes: object, version = 2) {
  return parseRecovery(JSON.stringify({ version, exportedAt: date, data: { ...data, ...changes } }))
}

describe('isolated recovery', () => {
  it.each([1, 2])('reads counts and restores version %i with links, photos and dates', async version => {
    const db = new AppTochiteDB('recovery-test-' + crypto.randomUUID())
    try {
      await expect(inspectDevice(db)).rejects.toThrow()
      await db.clients.add({ name: 'Previous', isSelf: true, createdAt: new Date() })
      await expect(inspectDevice(db)).resolves.toEqual([1, 0])
      await restoreBackup(db, parse({}, version))
      expect(await getSharpeningWithPhotos(db, 1)).toMatchObject({ ...row, receivedAt: new Date(date) })
      expect(await db.clients.get(7)).toMatchObject({ name: 'Test' })
    } finally { await db.delete() }
  })

  it('rejects broken, empty and ambiguous copies before opening device data', () => {
    for (const changes of [
      { clients: [] }, { sharpenings: [] }, { sharpenings: [row, row] },
      { sharpenings: [{ ...row, clientId: 8 }] }, { sharpenings: [{ ...row, photosAfter: [null] }] },
      { sharpenings: [{ ...row, receivedAt: 'bad' }] }, { meta: [{ key: 'a' }, { key: 'a' }] },
    ]) expect(() => parse(changes)).toThrow()
    expect(() => parse({}, 3)).toThrow()
    expect(() => parseRecovery('{')).toThrow()
  })
})
