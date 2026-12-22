import { useLayoutEffect, useRef, useState } from 'react'
import { convert, queuePhoto, resizeAvatar } from '../utils/photoProcessing'
import { useT } from '../i18n'
import { useToast } from '../components/Toast/ToastContext'

export const PHOTO_COMPRESS_KEY = 'photo-compression'
const IS_CAPACITOR = import.meta.env.MODE === 'capacitor'
type Source = () => Promise<Blob | string>
type Done = (b64: string) => unknown

async function nativeSources(capture: boolean, limit: number): Promise<Source[]> {
  const { Camera, CameraResultType, CameraSource } = await import('@capacitor/camera')
  if (capture) {
    // В 8.2.0 Uri оставляет файл в Pictures и копирует EXIF. DataUrl
    // декодируем напрямую без промежуточного fetch → Blob → File.
    const { dataUrl } = await Camera.getPhoto({
      source: CameraSource.Camera, resultType: CameraResultType.DataUrl,
      quality: 90, allowEditing: false, correctOrientation: true,
    })
    if (!dataUrl) throw new Error('Missing camera result')
    return [async () => dataUrl]
  }
  const { photos } = await Camera.pickImages({ quality: 90, correctOrientation: true, limit })
  return photos.map(({ webPath }) => async () => {
    if (!webPath) throw new Error('Missing gallery URI')
    const response = await fetch(webPath, { cache: 'no-store' })
    if (!response.ok) throw new Error('Gallery read failed')
    return response.blob()
  })
}

export function useCamera() {
  const t = useT()
  const { showToast } = useToast()
  const [processing, setProcessing] = useState(false)
  const [failed, setFailed] = useState(false)
  const active = useRef<AbortController | null>(null)
  const picker = useRef<HTMLInputElement | null>(null)

  useLayoutEffect(() => () => {
    active.current?.abort()
    active.current = null
    picker.current?.remove()
    picker.current = null
  }, [])

  async function process(getSources: () => Promise<Source[]>, done: Done, limit: number, avatar: boolean, exceeded?: () => void) {
    if (active.current || limit <= 0) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setProcessing(true)
    setFailed(false)
    let error = false
    try {
      const sources = await getSources()
      if (signal.aborted) return
      if (sources.length > limit) exceeded?.()
      const compressed = !avatar && localStorage.getItem(PHOTO_COMPRESS_KEY) === 'on'
      for (const load of sources.slice(0, limit)) {
        if (signal.aborted) break
        try {
          const result = await queuePhoto(async () => {
            if (signal.aborted) return
            const source = await load()
            if (signal.aborted) return
            return avatar && typeof source !== 'string' ? resizeAvatar(source) : convert(source, compressed)
          })
          if (!signal.aborted && result) await done(result)
        } catch {
          error = true
        }
      }
    } catch (e) {
      // LegacyCameraFlow.USER_CANCELLED. Отказ в разрешении и ошибки чтения видимы.
      error = !(e instanceof Error && e.message === 'User cancelled photos app')
    } finally {
      if (!signal.aborted) {
        active.current = null
        setProcessing(false)
        setFailed(error)
        if (error) showToast(t.components.photoError)
      }
    }
  }

  function pick(capture: boolean, done: Done, limit: number, avatar = false, exceeded?: () => void) {
    if (active.current || limit <= 0) return
    if (IS_CAPACITOR && !avatar) {
      return void process(() => nativeSources(capture, limit), done, limit, false, exceeded)
    }
    // В старых WebView нет события cancel. Не блокируем форму до change.
    picker.current?.remove()
    const input = document.createElement('input')
    picker.current = input
    input.type = 'file'
    input.accept = 'image/*'
    input.multiple = !capture && !avatar
    if (capture) input.setAttribute('capture', 'environment')
    input.style.display = 'none'
    document.body.appendChild(input)
    function cleanup() {
      if (picker.current === input) picker.current = null
      input.remove()
      input.onchange = input.oncancel = null
    }
    input.oncancel = cleanup
    input.onchange = () => {
      if (picker.current !== input) return
      const files = Array.from(input.files ?? [])
      cleanup()
      if (files.length) void process(async () => files.map(file => async () => file), done, limit, avatar, exceeded)
    }
    try { input.click() } catch { cleanup(); showToast(t.components.photoError) }
  }

  return {
    processing, failed,
    isProcessing: () => active.current !== null,
    openCamera: (done: Done) => pick(true, done, 1),
    openGallery: (done: Done, limit: number, exceeded?: () => void) => pick(false, done, limit, false, exceeded),
    pickAvatarFile: (capture: boolean, done: Done) => pick(capture, done, 1, true),
  }
}
