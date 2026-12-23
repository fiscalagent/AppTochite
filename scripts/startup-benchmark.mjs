// node scripts/startup-benchmark.mjs [5|30|60|120|250]
// Disposable Chrome profile. All HTTP responses come from the in-memory build.
import assert from 'node:assert/strict'
import { freemem, tmpdir } from 'node:os'
import { statfsSync } from 'node:fs'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import puppeteer from 'puppeteer'

const mb = Number(process.argv[2] ?? 120)
assert([5, 30, 60, 120, 250].includes(mb))
const disk = statfsSync(tmpdir())
assert(freemem() > 2 ** 31 && disk.bavail * disk.bsize > 3 * 2 ** 30, 'Insufficient RAM or disk')
const bundle = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: 'error',
  base: '/AppTochite/', plugins: [react(), {
    name: 'synthetic-startup',
    resolveId: id => id === 'benchmark' ? '\0benchmark' : null,
    load: id => id === '\0benchmark' ? `
      import {db} from '/src/db/instance'
      import {restoreBackup, reviveDates, readOPFSBackup} from '/src/utils/backup'
      Object.assign(window, {db, restoreBackup, reviveDates, readOPFSBackup})
      if (!location.search) import('/src/main.tsx')
    ` : null,
  }],
  build: {write: false, cssCodeSplit: false, rollupOptions: {input: 'benchmark'}},
})
const assets = new Map(bundle.output.map(x => ['/AppTochite/' + x.fileName, x]))
const entry = bundle.output.find(x => x.isEntry).fileName
const styles = bundle.output.find(x => x.fileName.endsWith('.css'))
const browser = await puppeteer.launch({pipe: true, args: ['--enable-precise-memory-info']})
try {
  async function newPage() {
  const page = await browser.newPage()
  page.setDefaultTimeout(90000)
  page.on('pageerror', e => console.error(e.message))
  await page.setRequestInterception(true)
  const url = 'http://localhost/AppTochite/'
  page.on('request', req => {
    const asset = assets.get(new URL(req.url()).pathname)
    if (req.url() === url || req.url() === url + '?setup') {
      return req.respond({contentType:'text/html', body:
        `<link rel="icon" href="data:,"><style>${styles?.source ?? ''}</style><div id="root"></div><script type="module" src="${entry}"></script>`})
    }
    if (!asset || !req.url().startsWith(url)) return req.abort()
    return req.respond({status:200, contentType: asset.type === 'chunk' ? 'text/javascript' : 'text/css', body: asset.code ?? asset.source})
  })
  return page
  }
  const url = 'http://localhost/AppTochite/'
  let page = await newPage()
  await page.goto(url + '?setup')
  const fixture = await page.evaluate(async mb => {
    if (await db.clients.count()) throw Error('Expected empty test database')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 640
    const ctx = canvas.getContext('2d')
    const pixels = ctx.createImageData(640, 640)
    let seed = 42
    for (let i = 0; i < pixels.data.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24
    }
    ctx.putImageData(pixels, 0, 0)
    const photo = canvas.toDataURL('image/jpeg', 0.8)
    const count = Math.ceil(mb * 1e6 / photo.length)
    const now = new Date()
    const data = {clients: [{id:1, guid:'self', name:'Я', isSelf:true, createdAt:now},
      {id:2, guid:'client', name:'FixtureClient', isSelf:false, createdAt:now}],
      stones:[], steels:[], knives:[], meta:[],
      sharpenings: Array.from({length:count}, (_,i) => ({
        id:i+1, guid:'test-'+i, clientId:2, receivedAt:now, updatedAt:now,
        knifeBrand:'Knife', status:'done', photosAfter:[photo],
      }))}
    const file = new Blob([JSON.stringify({version:2, exportedAt:now, data})])
    await restoreBackup(db, JSON.parse(await file.text(), reviveDates))
    return {bytes:file.size, count}
  }, mb)
  console.log(await browser.version(), fixture)
  for (let i = 0; i < 3; i++) {
    const previous = await page.evaluate(async () => (await db.settings.get('lastBackupAt'))?.value)
    await page.close()
    page = await newPage()
    await page.goto(url)
    let peak = 0
    const timer = setInterval(async () => {
      const m = await page.metrics().catch(() => null)
      if (m) peak = Math.max(peak, m.JSHeapUsedSize)
    }, 40)
    try {
      await page.waitForFunction(() => document.body.textContent.includes('FixtureClient'))
      const visible = Math.round(await page.evaluate(() => performance.now()))
      await page.waitForFunction(async prev => {
        const at = (await db.settings.get('lastBackupAt'))?.value
        return at && at !== prev
      }, {polling:100}, previous)
      console.log({run:i+1, visibleMs:visible, endMs:Math.round(await page.evaluate(() => performance.now())),
        sampledHeapMiB: Math.round(peak / 2**20)})
    } finally { clearInterval(timer) }
  }
  assert(await page.evaluate(async count => {
    const copy = await readOPFSBackup()
    const rows = copy?.data.sharpenings
    const photo = (await db.sharpenings.get(1)).photosAfter[0]
    return rows?.length === count && rows.every((r,i) => r.guid === 'test-'+i &&
      r.clientId === 2 && r.photosAfter[0] === photo)
  }, fixture.count))
  console.log('OPFS verified')
} finally {
  await browser.close()
}
