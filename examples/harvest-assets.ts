#!/usr/bin/env bun
// Runtime asset harvest: loads the public upstream client in headless Chrome,
// records every same-origin request it actually makes (including paths the
// bundle builds dynamically at runtime), and writes them to a file for
// `bun run dev download --extra-urls <file>`.
//
// Usage: bun examples/harvest-assets.ts [out-file] [--seconds N]
// Public GETs only; no credentials are sent.

import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const outFile = process.argv[2] ?? '.tetrio-selfhost/extra-urls.txt'
let seconds = 60
for (let i = 3; i < process.argv.length; i++) {
  if (process.argv[i] === '--seconds') seconds = Number(process.argv[++i])
}
if (!Number.isFinite(seconds) || seconds < 10 || seconds > 600)
  throw new Error('--seconds must be between 10 and 600')

const debugPort = 19222
const profile = await mkdtemp(join(tmpdir(), 'tetrio-harvest-'))
const chrome = Bun.spawn(
  [
    'google-chrome',
    '--headless=new',
    '--no-sandbox',
    '--no-first-run',
    '--disable-gpu',
    '--disable-extensions',
    // Upstream bot protection returns 403 to the HeadlessChrome UA.
    '--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    '--window-size=1280,800',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ],
  { stdout: 'ignore', stderr: 'ignore' },
)
const seen = new Set<string>()
let ws: WebSocket | undefined
try {
  let debuggerUrl = ''
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(300)
    try {
      const list = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as {
        type?: string
        webSocketDebuggerUrl?: string
      }[]
      // list[0] can be an extension background page; use a real page target.
      debuggerUrl = list.find((entry) => entry.type === 'page')?.webSocketDebuggerUrl ?? ''
      if (debuggerUrl) break
    } catch {
      /* chrome still starting */
    }
  }
  if (!debuggerUrl) throw new Error('Chrome DevTools endpoint did not appear')
  ws = new WebSocket(debuggerUrl)
  await new Promise<void>((resolve, reject) => {
    ws!.onopen = () => resolve()
    ws!.onerror = (event) => reject(new Error(`DevTools socket error: ${event}`))
  })
  let nextId = 1
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: Error) => void }
  >()
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve } = pending.get(message.id)!
      pending.delete(message.id)
      resolve(message.result)
    } else if (message.method === 'Network.requestWillBeSent') {
      const url = message.params?.request?.url
      if (typeof url === 'string') seen.add(url)
    }
  }
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws!.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`CDP timeout: ${method}`))
      }, 15000)
    })
  await send('Network.enable')
  await send('Page.enable')
  await send('Page.navigate', { url: 'https://tetr.io' })
  // Let the menu boot, then try to enter a solo mode so game textures load.
  await Bun.sleep(15000)
  await send('Runtime.evaluate', {
    expression: `(() => {
      const els = [...document.querySelectorAll('*')];
      const target = els.find(e => e.children.length === 0 && /CLEAR 40 LINES!?/.test(e.textContent ?? ''));
      if (target) { target.click(); return 'clicked-40l'; }
      return 'no-target';
    })()`,
    returnByValue: true,
  }).then(
    (result) => console.log('enter-mode:', JSON.stringify(result)),
    (error) => console.warn('enter-mode failed:', error),
  )
  await Bun.sleep((seconds - 15) * 1000)
  const upstream = new URL('https://tetr.io')
  const assets = [...seen]
    .filter((raw) => {
      try {
        const url = new URL(raw)
        if (url.origin !== upstream.origin) return false
        if (!['http:', 'https:'].includes(url.protocol)) return false
        if (/^\/(api|socket\.io)(\/|$)/i.test(url.pathname)) return false
        return (
          /\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)$/i.test(
            url.pathname,
          ) ||
          url.pathname.startsWith('/res/') ||
          url.pathname.startsWith('/sfx/') ||
          url.pathname.startsWith('/js/')
        )
      } catch {
        return false
      }
    })
    .map((raw) => {
      const url = new URL(raw)
      return url.pathname + url.search
    })
  const unique = [...new Set(assets)].sort()
  await writeFile(outFile, unique.join('\n') + '\n')
  console.log(`Recorded ${seen.size} requests, kept ${unique.length} same-origin asset paths.`)
  console.log(`Wrote ${outFile}`)
} finally {
  ws?.close()
  chrome.kill()
}
