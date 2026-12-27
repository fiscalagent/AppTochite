// Android 4.3 lab. See docs/TESTING.md for APK preparation and commands.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, readFile, stat, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [action, ...args] = process.argv.slice(2)
const serial = process.env.APPTOCHITE_ADB_SERIAL
const adbPath = process.env.APPTOCHITE_ADB
const previous = 'io.github.apptochite.crash43'
const upgrade = 'io.github.apptochite.upgrade43'
const digest = value => createHash('sha256').update(value).digest('hex')
const encode = value => JSON.stringify(value)
const log = (phase, value) => console.log(encode({ phase, ...value }))

if (action === 'fixture') {
  const [source, destination, deletedAt] = args
  assert(Date.parse(deletedAt))
  const fixture = JSON.parse(await readFile(source, 'utf8'))
  assert.equal(fixture.version, 2)
  assert.equal(fixture.data.clients[1].name, 'Synthetic client')
  const { sharpenings, clients } = fixture.data
  const row = sharpenings.at(-1)
  clients.push({ ...clients[1], id: 3, guid: 'lab43-deleted', name: 'Synthetic deleted',
    deletedAt, updatedAt: deletedAt })
  Object.assign(row, { clientId: 3, deletedAt, updatedAt: deletedAt })
  for (const group of ['photosBefore', 'photosAfter']) {
    const first = sharpenings[0][group][0]
    const second = sharpenings.find(item => item[group][0] !== first)[group][0]
    sharpenings[0][group].push(second)
  }
  await writeFile(destination, encode(fixture), { flag: 'wx' })
  log('fixture', { file: basename(destination), bytes: (await stat(destination)).size })
  process.exit(0)
}

assert(adbPath && /^emulator-\d+$/.test(serial), 'Select an isolated Android emulator')
function adb(...values) {
  return execFileSync(adbPath, ['-s', serial, ...values], { encoding: 'utf8', timeout: 120000 }).trim()
}
assert.equal(adb('shell', 'getprop', 'ro.kernel.qemu'), '1')
assert.equal(adb('shell', 'getprop', 'ro.boot.qemu.avd_name'), process.env.APPTOCHITE_AVD)
const start = pkg => adb('shell', 'am', 'start', '-W', '-n', pkg + '/io.github.apptochite.MainActivity')
const stop = pkg => adb('shell', 'am', 'force-stop', pkg)
function install(apk, pkg, replacing = false) {
  // Only install an APK after checking its embedded Android package name.
  const info = execFileSync(process.env.APPTOCHITE_AAPT, ['dump', 'badging', apk], { encoding: 'utf8' })
  assert.equal(info.match(/^package: name='([^']+)'/m)?.[1], pkg)
  assert.match(adb('install', ...(replacing ? ['-r'] : []), apk), /(?:^|\n)Success$/)
  log('install', { manifest: info.split(/\r?\n/)[0], replacing })
}

async function until(task, label, timeout = 120000, interval = 125) {
  const end = Date.now() + timeout
  do {
    const value = await task()
    if (value) return value
    await delay(interval)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + label)
}

async function connect(pkg) {
  return until(async () => {
    let port
    try {
      const pid = adb('shell', 'pidof', pkg)
      assert(/^\d+$/.test(pid))
      port = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid)
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
        signal: AbortSignal.timeout(1500),
      })
      const target = (await response.json()).find(item => item.type === 'page' &&
        new URL(item.url).origin === 'https://localhost')
      assert(target)
      const ws = new WebSocket(target.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true })
        ws.addEventListener('error', reject, { once: true })
      })
      let next = 0
      const requests = new Map()
      const listeners = new Map()
      ws.addEventListener('message', event => {
        const message = JSON.parse(event.data)
        const settle = requests.get(message.id)
        if (settle) {
          requests.delete(message.id)
          clearTimeout(settle.timer)
          if (message.error) settle.reject(Error(message.error.message))
          else settle.resolve(message.result)
        }
        listeners.get(message.method)?.(message.params)
      })
      const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++next
        const timer = setTimeout(() => {
          requests.delete(id)
          reject(Error('CDP timeout: ' + method))
        }, 120000)
        requests.set(id, { resolve, reject, timer })
        ws.send(encode({ id, method, params }))
      })
      return {
        send, listeners,
        async eval(expression) {
          const result = await send('Runtime.evaluate', {
            expression, awaitPromise: true, returnByValue: true, userGesture: true,
          })
          if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
          return result.result.value
        },
        close() {
          ws.close()
          adb('forward', '--remove', 'tcp:' + port)
        },
      }
    } catch {
      if (port) adb('forward', '--remove', 'tcp:' + port)
      return null
    }
  }, 'WebView debugger', 20000)
}

