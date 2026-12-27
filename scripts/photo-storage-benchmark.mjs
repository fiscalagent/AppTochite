// node scripts/photo-storage-benchmark.mjs <synthetic-backup.json> atomic|batched|resume
import assert from 'node:assert/strict'
import { statSync, statfsSync } from 'node:fs'
import { freemem, tmpdir } from 'node:os'
import { resolve } from 'node:path'
import puppeteer from 'puppeteer'

const fixture = process.argv[2] && resolve(process.argv[2])
const mode = process.argv[3]
assert(fixture && ['atomic', 'batched', 'resume'].includes(mode), 'Pass a synthetic JSON fixture and atomic, batched or resume')
const bytes = statSync(fixture).size
const disk = statfsSync(tmpdir())
assert(bytes < 300e6 && freemem() > 1.5 * 2 ** 30 && disk.bavail * disk.bsize > 3 * 2 ** 30)

const browser = await puppeteer.launch({ pipe: true, args: ['--disable-background-networking'] })
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(90_000)
  await page.setRequestInterception(true)
  page.on('request', request => request.url() === 'http://localhost/photo-storage-lab'
    ? request.respond({ contentType: 'text/html', body: '<input type="file">' })
    : request.abort())
  await page.goto('http://localhost/photo-storage-lab')
  await page.addScriptTag({ path: resolve('node_modules/dexie/dist/dexie.js') })
  await (await page.$('input')).uploadFile(fixture)
  console.log('Preparing synthetic database', { bytes, mode, browser: await browser.version() })
  const setup = await page.evaluate(async () => {
    const data = JSON.parse(await document.querySelector('input').files[0].text()).data
    document.querySelector('input').value = ''
    const db = new window.Dexie('photo-storage-lab')
    db.version(11).stores({ sharpenings: '++id', settings: 'key' })
    window.fixtureDigest = async value => {
      const sorted = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
        : item)
      const bytes = new TextEncoder().encode(sorted)
      const hash = await crypto.subtle.digest('SHA-256', bytes)
      return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('')
    }
    const hashes = []
    let photos = 0
    for (const row of data.sharpenings) {
      await db.sharpenings.add(row)
      hashes.push([row.id, await window.fixtureDigest(row)])
      photos += (row.photosBefore?.length ?? 0) + (row.photosAfter?.length ?? 0)
    }
    db.close()
    return { hashes, photos, usage: (await navigator.storage.estimate()).usage }
  })

  const cdp = await page.createCDPSession()
  await cdp.send('HeapProfiler.collectGarbage')
  let peakHeap = 0
  const timer = setInterval(async () => {
    const metrics = await page.metrics().catch(() => null)
    if (metrics) peakHeap = Math.max(peakHeap, metrics.JSHeapUsedSize)
  }, 50)
  const timing = await page.evaluate(async mode => {
    function openSchema() {
      const database = new window.Dexie('photo-storage-lab')
      database.version(11).stores({ sharpenings: '++id', settings: 'key' })
      const version = database.version(12).stores({ sharpeningPhotos: '[sharpeningId+group+position]' })
      return { database, version }
    }
    const { database, version } = openSchema()
    let db = database
    async function batch(records, photos, ids) {
      for (const id of ids) {
        const row = await records.get(id)
        const { photosBefore, photosAfter, ...metadata } = row
        const copies = []
        for (const [group, values] of Object.entries({ photosBefore, photosAfter })) {
          if (values !== undefined) {
            values.forEach((value, position) => copies.push({ sharpeningId: id, group, position, value }))
            // Сохраняет различие между пустым массивом и отсутствующим полем.
            if (!values.length) copies.push({ sharpeningId: id, group, position: -1 })
          }
        }
        if (copies.length) {
          await photos.bulkAdd(copies)
          await records.put(metadata)
        }
      }
    }
    if (mode === 'atomic') version.upgrade(async tx => {
      const records = tx.table('sharpenings')
      await batch(records, tx.table('sharpeningPhotos'), await records.toCollection().primaryKeys())
    })
    const start = performance.now()
    await db.open()
    if (mode !== 'atomic') {
      const ids = await db.sharpenings.toCollection().primaryKeys()
      const progressKey = 'photoMigrationLastId'
      const move = (keys, fail) => db.transaction('rw', db.sharpenings, db.sharpeningPhotos, db.settings, async () => {
        await batch(db.sharpenings, db.sharpeningPhotos, keys)
        await db.settings.put({ key: progressKey, value: keys.at(-1) })
        if (fail) throw fail
      })
      if (mode === 'resume') {
        if (ids.length < 16) throw new Error('Resume verification requires at least 16 records')
        await move(ids.slice(0, 8))
        const photosAfterFirstCommit = await db.sharpeningPhotos.count()
        const fail = new DOMException('Injected quota failure', 'QuotaExceededError')
        try {
          await move(ids.slice(8, 16), fail)
          throw new Error('Expected the second batch to abort')
        } catch (error) {
          if (error?.name !== fail.name || !error.message.includes(fail.message)) {
            throw new Error(`Expected injected quota failure, got ${error?.name}: ${error?.message}`)
          }
        }
        db.close()
        db = openSchema().database
        await db.open()
        if (await db.sharpeningPhotos.count() !== photosAfterFirstCommit) throw new Error('Aborted batch left photos')
        if ((await db.settings.get(progressKey))?.value !== ids[7]) throw new Error('Aborted batch advanced migration')
      }
      const lastId = (await db.settings.get(progressKey))?.value ?? -Infinity
      const remaining = ids.filter(id => id > lastId)
      for (let offset = 0; offset < remaining.length; offset += 8) {
        await move(remaining.slice(offset, offset + 8))
      }
    }
    const ms = performance.now() - start
    const usage = (await navigator.storage.estimate()).usage
    db.close()
    return { ms, usage }
  }, mode).finally(() => clearInterval(timer))
  const verified = await page.evaluate(async hashes => {
    const db = new window.Dexie('photo-storage-lab')
    await db.open()
    if (await db.table('sharpenings').count() !== hashes.length) return false
    for (const [id, expected] of hashes) {
      const row = await db.table('sharpenings').get(id)
      if (row.photosBefore !== undefined || row.photosAfter !== undefined) return false
      const photos = await db.table('sharpeningPhotos').where('sharpeningId').equals(id).toArray()
      for (const { group, position, value } of photos) {
        row[group] ??= []
        if (position >= 0) row[group][position] = value
      }
      if (await window.fixtureDigest(row) !== expected) return false
    }
    db.close()
    return true
  }, setup.hashes)
  assert(verified, 'Contents changed after migration')
  console.log({ mode, bytes, rows: setup.hashes.length, photos: setup.photos,
    migrationMs: Math.round(timing.ms), sampledHeapMiB: Math.round(peakHeap / 2 ** 20),
    usageBeforeMiB: Math.round(setup.usage / 2 ** 20), usageAfterMiB: Math.round(timing.usage / 2 ** 20) })
} finally {
  await browser.close()
}
