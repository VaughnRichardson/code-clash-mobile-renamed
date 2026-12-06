import type { Catalog, DeckPayload, ServerMessage } from './types'

/**
 * The artifact build's transport. A hosted artifact has no server and may not
 * open a socket, so the authoritative side runs in the page: Pyodide loads the
 * real `engine/` and `server/match.py` and `server/browser.py` stands where
 * the socket was. The rules are not ported, so `tests/test_parity.py` still
 * covers what the player meets, and the AI still answers a `Request` only.
 */

// Shipped beside the page by vite.config.ts (version pinned in package.json):
// the artifact sandbox blocks fetch() to a CDN, and Pyodide fetches its wasm.
const PYODIDE = new URL(`${import.meta.env.BASE_URL}pyodide/`, document.baseURI).href
const HOME = '/home/pyodide/cardclash'

// Bundled as text at build time; written into Pyodide's filesystem at boot so
// `cards.py` finds `data/cards.json` where it always looks.
const SOURCES = import.meta.glob(
  ['../../engine/*.py', '../../server/{__init__,match,catalog,browser}.py',
   '../../data/cards.json'],
  { query: '?raw', import: 'default', eager: true },
) as Record<string, string>

interface PySession { handle(text: string): Promise<void> }
interface PyBrowser {
  Session(emit: (json: string) => void): PySession
  catalog_json(): string
}
interface Pyodide {
  FS: { mkdirTree(path: string): void; writeFile(path: string, data: string): void }
  runPython(code: string): unknown
  pyimport(name: string): PyBrowser
}

let booting: Promise<PyBrowser> | null = null

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`could not load ${src}`))
    document.head.append(script)
  })
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})

function crc32(data: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of data) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** An uncompressed zip of `[path, text]` rows, built in memory. The host will
 *  not serve Pyodide's stdlib archive, so it ships as text (see vite.config.ts)
 *  and becomes the zip Pyodide's loader insists on only here, as a blob. */
function storedZip(rows: [string, string][]): Blob {
  const enc = new TextEncoder()
  const body: BlobPart[] = [], index: BlobPart[] = []
  let offset = 0, indexSize = 0
  for (const [path, text] of rows) {
    const name = enc.encode(path), data = enc.encode(text), crc = crc32(data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true)
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true)
    local.setUint32(22, data.length, true); local.setUint16(26, name.length, true)
    const entry = new DataView(new ArrayBuffer(46))
    entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true)
    entry.setUint16(6, 20, true); entry.setUint32(16, crc, true)
    entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true)
    entry.setUint16(28, name.length, true); entry.setUint32(42, offset, true)
    body.push(local.buffer, name, data)
    index.push(entry.buffer, name)
    offset += 30 + name.length + data.length
    indexSize += 46 + name.length
  }
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, rows.length, true)
  end.setUint16(10, rows.length, true); end.setUint32(12, indexSize, true)
  end.setUint32(16, offset, true)
  return new Blob([...body, ...index, end.buffer], { type: 'application/zip' })
}

function boot(): Promise<PyBrowser> {
  booting ??= (async () => {
    const [rows] = await Promise.all([
      fetch(`${PYODIDE}stdlib.json`).then(r => {
        if (!r.ok) throw new Error(`stdlib failed: ${r.status}`)
        return r.json() as Promise<[string, string][]>
      }),
      loadScript(`${PYODIDE}pyodide.js`),
    ])
    const load = (window as unknown as {
      loadPyodide(opts: { indexURL: string, stdLibURL: string }): Promise<Pyodide>
    }).loadPyodide
    const stdLibURL = URL.createObjectURL(storedZip(rows))
    const py = await load({ indexURL: PYODIDE, stdLibURL })
    URL.revokeObjectURL(stdLibURL)
    for (const [key, text] of Object.entries(SOURCES)) {
      const path = `${HOME}/${key.replace(/^(\.\.\/)+/, '')}`
      py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
      py.FS.writeFile(path, text)
    }
    py.runPython(`import sys; sys.path.insert(0, ${JSON.stringify(HOME)})`)
    return py.pyimport('server.browser')
  })()
  return booting
}

export async function loadLocalCatalog(): Promise<Catalog> {
  return JSON.parse((await boot()).catalog_json()) as Catalog
}

/** Same surface as `Connection`; `main.ts` cannot tell them apart. */
export class LocalConnection {
  private session: Promise<PySession> | null = null
  private chain: Promise<void> = Promise.resolve()
  onMessage: (msg: ServerMessage) => void = () => {}
  onStatus: (status: 'connecting' | 'open' | 'closed') => void = () => {}

  connect(): void {
    this.onStatus('connecting')
    // Delivered on a microtask so a handler never runs inside Python's stack.
    this.session = boot().then(mod => mod.Session(json =>
      queueMicrotask(() => this.onMessage(JSON.parse(json) as ServerMessage))))
    this.session.then(() => this.onStatus('open'), () => this.onStatus('closed'))
  }

  send(payload: unknown): void {
    const text = JSON.stringify(payload)
    // One message at a time, in order, as a socket would deliver them.
    this.chain = this.chain
      .then(async () => (await this.session!).handle(text))
      .catch(error => this.onMessage({ type: 'error', message: String(error) }))
  }

  createRoom(name: string, deck: DeckPayload, vsNpc: boolean,
             difficulty: string): void {
    this.send({ type: 'create', name, deck, vs_npc: vsNpc, difficulty })
  }

  joinRoom(name: string, deck: DeckPayload, code: string): void {
    this.send({ type: 'join', name, deck, code })
  }

  answer(value: unknown): void {
    this.send({ type: 'answer', value })
  }
}