const clientVisible = "document.body?.innerText.includes('Synthetic client')"
const offline = () => adb('shell', 'settings', 'get', 'global', 'airplane_mode_on') === '1' &&
  adb('shell', 'settings', 'get', 'global', 'wifi_on') === '0'

function pss(pkg) {
  const pid = adb('shell', 'pidof', pkg)
  const records = adb('shell', 'dumpsys', 'activity', 'processes').split(/^\s*\*APP\* /m)
  const renderer = records.find(record => record.includes('c:' + pkg + '}') &&
    record.includes(pkg + '/org.chromium.content.app.SandboxedProcessService'))
    ?.match(/ProcessRecord\{\S+ (\d+):[^\n]*sandboxed_process/)?.[1]
  function read(processId) {
    if (!processId) return null
    const sample = adb('shell', 'dumpsys', 'meminfo', '-s', processId)
    return Number(sample.match(/TOTAL PSS:\s+(\d+)/)?.[1]) || null
  }
  return { appKiB: read(pid), rendererKiB: read(renderer) }
}

function indexedDbKiB(pkg) {
  const usage = adb('shell', 'run-as', pkg, 'du', '-sk', 'app_webview/Default/IndexedDB')
  const kib = Number(usage.split(/\s/)[0])
  assert(Number.isSafeInteger(kib) && kib > 0)
  return kib
}

async function launch(pkg, label, reload = false) {
  if (reload) stop(pkg)
  const t = Date.now()
  start(pkg)
  const cdp = await connect(pkg)
  try {
    if (label) {
      await until(() => cdp.eval(clientVisible), 'client list')
      log(label, { visibleMs: Date.now() - t, offline: offline(), ...pss(pkg) })
    }
    return cdp
  } catch (error) {
    cdp.close()
    throw error
  }
}

async function pickFile(name) {
  assert(/^[a-z0-9-]+\.json$/.test(name))
  const bounds = '\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]'
  const node = attributes => new RegExp('<node\\b' + attributes + '[^>]*bounds="' + bounds + '"')
  const target = node('(?=[^>]*text="' + name.replace('.', '\\.') + '")')
  const downloads = node('(?=[^>]*text="Downloads")(?=[^>]*resource-id="android:id/title")')
  const roots = node('(?=[^>]*content-desc="Show roots")')
  const tap = match => {
    const [, x, y, x2, y2] = match.map(Number)
    adb('shell', 'input', 'tap', Math.round((x + x2) / 2), Math.round((y + y2) / 2))
  }
  let openedDownloads = false
  return until(async () => {
    const focus = adb('shell', 'dumpsys', 'window').match(/mCurrentFocus=.*$/m)?.[0]
    if (!focus?.includes('documentsui')) return false
    const dumped = adb('shell', 'uiautomator', 'dump', '/sdcard/lab43-window.xml')
    if (!dumped.includes('dumped to')) return false
    const xml = adb('shell', 'cat', '/sdcard/lab43-window.xml')
    if (!xml.includes('package="com.google.android.documentsui"')) return false
    const match = xml.match(target)
    if (match) {
      tap(match)
      return true
    }
    if (!openedDownloads) {
      const location = xml.match(downloads)
      const rootMenu = xml.match(roots)
      if (location) {
        tap(location)
        openedDownloads = true
      } else if (rootMenu) tap(rootMenu)
      await delay(500)
    }
    return false
  }, 'JSON in Android DocumentsUI', 40000)
}

async function restore(pkg, file) {
  const name = basename(file)
  assert(/^[a-z0-9-]+\.json$/.test(name))
  const remote = '/sdcard/Download/' + name
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  const localDigest = hash.digest('hex')
  const remoteDigest = () => adb('shell', 'sha256sum ' + remote + ' 2>/dev/null || true').split(/\s/)[0]
  if (remoteDigest() !== localDigest) adb('push', file, remote)
  assert.equal(remoteDigest(), localDigest)
  adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file://' + remote)
  await delay(700)
  const cdp = await launch(pkg)
  try {
    const input = "[...document.querySelectorAll('input[type=file]')].find(x=>x.accept.includes('json'))"
    await cdp.send('Page.navigate', { url: 'https://localhost/backup?lang=en' })
    await until(() => cdp.eval('!!(' + input + ')'), 'restore file input')
    await cdp.eval(`(()=>{
      window.lab43Import={}
      document.addEventListener('change',event=>{
        const file=event.target.files?.[0]
        if(file)window.lab43Import.file={name:file.name,size:file.size}
      },true)
      const readText=Blob.prototype.text
      Blob.prototype.text=async function(){
        try{return await readText.call(this)}
        catch(error){
          if(this.size>100000000)window.lab43Import.error=error.name
          throw error
        }
      }
      const parse=JSON.parse
      JSON.parse=function(text,...args){
        if(typeof text!=='string'||text.length<100000000)return parse.call(this,text,...args)
        try{
          const value=parse.call(this,text,...args)
          window.lab43Import.parsed=value?.data?.sharpenings?.length
          return value
        }catch(error){
          window.lab43Import.error=error.name
          throw error
        }
      }
    })()`)
    await cdp.eval('(' + input + ').click()')
    const t = Date.now()
    await pickFile(name)
    log('picker', { name })
    const buttons = "[...document.querySelectorAll('button')].filter(x=>/^(Заменить всё|Replace all)$/i.test(x.innerText.trim())&&!x.disabled)"
    try {
      await until(async () => {
        const status = await cdp.eval('(buttons=>{buttons[0]?.click();return { ready:buttons.length,error:window.lab43Import.error }})(' + buttons + ')')
        if (status.error) throw Error('WebView JSON import: ' + status.error)
        return status.ready
      }, 'restore preview')
    } catch (error) {
      log('preview-failed', { observed: await cdp.eval('window.lab43Import').catch(() => null) })
      throw error
    }
    log('preview', { ms: Date.now() - t })
    await until(() => cdp.eval('(buttons=>{if(buttons.length<2)return false;buttons.at(-1).click();return true})(' + buttons + ')'),
      'restore confirmation')
    log('confirmed', {})
    await until(() => cdp.eval(clientVisible), 'restored client list')
    log('restored', { ms: Date.now() - t })
    return cdp
  } catch (error) {
    cdp.close()
    throw error
  }
}

function jsonStable(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}

async function inspectDatabase() {
  const db = await new Promise((resolve, reject) => {
    const r = indexedDB.open('AppTochiteDB')
    r.onupgradeneeded = () => r.transaction.abort()
    r.onerror = () => reject(r.error)
    r.onsuccess = () => resolve(r.result)
  })
  const get = (table, method, ...values) => new Promise((resolve, reject) => {
    const r = db.transaction(table).objectStore(table)[method](...values)
    r.onerror = () => reject(r.error)
    r.onsuccess = () => resolve(r.result)
  })
  const hash = async row => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(jsonStable(row)))), byte => byte.toString(16).padStart(2, '0')).join('')
  try {
    const keys = await get('sharpenings', 'getAllKeys')
    const clients = await get('clients', 'getAll')
    const clientIds = new Set(clients.map(client => client.id))
    const separated = db.objectStoreNames.contains('sharpeningPhotos')
    const checkpoint = (await get('settings', 'get', 'sharpeningPhotoMigration'))?.value ?? null
    let photos = 0
    let separatePhotos = 0
    let deleted = 0
    const rows = []
    for (const id of keys) {
      const [row, storedPhotos] = await Promise.all([
        get('sharpenings', 'get', id),
        separated ? get('sharpeningPhotos', 'getAll', IDBKeyRange.bound([id], [id, []], false, true)) : [],
      ])
      if (!(row.receivedAt instanceof Date) || !(row.doneAt instanceof Date) ||
        !(row.updatedAt instanceof Date) || (row.deletedAt && !(row.deletedAt instanceof Date)) ||
        !clientIds.has(row.clientId)) throw Error('Wrong date type or client link')
      if (row.deletedAt) deleted++
      if (row.photoCounts !== undefined) {
        for (const [group, count] of Object.entries(row.photoCounts)) {
          const photos = storedPhotos.filter(photo => photo.group === group)
          if (photos.length !== count || photos.some((photo, position) => photo.position !== position)) {
            throw Error('Wrong photo count or order')
          }
          row[group] = photos.map(photo => photo.value)
          separatePhotos += photos.length
        }
        delete row.photoCounts
      }
      photos += (row.photosBefore?.length ?? 0) + (row.photosAfter?.length ?? 0)
      rows.push([id, await hash(row)])
    }
    if (separated && separatePhotos !== await get('sharpeningPhotos', 'count')) throw Error('Orphan photos')
    return { version: db.version, rows, clients: await hash(clients), photos, separatePhotos, deleted, checkpoint }
  } finally { db.close() }
}

