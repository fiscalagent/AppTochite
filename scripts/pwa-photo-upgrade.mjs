// node scripts/pwa-photo-upgrade.mjs <published-pwa-dir> <candidate-dir> <synthetic-backup.json>
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import puppeteer from 'puppeteer'

const [release, candidate, fixture] = process.argv.slice(2).map(p => resolve(p))
assert(fixture, 'Pass the published build, candidate build and synthetic fixture')
const chrome = process.env.APPTOCHITE_CHROME
const profile = await mkdtemp(join(tmpdir(), 'apptochite-pwa-profile-'))
const prefix = '/AppTochite/'
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
}
let serving = release
let offline = false
let offlineRequests = 0
const server = createServer(async (req, res) => {
  if (offline) {
    offlineRequests++
    req.socket.destroy()
    return
  }
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname.slice(prefix.length)
  res.setHeader('Cache-Control', 'no-store')
  try {
    assert(url.pathname.startsWith(prefix) && !path.includes('..'))
    const root = path === 'sw.js' && url.search === '?legacy' ? release : serving
    const file = extname(path) ? path : 'index.html'
    const body = await readFile(join(root, file))
    res.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream')
    res.end(body)
  } catch {
    res.writeHead(404).end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
const app = origin + prefix
const legacyScope = app + '__legacy__/'
const hash = data => createHash('sha256').update(data).digest('hex')
async function entry(dir) {
  const html = await readFile(join(dir, 'index.html'), 'utf8')
  return html.match(/src="(\/AppTochite\/assets\/index-[^"]+\.js)"/)[1]
}
const oldEntry = await entry(release)
const newEntry = await entry(candidate)
assert.notEqual(oldEntry, newEntry)
console.log({ profile, oldEntry, newEntry, fixtureBytes: (await stat(fixture)).size,
  releaseWorker: hash(await readFile(join(release, 'sw.js'))),
  candidateWorker: hash(await readFile(join(candidate, 'sw.js'))) })

async function waitFor(test, label) {
  for (let i = 0; i < 240; i++) {
    const value = await test()
    if (value) return value
    await delay(500)
  }
  throw Error('Timed out: ' + label)
}

async function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('AppTochiteDB')
    request.onupgradeneeded = () => request.transaction.abort()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// Runs in a page or worker. Hash each row to bound transient memory.
async function summarize(rows, clients) {
  const sortedJson = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  const digest = async value => {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sortedJson(value)))
    return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('')
  }
  const ids = new Set(clients.map(client => client.id))
  const hashes = []
  let photoCount = 0
  let linked = 0
  for await (const row of rows) {
    photoCount += (row.photosBefore?.length ?? 0) + (row.photosAfter?.length ?? 0)
    if (ids.has(row.clientId)) linked++
    hashes.push([row.id, await digest(row)])
  }
  hashes.sort(([a], [b]) => a - b)
  return { rows: hashes.length, photoCount, linked, hash: await digest(hashes),
    clients: await digest(clients.sort((a, b) => a.id - b.id)) }
}

