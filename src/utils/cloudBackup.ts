import type { AppTochiteDB } from '../db/instance'
import { getExternalBackupSnapshot, localDayStr, withExternalBackupLock } from './backup'
import { track } from '../services/analytics'
import { uuid } from './uuid'

// ─── Константы ───────────────────────────────────────────────────────────────

const YANDEX_TOKEN_KEY = 'yandexToken'
const YANDEX_AUTO_KEY = 'yandexAutoBackup'
const YANDEX_LAST_AT_KEY = 'yandexLastBackupAt'
const YANDEX_LAST_FILE_KEY = 'yandexLastBackupFile'
const YANDEX_LAST_SIG_KEY = 'yandexLastBackupSig'      // сигнатура данных последней успешной заливки
const CLOUD_DEVICE_ID_KEY = 'cloudDeviceId'            // стабильный id устройства для имён снапшотов

const APP_FOLDER = 'app:/'           // Яндекс.Диск: папка приложения (Приложения/<имя>)
const MAX_SNAPSHOTS = 7
const BACKUP_PREFIX = 'backup-'

const DISK_API = 'https://cloud-api.yandex.net/v1/disk'

// ─── Token CRUD ───────────────────────────────────────────────────────────────

export async function getYandexToken(database: AppTochiteDB): Promise<string | null> {
  const entry = await database.settings.get(YANDEX_TOKEN_KEY)
  return entry ? (entry.value as string) : null
}

export async function saveYandexToken(database: AppTochiteDB, token: string): Promise<void> {
  await database.settings.put({ key: YANDEX_TOKEN_KEY, value: token })
}

export async function removeYandexToken(database: AppTochiteDB): Promise<void> {
  await database.settings.bulkDelete([
    YANDEX_TOKEN_KEY,
    YANDEX_LAST_AT_KEY,
    YANDEX_LAST_FILE_KEY,
    YANDEX_AUTO_KEY,        // иначе авто-бэкап молча оживёт при переподключении
    YANDEX_LAST_SIG_KEY,
  ])
}

// ─── Auto-backup setting ──────────────────────────────────────────────────────

export async function getCloudAutoBackup(database: AppTochiteDB): Promise<boolean> {
  const entry = await database.settings.get(YANDEX_AUTO_KEY)
  return entry ? (entry.value as boolean) : false
}

export async function setCloudAutoBackup(database: AppTochiteDB, value: boolean): Promise<void> {
  await database.settings.put({ key: YANDEX_AUTO_KEY, value })
}

export async function getCloudLastAt(database: AppTochiteDB): Promise<Date | null> {
  const entry = await database.settings.get(YANDEX_LAST_AT_KEY)
  return entry ? new Date(entry.value as string) : null
}

// ─── Device id ────────────────────────────────────────────────────────────────
// Стабильный короткий id этого устройства — входит в имя снапшота, чтобы устройства
// одного пользователя не перетирали файлы друг друга. Живёт в settings (вне бэкапа),
// независим от analyticsDeviceId (аналитику можно отключить).

async function getCloudDeviceId(database: AppTochiteDB): Promise<string> {
  const entry = await database.settings.get(CLOUD_DEVICE_ID_KEY)
  if (entry?.value) return entry.value as string
  const id = uuid().slice(0, 8)
  await database.settings.put({ key: CLOUD_DEVICE_ID_KEY, value: id })
  return id
}

// Прочитать id без создания — для листинга снапшотов до первой заливки.
export async function peekCloudDeviceId(database: AppTochiteDB): Promise<string | null> {
  const entry = await database.settings.get(CLOUD_DEVICE_ID_KEY)
  return entry?.value ? (entry.value as string) : null
}

// ─── Snapshot list ────────────────────────────────────────────────────────────

export interface CloudSnapshot {
  name: string
  createdAt: Date
  size: number
  deviceId: string | null   // null = старый файл без device-id (до этой версии)
  fromThisDevice: boolean
}

interface YandexResourceItem {
  name: string
  created: string
  size: number
  file?: string
  type: string
}

interface YandexListResponse {
  _embedded?: {
    items: YandexResourceItem[]
  }
}

// Имя снапшота: backup-<deviceId8>-<YYYY-MM-DD>.json (новое) либо backup-<YYYY-MM-DD>[-<HHMM>].json
// (старые версии, без device-id). deviceId — ровно 8 hex-символов, год начинается с 20 —
// поэтому форматы однозначно различимы.
function parseDeviceId(name: string): string | null {
  const m = /^backup-([0-9a-f]{8})-\d{4}-\d{2}-\d{2}\.json$/.exec(name)
  return m ? m[1] : null
}

export async function listYandexSnapshots(
  token: string,
  currentDeviceId?: string | null,
): Promise<CloudSnapshot[]> {
  const url = `${DISK_API}/resources?path=${encodeURIComponent(APP_FOLDER)}&limit=100&sort=-created`
  const res = await fetch(url, { headers: { Authorization: `OAuth ${token}` } })

  if (res.status === 404) return []
  if (!res.ok) throw new YandexApiError(res.status)

  const json = await res.json() as YandexListResponse
  const items = json._embedded?.items ?? []

  return items
    .filter(it => it.type === 'file' && it.name.startsWith(BACKUP_PREFIX) && it.name.endsWith('.json') && it.file)
    .map(it => {
      const deviceId = parseDeviceId(it.name)
      return {
        name: it.name,
        createdAt: new Date(it.created),
        size: it.size,
        deviceId,
        fromThisDevice: deviceId != null && deviceId === currentDeviceId,
      }
    })
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
}

