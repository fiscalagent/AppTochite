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

async function readStamp(root: FileSystemDirectoryHandle, name: string): Promise<CommitStamp | null> {
  const file = await findFile(root, name + '.commit')
  if (!file?.size) return null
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
  return null
}

async function* committedFiles(root: FileSystemDirectoryHandle) {
  const slots = await Promise.all([LEGACY_SLOT, ALTERNATE_SLOT].map(async name => ({
    name,
    stamp: await readStamp(root, name),
  })))
  slots.sort((a, b) => (b.stamp?.generation ?? 0) - (a.stamp?.generation ?? 0))
  for (const { name, stamp } of slots) {
    if (!stamp) continue
    const file = await findFile(root, name)
    if (file?.size === stamp.size && file.lastModified === stamp.lastModified) {
      yield { file, name, generation: stamp.generation }
    }
  }
  // До первого обновления старый файл не имеет указателя. Не выдаём за него
  // неподтверждённый слот после перехода на ротацию.
  if (root.name !== SEPARATED_PHOTOS_DIRECTORY && slots.every(({ stamp }) => stamp === null)) {
    const file = await findFile(root, LEGACY_SLOT)
    if (file?.size) yield { file, name: LEGACY_SLOT, generation: 0 }
  }
}

export async function getCommittedOPFSFile(root: FileSystemDirectoryHandle): Promise<File | null> {
  for await (const { file } of committedFiles(root)) return file
  return null
}

export async function* readCommittedOPFSFiles(root: FileSystemDirectoryHandle) {
  for await (const { file } of committedFiles(root)) yield file
}

export async function writeOPFSFile(root: FileSystemDirectoryHandle, name: string, contents: Blob) {
  const handle = await root.getFileHandle(name, { create: true })
  const writable = await handle.createWritable()
  try {
    await writable.write(contents)
    await writable.close()
  } catch (error) {
    try { await writable.abort() } catch { /* поток уже закрыт или прерван */ }
    throw error
  }
  const file = await handle.getFile()
  if (file.size !== contents.size) throw new Error('OPFS backup integrity check failed')
  return { size: file.size, lastModified: file.lastModified }
}

// Слот объявляется текущим только после закрытия и проверки размера.
// До публикации указателя текущий файл остаётся доступен, включая старые установки.
export async function commitOPFSBackup(root: FileSystemDirectoryHandle, contents: Blob) {
  let currentName: string | undefined
  let generation = 1
  for await (const current of committedFiles(root)) {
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
  const stamp = await writeOPFSFile(root, name, contents)
  await writeOPFSFile(root, name + '.commit', new Blob([JSON.stringify({ ...stamp, generation })]))
  return stamp
}
