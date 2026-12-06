import { readFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

// The Pyodide runtime the artifact build ships beside the page. A hosted
// artifact may load scripts from the CDN but may not fetch() from it, and
// Pyodide fetches its wasm and stdlib, so it has to be the artifact's own file.
const PYODIDE_FILES = ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm',
  'pyodide-lock.json']

/** python_stdlib.zip as [path, source] rows. The artifact host will not serve
 *  an archive, and every entry is plain text, so it ships as JSON and
 *  src/local.ts rebuilds the zip Pyodide's loader wants in memory. */
function stdlibRows(zip: Buffer): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const strict = new TextDecoder('utf-8', { fatal: true })
  const rows: string[] = []
  let at = zip.readUInt32LE(end + 16)
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10), size = zip.readUInt32LE(at + 20)
    const nameLen = zip.readUInt16LE(at + 28)
    const local = zip.readUInt32LE(at + 42)
    const name = zip.toString('utf8', at + 46, at + 46 + nameLen)
    at += 46 + nameLen + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
    if (name.endsWith('/')) continue
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const raw = zip.subarray(start, start + size)
    rows.push(JSON.stringify([name, strict.decode(method === 8 ? inflateRawSync(raw) : raw)]))
  }
  return `[\n${rows.join(',\n')}\n]\n`
}

function pyodideRuntime(): Plugin {
  return {
    name: 'pyodide-runtime',
    apply: (_, env) => env.command === 'build' && env.mode === 'artifact',
    generateBundle() {
      const dir = dirname(createRequire(import.meta.url).resolve('pyodide/package.json'))
      for (const file of PYODIDE_FILES) {
        this.emitFile({ type: 'asset', fileName: `pyodide/${file}`,
          source: readFileSync(join(dir, file)) })
      }
      this.emitFile({ type: 'asset', fileName: 'pyodide/stdlib.json',
        source: stdlibRows(readFileSync(join(dir, 'python_stdlib.zip'))) })
    },
  }
}

// The server serves `dist/` itself, so a production build is single-origin and
// one ngrok tunnel covers everything. `npm run dev` proxies to the API instead.
// `npm run build:artifact` builds the serverless copy (see src/local.ts).
export default defineConfig({
  plugins: [pyodideRuntime()],
  server: {
    host: true,
    proxy: {
      '/api': 'http://localhost:8000',
      '/ws': { target: 'ws://localhost:8000', ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
})
