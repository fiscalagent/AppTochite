import * as photo from './utils/photoProcessing'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from './components/Toast/ToastContext'
import BottomNav from './components/BottomNav/BottomNav'
import { db } from './db/instance'
import { getSharpeningWithPhotos } from './db/sharpeningPhotos'
import * as backup from './utils/backup'
import { createPreRestoreSnapshot, exportBackup, restoreBackup } from './utils/backup'
import * as safFolder from './plugins/safFolder'
import { parseBackup } from './utils/backupImport'
import { fmtDateTimeLong, LocaleProvider } from './i18n'
import { ru } from './i18n/dict/ru'
import BackupScreen from './screens/Backup/BackupScreen'
import ReferenceScreen from './screens/Reference/ReferenceScreen'
import { Recovery } from './screens/Recovery/entry'
import duplicateClientBackup from './test-fixtures/backup-duplicate-client.json'
import { mockOPFS } from './test-fixtures/mockOPFS'
import ClientCard from './screens/Clients/ClientCard'
import ClientForm from './screens/Clients/ClientForm'
import ClientList from './screens/Clients/ClientList'
import HistoryFeed from './screens/History/HistoryFeed'
import SharpeningDetail from './screens/Sharpening/SharpeningDetail'
import SharpeningForm from './screens/Sharpening/SharpeningForm'
import TrashScreen from './screens/Trash/TrashScreen'

vi.mock('./db/instance', async () => {
  const schema = await import('./db/db')
  return { ...schema, db: new schema.AppTochiteDB(`test-user-flows-${crypto.randomUUID()}`) }
})

vi.mock('./hooks/useVersionCheck', () => ({ useVersionCheck: () => ({ hasUpdate: false }) }))
vi.mock('./services/analytics', () => ({ track: async () => {}, trackSharpening: async () => {} }))

let host: HTMLDivElement
let root: Root

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  await db.open()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  await db.delete()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function renderAt(path: string) {
  const router = createMemoryRouter([{ element: <><Outlet /><BottomNav /></>, children: [
    { path: '/', element: <ClientList /> },
    { path: '/clients/new', element: <ClientForm /> },
    { path: '/clients/:id', element: <ClientCard /> },
    { path: '/clients/:id/edit', element: <ClientForm /> },
    { path: '/sharpenings/new', element: <SharpeningForm /> },
    { path: '/sharpenings/:id', element: <SharpeningDetail /> },
    { path: '/history', element: <HistoryFeed /> },
    { path: '/backup', element: <BackupScreen /> },
    { path: '/reference/:tab', element: <ReferenceScreen /> },
    { path: '/trash', element: <TrashScreen /> },
  ] }], { initialEntries: [path] })
  await act(async () => root.render(<LocaleProvider><ToastProvider><RouterProvider router={router} /></ToastProvider></LocaleProvider>))
  return router
}

function button(label: string, scope: ParentNode = host): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find(candidate => candidate.textContent?.trim() === label)
  if (!found) throw new Error(`Button not found: ${label}`)
  return found
}

async function click(element: HTMLElement) {
  await act(async () => element.click())
}

async function waitFor(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    check()
  })
}

async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('stone catalog CSV export', () => {
  it.each(['capacitor', 'production'])('exports the full loaded catalog in %s mode', async mode => {
    vi.stubEnv('MODE', mode)
    const save = vi.spyOn(safFolder, 'saveStonesCsv').mockResolvedValue(true)
    const download = vi.spyOn(backup, 'downloadBlob').mockImplementation(() => {})
    const stones = [
      { brand: 'Камень; №1', isCustom: true },
      { brand: 'Naniwa', isCustom: false },
    ]
    let finishLoading!: (rows: typeof stones) => void
    const loading = new Promise<typeof stones>(resolve => { finishLoading = resolve })
    vi.spyOn(db.stones, 'toArray').mockReturnValue(loading as ReturnType<typeof db.stones.toArray>)

    await renderAt('/reference/stones')
    const exportButton = button(ru.reference.exportCsv)
    expect(exportButton.disabled).toBe(true)
    finishLoading(stones)
    await waitFor(() => expect(exportButton.disabled).toBe(false))
    await type(host.querySelector('input:not([type=file])')!, 'Naniwa')
    expect(host.textContent).not.toContain('Камень; №1')
    await click(exportButton)

    let content: string
    if (mode === 'capacitor') {
      expect(save).toHaveBeenCalledTimes(1)
      expect(download).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain(ru.reference.stonesExportSaved)
      content = save.mock.calls[0][0]
    } else {
      expect(download).toHaveBeenCalledExactlyOnceWith(expect.any(Blob), 'stones.csv')
      expect(save).not.toHaveBeenCalled()
      const [blob] = download.mock.calls[0]
      expect(blob.type).toBe('text/csv;charset=utf-8')
      content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(blob)
      })
    }
    expect(content).toContain('"Название";"мкм";"FEPA";"JIS";"ГОСТ";"тип";"СОЖ"')
    expect(content).toContain('"Камень; №1"')
    expect(content).toContain('"Naniwa"')
  })

  it.each([
    { scenario: 'cancelled', errorShown: false },
    { scenario: 'write failed', errorShown: true },
  ])('handles Android export when $scenario', async ({ errorShown }) => {
    vi.stubEnv('MODE', 'capacitor')
    const save = vi.spyOn(safFolder, 'saveStonesCsv')
    if (errorShown) save.mockRejectedValue(new Error('No space left'))
    else save.mockResolvedValue(false)
    await renderAt('/reference/stones')
    const exportButton = button(ru.reference.exportCsv)
    await waitFor(() => expect(exportButton.disabled).toBe(false))
    await click(exportButton)
    expect(exportButton.disabled).toBe(false)
    expect(document.body.textContent?.includes(ru.reference.stonesExportError)).toBe(errorShown)
    expect(document.body.textContent).not.toContain(ru.reference.stonesExportSaved)
  })
})

