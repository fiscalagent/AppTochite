import { useEffect, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/instance'
import { getSharpeningPhotoTable, type PhotoGroup } from '../../db/sharpeningPhotos'

export default function SharpeningThumbnail({ id, group, className }: {
  id: number
  group: PhotoGroup
  className: string
}) {
  const element = useRef<HTMLImageElement>(null)
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [])
  const photo = useLiveQuery(() => visible
    ? getSharpeningPhotoTable(db)?.get([id, group, 0])
    : undefined, [id, group, visible])
  return <img ref={element} src={visible ? photo?.value : undefined} className={className} alt="" decoding="async" />
}
