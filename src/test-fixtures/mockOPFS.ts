import { vi } from 'vitest'

class MockWritable {
  private chunks: string[] = []
  async write(data: string | Blob) {
    this.chunks.push(typeof data === 'string' ? data : await data.text())
  }
  async close() {}
  async abort() {}
  get content() { return this.chunks.join('') }
}

export class MockFileHandle {
  writables: MockWritable[] = []
  private _content = ''
  private _lastModified = 0
  async createWritable() {
    const w = new MockWritable()
    this.writables.push(w)
    // Closing a writable publishes the new file.
    const origClose = w.close.bind(w)
    w.close = async () => {
      await origClose()
      this._content = w.content
      this._lastModified = Date.now()
    }
    return w
  }
  async getFile() {
    return new File([this._content], 'backup.json', { lastModified: this._lastModified })
  }
  get lastContent() { return this._content }
}

class MockOPFSRoot {
  files = new Map<string, MockFileHandle>()
  directories = new Map<string, MockOPFSRoot>()
  readonly name: string

  constructor(name = '') { this.name = name }

  async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
    if (!this.directories.has(name)) {
      if (opts?.create) this.directories.set(name, new MockOPFSRoot(name))
      else throw new DOMException('NotFoundError', 'NotFoundError')
    }
    return this.directories.get(name)!
  }

  async getFileHandle(name: string, opts?: { create?: boolean }) {
    if (!this.files.has(name)) {
      if (opts?.create) this.files.set(name, new MockFileHandle())
      else throw new DOMException('NotFoundError', 'NotFoundError')
    }
    return this.files.get(name)!
  }

  async removeEntry(name: string) {
    if (!this.files.delete(name)) throw new DOMException('NotFoundError', 'NotFoundError')
  }
}

export function mockOPFS() {
  const root = new MockOPFSRoot()
  vi.stubGlobal('navigator', {
    ...navigator,
    storage: { getDirectory: async () => root },
  })
  return root
}
