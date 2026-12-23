import { assembleSharpeningPhotos, assertSharpeningPhotoArrays, SHARPENING_PHOTOS_STORE, type StoredSharpening } from '../db/sharpeningPhotos'

export const AUTO_BACKUP_STORES = ['clients', 'sharpenings', 'stones', 'steels', 'knives', 'meta'] as const

// Контрольная сумма сравнивает содержимое снимков для пропуска лишней записи.
// Две 32-битные суммы считаются по сериализованным строкам, включая фото и meta.
export function createAutoBackupSnapshot(encode: boolean, checksum: boolean, schemaVersion?: number) {
  const parts: Blob[] = []
  const schema = schemaVersion === undefined ? '' : `,"schemaVersion":${schemaVersion}`
  let chunk = encode ? `{"version":2,"exportedAt":"${new Date().toISOString()}"${schema},"data":{` : ''
  let first = true
  let lo = 0x811c9dc5
  let hi = 0x9e3779b9

  function append(text: string) {
    if (checksum) {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i)
        lo = Math.imul(lo ^ code, 0x01000193)
        hi = Math.imul(hi ^ code, 0x5bd1e995)
      }
    }
    if (encode) {
      chunk += text
      if (chunk.length >= 512 * 1024) {
        parts.push(new Blob([chunk]))
        chunk = ''
      }
    }
  }

  function row(value: unknown) {
    if (!first) append(',')
    append(JSON.stringify(value))
    first = false
  }

  return {
    start(name: typeof AUTO_BACKUP_STORES[number]) {
      append(`${name === 'clients' ? '' : ','}"${name}":[`)
      first = true
    },
    row,
    sharpening(value: StoredSharpening) {
      assertSharpeningPhotoArrays(value)
      row(value)
    },
    end() {
      append(']')
      return first
    },
    finish() {
      return {
        signature: `content-v1:${lo >>> 0}:${hi >>> 0}`,
        file: encode ? new Blob([...parts, chunk + '}}'], { type: 'application/json' }) : null,
      }
    },
  }
}

// Service Worker открывает уже существующую базу без миграций.
export function readAutoBackupFromIDB(idb: IDBDatabase, schemaVersion?: number): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    const preMigration = schemaVersion !== undefined
    const stores = preMigration
      ? AUTO_BACKUP_STORES.filter(name => idb.objectStoreNames.contains(name))
      : [...AUTO_BACKUP_STORES]
    const hasSeparatedPhotos = idb.objectStoreNames.contains(SHARPENING_PHOTOS_STORE)
    const tx = idb.transaction(hasSeparatedPhotos ? [...stores, SHARPENING_PHOTOS_STORE] : stores, 'readonly')
    const photoStore = hasSeparatedPhotos ? tx.objectStore(SHARPENING_PHOTOS_STORE) : undefined
    const snapshot = createAutoBackupSnapshot(true, false, schemaVersion)
    let activeClient = preMigration
    tx.onabort = () => reject(tx.error ?? new Error('OPFS snapshot aborted'))
    tx.oncomplete = () => resolve(activeClient ? snapshot.finish().file : null)

    function appendRow(cursor: IDBCursorWithValue, row: unknown, store: typeof AUTO_BACKUP_STORES[number]) {
      try {
        if (store === 'sharpenings') snapshot.sharpening(row as StoredSharpening)
        else snapshot.row(row)
        cursor.continue()
      } catch (error) {
        reject(error)
        tx.abort()
      }
    }

    function appendSharpening(cursor: IDBCursorWithValue, row: StoredSharpening) {
      if (!photoStore) {
        appendRow(cursor, row, 'sharpenings')
        return
      }
      // Compound primary key starts with the local sharpening ID, then the group string.
      const id = cursor.primaryKey
      const photos = photoStore.getAll(IDBKeyRange.bound([id], [id, []], false, true))
      photos.onsuccess = () => {
        let assembled
        try {
          assembled = assembleSharpeningPhotos(row, photos.result)
        } catch (error) {
          reject(error)
          tx.abort()
          return
        }
        appendRow(cursor, assembled, 'sharpenings')
      }
    }

    function scan(index: number) {
      const store = AUTO_BACKUP_STORES[index]
      if (!store) return
      const skipEmptyMeta = preMigration && store === 'meta'
      if (!skipEmptyMeta) snapshot.start(store)
      if (!stores.includes(store)) {
        if (!skipEmptyMeta) snapshot.end()
        scan(index + 1)
        return
      }
      let hasRows = false
      const req = tx.objectStore(store).openCursor()
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) {
          if (!skipEmptyMeta || hasRows) snapshot.end()
          if (store !== 'clients' || activeClient) scan(index + 1)
          return
        }
        const row = cursor.value
        if (skipEmptyMeta && !hasRows) snapshot.start(store)
        hasRows = true
        if (store === 'clients' && !row.deletedAt) activeClient = true
        if (store === 'sharpenings') appendSharpening(cursor, row)
        else appendRow(cursor, row, store)
      }
    }

    scan(0)
  })
}
