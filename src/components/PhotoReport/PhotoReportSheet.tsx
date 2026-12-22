import { context, downloadPhoto, encodeCanvas, queuePhoto, withImage } from '../../utils/photoProcessing'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Sharpening } from '../../db/db'
import { startBlur } from '../../utils/modalBlur'
import { track } from '../../services/analytics'
import { shareFilesNative } from '../../utils/nativeShare'
import { uuid } from '../../utils/uuid'
import { useT } from '../../i18n'
import s from './PhotoReportSheet.module.css'

// В APK navigator.share файлов нет — шарим нативно (см. nativeShare.ts).
// Литерал, чтобы Rollup вырезал нативную ветку из PWA-сборки.
const IS_CAPACITOR = import.meta.env.MODE === 'capacitor'

interface Props {
  photos: string[]
  sharpening: Sharpening
  onClose: () => void
}

function sampleRegion(ctx: CanvasRenderingContext2D, x: number, y: number, rw: number, rh: number) {
  const data = ctx.getImageData(Math.round(x), Math.round(y), Math.round(rw), Math.round(rh)).data
  let sum = 0
  const n = data.length / 4
  for (let i = 0; i < data.length; i += 4) {
    sum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
  }
  const mean = sum / n
  let vSum = 0
  for (let i = 0; i < data.length; i += 4) {
    const l = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
    vSum += (l - mean) ** 2
  }
  return { brightness: mean, std: Math.sqrt(vSum / n) }
}

function cornerScore(r: { brightness: number; std: number }) {
  return r.brightness * 0.65 + r.std * 0.35
}

