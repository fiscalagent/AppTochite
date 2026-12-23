const key = 'apptochite.android.pendingLaunches'
const traceKey = 'apptochite.android.launchTrace'
const stages = [
  'start', 'schema', 'seed', 'ui', 'clients', 'opfs', 'opfs-ok', 'skipped-or-failed',
  'restore', 'restored', 'restore-error', 'ready',
] as const
type Stage = typeof stages[number]
let active = false
let interfaceStable = false
let backupSettled = false

// Only fixed codes. No exception messages, user records or file paths.
export function launchTrace(): string {
  try {
    return (localStorage.getItem(traceKey) ?? '').split(' ')
      .filter(code => stages.some(stage => stage === code)).slice(-10).join(' ')
  } catch { return '' }
}

export function markLaunch(stage: Stage) {
  try {
    const previous = stage === 'start' ? '' : launchTrace()
    localStorage.setItem(traceKey, [previous, stage].join(' ').trim().split(' ').slice(-10).join(' '))
  } catch { /* Diagnostics must never block startup. */ }
}

// A large first OPFS pass can still be active after the UI timeout.
export function launchCheckpoint(step: 'interface' | 'backup') {
  if (!active) return
  if (step === 'interface') interfaceStable = true
  else backupSettled = true
  if (interfaceStable && backupSettled) {
    markLaunch('ready')
    finishLaunch()
  }
}

function attempts() {
  try {
    const n = Number(localStorage.getItem(key))
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 3) : 0
  } catch { return 0 }
}

export function shouldOfferRecovery() {
  return attempts() >= 3
}

export function beginLaunch() {
  active = true
  interfaceStable = false
  backupSettled = false
  markLaunch('start')
  try { localStorage.setItem(key, String(Math.min(3, attempts() + 1))) }
  catch { return }
  window.addEventListener('pagehide', finishLaunch)
  document.addEventListener('visibilitychange', onVisibility)
  onVisibility()
}

function onVisibility() {
  if (document.visibilityState === 'hidden') finishLaunch()
}

export function finishLaunch() {
  active = false
  window.removeEventListener('pagehide', finishLaunch)
  document.removeEventListener('visibilitychange', onVisibility)
  try { localStorage.removeItem(key) } catch { /* storage unavailable */ }
}
