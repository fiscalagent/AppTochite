// node scripts/photo-benchmark.mjs [baseline|current] [git-ref-before-stage-2]
import puppeteer from 'puppeteer'
import ts from 'typescript'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { freemem } from 'node:os'
import assert from 'node:assert/strict'

const mode = process.argv[2] ?? 'current'
const ref = process.argv[3] ?? '7892933'
assert(['baseline', 'current'].includes(mode))
assert(/^[a-zA-Z0-9._-]+$/.test(ref) && !ref.startsWith('-'))
if (freemem() < 2 * 2 ** 30) throw Error('Need 2 GiB free RAM')
const old = name => execFileSync('git', ['show', ref + ':src/' + name], { encoding: 'utf8' })
const camera = mode === 'baseline' && old('hooks/useCamera.ts')
const share = mode === 'baseline' && old('components/PhotoShare/PhotoShareSheet.tsx')
const reportPath = 'components/PhotoReport/PhotoReportSheet.tsx'
const report = mode === 'baseline' ? old(reportPath) : readFileSync('src/' + reportPath, 'utf8')
const code = mode === 'baseline'
  ? camera.slice(0, camera.indexOf('function pickFile')) +
    share.slice(share.indexOf('async function applyWatermark'), share.indexOf('export default')) +
    'const convert = (file, compressed) => resizeImage(file, compressed ? 1280 : 1920, compressed ? .65 : .82)'
  : readFileSync('src/utils/photoProcessing.ts', 'utf8')
const js = ts.transpile(code + '\n' + report.slice(report.indexOf('function sampleRegion'), report.indexOf('export default')),
  { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS })
