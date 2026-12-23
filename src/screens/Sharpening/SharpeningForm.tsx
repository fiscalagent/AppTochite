import { knifeFrequency } from '../../db/sharpeningReads'
import { useState, useEffect, useRef, useMemo } from 'react'
import { useNavigate, useParams, useSearchParams, useLocation } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, type SharpeningStone } from '../../db/instance'
import { getSharpeningPhotoTable, getSharpeningWithPhotos, modifySharpeningWithPhotos, writeSharpening } from '../../db/sharpeningPhotos'
import { fromFepa, fromJis, fromMk, fromMicrons } from '../../data/gritTable'
import { useToast } from '../../components/Toast/ToastContext'
import { useCamera } from '../../hooks/useCamera'
import Autocomplete from '../../components/Autocomplete/Autocomplete'
import PhotoLightbox from '../../components/PhotoLightbox/PhotoLightbox'
import PhotoSourceSheet from '../../components/PhotoSourceSheet/PhotoSourceSheet'
import { useDictationMode, type DictationErrorCode, type AutoStopReason } from '../../hooks/useDictationMode'
import { findClientMatch, findAllMatches, pickFromFiltered } from '../../utils/voiceMatch'
import type { Command, CommandContext, FieldKey } from '../../utils/voiceCommand'
import DictationButton from '../../components/DictationButton/DictationButton'
import DictationIndicator from '../../components/DictationIndicator/DictationIndicator'
import DictationCandidates from '../../components/DictationCandidates/DictationCandidates'
import { isVoiceEnabled } from '../../config/features'
import { uuid } from '../../utils/uuid'
import { track } from '../../services/analytics'
import { useLocale, enumLabel, fmtCurrencySymbol, ru } from '../../i18n'
import { useAutoBackup } from '../../contexts/AutoBackupContext'
import s from './SharpeningForm.module.css'


const IconChevronLeft = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points="15 18 9 12 15 6"/>
  </svg>
)

const IconCamera = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
    <circle cx="12" cy="13" r="4"/>
  </svg>
)

// Канонические значения «требуется» = ключи словаря (хранятся в БД как есть).
// Подпись локализуется через enumLabel; в ru она тождественна ключу.
const CONDITIONS = Object.keys(ru.enums.condition)
const PHOTO_LIMIT = 5

