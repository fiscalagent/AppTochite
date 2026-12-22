import { useRef, useLayoutEffect, useState, useEffect } from 'react'
import { applyWatermark, queuePhoto, downloadPhoto } from '../../utils/photoProcessing'
import { createPortal } from 'react-dom'
import { startBlur } from '../../utils/modalBlur'
import { track } from '../../services/analytics'
import { shareFilesNative } from '../../utils/nativeShare'
import { uuid } from '../../utils/uuid'
import { useT } from '../../i18n'
import s from './PhotoShareSheet.module.css'

// В APK navigator.share файлов нет — шарим нативно (см. nativeShare.ts).
// Литерал, чтобы Rollup вырезал нативную ветку из PWA-сборки.
const IS_CAPACITOR = import.meta.env.MODE === 'capacitor'

export interface SharePhoto {
  b64: string
  label: string
}

interface Props {
  photos: SharePhoto[]
  onClose: () => void
}

export default function PhotoShareSheet({ photos: initialPhotos, onClose }: Props) {
  const t = useT()
  // Индексы выбора привязаны к снимку при открытии, даже если изменится liveQuery.
  const [photos] = useState(initialPhotos)
  const [prepared, setPrepared] = useState<File[] | null>(null)
  const [failed, setFailed] = useState(false)
  const operation = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => operation.current?.abort(), [])
  const [selected, setSelected] = useState<Set<number>>(
    () => new Set(photos.map((_, i) => i))
  )
  const [sharing, setSharing] = useState(false)

  useEffect(() => startBlur(), [])

  function toggle(i: number) {
    if (operation.current) return
    setPrepared(null)
    setFailed(false)
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  }

  const allSelected = selected.size === photos.length

  function toggleAll() {
    if (operation.current) return
    setPrepared(null)
    setFailed(false)
    setSelected(allSelected ? new Set() : new Set(photos.map((_, i) => i)))
  }

  async function handleShare() {
    const indices = [...selected].sort((a, b) => a - b)
    if (!indices.length || operation.current) return
    const controller = new AbortController()
    operation.current = controller
    const { signal } = controller
    setSharing(true)
    setFailed(false)
    try {
      const files: File[] = prepared ?? []
      if (!prepared) {
        for (const i of indices) {
          const blob = await queuePhoto(async () => {
            if (!signal.aborted) return applyWatermark(photos[i].b64)
          })
          if (!blob || signal.aborted) return
          const suffix = IS_CAPACITOR ? '' : '-' + uuid()
          files.push(new File([blob], `photo-${files.length + 1}${suffix}.jpg`, { type: 'image/jpeg' }))
        }
      }
      if (IS_CAPACITOR) {
        await shareFilesNative(files, {}, signal)
      } else if (navigator.share && navigator.canShare?.({ files })) {
        // Долгая подготовка может исчерпать активацию первого нажатия.
        // Повторное нажатие вызывает share синхронно, без обработки фото.
        if (!prepared && navigator.userActivation?.isActive === false) {
          setPrepared(files)
          return
        }
        try {
          await navigator.share({ files })
        } catch (e) {
          if (!prepared && e instanceof Error && e.name === 'NotAllowedError') {
            setPrepared(files)
            return
          }
          throw e
        }
      } else {
        files.forEach((file, i) => downloadPhoto(file, `photo-${i + 1}.jpg`))
        track('photo_shared', { method: 'download', count: files.length }).catch(() => {})
        return
      }
      track('photo_shared', { method: 'share', count: files.length }).catch(() => {})
    } catch (e) {
      if (!signal.aborted && !(e instanceof Error && (e.name === 'AbortError' || e.message === 'Share canceled'))) {
        setFailed(true)
      }
    } finally {
      if (!signal.aborted) {
        if (prepared) setPrepared(null)
        operation.current = null
        setSharing(false)
      }
    }
  }

  return createPortal(
    <div className={s.overlay} onClick={onClose}>
      <div className={s.sheet} onClick={e => e.stopPropagation()}>
        <div className={s.header}>
          <span className={s.title}>{t.components.photoShareTitle}</span>
          <button className={s.toggleAll} disabled={sharing} onClick={toggleAll}>
            {allSelected ? t.components.photoShareDeselectAll : t.components.photoShareSelectAll}
          </button>
        </div>

        <div className={s.grid}>
          {photos.map((p, i) => (
            <div
              key={i}
              className={`${s.cell} ${selected.has(i) ? s.cellSelected : ''}`}
              onClick={() => toggle(i)}
            >
              <img loading="lazy" decoding="async" src={p.b64} className={s.img} alt="" />
              <span className={s.badge}>{p.label}</span>
              {selected.has(i) && <span className={s.check}>✓</span>}
            </div>
          ))}
        </div>

        {failed && <p role="alert">{t.components.photoShareError}</p>}
        {prepared && !sharing && <p role="status">{t.components.photoShareReady}</p>}
        <button
          className={s.shareBtn}
          onClick={handleShare}
          disabled={sharing || selected.size === 0}
        >
          {sharing
            ? t.components.photoReportPreparing
            : selected.size > 1
              ? t.components.photoShareBtn(selected.size)
              : t.components.photoReportShare}
        </button>
        <button className={s.cancelBtn} onClick={onClose}>{t.common.cancel}</button>
      </div>
    </div>,
    document.body
  )
}
