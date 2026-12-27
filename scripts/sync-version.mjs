// Запускается semantic-release на шаге prepare.
// Обновляет package.json, src/version.ts и добавляет запись в src/data/changelog.ts.
import { readFileSync, writeFileSync } from 'fs'

const version = process.argv[2]
if (!version) {
  console.error('Usage: node sync-version.mjs <version>')
  process.exit(1)
}

// package.json
const pkg = JSON.parse(readFileSync('package.json', 'utf-8'))
pkg.version = version
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n', 'utf-8')
console.log(`✓ package.json → ${version}`)

// src/version.ts — полный шаблон: APP_VERSION (чистый semver для сравнения с
// релизом) + VERSION_LABEL (с суффиксом «A» в APK-сборке). Файл перезаписывается
// целиком, поэтому VERSION_LABEL держим здесь, иначе релиз затирал бы его.
writeFileSync(
  'src/version.ts',
  `export const APP_VERSION = '${version}'\n\n` +
    `// Версия для отображения. APK-сборка (Capacitor) получает суффикс «A», PWA — нет,\n` +
    `// чтобы на экране «О программе» / бэкапа было видно, какая сборка запущена.\n` +
    `// APP_VERSION остаётся чистым semver — его сравнивает useVersionCheck с GitHub-релизом,\n` +
    `// литера в числе сломала бы parseVer (Number('0A') === NaN).\n` +
    `export const VERSION_LABEL =\n` +
    `  APP_VERSION + (import.meta.env.MODE === 'capacitor' ? 'A' : '')\n`,
  'utf-8',
)
console.log(`✓ src/version.ts → ${version}`)

// android/app/build.gradle — versionName + versionCode для APK-сборки (Ф5).
// versionCode = major*1_000_000 + minor*1_000 + patch (монотонно пока minor/patch < 1000).
// Делаем ДО возможного раннего выхода ниже, чтобы версия APK синкалась всегда.
syncAndroidVersion(version)

// src/data/changelog.ts — добавляем запись если её ещё нет
const changelogTs = readFileSync('src/data/changelog.ts', 'utf-8')
if (changelogTs.includes(`version: '${version}'`)) {
  console.log(`⚠ changelog.ts уже содержит v${version}, пропускаем`)
  process.exit(0)
}

const changes = parseChangelog(version)
const today = new Date().toISOString().slice(0, 10)
const escapedChanges = changes.map(c => `'${c.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)

const newEntry = `  {
    version: '${version}',
    date: '${today}',
    changes: [
      ${escapedChanges.join(',\n      ')},
    ],
  },`

const updated = changelogTs.replace(
  'export const CHANGELOG: ChangelogEntry[] = [',
  `export const CHANGELOG: ChangelogEntry[] = [\n${newEntry}`
)
writeFileSync('src/data/changelog.ts', updated, 'utf-8')
console.log(`✓ changelog.ts → ${changes.length} записей для v${version}`)

function syncAndroidVersion(ver) {
  const path = 'android/app/build.gradle'
  let gradle
  try {
    gradle = readFileSync(path, 'utf-8')
  } catch {
    console.log(`⚠ ${path} не найден, пропускаем versionCode`)
    return
  }
  const [maj, min, pat] = ver.split('.').map(Number)
  if ([maj, min, pat].some(n => Number.isNaN(n))) {
    console.log(`⚠ версия "${ver}" не x.y.z, пропускаем versionCode`)
    return
  }
  const versionCode = maj * 1_000_000 + min * 1_000 + pat
  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`)
  gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${ver}"`)
  writeFileSync(path, gradle, 'utf-8')
  console.log(`✓ ${path} → versionName ${ver}, versionCode ${versionCode}`)
}

function parseChangelog(ver) {
  let md
  try {
    md = readFileSync('CHANGELOG.md', 'utf-8')
  } catch {
    return ['Исправления и улучшения']
  }

  const lines = md.split('\n')
  const items = []
  let inTarget = false
  let item = null

  for (const line of lines) {
    // Заголовок версии: минор/патч идут как `## [x.y.z]` (h2), а МАЖОР —
    // как `# [x.0.0]` (h1, один #). Секции `### feat/fix` сюда не попадают.
    if (line.startsWith('## ') || line.startsWith('# ')) {
      if (inTarget) break
      // строка вида: ## [1.1.0](url) (2026-05-01) | # [2.0.0](url) (...) | ## 1.1.0
      if (line.includes(`[${ver}]`) || line.includes(` ${ver} `)) {
        inTarget = true
      }
      continue
    }
    if (!inTarget) continue
    if (!line.trim() || line.startsWith('#')) {
      item = null
    } else if (line.startsWith('* ') || line.startsWith('- ')) {
      item = [line.slice(2).trim()]
      items.push(item)
    } else if (item) {
      // semantic-release может перенести продолжение пункта на новую строку.
      item.push(line.trim())
    }
  }

  const results = items.map(parts => parts.join(' ')
    .replace(/\s*\(\[.*?\]\([^)]*\)\)\s*$/, '')
    .replace(/^\*\*[^*]+:\*\*\s*/, '')
    .replace(/^\*\*[^*]+\*\*:\s*/, '')
    .trim())
    .filter(Boolean)

  return results.length > 0 ? results : ['Исправления и улучшения']
}