// Дата по ЛОКАЛЬНОМУ времени устройства. toISOString() здесь нельзя: это UTC,
// и ночью (00:00–03:00 МСК) приёмка датировалась бы вчерашним днём.
function localYmd(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function todayStr() {
  return localYmd(new Date())
}

// 'YYYY-MM-DD' → Date в локальной полуночи (new Date('YYYY-MM-DD') дал бы UTC).
// Пустое/битое значение → текущий момент, чтобы Invalid Date не уронил
// IndexedDB-индекс receivedAt при сохранении.
function parseLocalYmd(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return new Date()
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function parseStoneName(name: string): { brand: string } & Partial<ReturnType<typeof fromFepa>> {
  const mkMatch = name.match(/^(.*?)\s+(\d+\/\d+)мк$/)
  if (mkMatch) return { brand: mkMatch[1], ...fromMk(mkMatch[2]) }
  const fepaMatch = name.match(/^(.*?)\s+(\d+)\s+FEPA$/)
  if (fepaMatch) return { brand: fepaMatch[1], ...fromFepa(Number(fepaMatch[2])) }
  const jisMatch = name.match(/^(.*?)\s+(\d+)\s+JIS$/)
  if (jisMatch) return { brand: jisMatch[1], ...fromJis(Number(jisMatch[2])) }
  const mkмMatch = name.match(/^(.*?)\s+(\d+(?:\.\d+)?)\s+мкм$/)
  if (mkмMatch) return { brand: mkмMatch[1], ...fromMicrons(Number(mkмMatch[2])) }
  const numMatch = name.match(/^(.*?)\s+(\d+)$/)
  if (numMatch) return { brand: numMatch[1], ...fromJis(Number(numMatch[2])) }
  return { brand: name }
}

type RepeatState = {
  clientId: number
  knifeBrand: string
  steel?: string
  hrc?: number
  angle?: number
  microbevelAngle?: number
  stones?: SharpeningStone[]
  price?: number
  photosBefore?: string[]
  photosAfter?: string[]
}

function parseRepeatState(state: unknown): RepeatState | undefined {
  if (!state || typeof state !== 'object') return undefined
  const r = (state as { repeat?: unknown }).repeat
  if (!r || typeof r !== 'object') return undefined
  const x = r as Record<string, unknown>
  if (typeof x.clientId !== 'number' || typeof x.knifeBrand !== 'string') return undefined
  return {
    clientId: x.clientId,
    knifeBrand: x.knifeBrand,
    steel: typeof x.steel === 'string' ? x.steel : undefined,
    hrc: typeof x.hrc === 'number' ? x.hrc : undefined,
    angle: typeof x.angle === 'number' ? x.angle : undefined,
    microbevelAngle: typeof x.microbevelAngle === 'number' ? x.microbevelAngle : undefined,
    stones: Array.isArray(x.stones) ? (x.stones as SharpeningStone[]) : undefined,
    price: typeof x.price === 'number' ? x.price : undefined,
    photosBefore: Array.isArray(x.photosBefore) ? (x.photosBefore as string[]) : undefined,
    photosAfter: Array.isArray(x.photosAfter) ? (x.photosAfter as string[]) : undefined,
  }
}

export default function SharpeningForm() {
  const { id } = useParams()
  return <SharpeningFormContent key={id} />
}

function SharpeningFormContent() {
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const location = useLocation()
  const { showToast, setRaisedMode } = useToast()
  const { t, locale } = useLocale()
  const { requestBackup } = useAutoBackup()
  const { openCamera, openGallery, processing, failed, isProcessing } = useCamera()
  const isEdit = Boolean(id)
  const [loaded, setLoaded] = useState(!isEdit)

  const prefilledClientId = searchParams.get('clientId')
    ? Number(searchParams.get('clientId'))
    : null

  const repeat = !isEdit ? parseRepeatState(location.state) : undefined

  const [saving, setSaving] = useState(false)
  const [lightbox, setLightbox] = useState<{ photos: string[]; index: number } | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  // Reception fields
  const [clientId, setClientId] = useState<number | null>(repeat?.clientId ?? prefilledClientId)
  const [knifeBrand, setKnifeBrand] = useState(repeat?.knifeBrand ?? '')
  const [steel, setSteel] = useState(repeat?.steel ?? '')
  const [hrc, setHrc] = useState(repeat?.hrc != null ? String(repeat.hrc) : '')
  const [condition, setCondition] = useState<string[]>([])
  const [receivedAt, setReceivedAt] = useState(todayStr())
  const [photosBefore, setPhotosBefore] = useState<string[]>(repeat?.photosBefore ?? [])
  const [price, setPrice] = useState(repeat?.price != null ? String(repeat.price) : '')

  // Z-2 поля — на Z-1 не редактируются и нет голосовых команд (парсер отсекает по step=1).
  // Переносятся из repeat в acceptanceData при сохранении.
  const repeatAngle = repeat?.angle
  const repeatMicrobevelAngle = repeat?.microbevelAngle
  const repeatStones: SharpeningStone[] = repeat?.stones ?? []
  const repeatPhotosAfter = repeat?.photosAfter ?? []

  const dictation = useDictationMode(locale)

  const [awaitingListField, setAwaitingListField] = useState<FieldKey | null>(null)
  const [awaitingCancelConfirm, setAwaitingCancelConfirm] = useState(false)
  const [dictationCandidates, setDictationCandidates] = useState<{ field: FieldKey; items: string[] } | null>(null)
  // In new mode stones are not shown; in edit mode there are no stones either (they live on Z-2).
  // stepRef stays at 1 to disable stone dictation commands on Z-1.
  const stepRef = useRef<1 | 2>(1)
  const awaitingListFieldRef = useRef<FieldKey | null>(null)
  const awaitingCancelConfirmRef = useRef(false)
  const lastRawRef = useRef('')
  const cancelTimerRef = useRef<number | null>(null)
  useEffect(() => { awaitingListFieldRef.current = awaitingListField }, [awaitingListField])
  useEffect(() => { awaitingCancelConfirmRef.current = awaitingCancelConfirm }, [awaitingCancelConfirm])
  const getDictationContext = (): CommandContext => ({
    step: stepRef.current,
    awaitingListField: awaitingListFieldRef.current,
    awaitingCancelConfirm: awaitingCancelConfirmRef.current,
  })

  function fieldLabel(f: FieldKey): string {
    return t.sharpening.fieldLabels[f] ?? f
  }

  function normalizeConditionValue(v: string): string | null {
    const lc = v.toLowerCase().trim()
    if (lc === 'заточка') return 'заточка'
    if (lc === 'ремонт') return 'ремонт'
    if (lc === 'правка' || lc === 'правка рк') return 'правка РК'
    return null
  }

  function closeDictationList() {
    setAwaitingListField(null)
    setDictationCandidates(null)
  }

  function clearCancelConfirm(silent: boolean) {
    if (cancelTimerRef.current !== null) {
      clearTimeout(cancelTimerRef.current)
      cancelTimerRef.current = null
    }
    setAwaitingCancelConfirm(false)
    awaitingCancelConfirmRef.current = false
    if (!silent) showToast(t.sharpening.voice.cancelReset)
  }

  function armCancelConfirm() {
    if (cancelTimerRef.current !== null) clearTimeout(cancelTimerRef.current)
    setAwaitingCancelConfirm(true)
    awaitingCancelConfirmRef.current = true
    cancelTimerRef.current = window.setTimeout(() => {
      cancelTimerRef.current = null
      setAwaitingCancelConfirm(false)
      awaitingCancelConfirmRef.current = false
      showToast(t.sharpening.voice.cancelReset)
    }, 5000)
    showToast(t.sharpening.voice.cancelConfirm)
  }

  useEffect(() => {
    return () => {
      if (cancelTimerRef.current !== null) clearTimeout(cancelTimerRef.current)
    }
  }, [])

  useEffect(() => {
    setRaisedMode(dictation.isActive)
    return () => setRaisedMode(false)
  }, [dictation.isActive, setRaisedMode])

  function applyClientByName(name: string) {
    const c = clients?.find(cl => cl.name === name)
    if (c?.id) setClientId(c.id)
  }

  // Выбор ножа из справочника подставляет его сталь, если она в справочнике одна.
  // При нескольких сталях у бренда не трогаем поле — пользователь укажет вручную.
  // В любом случае подставленную сталь можно поменять для конкретной заточки.
  function applyKnife(brand: string) {
    setKnifeBrand(brand)
    const steels = [...new Set(
      allKnives
        .filter(k => k.brand.toLowerCase() === brand.toLowerCase() && k.steel?.trim())
        .map(k => k.steel!.trim())
    )]
    if (steels.length === 1) setSteel(steels[0])
  }

  function applyByField(field: FieldKey, item: string) {
    switch (field) {
      case 'client': applyClientByName(item); break
      case 'knife': applyKnife(item); break
      case 'steel': setSteel(item); break
      default: break
    }
  }

  function dispatchFuzzyField(field: FieldKey, value: string, suggestions: string[]) {
    if (!value.trim() || suggestions.length === 0) {
      showToast(t.sharpening.voice.fieldNotFound(fieldLabel(field)))
      return
    }
    const all = findAllMatches(value, suggestions, 30)
    if (all.length === 1) {
      applyByField(field, all[0])
      closeDictationList()
      showToast(t.sharpening.voice.fieldSet(fieldLabel(field), all[0]))
      return
    }
    if (all.length > 1) {
      setDictationCandidates({ field, items: all })
      setAwaitingListField(field)
      showToast(t.sharpening.voice.fieldClarify(fieldLabel(field)))
      return
    }
    showToast(t.sharpening.voice.fieldNotFound(fieldLabel(field)))
  }

  function applyClientCommand(value: string) {
    const names = (clients ?? []).map(c => c.name)
    const single = findClientMatch(value, names)
    if (single) {
      applyClientByName(single)
      closeDictationList()
      showToast(t.sharpening.voice.fieldSet(fieldLabel('client'), single))
      return
    }
    const all = findAllMatches(value, names, 30)
    if (all.length > 0) {
      setDictationCandidates({ field: 'client', items: all })
      setAwaitingListField('client')
      showToast(t.sharpening.voice.clarifyClient)
      return
    }
    showToast(t.sharpening.voice.clientNotFound)
  }

  function applyFieldCommand(field: FieldKey, value: string) {
    switch (field) {
      case 'client': applyClientCommand(value); return
      case 'knife': dispatchFuzzyField('knife', value, knifeSuggestions); return
      case 'steel': dispatchFuzzyField('steel', value, steelSuggestions); return
      case 'condition': {
        const chip = normalizeConditionValue(value)
        if (!chip) { showToast(t.sharpening.voice.conditionUnknown); return }
        toggleCondition(chip)
        showToast(t.sharpening.voice.fieldSet(t.sharpening.conditionLabel, enumLabel(t.enums.condition, chip)))
        return
      }
      case 'notes':
      case 'stone':
      case 'angle':
        // На Z-1 этих полей нет. Парсер отсекает их по step=1 — сюда попасть нельзя,
        // но оставлен явный отказ на случай рассогласования STEP1_FIELDS и UI.
        showToast(t.sharpening.voice.fieldOnDetail(fieldLabel(field)))
        return
      case 'price': setPrice(value); showToast(t.sharpening.voice.fieldSet(fieldLabel('price'), value)); return
      case 'hrc': setHrc(value); showToast(t.sharpening.voice.fieldSet(fieldLabel('hrc'), value)); return
    }
  }

  function handlePickFromList(hint: string) {
    const list = dictationCandidates
    const field = awaitingListField
    if (!list || !field) return
    const picked = pickFromFiltered(hint, list.items)
    if (!picked) return
    applyByField(field, picked)
    closeDictationList()
    showToast(t.sharpening.voice.fieldSet(fieldLabel(field), picked))
  }

  function handleDictationCommand(cmd: Command, raw: string) {
    lastRawRef.current = raw

    if (awaitingListFieldRef.current && cmd.kind !== 'pickFromList' && cmd.kind !== 'unknown') {
      closeDictationList()
    }

    if (awaitingCancelConfirmRef.current && cmd.kind !== 'confirmCancel' && cmd.kind !== 'unknown') {
      clearCancelConfirm(true)
    }

    switch (cmd.kind) {
      case 'field':
        applyFieldCommand(cmd.field, cmd.value)
        return
      case 'addStone':
      case 'removeLastStone':
        showToast(t.sharpening.voice.stonesOnDetail)
        return
      case 'clear':
        switch (cmd.field) {
          case 'client': setClientId(null); break
          case 'knife': setKnifeBrand(''); break
          case 'steel': setSteel(''); break
          case 'condition': setCondition([]); break
          case 'price': setPrice(''); break
          case 'hrc': setHrc(''); break
          // notes/stone/angle отсекаются парсером по step=1 — сюда не попадают.
          default: return
        }
        closeDictationList()
        showToast(t.sharpening.voice.fieldClear(fieldLabel(cmd.field)))
        return
      case 'nav':
        if (cmd.action === 'next' || cmd.action === 'prev') {
          showToast(t.sharpening.voice.noSteps)
          return
        }
        armCancelConfirm()
        return
      case 'submit':
        if (!clientId || !knifeBrand.trim()) {
          showToast(t.sharpening.voice.fillRequired)
          return
        }
        dictation.stop()
        handleSave({ voiceTriggered: true })
        return
      case 'stop':
        dictation.stop()
        return
      case 'confirmCancel':
        clearCancelConfirm(true)
        dictation.stop()
        navigate(-1)
        return
      case 'pickFromList':
        handlePickFromList(cmd.hint)
        return
      case 'repeat':
        showToast(t.sharpening.voice.heard(lastRawRef.current))
        return
      case 'unknown':
        showToast(t.sharpening.voice.notUnderstood(raw))
        return
    }
  }

  function handleDictationListenError(_code: DictationErrorCode) {
    // Тихо — счётчик в хуке сам остановит после 3 подряд.
  }

  function handleDictationAutoStop(reason: AutoStopReason) {
    if (reason === 'errors') showToast(t.sharpening.voice.micErrors)
    else if (reason === 'fatal') showToast(t.sharpening.voice.micFatal)
    else if (reason === 'unavailable') showToast(t.components.voiceOffline)
  }

  const dictationCallbacksRef = useRef({
    onCommand: handleDictationCommand,
    onAutoStop: handleDictationAutoStop,
    onListenError: handleDictationListenError,
  })
  useEffect(() => {
    dictationCallbacksRef.current = {
      onCommand: handleDictationCommand,
      onAutoStop: handleDictationAutoStop,
      onListenError: handleDictationListenError,
    }
  })

  function toggleDictation() {
    if (dictation.isActive) {
      dictation.stop()
      closeDictationList()
      clearCancelConfirm(true)
    } else {
      dictation.start({
        onCommand: (cmd, raw) => dictationCallbacksRef.current.onCommand(cmd, raw),
        getContext: getDictationContext,
        onAutoStop: (reason) => dictationCallbacksRef.current.onAutoStop(reason),
        onListenError: (code) => dictationCallbacksRef.current.onListenError(code),
      })
    }
  }

  const clients = useLiveQuery(() => db.clients.orderBy('name').filter(c => !c.deletedAt).toArray(), [])
  // Единый запрос к db.knives — раньше он читался дважды (здесь и в
  // knifeSuggestions ниже) на каждое изменение таблицы. Полные записи нужны для
  // автоподстановки стали при выборе ножа (applyKnife); отсюда же выводим
  // алфавитный список брендов для подсказок.
  const allKnivesRaw = useLiveQuery(() => db.knives.orderBy('brand').toArray(), [])
  const allKnives = useMemo(() => allKnivesRaw ?? [], [allKnivesRaw])
  const clientKnifeFrequency = useLiveQuery(async () =>
    clientId ? knifeFrequency(db, clientId) : null, [clientId])
  const knifeSuggestions = useMemo(() => {
    const allBrands = [...new Set(allKnives.map(k => k.brand))]
    if (clientKnifeFrequency) {
      const prior = [...clientKnifeFrequency.entries()]
        .filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([brand]) => brand)
      if (prior.length > 0) {
        const seen = new Set(prior)
        return [...prior, ...allBrands.filter(b => !seen.has(b))]
      }
    }
    return allBrands
  }, [allKnives, clientKnifeFrequency])
  const steelSuggestions = useLiveQuery(async () => {
    const items = await db.steels.orderBy('name').toArray()
    return [...new Set(items.map(st => st.name))]
  }, []) ?? []

  useEffect(() => {
    if (!id) return
    let cancelled = false
    getSharpeningWithPhotos(db, Number(id)).then(sh => {
      if (cancelled) return
      if (!sh) { navigate('/', { replace: true }); return }
      if (sh.deletedAt) { navigate('/', { replace: true }); return }
      setClientId(sh.clientId)
      setKnifeBrand(sh.knifeBrand)
      setSteel(sh.steel ?? '')
      setHrc(sh.hrc != null ? String(sh.hrc) : '')
      setCondition(sh.condition ?? [])
      setReceivedAt(localYmd(new Date(sh.receivedAt)))
      setPhotosBefore(sh.photosBefore ?? [])
      setLoaded(true)
      setPrice(sh.price != null ? String(sh.price) : '')
    })
    return () => { cancelled = true }
  }, [id, navigate])

  const sortedClients = clients
    ? [...clients.filter(c => c.isSelf), ...clients.filter(c => !c.isSelf)]
    : []

  function toggleCondition(val: string) {
    setCondition(prev =>
      prev.includes(val) ? prev.filter(c => c !== val) : [...prev, val]
    )
  }

  async function handleSave(opts: { voiceTriggered?: boolean } = {}) {
    if (!clientId || !knifeBrand.trim() || saving || !loaded || processing || isProcessing()) return
    setSaving(true)

    const now = new Date()

    // Нож в справочнике уникален по паре «бренд + сталь»: один бренд может
    // существовать с разными сталями. Существующие записи не перезаписываем —
    // если пары ещё нет, добавляем новую. Вызывать только внутри rw-транзакции с db.knives.
    const ensureKnifeInReference = async () => {
      const brandV = knifeBrand.trim()
      if (!brandV) return
      const steelV = steel.trim()
      const existing = await db.knives.toArray()
      const exists = existing.some(k =>
        k.brand.toLowerCase() === brandV.toLowerCase() &&
        (k.steel ?? '').trim().toLowerCase() === steelV.toLowerCase()
      )
      if (!exists) {
        await db.knives.add({ brand: brandV, steel: steelV || undefined, isCustom: true, updatedAt: now })
      }
    }

    // Edit mode saves only reception fields; sharpening details live on Z-2.
    // New mode (acceptance) also saves repeat-state sharpening fields so they appear on Z-2.
    const receptionFields = {
      clientId,
      knifeBrand: knifeBrand.trim(),
      steel: steel.trim() || undefined,
      hrc: hrc ? Number(hrc) : undefined,
      condition: condition.length ? condition : undefined,
      receivedAt: parseLocalYmd(receivedAt),
      photosBefore: photosBefore.length ? photosBefore : undefined,
      price: price ? Number(price) : undefined,
      updatedAt: now,
    }

    try {
      const photoTable = getSharpeningPhotoTable(db)
      const acceptanceTables = [db.knives, db.steels, db.sharpenings, ...(photoTable ? [photoTable] : [])]
      if (isEdit) {
        await db.transaction('rw', acceptanceTables, async () => {
          const addIfMissing = async <T,>(value: string, existing: string[], add: (v: string) => Promise<T>) => {
            const v = value.trim()
            if (!v) return
            if (existing.some(e => e.toLowerCase() === v.toLowerCase())) return
            await add(v)
          }
          await ensureKnifeInReference()
          await addIfMissing(steel, steelSuggestions, v =>
            db.steels.add({ name: v, isCustom: true, updatedAt: now })
          )
          await modifySharpeningWithPhotos(db, Number(id), receptionFields)
        })
        if (opts.voiceTriggered) showToast(t.sharpening.voice.savedVoice)
        navigate(`/sharpenings/${id}`, { replace: true })
      } else {
        const acceptanceData = {
          ...receptionFields,
          guid: uuid(),
          angle: repeatAngle,
          microbevelAngle: repeatMicrobevelAngle,
          stones: repeatStones.length ? repeatStones : undefined,
          photosAfter: repeatPhotosAfter.length ? repeatPhotosAfter : undefined,
          status: 'accepted' as const,
        }
        const savedId = await db.transaction('rw', [...acceptanceTables, db.stones], async () => {
          const addIfMissing = async <T,>(value: string, existing: string[], add: (v: string) => Promise<T>) => {
            const v = value.trim()
            if (!v) return
            if (existing.some(e => e.toLowerCase() === v.toLowerCase())) return
            await add(v)
          }
          await ensureKnifeInReference()
          await addIfMissing(steel, steelSuggestions, v =>
            db.steels.add({ name: v, isCustom: true, updatedAt: now })
          )
          if (repeatStones.length) {
            const existingStones = await db.stones.toArray()
            const existingKeys = new Set(existingStones.map(st => {
              if (st.gritMk) return `${st.brand.toLowerCase()} mk:${st.gritMk}`
              return `${st.brand.toLowerCase()} ${st.gritMicrons ?? st.gritFepa ?? st.gritJis ?? 0}`
            }))
            for (const stone of repeatStones) {
              const parsed = parseStoneName(stone.name)
              const key = parsed.gritMk
                ? `${parsed.brand.toLowerCase()} mk:${parsed.gritMk}`
                : `${parsed.brand.toLowerCase()} ${parsed.gritMicrons ?? parsed.gritFepa ?? parsed.gritJis ?? 0}`
              if (!existingKeys.has(key)) {
                const { brand, ...gritFields } = parsed
                await db.stones.add({ brand, ...gritFields, type: 'ao', isCustom: true, updatedAt: now })
                existingKeys.add(key)
              }
            }
          }
          return writeSharpening(db.sharpenings, photoTable, acceptanceData, 'add')
        })
        track('sharpening_created', {
          repeat: !!repeat,
          hasSteel: !!steel.trim(),
          voice: !!opts.voiceTriggered,
        }).catch(() => {})
        // Немедленный бэкап (обходит дебаунс) — новая приёмка такой же
        // естественный чекпоинт, как «готово» в SharpeningDetail.
        requestBackup()
        if (opts.voiceTriggered) showToast(t.sharpening.voice.acceptedVoice)
        // fromAcceptance: на Z-2 «назад» (верхняя и аппаратная) ведёт обратно на Z-1 этой заточки
        navigate(`/sharpenings/${savedId}`, { replace: true, state: { fromAcceptance: true } })
      }
    } catch {
      showToast(t.sharpening.saveError)
      setSaving(false)
    }
  }

  if (!loaded) return null
  const canProceed = Boolean(clientId && knifeBrand.trim())

  return (
    <div className={s.screen}>
      <div className={s.header}>
        <button className={s.backBtn} onClick={() => navigate(-1)}><IconChevronLeft /></button>
        <span className={s.title}>{isEdit ? t.sharpening.editTitle : t.sharpening.newTitle}</span>
        {isVoiceEnabled() && (
          <div className={s.headerRight}>
            <DictationButton
              isAvailable={dictation.isAvailable}
              isActive={dictation.isActive}
              onToggle={toggleDictation}
            />
          </div>
        )}
      </div>

      {dictation.isActive && (
        <DictationIndicator lastTranscript={dictation.lastTranscript} />
      )}

      {dictationCandidates && (
        <DictationCandidates
          label={fieldLabel(dictationCandidates.field).toLowerCase()}
          items={dictationCandidates.items}
          onPick={(item) => {
            applyByField(dictationCandidates.field, item)
            closeDictationList()
            showToast(`${fieldLabel(dictationCandidates.field)}: ${item}`)
          }}
          onClose={closeDictationList}
        />
      )}

      <div className={s.form}>
        {!prefilledClientId && (
          <div className={`${s.field} ${s.fieldRequired}`}>
            <label className={s.label}>{t.sharpening.clientLabel} <span className={s.req}>*</span></label>
            <select
              className={`${s.select} ${!clientId ? s.selectPlaceholder : ''}`}
              value={clientId ?? ''}
              onChange={e => setClientId(Number(e.target.value))}
              autoFocus={!prefilledClientId}
              required
            >
              <option value="">{t.sharpening.selectClient}</option>
              {sortedClients.map(c => (
                <option key={c.id} value={c.id}>{c.isSelf ? t.clients.selfName : c.name}</option>
              ))}
            </select>
          </div>
        )}

        <div className={`${s.field} ${s.fieldRequired}`}>
          <label className={s.label}>{t.sharpening.knifeLabel} <span className={s.req}>*</span></label>
          <Autocomplete
            value={knifeBrand}
            onChange={setKnifeBrand}
            onSelect={applyKnife}
            suggestions={knifeSuggestions}
            placeholder={dictation.isActive ? t.sharpening.knifeDictation : (knifeSuggestions.length > 0 ? knifeSuggestions.slice(0, 3).join(', ') + '...' : t.sharpening.knifePlaceholder)}
            autoFocus={Boolean(prefilledClientId)}
          />
        </div>

        <div className={s.field}>
          <label className={s.label}>{t.sharpening.steelLabel}</label>
          <Autocomplete
            value={steel}
            onChange={setSteel}
            onSelect={setSteel}
            suggestions={steelSuggestions}
            placeholder={dictation.isActive ? t.sharpening.steelDictation : t.sharpening.steelPlaceholder}
          />
        </div>

        <div className={s.row}>
          <div className={s.field}>
            <label className={s.label}>HRC</label>
            <input
              value={hrc}
              onChange={e => setHrc(e.target.value)}
              placeholder={dictation.isActive ? t.sharpening.hardnessDictation : t.sharpening.hardnessPlaceholder}
              type="number"
              min={0}
              max={70}
            />
          </div>
          <div className={s.field}>
            <label className={s.label}>{t.sharpening.receivedDateLabel}</label>
            <input
              value={receivedAt}
              onChange={e => setReceivedAt(e.target.value)}
              type="date"
            />
          </div>
        </div>

        <div className={s.field}>
          <label className={s.label}>{t.sharpening.conditionLabel}</label>
          <div className={s.chips}>
            {CONDITIONS.map(c => (
              <button
                key={c}
                className={`${s.chip} ${condition.includes(c) ? s.selected : ''}`}
                onClick={() => toggleCondition(c)}
              >
                {enumLabel(t.enums.condition, c)}
              </button>
            ))}
          </div>
        </div>

        <div className={s.field}>
          <label className={s.label}>{t.sharpening.priceLabel}, {fmtCurrencySymbol(locale)}</label>
          <input
            value={price}
            onChange={e => setPrice(e.target.value)}
            placeholder={dictation.isActive ? t.sharpening.priceDictation : t.sharpening.pricePlaceholder}
            type="number"
            min={0}
          />
        </div>

        {/* Фото «До» */}
        <div className={s.photoSection}>
          <span className={s.photoTitle}>
            {t.sharpening.photoBefore}{photosBefore.length > 0 ? t.sharpening.photoCount(photosBefore.length, PHOTO_LIMIT) : t.sharpening.photoOptional}
          </span>
          {photosBefore.length > 0 && (
            <div className={s.photoThumbs}>
              {photosBefore.map((src, i) => (
                <div key={i} className={s.photoThumb}>
                  <img loading="lazy" decoding="async"
                    src={src}
                    alt=""
                    onClick={() => setLightbox({ photos: photosBefore, index: i })}
                  />
                  <button
                    className={s.photoRemove}
                    disabled={saving}
                    onClick={() => setPhotosBefore(prev => prev.filter((_, j) => j !== i))}
                  >×</button>
                </div>
              ))}
            </div>
          )}
          <button
            className={s.photoAddBtn}
            disabled={processing || saving || photosBefore.length >= PHOTO_LIMIT}
            onClick={() => setPickerOpen(true)}
          >
            <span className={s.photoAddIcon}><IconCamera /></span>
            {processing ? t.components.photoProcessing : photosBefore.length >= PHOTO_LIMIT ? t.sharpening.photoLimit : t.sharpening.addPhoto}
          </button>
          {failed && <p role="alert">{t.components.photoError}</p>}
        </div>

        <div className={s.actions}>
          {isEdit ? (
            <button className={s.primaryBtn} onClick={() => handleSave()} disabled={saving || processing}>
              {saving ? t.sharpening.saving : t.common.save}
            </button>
          ) : (
            <button className={s.primaryBtn} onClick={() => handleSave()} disabled={!canProceed || saving || processing}>
              {saving ? t.sharpening.saving : t.sharpening.accept}
            </button>
          )}
        </div>
      </div>

      {pickerOpen && (
        <PhotoSourceSheet
          onCamera={() => openCamera(b64 => { setPhotosBefore(prev => [...prev, b64]); track('photo_added', { phase: 'before', source: 'camera' }).catch(() => {}) })}
          onGallery={() => openGallery(
            b64 => { setPhotosBefore(prev => [...prev, b64]); track('photo_added', { phase: 'before', source: 'gallery' }).catch(() => {}) },
            PHOTO_LIMIT - photosBefore.length,
            () => showToast(t.sharpening.photoLimit)
          )}
          onClose={() => setPickerOpen(false)}
        />
      )}

      {lightbox && (
        <PhotoLightbox
          photos={lightbox.photos}
          initialIndex={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  )
}
