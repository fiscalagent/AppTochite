// Local emergency build only. Do not change the normal Capacitor bundle or CI.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build } from 'vite'

const parent = resolve('node_modules/.cache/apptochite-recovery')
mkdirSync(parent, { recursive: true })
const stage = mkdtempSync(join(parent, 'build-'))
console.log('Recovery workspace:', stage)
await build({
  mode: 'capacitor',
  envDir: false,
  define: { 'import.meta.env.VITE_ANALYTICS_URL': 'undefined' },
  build: { outDir: join(stage, 'dist') },
  plugins: [{
    name: 'local-recovery',
    enforce: 'pre',
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!html.includes('/src/main.tsx')) throw new Error('Missing app entry')
        return html.replace('/src/main.tsx', '/src/screens/Recovery/entry.tsx')
      },
    },
    transform(code, id) {
      if (id.endsWith('/src/version.ts')) return code.replace(/APP_VERSION = '[^']+'/, "APP_VERSION = '2.11.5-recovery'")
      if (id.endsWith('/styles/tokens.css')) return code.replace(/^@import url\(.*?\);/m, '')
    },
  }],
})

const files = execFileSync('git', ['ls-files', '-z', 'android'], { encoding: 'utf8' }).split('\0').filter(Boolean)
for (const path of [...files, 'capacitor.config.ts', 'package.json']) {
  const dst = join(stage, path)
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(path, dst)
}
const gradle = join(stage, 'android/app/build.gradle')
const app = readFileSync(gradle, 'utf8')
if (!/versionCode\s+201100[1-4]\b/.test(app)) throw new Error('Check recovery version before building')
writeFileSync(gradle, app.replace(/versionCode\s+\d+/, 'versionCode 2011005')
  .replace(/versionName\s+"[^"]+"/, 'versionName "2.11.5-recovery"'))
execFileSync(process.execPath, [resolve('node_modules/@capacitor/cli/bin/capacitor'), 'sync', 'android'], {
  cwd: stage, stdio: 'inherit', env: { ...process.env, CI: 'true', CAPACITOR_TELEMETRY_DISABLED: '1' },
})
