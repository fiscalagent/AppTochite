import * as photo from './utils/photoProcessing'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from './components/Toast/ToastContext'
import BottomNav from './components/BottomNav/BottomNav'
import { db } from './db/instance'
import { getSharpeningWithPhotos } from './db/sharpeningPhotos'
import { exportBackup } from './utils/backup'
import { LocaleProvider } from './i18n'
import { ru } from './i18n/dict/ru'
import BackupScreen from './screens/Backup/BackupScreen'
import ClientCard from './screens/Clients/ClientCard'
import ClientForm from './screens/Clients/ClientForm'
import ClientList from './screens/Clients/ClientList'
import HistoryFeed from './screens/History/HistoryFeed'
import SharpeningDetail from './screens/Sharpening/SharpeningDetail'
import SharpeningForm from './screens/Sharpening/SharpeningForm'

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

async function importText(text: string, size?: number) {
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!
  const file = new File([text], 'backup.json', { type: 'application/json' })
  if (size != null) Object.defineProperty(file, 'size', { value: size })
  Object.defineProperty(file, 'text', { value: async () => text })
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })))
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

describe('backup screen', () => {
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

  it('allows the same backup to be merged again after closing the results', async () => {
    await renderAt('/backup')
    for (let attempt = 0; attempt < 2; attempt++) {
      await importText(JSON.stringify(legacyBackup))
      const merge = button(ru.backup.merge)
      expect(merge.disabled).toBe(false)
      await click(merge)
      await waitFor(() => expect(host.textContent).toContain(ru.backup.mergeDone))
      await click(button(ru.backup.close))
    }

    expect(await db.clients.count()).toBe(1)
    expect(await db.sharpenings.toArray()).toMatchObject([{ id: 17, clientId: 42 }])
    expect(await db.sharpenings.count()).toBe(1)
  })

  it.each(['file', 'browser'] as const)('requires consent to omit an unlinked sharpening from a %s backup', async source => {
    await db.clients.add({ id: 99, name: 'Original', isSelf: false, createdAt: new Date() })
    const unlinked = { id: 18, clientId: 99, knifeBrand: 'Unlinked knife', receivedAt: date, status: 'accepted' }
    const backup = { ...legacyBackup, data: { ...legacyBackup.data, sharpenings: [...legacyBackup.data.sharpenings, unlinked] } }
    const json = JSON.stringify(backup)
    if (source === 'browser') {
      const lastModified = Date.parse(date)
      const size = new TextEncoder().encode(json).length
      const stamp = JSON.stringify({ size, lastModified, generation: 1 })
      vi.stubGlobal('navigator', {
        ...navigator,
        storage: { getDirectory: async () => ({
          getDirectoryHandle: async (directory: string) => {
            if (directory !== 'apptochite-auto-separated-photos') throw new DOMException('Missing', 'NotFoundError')
            return {
              name: directory,
              getFileHandle: async (name: string) => {
                if (name === 'apptochite-auto-alt.json.commit') {
                  return { getFile: async () => ({ size: stamp.length, text: async () => stamp }) }
                }
                if (name === 'apptochite-auto-alt.json') {
                  return { getFile: async () => ({ size, lastModified, text: async () => json }) }
                }
                throw new DOMException('Missing', 'NotFoundError')
              },
            }
          },
        }) },
      })
    }
    const router = await renderAt('/backup')
    if (source === 'file') {
      await importText(json)
    } else {
      await waitFor(() => expect(host.textContent).toContain(ru.backup.copyBrowser))
      await click(button(ru.backup.copyRestoreBtn))
    }
    expect(host.textContent).toContain(ru.backup.unlinkedSummary(1))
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