async function importText(text: string, size?: number) {
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!
  const file = new File([text], 'backup.json', { type: 'application/json' })
  if (size != null) Object.defineProperty(file, 'size', { value: size })
  Object.defineProperty(file, 'text', { value: async () => text })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
  await waitFor(() => expect(host.textContent).not.toContain(ru.backup.reading))
}

function replaceDialog(): Element {
  const dialog = [...document.body.children].find(element =>
    element !== host && element.textContent?.includes(ru.backup.replaceConfirmTitle))
  if (!dialog) throw new Error('Replace confirmation is missing')
  return dialog
}

const date = '2026-01-01T00:00:00.000Z'
const legacyBackup = {
  version: 1,
  exportedAt: date,
  data: {
    clients: [{ id: 42, name: 'Imported Client', isSelf: false, createdAt: date }],
    sharpenings: [{ id: 17, clientId: 42, knifeBrand: 'Mora', receivedAt: date, status: 'accepted' }],
    stones: [], steels: [], knives: [],
  },
}

describe.each(['regular', 'recovery'] as const)('%s JSON import', screen => {
  async function renderImportScreen() {
    if (screen === 'regular') await renderAt('/backup')
    else await act(async () => root.render(<Recovery interrupted={false} onNormal={() => {}} />))
  }

  it.each([
    ['client ID', duplicateClientBackup, ru.backup.validation.duplicateId(ru.backup.validation.tables.clients)],
    ['sharpening ID', { ...legacyBackup, data: { ...legacyBackup.data, sharpenings: [
      legacyBackup.data.sharpenings[0], { ...legacyBackup.data.sharpenings[0], deletedAt: date },
    ] } }, ru.backup.validation.duplicateId(ru.backup.validation.tables.sharpenings)],
    ['client GUID', { ...legacyBackup, data: { ...legacyBackup.data, clients: [
      { ...legacyBackup.data.clients[0], guid: 'same' },
      { ...legacyBackup.data.clients[0], id: 43, guid: 'same', deletedAt: date },
    ] } }, ru.backup.validation.duplicateGuid(ru.backup.validation.tables.clients)],
    ['sharpening GUID', { ...legacyBackup, data: { ...legacyBackup.data, sharpenings: [
      { ...legacyBackup.data.sharpenings[0], guid: 'same' },
      { ...legacyBackup.data.sharpenings[0], id: 18, guid: 'same', deletedAt: date },
    ] } }, ru.backup.validation.duplicateGuid(ru.backup.validation.tables.sharpenings)],
    ['meta key', { ...legacyBackup, data: { ...legacyBackup.data, meta: [
      { key: 'seedVersion', value: 1 }, { key: 'seedVersion', value: 2 },
    ] } }, ru.backup.validation.duplicateMeta],
  ])('rejects duplicate %s before offering write actions', async (_label, invalid, reason) => {
    const client = { id: 42, name: 'Original client', isSelf: false, createdAt: date }
    const row = { id: 17, clientId: client.id, knifeBrand: 'Original knife', status: 'done', receivedAt: date }
    await restoreBackup(db, parseBackup(JSON.stringify({ ...legacyBackup, data: {
      ...legacyBackup.data, clients: [client], sharpenings: [
        { ...row, photosBefore: ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'] },
        { ...row, id: 18, deletedAt: date, photosAfter: ['data:image/jpeg;base64,CCCC'] },
      ], meta: [{ key: 'seedVersion', value: 17 }],
    } })))
    const before = (await exportBackup(db)).data
    await renderImportScreen()
    await importText(JSON.stringify(invalid))
    expect(document.body.textContent).toContain(reason)
    expect(document.body.textContent).toContain(ru.backup.validation.unchanged)
    const writeLabels = [ru.backup.replaceAll, ru.backup.merge, ru.recovery.replace]
    const buttons = [...host.querySelectorAll('button')].map(btn => btn.textContent)
    for (const label of writeLabels) expect(buttons).not.toContain(label)
    expect((await exportBackup(db)).data).toEqual(before)
  })

  it.each([1, 2])('restores JSON v%i with typed dates, original text and ordered photos', async version => {
    const text = '2026-01-01T00:00:00Z'
    const client = {
      ...legacyBackup.data.clients[0], name: text,
      ...(version === 2 ? { guid: 'client', updatedAt: date } : {}),
    }
    const row = {
      ...legacyBackup.data.sharpenings[0], knifeBrand: text, comment: text, status: 'done', doneAt: date,
      photosBefore: ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'],
      photosAfter: ['data:image/jpeg;base64,CCCC', 'data:image/jpeg;base64,DDDD'],
      ...(version === 2 ? { guid: 'sharpening', deletedAt: date } : {}),
    }
    await renderImportScreen()
    await importText(JSON.stringify({ ...legacyBackup, version, data: {
      ...legacyBackup.data, clients: [client], sharpenings: [row],
      stones: [{ brand: text, isCustom: true, updatedAt: date }, { id: 1, brand: 'Explicit ID', isCustom: true }],
      ...(version === 2 ? { meta: [{ key: 'seedVersion', value: 17 }] } : {}),
    } }))
    if (screen === 'regular') {
      await click(button(ru.backup.replaceAll))
      await click(button(ru.backup.replaceAll, replaceDialog()))
    } else {
      await waitFor(() => expect(host.querySelector('input[type=checkbox]')).not.toBeNull())
      await click(host.querySelector<HTMLInputElement>('input[type=checkbox]')!)
      await click(button(ru.recovery.replace))
      await waitFor(() => expect(host.textContent).toContain(ru.recovery.done))
    }
    const restoredDate = new Date(date)
    await waitFor(() => expect(host.textContent).not.toContain(ru.backup.replaceAll))
    const result = (await exportBackup(db)).data
    expect(result.clients).toEqual([{ ...client, guid: client.guid ?? expect.any(String), createdAt: restoredDate,
      ...(version === 2 ? { updatedAt: restoredDate } : {}) }])
    expect(result.sharpenings).toEqual([{ ...row, guid: row.guid ?? expect.any(String), receivedAt: restoredDate,
      doneAt: restoredDate, ...(version === 2 ? { deletedAt: restoredDate } : {}) }])
    expect(result.stones).toEqual([
      { id: 1, brand: 'Explicit ID', isCustom: true },
      { id: 2, brand: text, isCustom: true, updatedAt: restoredDate },
    ])
    expect(result.meta).toEqual(version === 2 ? [{ key: 'seedVersion', value: 17 }] : [])
  })
})

it('explains why manual purge kept a client in Trash', async () => {
  await restoreBackup(db, parseBackup(JSON.stringify({ ...legacyBackup, data: {
    ...legacyBackup.data,
    clients: [{ ...legacyBackup.data.clients[0], deletedAt: date, deletedBatchId: 'client-batch' }],
  } })))
  const before = (await exportBackup(db)).data
  await renderAt('/trash')
  await waitFor(() => expect(host.textContent).toContain(ru.trash.purge))
  await click(button(ru.trash.purge))
  await click(button(ru.components.confirmDelete, document.body))
  await waitFor(() => expect(document.body.textContent).toContain(ru.trash.purgeClientRetained))
  expect((await exportBackup(db)).data).toEqual(before)
  expect(host.textContent).toContain(ru.trash.purge)
})

describe('backup screen', () => {
  beforeEach(() => {
    mockOPFS()
  })

  it('previews the previous point after restart when the newest confirmed JSON is broken', async () => {
    const storage = mockOPFS()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-25T14:30:00Z'))
    const row = legacyBackup.data.sharpenings[0]
    await restoreBackup(db, parseBackup(JSON.stringify({ ...legacyBackup, data: {
      ...legacyBackup.data,
      sharpenings: [
        { ...row, photosBefore: ['second', 'first'], photosAfter: ['fourth', 'third'] },
        { ...row, id: 18, deletedAt: date },
      ],
      meta: [{ key: 'test', value: 'previous' }],
    } })))
    const expected = (await exportBackup(db)).data
    const previous = await createPreRestoreSnapshot(db)
    if (previous.status !== 'created') throw new Error(previous.status)
    clock.mockReturnValue(Date.parse('2026-12-26T14:30:00Z'))
    await db.clients.add({ name: 'Newer client', isSelf: false, createdAt: new Date(date) })
    const fresh = await createPreRestoreSnapshot(db)
    if (fresh.status !== 'created') throw new Error(fresh.status)
    clock.mockRestore()
    const before = (await exportBackup(db)).data
    const router = await renderAt('/backup')
    await waitFor(() => expect(host.textContent).toContain(ru.backup.copyBrowserPreRestore))
    await click(button(ru.backup.copyRestoreBtn))
    await waitFor(() => expect(host.textContent).toContain(ru.backup.recoveryPreviewFile(
      fmtDateTimeLong('ru', fresh.meta.date), fresh.meta.size.toLocaleString('ru'),
    )))
    await click(button(ru.common.cancel))

    const directory = [...storage.directories.values()][0]
    const newest = directory.files.get('apptochite-auto.json')!
    const damageClock = vi.spyOn(Date, 'now').mockReturnValue(fresh.meta.date.getTime())
    const writer = await newest.createWritable()
    await writer.write('!' + newest.lastContent.slice(1))
    await writer.close()
    damageClock.mockRestore()
    const files = () => [...directory.files].map(([name, file]) => [name, file.lastContent, file.writables.length])
    const committed = files()
    db.close()
    await db.open()

    await waitFor(() => expect(host.textContent).toContain(ru.backup.copyBrowserPreRestore))
    await click(button(ru.backup.copyRestoreBtn))
    const previousDate = fmtDateTimeLong('ru', previous.meta.date)
    await waitFor(() => expect(host.textContent).toContain(ru.backup.recoveryFallback.invalid(previousDate)))
    expect(host.textContent).toContain(ru.backup.recoveryPreviewFile(previousDate, previous.meta.size.toLocaleString('ru')))
    expect(host.textContent).toContain(`${ru.backup.rowClients}1`)
    expect(host.textContent).toContain(`${ru.backup.rowSharpenings}2`)
    expect((await exportBackup(db)).data).toEqual(before)
    expect(files()).toEqual(committed)
    await click(button(ru.backup.replaceAll))
    expect((await exportBackup(db)).data).toEqual(before)
    expect(files()).toEqual(committed)
    await click(button(ru.backup.replaceAll, replaceDialog()))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect((await exportBackup(db)).data).toEqual(expected)
  })

  it.each(['invalid', 'storage'] as const)('reports %s and leaves the external file picker available', async reason => {
    const storage = mockOPFS()
    await db.meta.put({ key: 'test', value: true })
    const point = await createPreRestoreSnapshot(db)
    if (point.status !== 'created') throw new Error(point.status)
    const slot = [...storage.directories.values()][0].files.get('apptochite-auto-alt.json')!
    const file = await slot.getFile()
    if (reason === 'storage') {
      vi.spyOn(navigator.storage, 'getDirectory').mockRejectedValue(new DOMException('Denied', 'SecurityError'))
    } else {
      vi.spyOn(file, 'text').mockResolvedValue('{broken')
      vi.spyOn(slot, 'getFile').mockResolvedValue(file)
    }
    const before = (await exportBackup(db)).data
    await renderAt('/backup')
    if (reason === 'invalid') {
      await waitFor(() => expect(host.textContent).toContain(ru.backup.copyBrowserPreRestore))
      await click(button(ru.backup.copyRestoreBtn))
    }
    await waitFor(() => expect(host.textContent).toContain(ru.backup.recoveryReadErrors[reason]))
    expect(host.textContent).not.toContain(ru.backup.replaceAll)
    expect(button(ru.backup.chooseFile).disabled).toBe(false)
    expect((await exportBackup(db)).data).toEqual(before)
    await importText(JSON.stringify(legacyBackup))
    expect(button(ru.backup.replaceAll).disabled).toBe(false)
  })

  it.each(['replace', 'merge'] as const)('blocks %s when OPFS is unavailable and ignores repeated clicks during preparation', async mode => {
    await db.meta.put({ key: 'test', value: true })
    await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup))
    let rejectDirectory!: (error: Error) => void
    const getDirectory = vi.spyOn(navigator.storage, 'getDirectory').mockImplementationOnce(() =>
      new Promise((_resolve, reject) => { rejectDirectory = reject }))
    if (mode === 'replace') await click(button(ru.backup.replaceAll))
    const apply = mode === 'replace' ? button(ru.backup.replaceAll, replaceDialog()) : button(ru.backup.merge)
    await act(async () => { apply.click(); apply.click() })
    await waitFor(() => expect(rejectDirectory).toBeTypeOf('function'))
    expect(host.textContent).toContain(ru.backup.preparingRecoveryPoint)
    expect(button(ru.backup.merge).disabled).toBe(true)
    expect(button(ru.backup.replaceAll).disabled).toBe(true)
    expect(getDirectory).toHaveBeenCalledTimes(1)
    await act(async () => rejectDirectory(new DOMException('Denied', 'SecurityError')))
    expect(host.textContent).toContain(ru.backup.recoveryPointErrors.unavailable)
    expect(button(ru.backup.saveBackupJson).disabled).toBe(false)
    expect(await db.clients.count()).toBe(0)
    expect(await db.meta.get('test')).toEqual({ key: 'test', value: true })
    expect(button(ru.backup.merge).disabled).toBe(false)
  })

  it.each([199, 200, 201, 250, 500, 1024])('accepts a reported file size of %i MiB for preview', async size => {
    await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup), size * 1024 ** 2)
    expect(button(ru.backup.replaceAll).disabled).toBe(false)
    expect(await db.clients.count()).toBe(0)
  })

  it('reports insufficient storage and keeps existing data on a failed write', async () => {
    await db.clients.add({ name: 'Original', isSelf: false, createdAt: new Date() })
    await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup))
    vi.spyOn(db.sharpenings, 'put').mockRejectedValueOnce(new DOMException('Full', 'QuotaExceededError'))
    await click(button(ru.backup.replaceAll))
    await click(button(ru.backup.replaceAll, replaceDialog()))
    await waitFor(() => expect(document.body.textContent).toContain(ru.backup.noSpace))
    expect((await db.clients.toArray()).map(c => c.name)).toEqual(['Original'])
  })

  it('previews a legacy import and replaces data only after confirmation', async () => {
    const originalId = await db.clients.add({ name: 'Original', isSelf: false, createdAt: new Date() })
    const router = await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup))
    await click(button(ru.backup.replaceAll))
    await click(button(ru.common.cancel, replaceDialog()))
    expect(document.body.textContent).not.toContain(ru.backup.replaceConfirmTitle)
    expect(await db.clients.get(originalId)).toMatchObject({ name: 'Original' })

    await click(button(ru.backup.replaceAll))
    await click(button(ru.backup.replaceAll, replaceDialog()))
    await waitFor(() => expect(router.state.location.pathname).toBe('/'))
    expect(await db.clients.get(originalId)).toBeUndefined()
    expect(await db.clients.get(42)).toMatchObject({ name: 'Imported Client' })
    expect(await db.sharpenings.get(17)).toMatchObject({ clientId: 42, receivedAt: new Date(date) })
  })

  it('merges a legacy backup with free IDs and blocks a second merge in its preview', async () => {
    await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup))
    await click(button(ru.backup.merge))
    await waitFor(() => expect(host.textContent).toContain(ru.backup.mergeDone))
    await click(button(ru.backup.close))
    await importText(JSON.stringify(legacyBackup))
    expect(button(ru.backup.merge).disabled).toBe(true)
    expect(host.querySelector('[role=alert]')?.textContent).toBe(ru.backup.mergeBlocked.legacyIdCollision)
    expect(button(ru.backup.replaceAll).disabled).toBe(false)
    expect(await db.clients.count()).toBe(1)
    expect(await db.clients.get(42)).toMatchObject({ guid: expect.any(String) })
    expect(await db.sharpenings.toArray()).toMatchObject([{ id: 17, clientId: 42, guid: expect.any(String) }])
    await click(button(ru.common.cancel))
    expect(button(ru.backup.chooseFile).disabled).toBe(false)
  })

  it('shows a conflict when an ID becomes occupied after preview', async () => {
    await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup))
    expect(button(ru.backup.merge).disabled).toBe(false)
    const intervening = { id: 42, name: 'Created after preview', isSelf: false, createdAt: new Date(date) }
    await db.clients.add(intervening)
    await click(button(ru.backup.merge))
    await waitFor(() => expect(host.textContent).toContain(ru.backup.mergeBlocked.legacyIdCollision))
    expect(button(ru.backup.merge).disabled).toBe(true)
    expect(await db.clients.toArray()).toEqual([intervening])
    expect(await db.sharpenings.count()).toBe(0)
  })

  it('explains a conflicting client deletion and waits for permission to merge the remaining records', async () => {
    const input = {
      ...legacyBackup, version: 2, data: {
        ...legacyBackup.data,
        clients: [
          { ...legacyBackup.data.clients[0], guid: 'existing-client', name: 'Анна Соколова' },
          { ...legacyBackup.data.clients[0], id: 43, guid: 'second-existing-client', name: 'Иван Орлов' },
        ],
        sharpenings: [
          { ...legacyBackup.data.sharpenings[0], guid: 'local-sharpening' },
          { ...legacyBackup.data.sharpenings[0], id: 18, clientId: 43, guid: 'second-local-sharpening' },
        ],
      },
    }
    await restoreBackup(db, parseBackup(JSON.stringify(input)))
    const before = (await exportBackup(db)).data
    await renderAt('/backup')
    await importText(JSON.stringify({ ...input, data: {
      ...input.data, sharpenings: [],
      clients: [
        ...input.data.clients.map(client => ({
          ...client, name: 'Старое имя', deletedAt: date, updatedAt: date, deletedBatchId: 'remote-deletion',
        })),
        { ...input.data.clients[0], id: 2, guid: 'new-client', name: 'New client' },
      ],
    } }))
    await click(button(ru.backup.merge))
    await waitFor(() => expect(host.querySelector('[role=alert]')?.textContent).toContain(ru.backup.mergeBlocked.clientDeletionConflict))
    const alert = host.querySelector('[role=alert]')!
    expect(alert.textContent).toContain(ru.backup.conflictingClients(2))
    expect([...alert.querySelectorAll('li')].map(row => row.textContent)).toEqual(['Анна Соколова', 'Иван Орлов'])
    expect((await exportBackup(db)).data).toEqual(before)
    expect(host.textContent).toContain(ru.backup.mergeRemainingDescription)
    await click(button(ru.backup.mergeRemaining))
    await waitFor(() => expect(host.textContent).toContain(ru.backup.clientsKeptOnMerge))
    const after = (await exportBackup(db)).data
    expect(after.clients.find(row => row.guid === 'existing-client')).toEqual(before.clients[0])
    expect(after.clients.find(row => row.guid === 'second-existing-client')).toEqual(before.clients[1])
    expect(after.clients.find(row => row.guid === 'new-client')).toMatchObject({ name: 'New client' })
    expect(after.sharpenings).toEqual(before.sharpenings)
  })

  it.each(['file', 'browser'] as const)('requires consent to omit an unlinked sharpening from a %s backup', async source => {
    await db.clients.add({ id: 99, name: 'Original', isSelf: false, createdAt: new Date() })
    const unlinked = { id: 18, clientId: 99, knifeBrand: 'Unlinked knife', receivedAt: date, status: 'accepted' }
    const backup = { ...legacyBackup, data: { ...legacyBackup.data, sharpenings: [...legacyBackup.data.sharpenings, unlinked] } }
    const json = JSON.stringify(backup)
    if (source === 'browser') {
      const root = mockOPFS()
      const directory = await root.getDirectoryHandle('apptochite-auto-separated-photos', { create: true })
      const handle = await directory.getFileHandle('apptochite-auto-alt.json', { create: true })
      const writer = await handle.createWritable()
      await writer.write(json)
      await writer.close()
      const { size, lastModified } = await handle.getFile()
      const marker = await directory.getFileHandle('apptochite-auto-alt.json.commit', { create: true })
      const markerWriter = await marker.createWritable()
      await markerWriter.write(JSON.stringify({ size, lastModified, generation: 1 }))
      await markerWriter.close()
    }
    const router = await renderAt('/backup')
    if (source === 'file') {
      await importText(json)
    } else {
      await waitFor(() => expect(host.textContent).toContain(ru.backup.copyBrowser))
      await click(button(ru.backup.copyRestoreBtn))
    }
    await waitFor(() => expect(host.textContent).toContain(ru.backup.unlinkedSummary(1)))
    expect(host.textContent).toContain(ru.backup.unlinkedEntry(unlinked.knifeBrand, unlinked.clientId))
    expect(button(ru.backup.merge).disabled).toBe(true)
    expect(button(ru.backup.replaceAll).disabled).toBe(true)
    expect(await db.clients.get(99)).toMatchObject({ name: 'Original' })

    const consent = [...host.querySelectorAll('label')].find(label => label.textContent?.includes(ru.backup.omitUnlinked))!
    await click(consent.querySelector<HTMLInputElement>('input[type=checkbox]')!)
    if (source === 'file') {
      await click(button(ru.backup.replaceAll))
      await click(button(ru.backup.replaceAll, replaceDialog()))
      await waitFor(() => expect(router.state.location.pathname).toBe('/'))
      expect(await db.clients.get(99)).toBeUndefined()
    } else {
      await click(button(ru.backup.merge))
      await waitFor(() => expect(host.textContent).not.toContain(ru.backup.omitUnlinked))
      expect(await db.clients.get(99)).toMatchObject({ name: 'Original' })
    }
    expect(await db.clients.get(42)).toMatchObject({ name: 'Imported Client' })
    expect(await db.sharpenings.get(17)).toMatchObject({ clientId: 42 })
    expect(await db.sharpenings.get(18)).toBeUndefined()
  })

  it('reports a failed replacement and keeps the previous data', async () => {
    const originalId = await db.clients.add({ name: 'Original', isSelf: false, createdAt: new Date() })
    vi.spyOn(db.stones, 'bulkPut').mockImplementationOnce(() => { throw new Error('Write failed') })
    await renderAt('/backup')
    await importText(JSON.stringify(legacyBackup))
    await click(button(ru.backup.replaceAll))
    await click(button(ru.backup.replaceAll, replaceDialog()))
    await waitFor(() => expect(document.body.textContent).toContain(ru.backup.restoreError))
    expect(await db.clients.get(originalId)).toMatchObject({ name: 'Original' })
    expect(await db.clients.get(42)).toBeUndefined()
    expect(await db.sharpenings.get(17)).toBeUndefined()
  })

  it('downloads a JSON backup from the export controls', async () => {
    const id = await db.clients.add({ name: 'Exported Client', isSelf: false, createdAt: new Date() })
    let downloaded: Blob | undefined
    let filename = ''
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(blob: Blob) {
        downloaded = blob
        return 'blob:test-backup'
      }
      static revokeObjectURL() {}
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      filename = this.download
    })
    await renderAt('/backup')
    await click(button(ru.backup.advancedSection))
    await click(button(ru.backup.saveBackupJson))
    await waitFor(() => expect(document.body.textContent).toContain(ru.backup.backupSaved))
    expect(filename).toMatch(/^apptochite-\d{4}-\d{2}-\d{2}\.json$/)
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(downloaded!)
    })
    expect(JSON.parse(text)).toMatchObject({ version: 2, data: { clients: [{ id, name: 'Exported Client' }] } })
  })
})

