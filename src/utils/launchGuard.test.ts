import { afterEach, expect, it, vi } from 'vitest'
import { beginLaunch, finishLaunch, launchCheckpoint, launchTrace, markLaunch, shouldOfferRecovery } from './launchGuard'

afterEach(() => {
  vi.restoreAllMocks()
  finishLaunch()
  localStorage.removeItem('apptochite.android.launchTrace')
})

it('keeps counting interrupted launches while OPFS is still busy after the UI timeout', () => {
  for (let n = 0; n < 3; n++) {
    beginLaunch()
    markLaunch('opfs')
    launchCheckpoint('interface')
  }
  expect(shouldOfferRecovery()).toBe(true)
  expect(launchTrace()).toBe('start opfs')
  launchCheckpoint('backup')
  expect(shouldOfferRecovery()).toBe(false)
  expect(launchTrace()).toBe('start opfs ready')
})

it('waits for the UI even if OPFS was unavailable and ignores unrelated storage content', () => {
  beginLaunch()
  localStorage.setItem('apptochite.android.launchTrace', 'untrusted-data')
  markLaunch('skipped-or-failed')
  launchCheckpoint('backup')
  expect(launchTrace()).toBe('skipped-or-failed')
  launchCheckpoint('interface')
  expect(launchTrace()).toBe('skipped-or-failed ready')
})

it('offers recovery only after three interrupted starts and resets on success', () => {
  for (let n = 0; n < 3; n++) {
    expect(shouldOfferRecovery()).toBe(false)
    beginLaunch()
  }
  expect(shouldOfferRecovery()).toBe(true)
  finishLaunch()
  expect(shouldOfferRecovery()).toBe(false)
})

it('does not count a clean exit or backgrounding as a crash', () => {
  beginLaunch()
  beginLaunch()
  window.dispatchEvent(new Event('pagehide'))
  beginLaunch()
  expect(shouldOfferRecovery()).toBe(false)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  document.dispatchEvent(new Event('visibilitychange'))
  vi.restoreAllMocks()
  beginLaunch()
  beginLaunch()
  expect(shouldOfferRecovery()).toBe(false)
})

it('allows normal launch if the counter cannot be stored', () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
  expect(beginLaunch).not.toThrow()
  expect(shouldOfferRecovery()).toBe(false)
})
