import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { useLiveQuery } from 'dexie-react-hooks'
import { clientNames, historyCounts, historyKeys, readPage, searchHistory } from '../../db/sharpeningReads'
import { db, type SharpeningStatus } from '../../db/instance'
import StatusPill from '../../components/StatusPill/StatusPill'
import { useLocale, fmtMoney, fmtDateShort, fmtDateMonthYear, type Locale } from '../../i18n'
import s from './HistoryFeed.module.css'
import AppLogo from '../../components/AppLogo/AppLogo'
import SharpeningThumbnail from '../../components/SharpeningThumbnail/SharpeningThumbnail'

type Filter = 'all' | SharpeningStatus

const FILTER_VALUES: Filter[] = ['all', 'accepted', 'done']
const SEARCH_DEBOUNCE_MS = 250

// ≈ how many rows fit the screen on first load; min 10
const PAGE_SIZE = Math.max(10, Math.floor((window.innerHeight - 220) / 68))

type Row = Awaited<ReturnType<typeof searchHistory>>['rows'][number]
type Item = { id: number; receivedAt: Date; match?: Row }

// «Ещё» добавляет страницы. Подписка уже показанной страницы зависит
// только от её ключей и изменений самих записей.
function HistoryPage({ items, names, debouncedQuery }: {
  items: Item[]
  names: Map<number, string>
  debouncedQuery: string
}) {
  const { locale } = useLocale()
  const ids = items.map(item => item.id)
  const matched = !!items[0].match
  const page = useLiveQuery(async () => matched ? [] : readPage(db, ids), [ids.join(','), matched])
  const rows: Row[] = matched ? items.map(item => item.match!) : page ?? []
  return rows.map(sh => (
    <Link key={sh.id} to={`/sharpenings/${sh.id}`} className={s.row}>
      <div className={s.info}>
        <div className={s.knife}>{sh.knifeBrand}</div>
        <div className={s.meta}>{names.get(sh.clientId) ?? '—'}</div>
        {debouncedQuery && sh.comment?.toLowerCase().includes(debouncedQuery) && (
          <div className={s.commentSnippet}>
            {sh.comment.length > 70 ? sh.comment.slice(0, 70) + '…' : sh.comment}
          </div>
        )}
      </div>
      {sh.thumb && <img src={sh.thumb} className={s.thumb} alt="" loading="lazy" decoding="async" />}
      {!sh.thumb && sh.thumbGroup && sh.id !== undefined && (
        <SharpeningThumbnail id={sh.id} group={sh.thumbGroup} className={s.thumb} />
      )}
      <div className={s.right}>
        {sh.price != null && (
          <span className={s.price}>{fmtMoney(locale, sh.price)}</span>
        )}
        <StatusPill status={sh.status} />
        <span className={s.date}>{dayLabel(sh.receivedAt, locale)}</span>
      </div>
    </Link>
  ))
}

function monthKey(date: Date | string) {
  const d = new Date(date)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function monthLabel(key: string, locale: Locale) {
  const [year, month] = key.split('-')
  const d = new Date(Number(year), Number(month) - 1, 1)
  const label = fmtDateMonthYear(locale, d)
  return label.charAt(0).toUpperCase() + label.slice(1)
}

function dayLabel(date: Date | string, locale: Locale) {
  return fmtDateShort(locale, date)
}

export default function HistoryFeed() {
  const { t, locale } = useLocale()
  const [filter, setFilter] = useState<Filter>('all')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const isSearching = debouncedQuery.length > 0

  useEffect(() => {
    const trimmed = query.trim().toLowerCase()
    const h = window.setTimeout(() => setDebouncedQuery(trimmed), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(h)
  }, [query])

  const filterKey = `${filter}|${debouncedQuery}`
  const [activeKey, setActiveKey] = useState(filterKey)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  if (activeKey !== filterKey) {
    setActiveKey(filterKey)
    setVisibleCount(PAGE_SIZE)
  }

  const names = useLiveQuery(() => clientNames(db), [])
  const counts = useLiveQuery(() => historyCounts(db), [])
  const doneTotal = counts?.done
  const data = useLiveQuery(async () => {
    if (!names) return undefined
    if (debouncedQuery) {
      const result = await searchHistory(db, filter, debouncedQuery, names, visibleCount)
      return {
        items: result.rows.map(match => ({ id: match.id!, receivedAt: match.receivedAt, match })),
        hasMore: result.hasMore,
      }
    }
    return { items: await historyKeys(db, filter, visibleCount), hasMore: false }
  }, [filter, debouncedQuery, visibleCount, names])

  const visible = data?.items ?? []
  const restCount = !isSearching && counts ? counts[filter] - visibleCount : undefined
  const hasMore = isSearching ? data?.hasMore : (restCount ?? 0) > 0
  const groups: { key: string; pages: Item[][] }[] = []
  for (const item of visible) {
    const key = monthKey(item.receivedAt)
    let group = groups.at(-1)
    if (!group || group.key !== key) {
      group = { key, pages: [[]] }
      groups.push(group)
    }
    if (group.pages.at(-1)!.length === PAGE_SIZE) group.pages.push([])
    group.pages.at(-1)!.push(item)
  }

  return (
    <div className={s.screen}>
      <div className={s.header}>
        <span className={s.title}>{t.history.title}</span>
        {!!doneTotal && <span className={s.total}>{t.history.doneTotal(doneTotal)}</span>}
      </div>

      <div className={s.searchWrap}>
        <input
          className={s.search}
          type="search"
          placeholder={t.history.searchPlaceholder}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
      </div>

      <div className={s.filters}>
        {FILTER_VALUES.map(f => (
          <button
            key={f}
            className={`${s.filterChip} ${filter === f ? s.active : ''}`}
            onClick={() => setFilter(f)}
          >
            {t.history.filters[f]}
          </button>
        ))}
      </div>

      <div className={s.feed}>
        {data !== undefined && visible.length === 0 && (
          <p className={s.empty}>
            {isSearching || filter !== 'all'
              ? t.history.notFound
              : t.history.empty}
          </p>
        )}
        {groups.map(group => (
          <div key={group.key} className={s.monthGroup}>
            <div className={s.monthLabel}>{monthLabel(group.key, locale)}</div>
            {names && group.pages.map(items => (
              <HistoryPage key={items[0].id} items={items} names={names} debouncedQuery={debouncedQuery} />
            ))}
          </div>
        ))}

        {hasMore && (
          <button
            className={s.loadMore}
            onClick={() => setVisibleCount(c => c + PAGE_SIZE)}
          >
            {restCount != null
              ? t.history.loadMore(Math.min(PAGE_SIZE, restCount), restCount)
              : t.history.loadMoreShort(PAGE_SIZE)}
          </button>
        )}
      </div>
      <AppLogo />
    </div>
  )
}