it('creates a client and a sharpening through the forms and shows the sharpening in history', async () => {
  const clientName = 'Test Client'
  const knifeBrand = 'Test Mora'
  const router = await renderAt('/clients/new')
  await type(host.querySelector<HTMLInputElement>(`input[placeholder="${ru.clients.namePlaceholder}"]`)!, clientName)
  await click(button(ru.clients.addClientBtn))
  await waitFor(() => expect(host.querySelector('a[href^="/sharpenings/new?"]')).not.toBeNull())
  await click(host.querySelector<HTMLAnchorElement>('a[href^="/sharpenings/new?"]')!)
  await type(host.querySelector<HTMLInputElement>(`input[placeholder="${ru.sharpening.knifePlaceholder}"]`)!, knifeBrand)
  await click(button(ru.sharpening.accept))
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/sharpenings\/\d+$/))
  await click(host.querySelector<HTMLAnchorElement>('nav a[href="/history"]')!)
  await waitFor(() => expect(host.textContent).toContain(knifeBrand))
  const client = await db.clients.where('name').equals(clientName).first()
  expect(await db.sharpenings.toArray()).toMatchObject([{ clientId: client?.id, knifeBrand, status: 'accepted' }])
})

it('appends history without rereading the first page and switches search on and off', async () => {
  const receivedAt = new Date(date)
  await db.sharpenings.bulkAdd(Array.from({ length: 22 }, (_, i) => ({
    clientId: 1, knifeBrand: 'Knife-' + (i + 1), status: 'done' as const, receivedAt,
    deletedAt: i === 21 ? receivedAt : undefined,
  })))
  const read = vi.spyOn(db.sharpenings, 'bulkGet')
  await renderAt('/history')
  const rows = () => host.querySelectorAll('a[href^="/sharpenings/"]')
  await waitFor(() => expect(rows()).toHaveLength(10))
  expect(rows()[0].textContent).toContain('Knife-21')
  read.mockClear()
  await click(button(ru.history.loadMore(10, 11)))
  await waitFor(() => expect(rows()).toHaveLength(20))
  expect(read.mock.calls.map(([ids]) => ids)).toEqual([[11, 10, 9, 8, 7, 6, 5, 4, 3, 2]])
  const search = host.querySelector<HTMLInputElement>('input[type=search]')!
  await type(search, 'knife-20')
  await waitFor(() => expect(rows()).toHaveLength(1))
  expect(rows()[0].textContent).toContain('Knife-20')
  await type(search, '')
  await waitFor(() => expect(rows()).toHaveLength(10))
  await act(async () => { await db.sharpenings.update(21, { deletedAt: new Date() }) })
  await waitFor(() => expect(rows()[0].textContent).toContain('Knife-20'))
})

