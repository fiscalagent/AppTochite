// node scripts/photo-storage-upgrade.mjs <synthetic-backup.json>
import assert from 'node:assert/strict'
import { statSync, statfsSync } from 'node:fs'
import { freemem, tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { build } from 'vite'
import puppeteer from 'puppeteer'

const fixture = process.argv[2] && resolve(process.argv[2])
assert(fixture, 'Pass a synthetic JSON fixture')
const bytes = statSync(fixture).size
const disk = statfsSync(tmpdir())
assert(bytes < 300e6 && freemem() > 1.5 * 2 ** 30 && disk.bavail * disk.bsize > 3 * 2 ** 30)

const bundle = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: 'error',
  plugins: [{
    name: 'photo-upgrade-lab',
    resolveId: id => id === 'photo-upgrade-lab' ? '\0photo-upgrade-lab' : null,
    load: id => id === '\0photo-upgrade-lab' ? `
      import { AppTochiteDB } from '/src/db/db'
      import { migrateSharpeningPhotoBatch, resumeSharpeningPhotoMigration } from '/src/db/migrateSharpeningPhotos'
      import { maybeCreatePreMigrationSnapshot } from '/src/db/preMigrationSnapshot'
      import { getSharpeningWithPhotos } from '/src/db/sharpeningPhotos'
      import { stonePositions } from '/src/db/sharpeningReads'
      import { performOPFSBackup, readOPFSBackup, restoreBackup, reviveDates } from '/src/utils/backup'
      Object.assign(window, { AppTochiteDB, migrateSharpeningPhotoBatch, resumeSharpeningPhotoMigration,
        maybeCreatePreMigrationSnapshot, getSharpeningWithPhotos, stonePositions, performOPFSBackup,
        readOPFSBackup, restoreBackup, reviveDates })
    ` : null,
  }],
  build: { write: false, rollupOptions: { input: 'photo-upgrade-lab' } },
})
const assets = new Map(bundle.output.map(x => ['/' + x.fileName, x]))
const entry = bundle.output.find(x => x.isEntry).fileName
const origin = 'http://localhost'
const url = origin + '/photo-upgrade-lab'
const browser = await puppeteer.launch({ pipe: true, args: ['--disable-background-networking'] })
try {
  const page = await browser.newPage()
  await page.setRequestInterception(true)
  page.on('request', request => {
    if (request.url() === url) return request.respond({ contentType: 'text/html',
      body: `<input type="file"><script type="module" src="/${entry}"></script>` })
    const requestUrl = new URL(request.url())
    const asset = requestUrl.origin === origin && assets.get(requestUrl.pathname)
    if (!asset || asset.type !== 'chunk') return request.abort()
    return request.respond({ contentType: 'text/javascript', body: asset.code })
  })
  await page.goto(url)
  await page.waitForFunction(() => window.AppTochiteDB)
  await (await page.$('input')).uploadFile(fixture)
  const setup = await page.evaluate(async () => {
    const backup = JSON.parse(await document.querySelector('input').files[0].text(), window.reviveDates)
    document.querySelector('input').value = ''
    const db = new window.AppTochiteDB('photo-upgrade-fixture', 11)
    window.fixtureDigest = async value => {
      const sorted = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
        : item)
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sorted))
      return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0')).join('')
    }
    await window.restoreBackup(db, backup)
    const hashes = []
    let photos = 0
    for (const row of backup.data.sharpenings) {
      hashes.push([row.id, await window.fixtureDigest(row)])
      photos += (row.photosBefore?.length ?? 0) + (row.photosAfter?.length ?? 0)
    }
    hashes.sort(([a], [b]) => a - b)
    const start = performance.now()
    const stats = await window.stonePositions(db)
    const statsBeforeMs = performance.now() - start
    db.close()
    return { hashes, photos, stats, statsBeforeMs }
  })
  console.log({ browser: await browser.version(), bytes, rows: setup.hashes.length, photos: setup.photos,
    statsBeforeMs: Math.round(setup.statsBeforeMs) })
  const outcome = await page.evaluate(async ({ hashes, stats }) => {
    async function verifySnapshot() {
      const snapshot = await window.readOPFSBackup()
      if (snapshot?.data.sharpenings.length !== hashes.length) throw Error('Wrong snapshot row count')
      for (let i = 0; i < hashes.length; i++) {
        if (await window.fixtureDigest(snapshot.data.sharpenings[i]) !== hashes[i][1]) throw Error('Snapshot differs')
      }
    }
    const start = performance.now()
    await window.maybeCreatePreMigrationSnapshot('photo-upgrade-fixture')
    const protectedMs = performance.now() - start
    await verifySnapshot()
    let db = new window.AppTochiteDB('photo-upgrade-fixture')
    await db.open()
    await window.migrateSharpeningPhotoBatch(db)
    db.close()
    db = new window.AppTochiteDB('photo-upgrade-fixture')
    await window.performOPFSBackup(db)
    await verifySnapshot()
    const resume = performance.now()
    await window.resumeSharpeningPhotoMigration(db)
    const resumeMs = performance.now() - resume
    const scan = performance.now()
    const output = await window.stonePositions(db)
    const statsAfterMs = performance.now() - scan
    if (await window.fixtureDigest(output) !== await window.fixtureDigest(stats)) throw Error('Statistics changed')
    for (const [id, hash] of hashes) {
      const row = await window.getSharpeningWithPhotos(db, id)
      if (await window.fixtureDigest(row) !== hash) throw Error('Stored sharpening differs')
    }
    await window.performOPFSBackup(db)
    await verifySnapshot()
    db.close()
    return { protectedMs, resumeMs, statsAfterMs }
  }, setup)
  console.log(Object.fromEntries(Object.entries(outcome).map(([name, value]) => [name, Math.round(value)])))
} finally {
  await browser.close()
}
