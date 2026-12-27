const LEGACY_SLOT = 'apptochite-auto.json'
const ALTERNATE_SLOT = 'apptochite-auto-alt.json'
const LOCK_NAME = 'apptochite-opfs-backup'
const SEPARATED_PHOTOS_DIRECTORY = 'apptochite-auto-separated-photos'

export async function getOPFSBackupDirectory(root: FileSystemDirectoryHandle, separatedPhotos: boolean) {
  return separatedPhotos ? root.getDirectoryHandle(SEPARATED_PHOTOS_DIRECTORY, { create: true }) : root
}

export async function openOPFSBackupDirectory(root: FileSystemDirectoryHandle, separatedPhotos: boolean) {
  // Старый Service Worker может записать в корень копию без вынесенных фото.
  return separatedPhotos ? root.getDirectoryHandle(SEPARATED_PHOTOS_DIRECTORY) : root
}

interface FileStamp {
  size: number
  lastModified: number
}

interface CommitStamp extends FileStamp {
  generation: number
}

let pendingWrite = Promise.resolve()

export function withOPFSBackupLock<T>(task: () => Promise<T>): Promise<T> {
  if (navigator.locks) return navigator.locks.request(LOCK_NAME, task)
  // На старом WebView сериализуем вызовы внутри одного экземпляра приложения.
  const next = pendingWrite.then(task)
  pendingWrite = next.then(() => {}, () => {})
  return next
}

async function findFile(root: FileSystemDirectoryHandle, name: string): Promise<File | null> {
  try {
    return await (await root.getFileHandle(name)).getFile()
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return null
    throw error
  }
}

async function readStamp(root: FileSystemDirectoryHandle, name: string, onInvalid?: () => void): Promise<CommitStamp | null> {
  const file = await findFile(root, name + '.commit')
  if (!file) return null
  const json = await file.text()
  try {
    const stamp = JSON.parse(json) as Partial<CommitStamp> | null
    if (typeof stamp?.size === 'number' && stamp.size > 0
      && typeof stamp.lastModified === 'number'
      && typeof stamp.generation === 'number' && Number.isSafeInteger(stamp.generation)
      && stamp.generation >= 1) return stamp as CommitStamp
  } catch {
    // Прерванная запись указателя одного слота не затрагивает соседний.
  }
  onInvalid?.()
  return null
}

export type OPFSSlotFailure = 'unreadable' | 'invalid'

async function* committedFiles(
  root: FileSystemDirectoryHandle,
  allowLegacy = true,
  onSkipped?: (reason: OPFSSlotFailure) => void,
) {
  const slots = await Promise.all([LEGACY_SLOT, ALTERNATE_SLOT].map(async name => ({
    name,
    stamp: await readStamp(root, name, () => onSkipped?.('invalid')).catch(error => {
      if (!onSkipped) throw error
      onSkipped('unreadable')
      return null
    }),
  })))
  slots.sort((a, b) => (b.stamp?.generation ?? 0) - (a.stamp?.generation ?? 0))
  for (const { name, stamp } of slots) {
    if (!stamp) continue
    const file = await findFile(root, name).catch(error => {
      if (!onSkipped) throw error
      return null
    })
    if (file?.size === stamp.size && file.lastModified === stamp.lastModified) {
      yield { file, name, generation: stamp.generation }
    } else {
      onSkipped?.(file ? 'invalid' : 'unreadable')
    }
  }
  // До первого обновления старый файл не имеет указателя. Не выдаём за него
  // неподтверждённый слот после перехода на ротацию.
  if (allowLegacy && root.name !== SEPARATED_PHOTOS_DIRECTORY && slots.every(({ stamp }) => stamp === null)) {
    const file = await findFile(root, LEGACY_SLOT)
    if (file?.size) yield { file, name: LEGACY_SLOT, generation: 0 }
  }
}

export async function getCommittedOPFSFile(root: FileSystemDirectoryHandle): Promise<File | null> {
  for await (const { file } of committedFiles(root)) return file
  return null
}

export async function* readCommittedOPFSFiles(
  root: FileSystemDirectoryHandle,
  allowLegacy = true,
  onSkipped?: (reason: OPFSSlotFailure) => void,
) {
  for await (const { file } of committedFiles(root, allowLegacy, onSkipped)) yield file
}

export class OPFSVerificationError extends Error {}

async function verifyOPFSContents(file: File, contents: Blob) {
  const chunkSize = 1024 * 1024
  for (let offset = 0; offset < file.size; offset += chunkSize) {
    const end = offset + chunkSize
    const [actual, expected] = await Promise.all([
      file.slice(offset, end).arrayBuffer(),
      contents.slice(offset, end).arrayBuffer(),
    ])
    const bytes = new Uint8Array(expected)
    if (actual.byteLength !== bytes.length || new Uint8Array(actual).some((byte, i) => byte !== bytes[i])) {
      throw new OPFSVerificationError('OPFS backup integrity check failed')
    }
  }
}

export async function writeOPFSFile(root: FileSystemDirectoryHandle, name: string, contents: Blob, verifyContents = false) {
  const handle = await root.getFileHandle(name, { create: true })
  const writable = await handle.createWritable()
  try {
    await writable.write(contents)
    await writable.close()
  } catch (error) {
    try { await writable.abort() } catch { /* поток уже закрыт или прерван */ }
    throw error
  }
  try {
    const file = await handle.getFile()
    if (file.size !== contents.size) throw new OPFSVerificationError('OPFS backup integrity check failed')
    if (verifyContents) await verifyOPFSContents(file, contents)
    return { size: file.size, lastModified: file.lastModified }
  } catch (error) {
    if (verifyContents && !(error instanceof OPFSVerificationError)) {
      throw new OPFSVerificationError('Could not read the OPFS backup', { cause: error })
    }
    throw error
  }
}

// Слот объявляется текущим только после закрытия и проверки.
// До публикации указателя текущий файл остаётся доступен, включая старые установки.
export async function commitOPFSBackup(
  root: FileSystemDirectoryHandle, contents: Blob, { allowLegacy = true, verifyContents = false } = {},
) {
  let currentName: string | undefined
  let generation = 1
  for await (const current of committedFiles(root, allowLegacy)) {
    currentName = current.name
    generation = current.generation + 1
    if (current.generation === 0) {
      const { size, lastModified } = current.file
      await writeOPFSFile(root, currentName + '.commit', new Blob([
        JSON.stringify({ size, lastModified, generation }),
      ]))
      generation++
    }
    break
  }
  const name = currentName === ALTERNATE_SLOT ? LEGACY_SLOT : ALTERNATE_SLOT
  try {
    await root.removeEntry(name + '.commit')
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
  }
  const stamp = await writeOPFSFile(root, name, contents, verifyContents)
  try {
    await writeOPFSFile(root, name + '.commit', new Blob([JSON.stringify({ ...stamp, generation })]), verifyContents)
  } catch (error) {
    try { await root.removeEntry(name + '.commit') } catch { /* Предыдущий слот сохранён. */ }
    throw error
  }
  return stamp
}