const helpers = [openDatabase, summarize].map(fn => fn.toString()).join('\n')
async function databaseSnapshot(expectedVersion, separated) {
  const db = await openDatabase()
  const get = (store, key) => new Promise((resolve, reject) => {
    const table = db.transaction(store).objectStore(store)
    const request = key === undefined ? table.getAll() : key === 'keys' ? table.getAllKeys() : table.get(key)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    if (db.version !== expectedVersion) throw Error('Unexpected IndexedDB version ' + db.version)
    const keys = await get('sharpenings', 'keys')
    const photoKeys = separated ? await get('sharpeningPhotos', 'keys') : []
    let readPhotos = 0
    async function* rows() {
      for (const id of keys) {
        const row = await get('sharpenings', id)
        if (separated) {
          if (row.photosBefore || row.photosAfter) throw Error('Embedded photos remained')
          for (const [group, count] of Object.entries(row.photoCounts ?? {})) {
            row[group] = []
            for (let i = 0; i < count; i++) {
              const photo = await get('sharpeningPhotos', [id, group, i])
              row[group].push(photo.value)
              readPhotos++
            }
          }
          delete row.photoCounts
        }
        yield row
      }
    }
    const result = await summarize(rows(), await get('clients'))
    if (separated && readPhotos !== photoKeys.length) throw Error('Orphaned photo records')
    return result
  } finally {
    db.close()
  }
}

async function slots(separated, inspect) {
  let root = await navigator.storage.getDirectory()
  if (separated) {
    try { root = await root.getDirectoryHandle('apptochite-auto-separated-photos') }
    catch (e) { if (e.name === 'NotFoundError') return null; throw e }
  }
  const files = []
  for (const name of ['apptochite-auto.json', 'apptochite-auto-alt.json']) {
    try {
      const stamp = JSON.parse(await (await (await root.getFileHandle(name + '.commit')).getFile()).text())
      const file = await (await root.getFileHandle(name)).getFile()
      if (stamp.size === file.size && stamp.lastModified === file.lastModified) files.push({ name, stamp, file })
    } catch (e) { if (e.name !== 'NotFoundError' && !(e instanceof SyntaxError)) throw e }
  }
  files.sort((a, b) => b.stamp.generation - a.stamp.generation)
  if (!files.length) return null
  const { name, stamp, file } = files[0]
  if (!inspect) return { name, ...stamp }
  const snapshot = JSON.parse(await file.text())
  if (snapshot.version !== 2) throw Error('Unexpected backup version')
  return { name, ...stamp, comment: snapshot.data.sharpenings[0].comment,
    data: await summarize(snapshot.data.sharpenings, snapshot.data.clients) }
}

// Evaluate the test readers in the real origin without adding code to either build.
function readIn(context, fn, ...args) {
  return context.evaluate(`${helpers}\n(${fn.toString()})(...${JSON.stringify(args)})`)
}

// Add distinct second images and stones to exercise order and nonempty statistics.
async function prepareFixture() {
  const db = await openDatabase()
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sharpenings', 'readwrite')
      const store = tx.objectStore('sharpenings')
      const request = store.getAll(undefined, 2)
      request.onsuccess = () => {
        const [first, second] = request.result
        first.photosBefore.push(second.photosBefore[0])
        first.photosAfter.push(second.photosAfter[0])
        first.stones = [{ order: 1, name: 'Lab stone 1' }, { order: 2, name: 'Lab stone 2' }]
        store.put(first)
      }
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

async function markBackup(comment) {
  const db = await openDatabase()
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('sharpenings', 'readwrite')
      const request = tx.objectStore('sharpenings').openCursor()
      request.onsuccess = () => {
        const row = request.result.value
        row.comment = comment
        row.updatedAt = new Date()
        request.result.update(row)
      }
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

const button = name => '::-p-aria(' + name + '[role="button"])'
async function waitForHistory(page) {
  try {
    await page.waitForFunction(() => document.querySelectorAll('a[href*="/sharpenings/"]').length >= 10,
      { polling: 100 })
  } catch (error) {
    const state = await page.evaluate(() => ({
      path: location.pathname, visibility: document.visibilityState,
      count: document.querySelectorAll('a[href*="/sharpenings/"]').length,
      text: document.body.innerText.slice(0, 300),
    }))
    throw new Error('History did not render: ' + JSON.stringify(state), { cause: error })
  }
}

async function measure(page) {
  const result = { history: [], statistics: [] }
  for (let sample = 0; sample < 3; sample++) {
    let start = performance.now()
    await page.goto(app + 'history', { waitUntil: 'domcontentloaded' })
    await waitForHistory(page)
    result.history.push(Math.round(performance.now() - start))
    const ids = await page.$$eval('a[href*="/sharpenings/"]', links => links.slice(0, 10).map(link => link.pathname))
    if (result.ids) assert.deepEqual(result.ids, ids)
    result.ids = ids
    start = performance.now()
    await page.goto(app + 'reference/stones', { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('button[class*="iconBtn"]')
    await page.$$eval('button[class*="iconBtn"]', buttons => buttons[1].click())
    await page.waitForSelector('[title="Lab stone 1"]')
    result.statistics.push(Math.round(performance.now() - start))
  }
  return result
}

let browser
let browserCDP
let registeredApp = false
try {
  browser = await puppeteer.launch({
    executablePath: chrome, userDataDir: profile, headless: false,
    args: ['--enable-devtools-pwa-handler', '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  console.log(await browser.version())
  browserCDP = await browser.target().createCDPSession()
  const [control] = await browser.pages()
  const cdp = await control.createCDPSession()
  const registrations = new Map()
  cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: updates }) => {
    for (const registration of updates) registrations.set(registration.scopeURL, registration.registrationId)
  })
  await control.goto(app)
  await cdp.send('ServiceWorker.enable')
  await control.waitForFunction(() => navigator.serviceWorker.controller)
  await browserCDP.send('PWA.install', { manifestId: app, installUrlOrBundleUrl: app })
  registeredApp = true
  await browserCDP.send('PWA.getOsAppState', { manifestId: app })
  await browserCDP.send('PWA.changeAppUserSettings', { manifestId: app, displayMode: 'standalone' })

  async function launch() {
    await browserCDP.send('PWA.launch', { manifestId: app })
    return waitFor(async () => {
      for (const page of await browser.pages()) {
        if (page === control || !page.url().startsWith(app)) continue
        if (await page.evaluate(() => matchMedia('(display-mode: standalone)').matches
          && !!navigator.serviceWorker.controller).catch(() => false)) return page
      }
    }, 'standalone window with a controller')
  }
  async function expectEntry(page, expected) {
    await page.waitForFunction(src => document.querySelector('script[type="module"][src]')?.getAttribute('src') === src, {}, expected)
  }
  async function worker(scope, url) {
    await cdp.send('ServiceWorker.startWorker', { scopeURL: scope })
    const target = await browser.waitForTarget(t => t.type() === 'service_worker' && t.url() === url)
    return target.worker()
  }
  async function sync(scope, context) {
    assert.equal(await context.evaluate(async () => (await self.clients.matchAll({
      type: 'window', includeUncontrolled: true,
    })).length), 0)
    const registrationId = await waitFor(() => registrations.get(scope), 'worker registration')
    await cdp.send('ServiceWorker.dispatchPeriodicSyncEvent', { origin, registrationId, tag: 'backup-sync' })
  }

  let installed = await launch()
  installed.on('pageerror', error => console.error('Installed PWA:', error.message))
  await installed.setViewport({ width: 800, height: 600 })
  for (const page of await browser.pages()) {
    if (page !== installed && page !== control && page.url().startsWith(app)) await page.close()
  }
  console.log('2.12.0 installed and launched in standalone mode')
  await installed.goto(app + 'backup')
  await expectEntry(installed, oldEntry)
  const input = await installed.waitForSelector('input[type="file"][accept*="json"]')
  await input.uploadFile(fixture)
  await installed.waitForSelector(button('Заменить всё'), { timeout: 120_000 })
  await installed.click(button('Заменить всё'))
  await installed.waitForFunction(() => document.body.innerText.includes('Заменить все данные?'))
  await installed.$$eval('button', buttons => buttons.filter(b => b.textContent.trim() === 'Заменить всё').at(-1).click())
  await waitFor(() => installed.evaluate(async () => {
    if (document.body.innerText.includes('Восстановление…')) return false
    return !Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === 'Заменить всё')
  }), 'JSON restore')
  await readIn(installed, prepareFixture)
  const baseline = await readIn(installed, databaseSnapshot, 110, false)
  assert.equal(baseline.rows, 339)
  assert.equal(baseline.linked, 339)
  assert.equal(baseline.photoCount, 680)
  console.log({ baseline })
  const before = await measure(installed)
  console.log({ before: { history: before.history, statistics: before.statistics }, firstIds: before.ids.slice(0, 3) })
  await installed.evaluate(async () => {
    const registration = await navigator.serviceWorker.register('/AppTochite/sw.js?legacy', { scope: '/AppTochite/__legacy__/' })
    if (registration.active?.state === 'activated') return
    const worker = registration.installing ?? registration.waiting ?? registration.active
    await new Promise(resolve => worker.addEventListener('statechange', () => worker.state === 'activated' && resolve()))
  })
  await control.goto(app + 'history')
  await expectEntry(control, oldEntry)
  await expectEntry(installed, oldEntry)
  await Promise.all([installed, control].map(page => page.evaluate(() => {
    navigator.serviceWorker.addEventListener('controllerchange', () => sessionStorage.setItem('lab-controller', 'changed'))
  })))
  serving = candidate
  await control.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update() })
  await Promise.all([installed, control].map(page => expectEntry(page, newEntry)))
  for (const page of [installed, control]) {
    assert.equal(await page.evaluate(() => sessionStorage.getItem('lab-controller')), 'changed')
  }
  console.log('Both windows changed controller and loaded the candidate')
  await waitFor(() => installed.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('AppTochiteDB')
      r.onsuccess = () => resolve(r.result)
      r.onerror = () => reject(r.error)
    })
    if (!db.objectStoreNames.contains('sharpeningPhotos')) { db.close(); return false }
    const count = db.transaction('sharpeningPhotos').objectStore('sharpeningPhotos').count()
    db.close()
    return new Promise(resolve => { count.onsuccess = () => resolve(count.result === 680) })
  }), 'photo migration')
  assert.deepEqual(await readIn(installed, databaseSnapshot, 120, true), baseline)
  const after = await measure(installed)
  assert.deepEqual(after.ids, before.ids)
  console.log({ after: { history: after.history, statistics: after.statistics } })
  await installed.close()
  await control.goto('about:blank')
  offline = true
  installed = await launch()
  await installed.setViewport({ width: 800, height: 600 })
  await expectEntry(installed, newEntry)
  assert.equal(await installed.evaluate(() => fetch('/lab-network-probe').then(() => true, () => false)), false)
  assert.deepEqual(await readIn(installed, databaseSnapshot, 120, true), baseline)
  const history = await installed.goto(app + 'history', { waitUntil: 'domcontentloaded' })
  assert(history.fromServiceWorker())
  await waitForHistory(installed)
  assert.deepEqual(await installed.$$eval('a[href*="/sharpenings/"]', links => links.slice(0, 10).map(link => link.pathname)), before.ids)
  offline = false
  console.log({ offlineRequests, offlineHistory: before.ids.length })

  if (!installed.isClosed()) await installed.close()
  const active = await worker(app, app + 'sw.js')
  await readIn(active, markBackup, '4.2 worker revision')
  const modified = await readIn(active, databaseSnapshot, 120, true)
  const old = await readIn(active, slots, true, false)
  assert(old)
  console.log({ priorProtectedSlot: old })
  await sync(app, active)
  await waitFor(async () => (await readIn(active, slots, true, false)).generation > old.generation, 'background commit')
  const confirmed = await readIn(active, slots, true, true)
  assert.equal(confirmed.comment, '4.2 worker revision')
  assert.deepEqual(confirmed.data, modified)
  console.log({ confirmed })

  // Fail the next pointer publication after the data file was written.
  await readIn(active, markBackup, '4.2 pending revision')
  await active.evaluate(name => {
    const original = FileSystemFileHandle.prototype.createWritable
    self.labRejected = 0
    FileSystemFileHandle.prototype.createWritable = function (...args) {
      if (this.name.endsWith('.commit') && this.name !== name + '.commit') {
        self.labRejected++
        return Promise.reject(new DOMException('Lab publication failure', 'QuotaExceededError'))
      }
      return original.apply(this, args)
    }
    self.labRestore = () => { FileSystemFileHandle.prototype.createWritable = original }
  }, confirmed.name)
  await sync(app, active)
  await waitFor(() => active.evaluate(() => self.labRejected), 'injected commit failure')
  assert.deepEqual(await readIn(active, slots, true, true), confirmed)
  await active.evaluate(() => self.labRestore())
  console.log('Previous confirmed snapshot survived failed pointer publication')

  const legacy = await worker(legacyScope, app + 'sw.js?legacy')
  const beforeLegacy = await readIn(legacy, slots, false, false)
  console.log({ priorRootSlot: beforeLegacy })
  await sync(legacyScope, legacy)
  await waitFor(async () => (await readIn(legacy, slots, false, false))?.generation > (beforeLegacy?.generation ?? 0), 'old worker commit')
  const legacyCopy = await readIn(legacy, slots, false, true)
  assert.equal(legacyCopy.comment, '4.2 pending revision')
  assert.equal(legacyCopy.data.photoCount, 0)
  assert.deepEqual(await readIn(active, slots, true, true), confirmed)
  console.log({ legacyCopy })

  // Keep the protected slot stable while opening the real restore screen.
  await active.evaluate(() => new Promise(resolve => {
    void navigator.locks.request('apptochite-opfs-backup', () => new Promise(release => {
      self.labReleaseLock = release
      resolve()
    }))
  }))
  const preview = await browser.newPage()
  await preview.goto(app + 'backup')
  await preview.waitForFunction(() => Array.from(document.querySelectorAll('[class*="copyStorage"]'))
    .some(label => label.textContent === 'В браузере'))
  const label = await preview.$$eval('[class*="copyRow"]', rows => {
    const row = rows.find(row => row.querySelector('[class*="copyStorage"]')?.textContent === 'В браузере')
    row.querySelector('button').click()
    return row.innerText
  })
  assert(label.includes((confirmed.size / 2 ** 20).toFixed(1)))
  await preview.waitForSelector(button('Заменить всё'), { timeout: 120_000 })
  await preview.close()
  await active.evaluate(() => self.labReleaseLock())

  // Hide only the protected directory from this tab, leaving the old root readable.
  const missing = await browser.newPage()
  await missing.evaluateOnNewDocument(() => {
    const original = FileSystemDirectoryHandle.prototype.getDirectoryHandle
    FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (name, ...args) {
      if (name === 'apptochite-auto-separated-photos') {
        return Promise.reject(new DOMException('Lab directory unavailable', 'NotFoundError'))
      }
      return original.call(this, name, ...args)
    }
  })
  await missing.goto(app + 'backup')
  await missing.waitForFunction(() => document.body.innerText.includes('Бэкап ни разу не делался.'))
  assert.equal(await missing.$$eval('[class*="copyStorage"]', labels =>
    labels.some(label => label.textContent === 'В браузере')), false)
  assert.deepEqual(await readIn(missing, slots, false, false), await readIn(legacy, slots, false, false))
  const recoveryInput = await missing.waitForSelector('input[type="file"][accept*="json"]')
  await recoveryInput.uploadFile(fixture)
  await missing.waitForSelector(button('Заменить всё'), { timeout: 120_000 })
  console.log('Unavailable protected copy: old root ignored, external JSON preview available')
  await missing.close()

  const pending = await readIn(active, databaseSnapshot, 120, true)
  await sync(app, active)
  await waitFor(async () => (await readIn(active, slots, true, false)).generation > confirmed.generation, 'successful retry')
  const retried = await readIn(active, slots, true, true)
  assert.equal(retried.comment, '4.2 pending revision')
  assert.deepEqual(retried.data, pending)
  console.log({ retried })
} finally {
  try {
    if (registeredApp) await browserCDP.send('PWA.uninstall', { manifestId: app })
  } finally {
    await browser?.close()
    server.close()
  }
}