function expected(backup) {
  assert.equal(backup.version, 2)
  const { clients, sharpenings } = backup.data
  assert(clients.some(client => client.name === 'Synthetic client') &&
    sharpenings.every(row => row.knifeBrand === 'Synthetic knife'), 'Use only the synthetic lab data')
  return {
    rows: [...sharpenings].sort((a, b) => a.id - b.id).map(row => [row.id, digest(jsonStable(row))]),
    clients: digest(jsonStable([...clients].sort((a, b) => a.id - b.id))),
    photos: sharpenings.reduce((n, row) => n + (row.photosBefore?.length ?? 0) + (row.photosAfter?.length ?? 0), 0),
    deleted: sharpenings.filter(row => row.deletedAt).length,
  }
}

async function verify(cdp, want, phase, version) {
  const { version: actualVersion, separatePhotos, checkpoint, ...actual } =
    await cdp.eval('(async()=>{' + jsonStable + '; return (' + inspectDatabase + ')()})()')
  assert.equal(actualVersion, version)
  assert.deepEqual(actual, want)
  if (version === 120) {
    assert.equal(checkpoint, 'complete')
    assert.equal(separatePhotos, want.photos)
  }
  log(phase, { version, separatePhotos, deleted: actual.deleted, count: actual.rows.length,
    photos: actual.photos, clients: actual.clients, rowsSha256: digest(encode(actual.rows)) })
}