// ─── Upload ───────────────────────────────────────────────────────────────────

// Имя файла — <deviceId>-<день> (без времени): один снапшот в сутки на устройство,
// overwrite перезаписывает внутридневные пере-заливки. Ротация 7 на устройство = неделя.
function backupFilename(deviceId: string): string {
  return `${BACKUP_PREFIX}${deviceId}-${localDayStr()}.json`
}

export class YandexApiError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`Yandex API error: ${status}`)
    this.status = status
    this.name = 'YandexApiError'
  }
}

// Сырая заливка готового бэкапа. Без побочных эффектов на settings.
async function putBackup(token: string, file: Blob, filename: string): Promise<'ok' | 'auth-error' | 'error'> {
  const path = `${APP_FOLDER}${filename}`

  // Получаем URL для загрузки
  const uploadLinkRes = await fetch(
    `${DISK_API}/resources/upload?path=${encodeURIComponent(path)}&overwrite=true`,
    { headers: { Authorization: `OAuth ${token}` } }
  )
  if (uploadLinkRes.status === 401) return 'auth-error'
  if (!uploadLinkRes.ok) return 'error'

  const { href } = await uploadLinkRes.json() as { href: string }

  // Загружаем файл
  const uploadRes = await fetch(href, {
    method: 'PUT',
    body: file,
    headers: { 'Content-Type': 'application/json' },
  })
  if (!uploadRes.ok) return 'error'

  return 'ok'
}

async function publishBackup(database: AppTochiteDB, token: string, file: Blob, signature: string) {
  const deviceId = await getCloudDeviceId(database)
  const filename = backupFilename(deviceId)
  const confirmed = (await database.settings.get(YANDEX_LAST_FILE_KEY))?.value
  await rotateSnapshots(token, deviceId, filename, confirmed)

  const result = await putBackup(token, file, filename)
  if (result !== 'ok') return result

  await database.transaction('rw', database.settings, () => database.settings.bulkPut([
    { key: YANDEX_LAST_AT_KEY, value: new Date().toISOString() },
    { key: YANDEX_LAST_SIG_KEY, value: signature },
    { key: YANDEX_LAST_FILE_KEY, value: filename },
  ]))
  return 'ok'
}

// Ручная заливка («Сохранить сейчас») всегда публикует свежий снимок.
export async function uploadToYandex(
  database: AppTochiteDB,
  token: string,
): Promise<'ok' | 'auth-error' | 'error'> {
  try {
    return await withExternalBackupLock(database, 'yandex', async () => {
      const snapshot = await getExternalBackupSnapshot(database)
      if (!snapshot) return 'error'

      return publishBackup(database, token, snapshot.file, snapshot.signature)
    })
  } catch (error) {
    return error instanceof YandexApiError && error.status === 401 ? 'auth-error' : 'error'
  }
}

// Освобождаем место под сегодняшнюю копию, сохраняя самые свежие снимки устройства.
async function rotateSnapshots(token: string, deviceId: string, filename: string, confirmed: unknown): Promise<void> {
  const snapshots = await listYandexSnapshots(token, deviceId)
  const older = snapshots.filter(s => s.deviceId === deviceId && s.name !== filename)
  const keepConfirmed = older.some(s => s.name === confirmed) ? 1 : 0
  const removable = older.filter(s => s.name !== confirmed)
  for (const snap of removable.slice(MAX_SNAPSHOTS - 1 - keepConfirmed)) {
    const path = `${APP_FOLDER}${snap.name}`
    const res = await fetch(
      `${DISK_API}/resources?path=${encodeURIComponent(path)}&permanently=true`,
      { method: 'DELETE', headers: { Authorization: `OAuth ${token}` } }
    )
    if (!res.ok && res.status !== 404) throw new YandexApiError(res.status)
  }
}

export async function performCloudBackup(database: AppTochiteDB): Promise<void> {
  await withExternalBackupLock(database, 'yandex', async () => {
    const [token, autoEnabled] = await Promise.all([
      getYandexToken(database),
      getCloudAutoBackup(database),
    ])
    if (!token || !autoEnabled) return

    const snapshot = await getExternalBackupSnapshot(database, YANDEX_LAST_SIG_KEY)
    if (!snapshot) return

    const result = await publishBackup(database, token, snapshot.file, snapshot.signature)
    if (result !== 'ok') return
    track('cloud_upload', { trigger: 'auto' }).catch(() => {})
  })
}

// ─── OAuth helpers ────────────────────────────────────────────────────────────

const OAUTH_STATE_KEY = 'yandexOAuthState'

export function buildOAuthUrl(clientId: string, redirectUri: string): string {
  const state = uuid()
  sessionStorage.setItem(OAUTH_STATE_KEY, state)
  const params = new URLSearchParams({
    response_type: 'token',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    force_confirm: 'yes',
  })
  return `https://oauth.yandex.ru/authorize?${params}`
}

export function consumeOAuthState(): string | null {
  const state = sessionStorage.getItem(OAUTH_STATE_KEY)
  sessionStorage.removeItem(OAUTH_STATE_KEY)
  return state
}
