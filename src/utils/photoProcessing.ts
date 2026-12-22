// Общий предел для импорта, аватаров, отчётов и водяных знаков.
// Не сохраняем результат завершённой операции в хвосте очереди.
let tail = Promise.resolve()

export function queuePhoto<T>(task: () => Promise<T>): Promise<T> {
  const result = tail.then(task)
  tail = result.then(() => {}, () => {})
  return result
}

export async function withImage<T>(source: Blob | string, draw: (img: HTMLImageElement) => T): Promise<T> {
  const img = new Image()
  const url = typeof source === 'string' ? source : URL.createObjectURL(source)
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('Image decode failed'))
      img.src = url
    })
    if (!img.naturalWidth || !img.naturalHeight) throw new Error('Empty image')
    return draw(img)
  } finally {
    img.onload = img.onerror = null
    img.removeAttribute('src')
    if (typeof source !== 'string') URL.revokeObjectURL(url)
  }
}

export function context(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')
  if (!ctx || !canvas.width || !canvas.height || ctx.isContextLost?.()) throw new Error('Canvas unavailable')
  return ctx
}

export function encodeCanvas(canvas: HTMLCanvasElement, type: 'image/jpeg' | 'image/png', quality?: number) {
  return new Promise<Blob>((resolve, reject) => {
    const ctx = context(canvas)
    canvas.toBlob(blob => {
      if (!blob?.size || blob.type !== type || ctx.isContextLost?.()) reject(new Error('Image encoding failed'))
      else resolve(blob)
    }, type, quality)
  })
}

// JPEG от Canvas всегда заканчивается EOI. Проверяем лишь края строки,
// не декодируя повторно весь кадр и не создавая ещё одну копию base64.
function isCanvasJPEG(data: unknown): data is string {
  if (typeof data !== 'string' || data.length < 100 || !data.startsWith('data:image/jpeg;base64,/9j/')) return false
  try {
    return atob(data.slice(-8)).endsWith('\xff\xd9')
  } catch {
    return false
  }
}

// Некоторые декодеры показывают даже оборванный JPEG. Проверяем наличие
// конца кадра, разрешая данные после него (например, видео Motion Photo).
// В обычном случае читаем только два коротких фрагмента файла.
async function checkInput(file: Blob) {
  if (!file.size) throw new Error('Empty image')
  if (typeof file.arrayBuffer !== 'function') return
  const start = new Uint8Array(await file.slice(0, 2).arrayBuffer())
  if (start[0] !== 0xff || start[1] !== 0xd8) return
  let end = file.size
  while (end > 1) {
    const offset = Math.max(0, end - 65536)
    const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer())
    for (let i = bytes.length - 1; i > 0; i--) {
      if (bytes[i] === 0xd9 && bytes[i - 1] === 0xff) return
    }
    end = offset + 1
  }
  throw new Error('Incomplete JPEG')
}

async function jpeg(source: Blob | string, width: number, quality: number, avatar = false) {
  if (typeof source !== 'string') await checkInput(source)
  const canvas = document.createElement('canvas')
  let blob: Blob
  try {
    await withImage(source, img => {
      const w = img.naturalWidth
      const h = img.naturalHeight
      if (avatar) {
        canvas.width = canvas.height = width
        const side = Math.min(w, h)
        context(canvas).drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, width, width)
      } else {
        const scale = Math.min(1, width / w)
        canvas.width = Math.round(w * scale)
        canvas.height = Math.round(h * scale)
        context(canvas).drawImage(img, 0, 0, canvas.width, canvas.height)
      }
    })
    if (typeof canvas.toBlob !== 'function') {
      context(canvas)
      const data = canvas.toDataURL('image/jpeg', quality)
      if (!isCanvasJPEG(data)) throw new Error('Invalid JPEG')
      return data
    }
    blob = await encodeCanvas(canvas, 'image/jpeg', quality)
  } finally {
    canvas.width = canvas.height = 0
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reader.onabort = () => reject(reader.error ?? new Error('JPEG read failed'))
    reader.onload = () => {
      const data = reader.result
      if (isCanvasJPEG(data)) resolve(data)
      else reject(new Error('Invalid JPEG'))
    }
    reader.readAsDataURL(blob)
  })
}

export function convert(source: Blob | string, compressed: boolean) {
  return jpeg(source, compressed ? 1280 : 1920, compressed ? 0.65 : 0.82)
}

export function resizeAvatar(file: Blob) {
  return jpeg(file, 300, 0.8, true)
}

export async function applyWatermark(b64: string): Promise<Blob> {
  const canvas = document.createElement('canvas')
  try {
    await withImage(b64, img => {
      const w = canvas.width = img.naturalWidth
      const h = canvas.height = img.naturalHeight
      const ctx = context(canvas)
      ctx.drawImage(img, 0, 0)
      const fontSize = Math.round(w * 0.020)
      const pad = Math.round(w * 0.032)
      ctx.font = `300 ${fontSize}px system-ui, sans-serif`
      ctx.textAlign = 'right'
      ctx.textBaseline = 'bottom'
      ctx.shadowColor = 'rgba(0,0,0,0.65)'
      ctx.shadowBlur = Math.round(fontSize * 0.9)
      ctx.fillStyle = 'rgba(255,255,255,0.38)'
      ctx.fillText('@AppTochite', w - pad, h - pad)
    })
    return await encodeCanvas(canvas, 'image/jpeg', 0.92)
  } finally {
    canvas.width = canvas.height = 0
  }
}

export function downloadPhoto(blob: Blob, name: string) {
  const a = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
  } finally {
    a.remove()
    // Дать браузеру начать чтение файла после обработки клика.
    window.setTimeout(() => URL.revokeObjectURL(url), 30000)
  }
}