function renderReport(canvas: HTMLCanvasElement, b64: string, sh: Sharpening, stonesPrefix: string, microbevelPrefix: string, cancelled: () => boolean): Promise<void> {
  return withImage(b64, img => {
    if (cancelled()) return
    const w = img.naturalWidth
    const h = img.naturalHeight
    canvas.width = w
    canvas.height = h

    const ctx = context(canvas)
    ctx.drawImage(img, 0, 0)

    const pad = Math.round(w * 0.045)
    const fontSize = Math.round(w * 0.034)
    const lineH = Math.round(fontSize * 1.55)
    const font = `300 ${fontSize}px system-ui, sans-serif`

    const stones = sh.stones ? [...sh.stones].sort((a, b) => a.order - b.order) : []

    // --- Анализ четырёх углов ---
    const rw = Math.round(w * 0.5)
    const rh = Math.round(h * 0.20)
    const topLeft  = sampleRegion(ctx, 0,     0,     rw, rh)
    const topRight = sampleRegion(ctx, w - rw, 0,     rw, rh)
    const botLeft  = sampleRegion(ctx, 0,     h - rh, rw, rh)
    const botRight = sampleRegion(ctx, w - rw, h - rh, rw, rh)

    // Выбор стороны для ножа (верх)
    const knifeOnLeft = cornerScore(topLeft) <= cornerScore(topRight)

    // Выбор стороны для камней (низ): если разница мала — полная ширина
    const botScoreL = cornerScore(botLeft)
    const botScoreR = cornerScore(botRight)
    const botDiff = Math.abs(botScoreL - botScoreR)
    const stonesFullWidth = botDiff < 30
    const stonesOnLeft = stonesFullWidth || botScoreL <= botScoreR

    // Максимальная ширина текстового блока камней
    const stoneMaxW = stonesFullWidth
      ? w - pad * 2
      : Math.round(w * 0.60) - pad * 2

    // Адаптивная непрозрачность градиентов
    const topOpacity = 0.45 + (Math.max(topLeft.brightness, topRight.brightness) / 255) * 0.40

    const botBrightness = stonesFullWidth
      ? (botLeft.brightness + botRight.brightness) / 2
      : stonesOnLeft ? botLeft.brightness : botRight.brightness
    const botOpacity = 0.50 + (botBrightness / 255) * 0.35

    const knifeInfo = [sh.knifeBrand, sh.steel, sh.hrc ? `${sh.hrc} HRC` : null]
      .filter(Boolean).join(' · ')

    // --- Верхний градиент ---
    const topGradH = Math.round(h * 0.22)
    const topGrad = ctx.createLinearGradient(0, 0, 0, topGradH)
    topGrad.addColorStop(0, `rgba(0,0,0,${topOpacity.toFixed(2)})`)
    topGrad.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = topGrad
    ctx.fillRect(0, 0, w, topGradH)

    // --- Нож + угол (верх) ---
    ctx.textBaseline = 'top'
    ctx.font = font

    // Измеряем угол первым, чтобы гарантированно оставить под него место
    const mbLabel = sh.microbevelAngle != null ? `${microbevelPrefix} ${sh.microbevelAngle}°` : ''
    const angleLabel = sh.angle != null
      ? (mbLabel ? `∠ ${sh.angle}° · ${mbLabel}` : `∠ ${sh.angle}°`)
      : mbLabel
    const angleW = angleLabel ? ctx.measureText(angleLabel).width : 0
    const angleGap = angleW > 0 ? Math.round(w * 0.03) : 0
    const knifeMaxW = w - pad * 2 - angleW - angleGap

    ctx.fillStyle = 'rgba(255,255,255,0.80)'
    if (knifeOnLeft) {
      ctx.textAlign = 'left'
      ctx.fillText(knifeInfo, pad, pad, knifeMaxW)
    } else {
      ctx.textAlign = 'right'
      ctx.fillText(knifeInfo, w - pad, pad, knifeMaxW)
    }

    if (angleLabel) {
      ctx.fillStyle = 'rgba(255,255,255,0.70)'
      if (knifeOnLeft) {
        ctx.textAlign = 'right'
        ctx.fillText(angleLabel, w - pad, pad)
      } else {
        ctx.textAlign = 'left'
        ctx.fillText(angleLabel, pad, pad)
      }
    }

    ctx.textAlign = 'left'

    // --- Камни ---
    if (stones.length) {
      ctx.textBaseline = 'alphabetic'
      ctx.font = font

      const maxOrder = Math.max(...stones.map(st => st.order))
      const prefix = stonesPrefix
      const arrowText = ' → '
      const prefixW = ctx.measureText(prefix).width
      const arrowW   = ctx.measureText(arrowText).width

      // Перенос в пределах тёмной зоны
      const lines: (typeof stones)[] = [[]]
      let lineUsed = prefixW

      for (const st of stones) {
        const stW = ctx.measureText(st.name).width
        const currentLine = lines[lines.length - 1]
        const isFirstOnLine = currentLine.length === 0
        const needed = (isFirstOnLine ? 0 : arrowW) + stW
        if (!isFirstOnLine && lineUsed + needed > stoneMaxW) {
          lines.push([st])
          lineUsed = stW
        } else {
          currentLine.push(st)
          lineUsed += needed
        }
      }

      // Нижний градиент
      const botGradH = Math.max(Math.round(h * 0.28), (lines.length + 1) * lineH * 1.8)
      const botGrad = ctx.createLinearGradient(0, h - botGradH, 0, h)
      botGrad.addColorStop(0, 'rgba(0,0,0,0)')
      botGrad.addColorStop(1, `rgba(0,0,0,${botOpacity.toFixed(2)})`)
      ctx.fillStyle = botGrad
      ctx.fillRect(0, h - botGradH, w, botGradH)

      // Рендер камней
      const baseY = h - pad

      for (let li = 0; li < lines.length; li++) {
        const y = baseY - (lines.length - 1 - li) * lineH
        const line = lines[li]

        if (stonesOnLeft) {
          // Левое выравнивание
          let x = pad
          if (li === 0) {
            ctx.fillStyle = 'rgba(255,255,255,0.45)'
            ctx.fillText(prefix, x, y)
            x += prefixW
          }
          for (let i = 0; i < line.length; i++) {
            const st = line[i]
            if (i > 0) {
              ctx.fillStyle = 'rgba(255,255,255,0.40)'
              ctx.fillText(arrowText, x, y)
              x += arrowW
            }
            ctx.fillStyle = st.order === maxOrder ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.75)'
            ctx.fillText(st.name, x, y)
            x += ctx.measureText(st.name).width
          }
        } else {
          // Правое выравнивание: предварительно считаем ширину строки
          let lineW = li === 0 ? prefixW : 0
          for (let i = 0; i < line.length; i++) {
            if (i > 0) lineW += arrowW
            lineW += ctx.measureText(line[i].name).width
          }
          let x = w - pad - lineW
          if (li === 0) {
            ctx.fillStyle = 'rgba(255,255,255,0.45)'
            ctx.fillText(prefix, x, y)
            x += prefixW
          }
          for (let i = 0; i < line.length; i++) {
            const st = line[i]
            if (i > 0) {
              ctx.fillStyle = 'rgba(255,255,255,0.40)'
              ctx.fillText(arrowText, x, y)
              x += arrowW
            }
            ctx.fillStyle = st.order === maxOrder ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.75)'
            ctx.fillText(st.name, x, y)
            x += ctx.measureText(st.name).width
          }
        }
      }
    }
  })
}