function pendingPhoto() {
  let resolve!: (value: string) => void
  const promise = new Promise<string>(done => { resolve = done })
  return { promise, resolve }
}

async function choosePhotos(count: number) {
  await click(button(ru.sharpening.addPhoto))
  await click(button(ru.components.chooseFromGallery, document.body))
  const input = document.body.querySelector<HTMLInputElement>('input[type=file]')!
  const files = Array.from({ length: count }, (_, i) => new File([String(i)], i + '.jpg'))
  Object.defineProperty(input, 'files', { value: files })
  await act(async () => input.dispatchEvent(new Event(count ? 'change' : 'cancel')))
  expect(input.isConnected).toBe(false)
}

it('blocks premature acceptance and saves only successful photos in picker order', async () => {
  const id = await db.clients.add({ name: 'Test', createdAt: new Date(), isSelf: false })
  const router = await renderAt('/sharpenings/new?clientId=' + id)
  await type(host.querySelector<HTMLInputElement>(`input[placeholder="${ru.sharpening.knifePlaceholder}"]`)!, 'Test')
  await choosePhotos(0)
  expect(button(ru.sharpening.accept).disabled).toBe(false)
  const gate = pendingPhoto()
  const convert = vi.spyOn(photo, 'convert').mockImplementation(async file => {
    const name = (file as File).name
    if (name === '0.jpg') return gate.promise
    if (name === '1.jpg') throw Error('corrupt')
    return name
  })
  await choosePhotos(6)
  expect(convert).toHaveBeenCalledTimes(1)
  expect(button(ru.sharpening.accept).disabled).toBe(true)
  await click(button(ru.sharpening.accept))
  expect(await db.sharpenings.count()).toBe(0)
  await act(async () => gate.resolve('first'))
  await waitFor(() => expect(host.textContent).toContain(ru.components.photoError))
  expect(convert).toHaveBeenCalledTimes(5)
  await click(button(ru.sharpening.accept))
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/sharpenings\/\d+$/))
  const [sh] = (await exportBackup(db)).data.sharpenings
  expect(sh.photosBefore).toEqual(['first', '2.jpg', '3.jpg', '4.jpg'])
  expect(sh.photosAfter).toBeUndefined()
})

