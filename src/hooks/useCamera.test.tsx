import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera'
import * as photo from '../utils/photoProcessing'

const toast = vi.hoisted(() => vi.fn())
vi.mock('../components/Toast/ToastContext', () => ({ useToast: () => ({ showToast: toast }) }))
vi.mock('../i18n', () => ({ useT: () => ({ components: { photoError: 'error' } }) }))
vi.mock('@capacitor/camera', () => ({
  Camera: { pickImages: vi.fn(), getPhoto: vi.fn() },
  CameraResultType: { DataUrl: 'dataUrl' }, CameraSource: { Camera: 'CAMERA' },
}))

let hook: ReturnType<typeof import('./useCamera').useCamera>
let root: Root
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubEnv('MODE', 'capacitor')
  const { useCamera } = await import('./useCamera')
  function TestCamera() {
    hook = useCamera()
    return null
  }
  root = createRoot(document.createElement('div'))
  await act(async () => root.render(<TestCamera />))
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function settle() {
  await act(async () => { await vi.waitFor(() => expect(hook.isProcessing()).toBe(false)) })
}

it('decodes the camera result directly once, distinguishes cancellation and denied access', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const convert = vi.spyOn(photo, 'convert').mockResolvedValue('result')
  const done = vi.fn()
  vi.mocked(Camera.getPhoto).mockResolvedValueOnce({ dataUrl: 'data:image/jpeg;base64,abc', format: 'jpeg', saved: false })
    .mockRejectedValueOnce(Error('User cancelled photos app')).mockRejectedValueOnce(Error('permission denied'))
  await act(async () => { hook.openCamera(done); hook.openCamera(done) })
  await settle()
  expect(Camera.getPhoto).toHaveBeenCalledWith({ resultType: CameraResultType.DataUrl, source: CameraSource.Camera,
    quality: 90, correctOrientation: true, allowEditing: false })
  expect(convert).toHaveBeenCalledWith('data:image/jpeg;base64,abc', false)
  expect(fetch).not.toHaveBeenCalled()
  await act(async () => hook.openCamera(done))
  await settle()
  expect(toast).not.toHaveBeenCalled()
  await act(async () => hook.openCamera(done))
  await settle()
  expect(toast).toHaveBeenCalledOnce()
  expect(done).toHaveBeenCalledExactlyOnceWith('result')
})

it('waits for each gallery conversion, continues after URI failure, enforces capacity', async () => {
  vi.mocked(Camera.pickImages).mockResolvedValue({ photos: ['a','bad','c','extra'].map(webPath => ({ webPath, format: 'jpeg' })) })
  const events: string[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    events.push(path)
    return { ok: path !== 'bad', blob: async () => new Blob([path]) }
  })
  vi.spyOn(photo, 'convert').mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 2))
    events.push('encoded')
    return 'result'
  })
  const exceeded = vi.fn()
  await act(async () => hook.openGallery(() => events.push('added'), 3, exceeded))
  await settle()
  expect(events).toEqual(['a','encoded','added','bad','c','encoded','added'])
  expect(exceeded).toHaveBeenCalledOnce()
  expect(toast).toHaveBeenCalledOnce()
})