const checkpoint = `new Promise(resolve=>{
  const r=indexedDB.open('AppTochiteDB')
  r.onupgradeneeded=()=>r.transaction.abort()
  r.onerror=()=>resolve(null)
  r.onsuccess=()=>{
    const db=r.result
    const tx=db.transaction('settings')
    const q=tx.objectStore('settings').get('sharpeningPhotoMigration')
    q.onsuccess=()=>resolve(q.result?.value ?? null)
    tx.oncomplete=()=>db.close()
  }
})`

async function slots(separated) {
  const root = await navigator.storage.getDirectory()
  const folder = separated ? await root.getDirectoryHandle('apptochite-auto-separated-photos') : root
  const files = []
  for (const name of ['apptochite-auto.json', 'apptochite-auto-alt.json']) {
    try {
      const file = await (await folder.getFileHandle(name)).getFile()
      const stamp = JSON.parse(await (await (await folder.getFileHandle(name + '.commit')).getFile()).text())
      if (stamp.size === file.size && stamp.lastModified === file.lastModified) {
        files.push({ name, ...stamp })
      }
    } catch {}
  }
  window.lab43SlotFolder = folder
  return files.sort((a, b) => b.generation - a.generation)
}

async function exportSlot(cdp, separated, path, minSize, generation) {
  const files = await until(async () => {
    try {
      const result = await cdp.eval('(' + slots + ')(' + separated + ')')
      return result.some(x => x.size >= minSize && (generation == null || x.generation === generation)) && result
    } catch { return false }
  }, 'confirmed OPFS copy')
  const file = files.find(x => x.size >= minSize && (generation == null || x.generation === generation))
  await cdp.eval(`(async()=>{window.lab43File=await (await window.lab43SlotFolder.getFileHandle(${encode(file.name)})).getFile()})()`)
  const output = await open(path, 'w')
  try {
    for (let i = 0; i < file.size; i += 512 * 1024) {
      const text = await cdp.eval(`window.lab43File.slice(${i},${i + 512 * 1024}).arrayBuffer().then(buffer=>{
        const bytes=new Uint8Array(buffer)
        let binary=''
        for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192))
        return btoa(binary)
      })`)
      await output.write(Buffer.from(text, 'base64'))
    }
  } finally { await output.close() }
  assert.equal((await stat(path)).size, file.size)
  log('export-slot', file)
}

