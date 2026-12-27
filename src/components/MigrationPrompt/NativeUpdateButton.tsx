import type { ReactNode } from 'react'
import { useT } from '../../i18n'
import { useToast } from '../Toast/ToastContext'

interface Props {
  apkUrl: string
  className: string
  children: ReactNode
  onClick?: () => void
}

export default function NativeUpdateButton({ apkUrl, className, children, onClick }: Props) {
  const t = useT()
  const { showToast } = useToast()

  async function download() {
    onClick?.()
    try {
      const { InAppBrowser } = await import('@capacitor/inappbrowser')
      await InAppBrowser.openInExternalBrowser({ url: apkUrl })
    } catch {
      showToast(t.components.nativeUpdateOpenError)
    }
  }

  return <button type="button" className={className} onClick={download}>{children}</button>
}
