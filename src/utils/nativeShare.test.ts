import { afterEach, expect, it, vi } from 'vitest'
import { Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { shareFilesNative } from './nativeShare'

vi.mock('@capacitor/filesystem', () => ({
  Directory: { Cache: 'CACHE' },
  Filesystem: { writeFile: vi.fn(async ({ path }) => ({ uri: 'file:///cache/' + path })) },
}))
vi.mock('@capacitor/share', () => ({ Share: { share: vi.fn() } }))

afterEach(() => vi.clearAllMocks())

it('uses ordered, distinct native cache URIs even for the same names on repeated shares', async () => {
  const file = (text: string, n: number) => new File([text], 'photo-' + n + '.jpg', { type: 'image/jpeg' })
  await shareFilesNative([file('a', 1), file('b', 2)])
  await shareFilesNative([file('c', 1)])
  const writes = vi.mocked(Filesystem.writeFile).mock.calls.map(([options]) => options)
  expect(writes.map(w => w.data)).toEqual(['YQ==', 'Yg==', 'Yw=='])
  expect(writes[0].path).not.toEqual(writes[2].path)
  expect(writes.every(w => w.directory === 'CACHE' && w.recursive)).toBe(true)
  const uris = writes.map(w => 'file:///cache/' + w.path)
  expect(Share.share).toHaveBeenNthCalledWith(1, { files: uris.slice(0, 2) })
  expect(Share.share).toHaveBeenNthCalledWith(2, { files: uris.slice(2) })
})

it('does not open a native sheet after cancellation or a failed write', async () => {
  const file = new File(['x'], 'photo.jpg')
  const controller = new AbortController()
  vi.mocked(Filesystem.writeFile).mockImplementationOnce(async () => {
    controller.abort()
    return { uri: 'file:///cache/test' }
  })
  await expect(shareFilesNative([file], {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  vi.mocked(Filesystem.writeFile).mockRejectedValueOnce(Error('quota'))
  await expect(shareFilesNative([file])).rejects.toThrow('quota')
  expect(Share.share).not.toHaveBeenCalled()
})