const qualityOnly = process.argv.includes('--quality-only')
const browser = await puppeteer.launch({ pipe: true, args: ['--enable-precise-memory-info'] })
let sampler
try {
  const page = await browser.newPage()
  await page.setRequestInterception(true)
  page.once('request', req => req.respond({status:200,contentType:'text/html',body:'<!doctype html><link rel="icon" href="data:,">'}))
  await page.goto('http://localhost/')
  await page.setRequestInterception(false)
  await page.setOfflineMode(true)
  console.log(mode, await browser.version())
  await page.addScriptTag({ content: 'const exports = {};\n' + js })
  const cdp = await page.createCDPSession()
  const samples = []
  if (!qualityOnly && process.platform === 'win32') {
    const root = await browser.target().createCDPSession()
    const {processInfo} = await root.send('SystemInfo.getProcessInfo')
    const ids = processInfo.filter(p=>p.type==='renderer').map(p=>p.id)
    assert(ids.length)
    sampler = spawn('powershell.exe',['-NoProfile','-Command',
      '$p=Get-Process -Id '+ids.join(',')+'; for($i=0;$i -lt 2400;$i++){ $s=0; foreach($r in $p){$r.Refresh();$s+=$r.WorkingSet64}; Write-Output ("{0} {1}" -f [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(),$s); Start-Sleep -Milliseconds 40 }'
    ],{windowsHide:true})
    let tail=''
    sampler.stdout.on('data',chunk=>{
      const lines=(tail+chunk).split('\n')
      tail=lines.pop()
      samples.push(...lines.map(line=>line.trim().split(' ').map(Number)))
    })
    await new Promise((resolve,reject)=>{
      sampler.stdout.once('data',resolve)
      sampler.once('error',reject)
      sampler.once('exit',()=>reject(Error('Memory sampler stopped')))
    })
  }
  const cases = [[1920,1440,1],[3000,4000,1],[4000,3000,1],[6000,4000,1],[8000,6000,1],[4000,3000,5],[1920,1440,10]]
  for (const [w,h,n] of qualityOnly ? [] : cases) {
    if (freemem() < 1.5 * 2 ** 30) throw Error('Low RAM')
    await cdp.send('HeapProfiler.collectGarbage')
    const result = await page.evaluate(async (w,h,n,baseline) => {
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      const files = []
      for (let i=0;i<n;i++) {
        ctx.fillStyle = 'rgb(' + (50+i*15) + ',135,210)'
        ctx.fillRect(0,0,w,h)
        ctx.fillStyle = '#fff'
        for(let x=0;x<w;x+=7) ctx.fillRect(x,0,2,h)
        ctx.fillStyle = '#141414'
        for(let y=0;y<h;y+=19) ctx.fillRect(0,y,w,1)
        ctx.font = '56px sans-serif'
        ctx.fillText('Test 0123 ' + i,70,100)
        files.push(await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',.94)))
      }
      canvas.width=0
      const long = []
      const observer = new PerformanceObserver(entries => long.push(...entries.getEntries()))
      observer.observe({type:'longtask'})
      let active=0, peak=0, heap=0
      const sample=()=>{ heap=Math.max(heap,performance.memory.usedJSHeapSize) }
      const timer=setInterval(sample,10)
      const batch = async (items,fn) => {
        async function run(item) {
          peak=Math.max(peak,++active)
          try { return await fn(item) } finally { active--; sample() }
        }
        if (baseline) return Promise.all(items.map(run))
        return Promise.all(items.map(item=>queuePhoto(()=>run(item))))
      }
      const from=Date.now()
      const start=performance.now()
      const photos=await batch(files,f=>convert(f,false))
      const ms=Math.round(performance.now()-start)
      const prepare=performance.now()
      if (n>1) await batch(photos,p=>applyWatermark(p))
      const shareMs=Math.round(performance.now()-prepare)
      await new Promise(resolve=>setTimeout(resolve,80))
      observer.disconnect()
      clearInterval(timer)
      const to=Date.now()
      const checks=[]
      if(n===1) for(const data of [photos[0],await convert(files[0],true),await resizeAvatar(files[0])]) {
        if(!data.startsWith('data:image/jpeg;base64,')) throw Error('Not JPEG')
        const image=new Image()
        image.src=data
        await image.decode()
        const bytes=Uint8Array.from(atob(data.split(',')[1]),c=>c.charCodeAt(0))
        const hash=await crypto.subtle.digest('SHA-256',bytes)
        checks.push([image.naturalWidth,image.naturalHeight,Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('')])
      }
      return { from,to,w,h,n,input:files[0].size,ms,shareMs,peak,heapMiB:+(heap/2**20).toFixed(1),long:long.length,checks }
    },w,h,n,mode==='baseline')
    const {from,to,...metrics}=result
    const rss=samples.filter(([t])=>t>=from && t<=to).map(([,v])=>v)
    console.log(JSON.stringify({rendererMiB:rss.length?Math.round(Math.max(...rss)/2**20):null,...metrics}))
  }
  const extra = await page.evaluate(async baseline => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 480
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#e55'
    ctx.fillRect(0,0,180,210)
    const original = await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9))
    // APP1, Exif, TIFF little endian, orientation 6 (90 degrees clockwise).
    const exif = new Uint8Array([255,225,0,34,69,120,105,102,0,0,73,73,42,0,8,0,0,0,
      1,0,18,1,3,0,1,0,0,0,6,0,0,0,0,0,0,0])
    const file = new File([original.slice(0,2),exif,original.slice(2)],'rotate.jpg',{type:'image/jpeg'})
    let active=0
    const create=URL.createObjectURL.bind(URL)
    const revoke=URL.revokeObjectURL.bind(URL)
    URL.createObjectURL=b=>{ active++; return create(b) }
    URL.revokeObjectURL=url=>{ active--; revoke(url) }
    const hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await b.arrayBuffer())),
      v=>v.toString(16).padStart(2,'0')).join('')
    const results=new Set()
    for(let i=0;i<8;i++){
      const photo=await convert(file,false)
      const image=new Image()
      image.src=photo
      await image.decode()
      if(image.naturalWidth!==480 || image.naturalHeight!==640) throw Error('Orientation changed')
      canvas.width=480
      canvas.height=640
      ctx.drawImage(image,0,0)
      if(ctx.getImageData(400,60,1,1).data[0]<180) throw Error('Incorrect rotation')
      await renderReport(canvas,photo,{knifeBrand:'Test',angle:20,stones:[{name:'Stone',order:1}]},'Stones','MB',()=>false)
      const report=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.92))
      results.add([await hash(report),await hash(await applyWatermark(photo))].join(':'))
      canvas.width=0
    }
    if(results.size!==1 || active!==0) throw Error('Inconsistent outputs or unreleased URLs')
    if(!baseline){
      let failed=false
      try { await convert(new Blob(['bad image']),false) } catch { failed=true }
      if(!failed || active) throw Error('Decode failure not handled')
      const originalEncoder=HTMLCanvasElement.prototype.toBlob
      try {
        HTMLCanvasElement.prototype.toBlob=undefined
        await convert(file,false)
      } finally { HTMLCanvasElement.prototype.toBlob=originalEncoder }
    }
    return {orientation:6,cycles:8,active,hashes:[...results]}
  },mode==='baseline')
  console.log(JSON.stringify(extra))
} finally { sampler?.kill(); await browser.close() }