it('preserves both groups on repeat, allows removal while processing and blocks early completion', async () => {
  const clientId = await db.clients.add({ name: 'Test', createdAt: new Date(), isSelf: false })
  const before = Array.from({ length: 5 }, (_, i) => 'before-' + i)
  const id = await db.sharpenings.add({ clientId, knifeBrand: 'Knife', status: 'accepted', receivedAt: new Date(),
    photosBefore: before, photosAfter: ['old', 'keep'] })
  const router = await renderAt('/sharpenings/' + id)
  await waitFor(() => expect(button(ru.sharpening.addPhoto)).toBeTruthy())
  const gate = pendingPhoto()
  vi.spyOn(photo, 'convert').mockReturnValueOnce(gate.promise).mockResolvedValueOnce('two').mockResolvedValueOnce('three').mockResolvedValueOnce('four')
  await choosePhotos(4)
  expect(button(ru.sharpening.markDone).disabled).toBe(true)
  expect(button(ru.common.save).disabled).toBe(true)
  await click(host.querySelector<HTMLButtonElement>('img[src="old"] + span + button')!)
  await act(async () => gate.resolve('one'))
  await choosePhotos(1)
  await waitFor(() => expect(button(ru.sharpening.photoLimit).disabled).toBe(true))
  await click(button(ru.common.save))
  const after = ['keep', 'one', 'two', 'three', 'four']
  expect((await getSharpeningWithPhotos(db, id))?.photosAfter).toEqual(after)
  await click(host.querySelector<HTMLInputElement>('[role=button] input[type=checkbox]')!)
  await click(host.querySelector<HTMLElement>('[role=button]:has(input[type=checkbox])')!)
  await waitFor(() => expect(router.state.location.pathname).toBe('/sharpenings/new'))
  await click(button(ru.sharpening.accept))
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/sharpenings\/\d+$/))
  const records = (await exportBackup(db)).data.sharpenings
  expect(records).toHaveLength(2)
  for (const sh of records) expect(sh).toMatchObject({ clientId, photosBefore: before, photosAfter: after })
})

