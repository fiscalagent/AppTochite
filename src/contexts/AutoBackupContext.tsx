import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { db } from '../db/instance'
import { resumeSharpeningPhotoMigration } from '../db/migrateSharpeningPhotos'
import { performOPFSBackup, performFolderBackup } from '../utils/backup'
import { performCloudBackup } from '../utils/cloudBackup'
import { launchCheckpoint, markLaunch } from '../utils/launchGuard'

interface AutoBackupContextValue {
  lastBackupTick: number  // increments after each successful backup — use to refresh UI
  requestBackup: () => void  // немедленный бэкап в обход дебаунса — на момент, когда данные точно изменились
}

const AutoBackupContext = createContext<AutoBackupContextValue>({ lastBackupTick: 0, requestBackup: () => {} })

const DEBOUNCE_MS = 2 * 60 * 1000

// requestBackup() вызывается синхронно сразу после «Принять в заточку» и
// «Готово» — в этот момент экран как раз переходит на следующий (навигация,
// коммит React). Подготовка JSON с фотографиями при немедленном
// запуске конкурирует за главный поток ровно с этим переходом. requestIdleCallback
// откладывает её до момента, когда браузер свободен (переход уже отрисован), не
// теряя сам бэкап: если TIMEOUT_MS истечёт раньше простоя, коллбэк всё равно
// выполнится. requestIdleCallback нет в части WebView/Safari — тогда просто
// setTimeout(0), что уже выносит работу из текущего тика синхронного кода.
function runWhenIdle(fn: () => void): void {
  const w = window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }
  if (typeof w.requestIdleCallback === 'function') w.requestIdleCallback(fn, { timeout: 2000 })
  else window.setTimeout(fn, 0)
}

// Папочный авто-бэкап в APK — через нативный SAF-плагин. Динамический импорт
// под литералом MODE, чтобы PWA-сборка вырезала и ветку, и chunk плагина.
const IS_CAPACITOR = import.meta.env.MODE === 'capacitor'

// Each destination has one writer and at most one pending refresh. Network
// latency must not delay a newer OPFS snapshot or a write to the local folder.
function backupChannel(write: () => Promise<void>) {
  let busy = false
  let pending = false
  return async () => {
    if (busy) {
      pending = true
      return
    }
    busy = true
    try {
      do {
        pending = false
        try { await write() } catch { /* Other channels remain independent. */ }
      } while (pending)
    } finally {
      busy = false
    }
  }
}

const saveFolder = backupChannel(() => performFolderBackup(db))
const saveCloud = backupChannel(() => performCloudBackup(db))
const saveNative = backupChannel(async () => {
  if (!IS_CAPACITOR) return
  const native = await import('../utils/nativeFolderBackup')
  await native.reconcilePickedFolder(db).catch(() => {})
  await native.performNativeFolderBackup(db)
})

// хук-аксессор живёт рядом с провайдером; выносить в отдельный файл ради HMR не оправдано
// eslint-disable-next-line react-refresh/only-export-components
export function useAutoBackup() {
  return useContext(AutoBackupContext)
}

export function AutoBackupProvider({ children }: { children: React.ReactNode }) {
  const [lastBackupTick, setLastBackupTick] = useState(0)
  const lastRunAtRef = useRef(0)
  const inFlightRef = useRef(false)
  const pendingRef = useRef(false)

  // force=true — обход дебаунса: зовётся из мест, где данные ТОЧНО только что
  // изменились (готова заточка, принят нож), а не просто по фокусу/таймеру.
  // Раньше единственными триггерами были visibilitychange/pagehide — а pagehide
  // на Android-APK не гарантированно успевает завершить асинхронную цепочку до
  // выгрузки страницы (особенно с холодным динамическим импортом native-модуля),
  // поэтому папочный бэкап мог отставать на целую сессию («добавил сегодня —
  // авто не сохранило», хотя ручной «Сохранить сейчас» работал всегда).
  const runBackup = useCallback(async function run(force = false) {
    const now = Date.now()
    if (inFlightRef.current) {
      if (force) pendingRef.current = true
      return
    }
    if (!force && now - lastRunAtRef.current < DEBOUNCE_MS) return
    inFlightRef.current = true
    lastRunAtRef.current = now
    try {
      // .catch: сбой OPFS (в APK-WebView он может быть недоступен) не должен
      // обрывать остальные пути — иначе папочный/облачный бэкап не выполнится.
      if (IS_CAPACITOR) markLaunch('opfs')
      try {
        await performOPFSBackup(db)
        runWhenIdle(() => {
          void resumeSharpeningPhotoMigration(db).catch(error => {
            console.error('[AppTochite] photo migration paused:', error)
          })
        })
        if (IS_CAPACITOR) markLaunch('opfs-ok')
      } catch {
        if (IS_CAPACITOR) markLaunch('skipped-or-failed')
      } finally {
        if (IS_CAPACITOR) launchCheckpoint('backup')
      }
      void saveFolder()
      void saveCloud()
      if (IS_CAPACITOR) void saveNative()
      setLastBackupTick(t => t + 1)
    } catch {
      // silently skip — OPFS is always available, failures are transient
    } finally {
      inFlightRef.current = false
      if (pendingRef.current) {
        pendingRef.current = false
        void run(true)
      }
    }
  }, [])

  useEffect(() => {
    // Прогрев чанка native-модуля сразу на маунте: import() кэширует модуль
    // после первой загрузки, поэтому все последующие import() (в т.ч. из
    // pagehide-обработчика, где время на загрузку чанка не гарантировано)
    // резолвятся синхронно из кэша.
    if (IS_CAPACITOR) import('../utils/nativeFolderBackup').catch(() => {})

    // Let the first frame render. A backgrounded WebView can suspend timers,
    // so flush the initial request on hide as well as on pagehide.
    let initial = true
    function start() {
      initial = false
      window.clearTimeout(timer)
      void runBackup()
    }
    const timer = window.setTimeout(start, 250)

    function onVisible() {
      if (initial || document.visibilityState === 'visible') start()
    }
    // pagehide вместо visibilitychange='hidden': браузер гарантированно даёт
    // ~1-2с на синхронную/коротко-асинхронную работу до выгрузки страницы.
    // visibilitychange='hidden' такой гарантии не даёт — WebView Android может
    // оборвать запись авто-бэкапа на полпути.
    function onPageHide() {
      start()
    }

    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [runBackup])

  return (
    <AutoBackupContext.Provider value={{ lastBackupTick, requestBackup: () => runWhenIdle(() => runBackup(true)) }}>
      {children}
    </AutoBackupContext.Provider>
  )
}
