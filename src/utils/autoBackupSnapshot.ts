export const AUTO_BACKUP_STORES = ['clients', 'sharpenings', 'stones', 'steels', 'knives', 'meta'] as const

// Контрольная сумма сравнивает содержимое снимков для пропуска лишней записи.
// Две 32-битные суммы считаются по сериализованным строкам, включая фото и meta.
export function createAutoBackupSnapshot(encode: boolean, checksum: boolean) {
  const parts: Blob[] = []
  let chunk = encode ? `{"version":2,"exportedAt":"${new Date().toISOString()}","data":{` : ''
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

  return {
    start(name: typeof AUTO_BACKUP_STORES[number]) {
      append(`${name === 'clients' ? '' : ','}"${name}":[`)
      first = true
    },
    row(value: unknown) {
      if (!first) append(',')
      append(JSON.stringify(value))
      first = false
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
export function readAutoBackupFromIDB(idb: IDBDatabase): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    const tx = idb.transaction([...AUTO_BACKUP_STORES], 'readonly')
    const snapshot = createAutoBackupSnapshot(true, false)
    let activeClient = false
    tx.onabort = () => reject(tx.error ?? new Error('OPFS snapshot aborted'))
    tx.oncomplete = () => resolve(activeClient ? snapshot.finish().file : null)

    function scan(index: number) {
      const store = AUTO_BACKUP_STORES[index]
      if (!store) return
      snapshot.start(store)
      const req = tx.objectStore(store).openCursor()
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) {
          snapshot.end()
          if (store !== 'clients' || activeClient) scan(index + 1)
          return
        }
        try {
          const row = cursor.value
          if (store === 'clients' && !row.deletedAt) activeClient = true
          snapshot.row(row)
          cursor.continue()
        } catch (error) {
          reject(error)
          tx.abort()
        }
      }
    }

    scan(0)
  })
}
