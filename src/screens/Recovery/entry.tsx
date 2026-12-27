import { useRef, useState, type ChangeEvent } from 'react'
import { db } from '../../db/instance'
import { VERSION_LABEL } from '../../version'
import { launchTrace } from '../../utils/launchGuard'
import { dicts, ru } from '../../i18n/dict'
import { applyHtmlLang, readStoredLocale } from '../../i18n/locale'
import { restoreBackup, type BackupFile } from '../../utils/backup'
import { BackupValidationError, backupValidationMessage } from '../../utils/backupImport'
import { inspectDevice, parseRecovery } from './recovery'
import s from './Recovery.module.css'

const locale = readStoredLocale()
applyHtmlLang(locale)
const t = dicts[locale] ?? ru
const r = t.recovery

export function Recovery({ interrupted, onNormal }: { interrupted: boolean; onNormal: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<{ backup: BackupFile; counts: number[] } | null>(null)
  const [phase, setPhase] = useState<'idle' | 'reading' | 'writing' | 'done'>('idle')
  const [consent, setConsent] = useState(false)
  const [error, setError] = useState('')
  const [written, setWritten] = useState(0)

  async function choose(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || phase !== 'idle') return
    setPreview(null)
    setConsent(false)
    setError('')
    setPhase('reading')
    let message: string = r.invalid
    try {
      const backup = parseRecovery(await file.text())
      message = r.incompatible
      const counts = await inspectDevice(db)
      setPreview({ backup, counts })
    } catch (err) {
      setError(err instanceof BackupValidationError ? backupValidationMessage(err, t.backup.validation) :
        err instanceof RangeError ? t.backup.resourceError : message)
    } finally {
      setPhase('idle')
    }
  }

  async function replace() {
    if (!preview || !consent || phase !== 'idle') return
    setError('')
    setWritten(0)
    setPhase('writing')
    try {
      await restoreBackup(db, preview.backup, setWritten)
      setPreview(null)
      setPhase('done')
    } catch (err) {
      setError(err instanceof BackupValidationError ? backupValidationMessage(err, t.backup.validation) :
        err instanceof Error && err.name === 'QuotaExceededError' ? t.backup.noSpace : r.failed)
      setConsent(false)
      setPhase('idle')
    }
  }

  return <main className={s.page}>
    <small>AppTochite · {VERSION_LABEL}</small>
    {launchTrace() && <details><summary>{r.diagnostics}</summary><code>{launchTrace()}</code></details>}
    <h1>{r.title}</h1>
    {error && <p role="alert" className={s.warning}>{error}</p>}
    {phase === 'done' ? <p role="status">{r.done}</p> :
      phase === 'reading' ? <p role="status">{t.backup.reading}</p> :
      phase === 'writing' && preview ? <>
        <p role="status">{t.backup.written(written, preview.backup.data.sharpenings.length)}</p>
        <progress value={written} max={preview.backup.data.sharpenings.length} />
      </> : preview ? <>
        <p>{r.here}<br/>{r.summary(preview.counts[0], preview.counts[1])}</p>
        <p>{r.inside}<br/>{r.summary(preview.backup.data.clients.length, preview.backup.data.sharpenings.length)}</p>
        <p className={s.warning}>{r.warning}</p>
        <label><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />{r.consent}</label>
        <button disabled={!consent} className={s.replace} onClick={replace}>{r.replace}</button>
        <button onClick={() => { setPreview(null); setError('') }}>{t.common.cancel}</button>
      </> : <>
        {interrupted && <p>{r.interrupted}</p>}
        <p>{r.intro}</p>
        <input ref={input} hidden type="file" accept=".json,.txt,application/json,text/plain" onChange={choose} />
        <button className={s.primary} onClick={() => input.current?.click()}>{r.choose}</button>
      </>}
    {!preview && (phase === 'idle' || phase === 'done') && <button onClick={onNormal}>{r.normal}</button>}
  </main>
}