export default function PhotoReportSheet({ photos, sharpening, onClose }: Props) {
  const t = useT()
  const [selected, setSelected] = useState(0)
  const [sharing, setSharing] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => startBlur(), [])

  const source = photos[selected]
  const stones = t.sharpening.stonesPrefix
  const micro = t.sharpening.microbevelPrefix
  const request = useMemo(() => ({ source, sharpening, stones, micro }), [source, sharpening, stones, micro])
  const [result, setResult] = useState<{ request: typeof request; blob?: Blob }>()
  const [failed, setFailed] = useState(false)
  const operation = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => operation.current?.abort(), [])

  useLayoutEffect(() => {
    const canvas = canvasRef.current!
    let cancelled = false
    queuePhoto(async () => {
      if (cancelled) return
      await renderReport(canvas, request.source, request.sharpening, request.stones, request.micro, () => cancelled)
      if (cancelled) return
      const blob = await encodeCanvas(canvas, 'image/jpeg', 0.92)
      if (!cancelled) setResult({ request, blob })
    }).catch(() => {
      if (!cancelled) setResult({ request })
    })
    return () => {
      cancelled = true
      canvas.width = canvas.height = 0
    }
  }, [request])

  const blob = result?.request === request ? result.blob : undefined
  async function handleShare() {
    if (!blob || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    setSharing(true)
    setFailed(false)
    try {
      const file = new File([blob], IS_CAPACITOR ? 'sharpening-report.jpg' : `sharpening-report-${uuid()}.jpg`, { type: 'image/jpeg' })
      if (IS_CAPACITOR) {
        await shareFilesNative([file], {}, controller.signal)
      } else if (navigator.share && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] })
      } else {
        downloadPhoto(blob, 'sharpening-report.jpg')
        track('report_shared', { method: 'download' }).catch(() => {})
        return
      }
      track('report_shared', { method: 'share' }).catch(() => {})
    } catch (e) {
      if (!controller.signal.aborted && !(e instanceof Error && (e.name === 'AbortError' || e.message === 'Share canceled'))) {
        setFailed(true)
      }
    } finally {
      if (!controller.signal.aborted) {
        operation.current = null
        setSharing(false)
      }
    }
  }

  return createPortal(
    <div className={s.overlay} onClick={onClose}>
      <div className={s.sheet} onClick={e => e.stopPropagation()}>
        <div className={s.title}>{t.components.photoReportTitle}</div>

        {photos.length > 1 && (
          <div className={s.thumbs}>
            {photos.map((p, i) => (
              <img loading="lazy" decoding="async"
                key={i}
                src={p}
                className={`${s.thumb} ${i === selected ? s.thumbActive : ''}`}
                onClick={() => { if (!sharing) { setFailed(false); setSelected(i) } }}
                alt=""
              />
            ))}
          </div>
        )}

        <div className={s.preview}>
          <canvas ref={canvasRef} className={s.canvas} />
        </div>

        {(failed || (result?.request === request && !blob)) && <p role="alert">{t.components.photoShareError}</p>}
        <button className={s.shareBtn} onClick={handleShare} disabled={!blob || sharing}>
          {sharing || result?.request !== request ? t.components.photoReportPreparing : t.components.photoReportShare}
        </button>
        <button className={s.cancelBtn} onClick={onClose}>{t.common.cancel}</button>
      </div>
    </div>,
    document.body
  )
}