if (action === 'crash' || action === 'replay') {
  const [apk, file, pkg = previous] = args
  assert([previous, upgrade].includes(pkg))
  if (action === 'crash') install(apk, pkg)
  assert.equal(adb('shell', 'pm', 'clear', pkg), 'Success')
  const want = expected(JSON.parse(await readFile(file, 'utf8')))
  let cdp = await restore(pkg, file)
  const version = pkg === previous ? 110 : 120
  try {
    if (version === 120) await until(async () => await cdp.eval(checkpoint) === 'complete', 'migration completion', 360000)
    await verify(cdp, want, 'after-restore', version)
  } finally { cdp.close() }
  if (action === 'crash') {
    for (let i = 0; i < 2; i++) {
      cdp = await launch(pkg, 'cold-' + (i + 1), true)
      cdp.close()
    }
  }
} else if (action === 'upgrade') {
  const [baseline, candidate, file, backup, mode] = args
  assert(['normal', 'interrupt'].includes(mode))
  stop(previous)
  let installed = false
  try { installed = adb('shell', 'pm', 'path', upgrade).startsWith('package:') } catch {}
  if (installed) assert.match(adb('uninstall', upgrade), /(?:^|\n)Success$/)
  install(baseline, upgrade)
  const want = expected(JSON.parse(await readFile(file, 'utf8')))
  let cdp = await restore(upgrade, file)
  try { await verify(cdp, want, 'baseline', 110) } finally { cdp.close() }
  if (mode === 'interrupt') log('indexeddb-before', { kib: indexedDbKiB(upgrade) })
  if (mode === 'normal') {
    for (let i = 0; i < 2; i++) {
      cdp = await launch(upgrade, 'baseline-cold-' + (i + 1), true)
      cdp.close()
    }
  }
  stop(upgrade)
  install(candidate, upgrade, true)
  let retained
  let stoppedCheckpoint
  if (mode === 'interrupt') {
    cdp = await launch(upgrade)
    try {
      await cdp.send('Debugger.enable')
      let pause
      cdp.listeners.set('Debugger.paused', event => { pause = event })
      await cdp.eval(`(()=>{
        const readSlots=${slots}
        const idle=window.requestIdleCallback.bind(window)
        window.requestIdleCallback=(callback,options)=>idle(async deadline=>{
          try{[window.lab43LastSlot]=await readSlots(true)}catch{}
          callback(deadline)
        },options)
        const put=IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put=function(value,...keys){
          const request=put.call(this,value,...keys)
          if(this.name==='settings' && value?.key==='sharpeningPhotoMigration' &&
              typeof value.value==='number'){
            this.transaction.addEventListener('complete',()=>{
              window.lab43Checkpoint=value.value
              debugger
            },{once:true})
          }
          return request
        }
      })()`)
      await until(() => pause, 'committed photo batch', 360000)
      const state = await cdp.send('Debugger.evaluateOnCallFrame', {
        callFrameId: pause.callFrames[0].callFrameId,
        expression: '({ checkpoint: window.lab43Checkpoint, slot: window.lab43LastSlot })',
        returnByValue: true,
      })
      const interrupted = state.result.value
      assert(Number.isInteger(interrupted.checkpoint) && interrupted.checkpoint < want.rows.at(-1)[0])
      assert(interrupted.slot?.generation, 'Confirmed copy before stopping')
      retained = interrupted.slot
      stoppedCheckpoint = interrupted.checkpoint
      log('interrupted', interrupted)
      stop(upgrade)
    } finally { cdp.close() }
  }
  cdp = await launch(upgrade, mode === 'normal' ? 'candidate-first' : undefined)
  try {
    if (mode === 'interrupt') {
      await until(async () => {
        try {
          const result = await cdp.eval('(' + slots + ')(true)')
          return result.some(slot => slot.generation === retained.generation &&
            slot.size === retained.size && slot.lastModified === retained.lastModified)
        } catch { return null }
      }, 'protected generation after force-stop')
      const value = await cdp.eval(checkpoint)
      assert(value === 'complete' || (Number.isInteger(value) && value >= stoppedCheckpoint),
        'The committed checkpoint must survive force-stop')
      log('restart-after-stop', { checkpoint: value, retained })
    }
    await until(async () => await cdp.eval(checkpoint) === 'complete', 'photo migration', 360000)
    await verify(cdp, want, 'candidate', 120)
    if (mode === 'interrupt') log('indexeddb-after', { kib: indexedDbKiB(upgrade) })
    const size = (await stat(file)).size
    await exportSlot(cdp, true, backup, size * 0.99, retained?.generation)
    const exported = JSON.parse(await readFile(backup, 'utf8'))
    assert.equal(exported.version, 2)
    assert.deepEqual(expected(exported), want)
    log('confirmed-copy-verified', { file: basename(backup) })
  } finally { cdp.close() }
  if (mode === 'normal') {
    for (let i = 0; i < 2; i++) {
      cdp = await launch(upgrade, 'candidate-cold-' + (i + 1), true)
      try { await verify(cdp, want, 'after-cold-' + (i + 1), 120) } finally { cdp.close() }
    }
  }
} else {
  throw Error('Expected fixture, crash, upgrade or replay')
}
