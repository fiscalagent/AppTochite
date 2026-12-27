import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { AutoBackupProvider, useAutoBackup } from './AutoBackupContext'

const mocks = vi.hoisted(() => ({
  opfs: vi.fn<() => Promise<void>>(),
  folder: vi.fn<() => Promise<void>>(),
  cloud: vi.fn<() => Promise<void>>(),
  migrate: vi.fn<() => Promise<void>>(),
}))
vi.mock('../db/instance', () => ({ db: { tables: [] } }))
vi.mock('../db/migrateSharpeningPhotos', () => ({ resumeSharpeningPhotoMigration: mocks.migrate }))
vi.mock('../utils/backup', () => ({ performOPFSBackup: mocks.opfs, performFolderBackup: mocks.folder }))
vi.mock('../utils/cloudBackup', () => ({ performCloudBackup: mocks.cloud }))

function Trigger() {
  const { requestBackup } = useAutoBackup()
  return <button onClick={requestBackup}>Save</button>
}

let root: Root
let node: HTMLDivElement
beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestIdleCallback', undefined)
  for (const fn of Object.values(mocks)) fn.mockReset().mockResolvedValue(undefined)
  node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(<StrictMode><AutoBackupProvider><Trigger /></AutoBackupProvider></StrictMode>))
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

it('defers startup but flushes on early pagehide once even in StrictMode', async () => {
  expect(mocks.opfs).not.toHaveBeenCalled()
  await act(async () => { window.dispatchEvent(new Event('pagehide')) })
  expect(mocks.opfs).toHaveBeenCalledTimes(1)
  await advance(500)
  expect(mocks.opfs).toHaveBeenCalledTimes(1)
})

it('coalesces edits during OPFS and does not overlap writes to a slow destination', async () => {
  let release!: () => void
  let uploaded!: () => void
  mocks.opfs.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve }))
  mocks.cloud.mockReturnValueOnce(new Promise<void>(resolve => { uploaded = resolve }))
  await advance(300)
  node.querySelector('button')!.click()
  node.querySelector('button')!.click()
  await advance(50)
  expect(mocks.opfs).toHaveBeenCalledTimes(1)
  await act(async () => release())
  expect(mocks.opfs).toHaveBeenCalledTimes(2)
  expect(mocks.cloud).toHaveBeenCalledTimes(1)
  expect(mocks.folder).toHaveBeenCalledTimes(2)
  await act(async () => uploaded())
  expect(mocks.cloud).toHaveBeenCalledTimes(2)
})

it('keeps the other destinations available if OPFS fails', async () => {
  mocks.opfs.mockRejectedValueOnce(new Error('no storage'))
  await advance(300)
  expect(mocks.migrate).not.toHaveBeenCalled()
  expect(mocks.folder).toHaveBeenCalledOnce()
  expect(mocks.cloud).toHaveBeenCalledOnce()

  await act(async () => node.querySelector('button')!.click())
  await advance(50)
  expect(mocks.opfs).toHaveBeenCalledTimes(2)
  expect(mocks.migrate).toHaveBeenCalledOnce()
})
