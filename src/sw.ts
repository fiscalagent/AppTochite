/// <reference lib="WebWorker" />

import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL } from 'workbox-precaching'
import { registerRoute, NavigationRoute } from 'workbox-routing'
import { commitOPFSBackup, getOPFSBackupDirectory, withOPFSBackupLock } from './utils/opfsBackupFile'
import { readAutoBackupFromIDB } from './utils/autoBackupSnapshot'
import { SHARPENING_PHOTOS_STORE } from './db/sharpeningPhotos'

// Расширяем тип ServiceWorkerGlobalScope для __WB_MANIFEST.
declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>
}

// Авто-обновление: при установке новой версии немедленно берём управление.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event: ExtendableEvent) =>
  event.waitUntil(self.clients.claim())
)

precacheAndRoute(self.__WB_MANIFEST)
cleanupOutdatedCaches()

// SPA: все навигационные запросы → index.html из прекэша.
registerRoute(
  new NavigationRoute(
    createHandlerBoundToURL('/AppTochite/index.html'),
    { denylist: [/\/cleaner\.html$/, /\/guide\.html$/] }
  )
)

// ─── Periodic Background Sync ─────────────────────────────────────────────────

interface PeriodicSyncEvent extends ExtendableEvent {
  tag: string
}

const DB_NAME = 'AppTochiteDB'

self.addEventListener('periodicsync', (event: Event) => {
  const e = event as PeriodicSyncEvent
  if (e.tag === 'backup-sync') e.waitUntil(handlePeriodicSync())
})

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  if (event.data?.type === 'skipWaiting') self.skipWaiting()
})

async function handlePeriodicSync(): Promise<void> {
  const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  if (allClients.length > 0) {
    allClients.forEach((c: Client) => c.postMessage({ type: 'periodic-backup' }))
    return
  }
  await withOPFSBackupLock(performOPFSBackupFromSW)
}

function openIDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME)
    req.onupgradeneeded = () => req.transaction?.abort()
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function performOPFSBackupFromSW(): Promise<void> {
  let idb: IDBDatabase | undefined
  try {
    idb = await openIDB()
    const file = await readAutoBackupFromIDB(idb)
    if (!file) return
    const root = await getOPFSBackupDirectory(await navigator.storage.getDirectory(),
      idb.objectStoreNames.contains(SHARPENING_PHOTOS_STORE))
    await commitOPFSBackup(root, file)
  } catch { /* silent */ } finally {
    idb?.close()
  }
}