it('ignores a late result and stops the batch after changing sharpening', async () => {
  const sh = { clientId: 1, knifeBrand: 'Knife', status: 'accepted' as const, receivedAt: new Date() }
  await db.sharpenings.bulkAdd([{ ...sh, id: 1 }, { ...sh, id: 2, photosAfter: ['second'] }])
  const router = await renderAt('/sharpenings/1')
  await waitFor(() => expect(button(ru.sharpening.addPhoto)).toBeTruthy())
  const gate = pendingPhoto()
  const convert = vi.spyOn(photo, 'convert').mockReturnValue(gate.promise)
  await choosePhotos(2)
  await act(async () => { await router.navigate('/sharpenings/2') })
  await waitFor(() => expect(host.querySelector('img[src="second"]')).toBeTruthy())
  await act(async () => gate.resolve('late'))
  expect(convert).toHaveBeenCalledTimes(1)
  await click(button(ru.common.save))
  expect((await getSharpeningWithPhotos(db, 2))?.photosAfter).toEqual(['second'])
  expect((await db.sharpenings.get(1))?.photosAfter).toBeUndefined()
})

it('prepares ten photos once, renews activation and uses unique share names', async () => {
  const photos = Array.from({ length: 10 }, (_, i) => 'source-' + i)
  await db.sharpenings.add({ id: 1, clientId: 1, knifeBrand: 'K', status: 'done', receivedAt: new Date(),
    photosBefore: photos.slice(0, 5), photosAfter: photos.slice(5) })
  const watermark = vi.spyOn(photo, 'applyWatermark').mockImplementation(async p => new Blob([p]))
  const share = vi.fn(async (_options: { files: File[] }) => {})
  const activation = { isActive: false }
  const nav = Object.create(navigator)
  Object.defineProperties(nav, {
    canShare: { value: () => true }, share: { value: share }, userActivation: { value: activation },
  })
  vi.stubGlobal('navigator', nav)
  await renderAt('/sharpenings/1')
  await waitFor(() => expect(button(ru.sharpening.sharePhoto)).toBeTruthy())
  await click(button(ru.sharpening.sharePhoto))
  await click(button(ru.sharpening.sendPhotos))
  const send = () => click(button(ru.components.photoShareBtn(10), document.body))
  await send()
  expect(share).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(ru.components.photoShareReady)
  activation.isActive = true
  await send()
  expect(watermark.mock.calls.map(([p]) => p)).toEqual(photos)
  await send()
  const names = share.mock.calls.flatMap(([opts]) => opts.files.map(f => f.name))
  expect(new Set(names).size).toBe(20)
  await click(button(ru.components.photoShareDeselectAll, document.body))
  await click(document.body.querySelector<HTMLImageElement>('body > div:not(:first-child) img[src="source-8"]')!)
  await click(button(ru.components.photoReportShare, document.body))
  expect(watermark).toHaveBeenLastCalledWith('source-8')
  expect(share.mock.calls[2][0].files).toHaveLength(1)
})

