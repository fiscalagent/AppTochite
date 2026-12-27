import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { InAppBrowser } from '@capacitor/inappbrowser'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import NativeUpdateButton from './NativeUpdateButton'

const showToast = vi.hoisted(() => vi.fn())
vi.mock('../Toast/ToastContext', () => ({ useToast: () => ({ showToast }) }))
vi.mock('../../i18n', () => ({ useT: () => ({ components: { nativeUpdateOpenError: 'browser error' } }) }))
vi.mock('@capacitor/inappbrowser', () => ({ InAppBrowser: { openInExternalBrowser: vi.fn() } }))

const apkUrl = 'https://github.com/fiscalagent/AppTochite/releases/download/v3.0.2/app-release.apk'
const container = document.createElement('div')
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

async function clickDownload(onClick?: () => void) {
  await act(async () => root.render(
    <NativeUpdateButton apkUrl={apkUrl} className="download" onClick={onClick}>Download</NativeUpdateButton>,
  ))
  await act(async () => {
    container.querySelector('button')!.click()
    await vi.dynamicImportSettled()
  })
}

it('opens the selected release APK in an external browser and records the click', async () => {
  const onClick = vi.fn()
  await clickDownload(onClick)
  expect(onClick).toHaveBeenCalledOnce()
  expect(InAppBrowser.openInExternalBrowser).toHaveBeenCalledExactlyOnceWith({ url: apkUrl })
  expect(showToast).not.toHaveBeenCalled()
})

it('shows the download fallback message when the browser cannot open', async () => {
  vi.mocked(InAppBrowser.openInExternalBrowser).mockRejectedValueOnce(new Error('No browser'))
  await clickDownload()
  expect(showToast).toHaveBeenCalledExactlyOnceWith('browser error')
})
