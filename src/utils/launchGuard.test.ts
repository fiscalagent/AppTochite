import { afterEach, expect, it, vi } from 'vitest'
import { beginLaunch, finishLaunch, shouldOfferRecovery } from './launchGuard'

afterEach(() => {
  vi.restoreAllMocks()
  finishLaunch()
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