it('removes the intended before photos on two rapid clicks and preserves the other group', async () => {
  await db.sharpenings.add({ id: 1, clientId: 1, knifeBrand: 'K', status: 'done', receivedAt: new Date(),
    photosBefore: ['a','b','c'], photosAfter: ['after'] })
  await renderAt('/sharpenings/1')
  await waitFor(() => expect(host.querySelector('img[src="a"]')).toBeTruthy())
  const remove = (name: string) => host.querySelector<HTMLButtonElement>('img[src="' + name + '"] ~ button')!
  await act(async () => { remove('a').click(); remove('b').click() })
  await waitFor(() => expect(host.querySelector('img[src="b"]')).toBeNull())
  expect(await getSharpeningWithPhotos(db, 1)).toMatchObject({ photosBefore: ['c'], photosAfter: ['after'] })
})

it('discards late report drawing and releases the preview on close', async () => {
  await db.sharpenings.add({ id: 1, clientId: 1, knifeBrand: 'K', status: 'done', receivedAt: new Date(),
    photosAfter: ['first', 'second'] })
  const gate = pendingPhoto()
  const drawImage = vi.fn()
  vi.spyOn(photo, 'withImage').mockImplementation(async (source, draw) => {
    if (source === 'first') await gate.promise
    return draw({ naturalWidth: 200, naturalHeight: 100, src: source } as HTMLImageElement)
  })
  vi.spyOn(photo, 'context').mockReturnValue({
    drawImage, fillRect: vi.fn(), fillText: vi.fn(),
    createLinearGradient: () => ({ addColorStop: vi.fn() }),
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(photo, 'encodeCanvas').mockResolvedValue(new Blob(['report']))
  await renderAt('/sharpenings/1')
  await waitFor(() => expect(button(ru.sharpening.sharePhoto)).toBeTruthy())
  await click(button(ru.sharpening.sharePhoto))
  await click(button(ru.sharpening.photoReport))
  const preview = document.body.querySelector('canvas')!
  expect(button(ru.components.photoReportPreparing, document.body).disabled).toBe(true)
  await click([...document.body.querySelectorAll<HTMLImageElement>('img[src="second"]')].at(-1)!)
  await act(async () => gate.resolve('done'))
  await waitFor(() => expect(button(ru.components.photoReportShare, document.body).disabled).toBe(false))
  expect(drawImage).toHaveBeenCalledTimes(1)
  expect(drawImage.mock.calls[0][0].src).toBe('second')
  await click(button(ru.common.cancel, document.body))
  expect(preview.width + preview.height).toBe(0)
})

it('reopens the lightbox without retaining a previous index or scroll lock', async () => {
  await db.sharpenings.add({ id: 1, clientId: 1, knifeBrand: 'K', status: 'done', receivedAt: new Date(),
    photosBefore: ['a','b'] })
  await renderAt('/sharpenings/1')
  await waitFor(() => expect(host.querySelector('img[src="a"]')).toBeTruthy())
  const press = async (key: string) => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key })) })
  }
  const overflow = document.body.style.overflow
  for (let i = 0; i < 10; i++) {
    await click(host.querySelector<HTMLImageElement>('img[src="a"]')!)
    expect(host.querySelectorAll('img[src="a"]')).toHaveLength(2)
    await press('ArrowRight')
    expect(host.querySelectorAll('img[src="b"]')).toHaveLength(2)
    await press('Escape')
    expect(host.querySelectorAll('img[src="b"]')).toHaveLength(1)
    expect(document.body.style.overflow).toBe(overflow)
  }
})

