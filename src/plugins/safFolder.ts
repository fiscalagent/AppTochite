import { registerPlugin } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { uuid } from '../utils/uuid'

// Нативный SAF-плагин (только APK, реализация в android/.../SafFolderPlugin.java).
// Пишет папочный бэкап в выбранную пользователем через системный пикер папку —
// единственный способ на Android 11+ иметь видимую и переживающую удаление копию.
// В PWA-сборке модуль не грузится (зовётся только из веток IS_CAPACITOR).
export interface SafFolderPlugin {
  /** Открывает системный пикер папки; возвращает persistable tree Uri и имя. Reject 'CANCELLED' при отмене. */
  pickFolder(): Promise<{ uri: string; name: string }>
  /** Открывает диалог сохранения stones.csv и записывает выбранный документ. */
  saveStonesCsv(opts: { cacheName: string }): Promise<{ saved: boolean }>
  /** Публикует файл из кэша приложения с сохранением предыдущей копии. */
  publishBackup(opts: { treeUri: string; cacheName: string }): Promise<void>
  /** Копирует файл из папки в кэш приложения. Вызывающий код удаляет файл после чтения. */
  stageBackupForRead(opts: { treeUri: string; name: string; cacheName: string }): Promise<{ uri: string }>
  /** Метаданные файла; reject 'NOT_FOUND' если файла нет. */
  stat(opts: { treeUri: string; name: string }): Promise<{ size: number; mtime: number }>
  /** Держится ли ещё persistable-доступ к папке на запись. */
  checkAccess(opts: { treeUri: string }): Promise<{ granted: boolean }>
  /**
   * Папка, выбранная в пикере, но не подтверждённая JS (процесс убили, пока пикер
   * был открыт — Samsung/MIUI/EMUI). Пустой объект, если ничего не висит.
   */
  getPendingFolder(): Promise<{ uri?: string; name?: string }>
  /** Сбросить маркер незавершённого выбора (после успешного подключения или отключения). */
  clearPendingFolder(): Promise<void>
}

export const SafFolder = registerPlugin<SafFolderPlugin>('SafFolder')

export async function saveStonesCsv(csv: string): Promise<boolean> {
  const cache = { path: `saf-stones-${uuid()}.csv`, directory: Directory.Cache }
  try {
    await Filesystem.writeFile({ ...cache, data: csv, encoding: Encoding.UTF8 })
    const result = await SafFolder.saveStonesCsv({ cacheName: cache.path })
    return result.saved
  } catch (error) {
    await Filesystem.deleteFile(cache).catch(() => {})
    throw error
  }
}
