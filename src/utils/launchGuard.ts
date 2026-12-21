const key = 'apptochite.android.pendingLaunches'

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
  window.removeEventListener('pagehide', finishLaunch)
  document.removeEventListener('visibilitychange', onVisibility)
  try { localStorage.removeItem(key) } catch { /* storage unavailable */ }
}