it('does not continue watermarking or sending after closing the share sheet', async () => {
  await db.sharpenings.add({ id: 1, clientId: 1, knifeBrand: 'K', status: 'done', receivedAt: new Date(),
    photosAfter: ['a', 'b'] })
  const gate = pendingPhoto()
  const watermark = vi.spyOn(photo, 'applyWatermark').mockImplementation(async () => new Blob([await gate.promise]))
  const download = vi.spyOn(photo, 'downloadPhoto').mockImplementation(() => {})
  await renderAt('/sharpenings/1')
  await waitFor(() => expect(button(ru.sharpening.sharePhoto)).toBeTruthy())
  await click(button(ru.sharpening.sharePhoto))
  await click(button(ru.sharpening.sendPhotos))
  await click(button(ru.components.photoShareBtn(2), document.body))
  await click(button(ru.common.cancel, document.body))
  await act(async () => gate.resolve('done'))
  expect(watermark).toHaveBeenCalledTimes(1)
  expect(download).not.toHaveBeenCalled()
})

it('retains the saved avatar when the replacement cannot be decoded', async () => {
  await db.clients.add({ id: 1, name: 'Test', createdAt: new Date(), isSelf: false, avatar: 'original' })
  vi.spyOn(photo, 'resizeAvatar').mockRejectedValueOnce(Error('corrupt'))
  await renderAt('/clients/1/edit')
  await waitFor(() => expect(host.querySelector('img[src="original"]')).toBeTruthy())
  await click(host.querySelector<HTMLImageElement>('img[src="original"]')!)
  await click(button(ru.components.chooseFromGallery, document.body))
  const input = document.body.querySelector<HTMLInputElement>('input[type=file]')!
  Object.defineProperty(input, 'files', { value: [new File(['bad'], 'bad.jpg')] })
  await act(async () => input.dispatchEvent(new Event('change')))
  expect(document.body.textContent).toContain(ru.components.photoError)
  expect(host.querySelector('img[src="original"]')).toBeTruthy()
  expect((await db.clients.get(1))?.avatar).toBe('original')
})
