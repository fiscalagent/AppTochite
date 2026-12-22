import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyWatermark, convert, queuePhoto, resizeAvatar } from './photoProcessing'

let canvas: HTMLCanvasElement
let image: HTMLImageElement
let failDecode: boolean
const drawImage = vi.fn()
const create = vi.fn()
const revoke = vi.fn()
const jpeg = new Blob([new Uint8Array([255, 216, 255]), new Uint8Array(100), new Uint8Array([255, 217])], { type: 'image/jpeg' })

beforeEach(() => {
  failDecode = false
  vi.stubGlobal('URL', { createObjectURL: create.mockReturnValue('blob:test'), revokeObjectURL: revoke })
  vi.stubGlobal('Image', class {
    naturalWidth = 3000
    naturalHeight = 4000
    onload?: () => void
    onerror?: () => void
    removeAttribute = vi.fn()
    set src(_url: string) {
      image = this as unknown as HTMLImageElement
      queueMicrotask(() => failDecode ? this.onerror?.() : this.onload?.())
    }
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    canvas = this as HTMLCanvasElement
    return { drawImage, fillText: vi.fn() } as unknown as CanvasRenderingContext2D
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(jpeg))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('serializes work across callers and recovers after a rejection', async () => {
  const events: string[] = []
  let active = 0
  let peak = 0
  const jobs = Array.from({ length: 10 }, (_, i) => queuePhoto(async () => {
    peak = Math.max(peak, ++active)
    events.push('start' + i)
    await new Promise(resolve => setTimeout(resolve, 1))
    events.push('end' + i)
    active--
    if (i === 3) throw Error('bad')
  }))
  const results = await Promise.allSettled(jobs)
  expect(results.filter(r => r.status === 'rejected')).toHaveLength(1)
  expect(peak).toBe(1)
  expect(events).toEqual(jobs.flatMap((_, i) => ['start' + i, 'end' + i]))
})

it.each([[false, 1920, 2560, 0.82], [true, 1280, 1707, 0.65]] as const)(
  'preserves portrait geometry and one JPEG encoding, compression %s', async (compressed, width, height, quality) => {
    await expect(convert(jpeg, compressed)).resolves.toMatch(/^data:image\/jpeg;base64,/)
    expect(drawImage).toHaveBeenCalledWith(image, 0, 0, width, height)
    expect(canvas.toBlob).toHaveBeenCalledTimes(1)
    expect(canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', quality)
    expect(canvas.width + canvas.height).toBe(0)
    expect(revoke).toHaveBeenCalledWith('blob:test')
    expect(image.onload).toBeNull()
    expect(image.onerror).toBeNull()
  })

it('keeps the centered avatar crop and watermark quality', async () => {
  await resizeAvatar(jpeg)
  expect(drawImage).toHaveBeenCalledWith(image, 0, 500, 3000, 3000, 0, 0, 300, 300)
  expect(canvas.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.8)
  await applyWatermark('data:image/jpeg;base64,/9j/2Q==')
  expect(canvas.toBlob).toHaveBeenLastCalledWith(expect.any(Function), 'image/jpeg', 0.92)
  expect(canvas.width).toBe(0)
  expect(create).toHaveBeenCalledTimes(1)
})

it('rejects JPEGs without an end marker but permits trailing motion data', async () => {
  await expect(convert(jpeg.slice(0, -2), false)).rejects.toThrow('Incomplete JPEG')
  expect(create).not.toHaveBeenCalled()
  await expect(convert(new Blob([jpeg, new Uint8Array(65535)]), false)).resolves.toMatch(/^data:image/)
})

it.each(['decode', 'draw', 'context', 'null', 'wrong type', 'empty', 'truncated', 'reader', 'throw'])('rejects %s and releases the URL without returning the original', async reason => {
  if (reason === 'decode') failDecode = true
  if (reason === 'draw') drawImage.mockImplementationOnce(() => { throw Error('draw') })
  if (reason === 'context') vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValueOnce(null)
  const encode = vi.mocked(HTMLCanvasElement.prototype.toBlob)
  if (reason === 'null') encode.mockImplementationOnce(cb => cb(null))
  if (reason === 'truncated') encode.mockImplementationOnce(cb => cb(jpeg.slice(0, -2, 'image/jpeg')))
  if (reason === 'wrong type') encode.mockImplementationOnce(cb => cb(new Blob(['png'], { type: 'image/png' })))
  if (reason === 'empty') encode.mockImplementationOnce(cb => cb(new Blob([], { type: 'image/jpeg' })))
  if (reason === 'throw') encode.mockImplementationOnce(() => { throw Error('encoder') })
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  if (reason === 'reader') read.mockImplementationOnce(() => { throw Error('reader') })
  const original = new Blob(['source'])
  await expect(convert(original, false)).rejects.toThrow()
  expect(read.mock.calls.some(([blob]) => blob === original)).toBe(false)
  if (reason === 'reader') expect(read.mock.calls[0][0]).toBe(jpeg)
  expect(revoke).toHaveBeenCalledTimes(1)
  expect(image.removeAttribute).toHaveBeenCalledWith('src')
  expect(image.onerror).toBeNull()
  if (!['context', 'decode'].includes(reason)) expect(canvas.width).toBe(0)
})
