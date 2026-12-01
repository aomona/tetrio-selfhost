import { describe, expect, test } from 'bun:test'
import { downloadClient, patchClientJavaScript, patchQuickPlayResultFallback } from './client'

const options = { localOrigin: 'https://localhost:3000' }

describe('patchClientJavaScript', () => {
  test('rewrites backend literals with UTF-16 offsets without touching comments or assets', () => {
    const source = [
      '// 日本語 😀 https://api.tetr.io/comment',
      'const label = "日本語 😀";',
      'const api = "https://api.tetr.io/users?q=1";',
      'const socket = "wss://tetr.io/socket.io/?v=1";',
      'const asset = "https://tetr.io/res/image.png";',
      'const other = "https://example.com/api/test";',
      '/* https://ch.tetr.io/comment */',
    ].join('\n')
    const result = patchClientJavaScript(source, options)
    expect(result.replacements).toBe(2)
    expect(result.code).toBe(
      [
        '// 日本語 😀 https://api.tetr.io/comment',
        'const label = "日本語 😀";',
        'const api = "https://localhost:3000/users?q=1";',
        'const socket = "wss://localhost:3000/socket.io/?v=1";',
        'const asset = "https://tetr.io/res/image.png";',
        'const other = "https://example.com/api/test";',
        '/* https://ch.tetr.io/comment */',
      ].join('\n'),
    )
  })

  test('handles custom backend hosts and rejects invalid origins and JavaScript', () => {
    const result = patchClientJavaScript('const x = "wss://custom.example/path"', {
      localOrigin: 'http://127.0.0.1:8080',
      backendHosts: ['CUSTOM.EXAMPLE'],
    })
    expect(result.code).toBe('const x = "ws://127.0.0.1:8080/path"')
    expect(result.replacements).toBe(1)
    expect(() =>
      patchClientJavaScript('const x = 1', { localOrigin: 'http://localhost/path' }),
    ).toThrow('localOrigin')
    expect(() => patchClientJavaScript('const =', options)).toThrow(
      'Cannot parse client JavaScript',
    )
  })
})

describe('downloadClient', () => {
  test('rejects an endless stream of empty chunks and cancels its reader without leaking the query', async () => {
    let canceled = false
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><link rel="icon" href="/res/empty.png?token=secret123">',
        )
      if (url === 'https://tetr.io/app.js' || url === 'https://tetr.io/js/tetrio.js')
        return new Response('const x = 1')
      if (url === 'https://tetr.io/res/empty.png?token=secret123')
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(0))
            },
            cancel() {
              canceled = true
            },
          }),
        )
      return new Response('missing', { status: 404 })
    }
    let message = ''
    try {
      await downloadClient({ ...options, downloadResources: true, fetch })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('too many chunks')
    expect(message).toContain('/res/empty.png')
    expect(message).not.toContain('?')
    expect(message).not.toContain('token')
    expect(message).not.toContain('secret123')
    expect(canceled).toBe(true)
  }, 10_000)

  test('accepts a few empty chunks before valid resource data', async () => {
    let pulls = 0
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><link rel="icon" href="/res/finite.png">',
        )
      if (url === 'https://tetr.io/app.js' || url === 'https://tetr.io/js/tetrio.js')
        return new Response('const x = 1')
      if (url === 'https://tetr.io/res/finite.png')
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (pulls++ < 3) controller.enqueue(new Uint8Array(0))
              else {
                controller.enqueue(new Uint8Array([1, 2, 3]))
                controller.close()
              }
            },
          }),
        )
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(
      result.resources?.find((resource) => resource.path === '/res/finite.png')?.bodyBase64,
    ).toBe('AQID')
  }, 10_000)

  test('validates resource budget before any request, including when downloads are disabled', async () => {
    const fetch = async () => {
      throw new Error('unexpected request')
    }
    for (const value of [
      0,
      1024 * 1024 - 1,
      256 * 1024 * 1024 + 1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      null,
    ]) {
      await expect(
        downloadClient({ ...options, maxResourceBytes: value as number, fetch }),
      ).rejects.toThrow('maxResourceBytes')
    }
    for (const value of [1024 * 1024, 256 * 1024 * 1024]) {
      await expect(downloadClient({ ...options, maxResourceBytes: value, fetch })).rejects.toThrow(
        'unexpected request',
      )
    }
  })

  test('optionally captures bounded same-origin resources as JSON-safe bytes', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<link rel="stylesheet" href="https://tetr.io/main.css?v=1"><link rel="icon" href="https://evil.example/a.png"><script src="/app.js"></script>',
        )
      if (url === 'https://tetr.io/app.js')
        return new Response('navigator.serviceWorker.register("/sw.js")')
      if (url === 'https://tetr.io/sw.js')
        return new Response(
          'const cache = ["/font.woff2", "https://evil.example/x.png", "/api/private.json"];',
        )
      if (url === 'https://tetr.io/main.css?v=1')
        return new Response('a { background: url(/image.png) }', {
          headers: { 'content-type': 'text/css' },
        })
      if (url === 'https://tetr.io/font.woff2') return new Response(new Uint8Array([0, 255, 1]))
      if (url === 'https://tetr.io/image.png')
        return new Response(new Uint8Array([137, 80, 78, 71]))
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(result.html).toContain('href="/main.css?v=1"')
    expect(result.resources?.map((r) => r.path)).toEqual([
      '/main.css?v=1',
      '/font.woff2',
      '/image.png',
    ])
    expect(JSON.parse(JSON.stringify(result)).resources[1].bodyBase64).toBe('AP8B')
    expect(result.resources?.[0].contentType).toBe('text/css')
    expect(calls).not.toContain('https://evil.example/x.png')
    expect(calls).not.toContain('https://tetr.io/api/private.json')
    expect(result.resources?.some((r) => r.path === '/sw.js')).toBe(false)
  })

  test('discovers bounded startup textures, font pages and versioned AAC atlas', async () => {
    const calls: string[] = []
    const fetch = async (url: string) => {
      calls.push(url)
      if (url === 'https://tetr.io/')
        return new Response('<script src="/bootstrap.js?hv=v1"></script>')
      if (url.includes('/bootstrap.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response(
          [
            'const textures=["/res/board-flash.png","/res/tutorial.png"];',
            'const fonts={hun:{fnt:"res/font/hun.fnt"}};',
            'const t={extension:"m4a",name:"aac"},n="?hv=v1";',
            'const sound=`/sfx/tetrio.${t.name}.rsd${n}`;',
            't.extension="ogg",t.name="opus";',
            'const unrelated=["/res/not-preloaded.png"];',
          ].join(''),
        )
      if (url.endsWith('/res/font/hun.fnt'))
        return new Response('page id=0 file="hun.png"\npage id=1 file="../escape.png"')
      if (url.endsWith('/res/tutorial.png')) return new Response(null, { status: 404 })
      if (url.includes('/sfx/tetrio.aac.rsd')) return new Response(new Uint8Array(9 * 1024 * 1024))
      if (url.includes('/sfx/tetrio.opus.rsd')) return new Response(new Uint8Array(6 * 1024 * 1024))
      return new Response('asset')
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(result.resources?.map((r) => r.path)).toContain('/sfx/tetrio.aac.rsd?hv=v1')
    expect(result.resources?.map((r) => r.path)).toContain('/sfx/tetrio.opus.rsd?hv=v1')
    expect(calls.indexOf('https://tetr.io/sfx/tetrio.opus.rsd?hv=v1')).toBeLessThan(
      calls.indexOf('https://tetr.io/sfx/tetrio.aac.rsd?hv=v1'),
    )
    expect(result.resources?.map((r) => r.path)).toContain('/res/font/hun.png')
    expect(result.warnings.join(' ')).toContain('/res/tutorial.png')
    expect(calls).not.toContain('https://tetr.io/res/not-preloaded.png')
    expect(calls).not.toContain('https://tetr.io/res/escape.png')
    const oversized = async (url: string) =>
      url.includes('/sfx/tetrio.aac.rsd')
        ? new Response(null, { headers: { 'content-length': String(10 * 1024 * 1024 + 1) } })
        : fetch(url)
    await expect(
      downloadClient({ ...options, downloadResources: true, fetch: oversized }),
    ).rejects.toThrow('too large')
  })

  test('prioritizes exact observed default skin literals within the resource budget', async () => {
    const paths = [
      '/res/skins/minos/tetrio.png',
      '/res/skins/minos/tetrio.2x.png',
      '/res/skins/ghost/tetrio.png',
      '/res/skins/ghost/tetrio.2x.png',
      '/res/skins/board/generic/board.png?v=3',
      '/res/skins/board/generic/queue.png',
      '/res/skins/board/generic/grid.png',
    ]
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><img src="/cosmetic.png"><img src="/cosmetic2.png"><img src="/cosmetic3.png">',
        )
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response(
          `const skin={assets:{hd:{url:"${paths[0]}"},uhd:{url:"${paths[1]}"}}};` +
            `const ghost={hd:{url:"${paths[2]}"},uhd:{url:"${paths[3]}"}};` +
            paths
              .slice(4)
              .map((path) => `o.BaseTexture.from("${path}");`)
              .join('') +
            'const ignored="/res/skins/minos/custom.png", wrong="/res/skins/board/generic/board.png?v=4";',
        )
      if (/\/cosmetic[23]?\.png$/.test(url)) return new Response(new Uint8Array(7 * 1024 * 1024))
      return new Response('skin')
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 1024 * 1024,
      fetch,
    })
    expect(result.resources?.map((r) => r.path).slice(0, paths.length)).toEqual(paths)
    expect(result.warnings.join(' ')).toContain(
      'Optional resource skipped: aggregate size limit: /cosmetic.png',
    )
    expect(calls).not.toContain('https://tetr.io/res/skins/minos/custom.png')
    expect(calls).not.toContain('https://tetr.io/res/skins/board/generic/board.png?v=4')
    expect(calls.indexOf('https://tetr.io' + paths[4])).toBeLessThan(
      calls.indexOf('https://tetr.io/cosmetic.png'),
    )
    const defaultBudget = await downloadClient({ ...options, downloadResources: true, fetch })
    const defaultPaths = defaultBudget.resources?.map((r) => r.path) ?? []
    expect(defaultPaths.slice(0, paths.length)).toEqual(paths)
    expect(defaultPaths).toContain('/cosmetic.png')
    expect(defaultPaths).toContain('/cosmetic2.png')
    expect(defaultPaths).not.toContain('/cosmetic3.png')
    expect(defaultBudget.warnings.join(' ')).toContain(
      'Optional resource skipped: aggregate size limit: /cosmetic3.png',
    )
  })

  test('discovers only the observed startup music when its template and call are present', async () => {
    const calls: string[] = []
    let game = 'function d(e){return fetch(`res/bgm/${e}.mp3`)};Sa.BgmLoadFile("kuchu-toshi");'
    const fetch = async (url: string) => {
      calls.push(url)
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js')) return new Response(game)
      return new Response('asset')
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(result.resources?.map((r) => r.path)).toContain('/res/bgm/kuchu-toshi.mp3')
    expect(calls).toContain('https://tetr.io/res/bgm/kuchu-toshi.mp3')
    calls.length = 0
    game = 'Sa.BgmLoadFile("kuchu-toshi");'
    await downloadClient({ ...options, downloadResources: true, fetch })
    expect(calls).not.toContain('https://tetr.io/res/bgm/kuchu-toshi.mp3')
    calls.length = 0
    game = 'function d(e){return fetch(`res/bgm/${e}.mp3`)};Sa.BgmLoadFile("other");'
    await downloadClient({ ...options, downloadResources: true, fetch })
    expect(calls).not.toContain('https://tetr.io/res/bgm/kuchu-toshi.mp3')
    expect(calls).not.toContain('https://tetr.io/res/bgm/other.mp3')
  })

  test('keeps Opus before AAC when the aggregate budget is tight', async () => {
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/bootstrap.js?hv=v1"></script><link rel="icon" href="/large.png">',
        )
      if (url.includes('/bootstrap.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response(
          'const t={extension:"m4a",name:"aac"},n="";const s=`/sfx/tetrio.${t.name}.rsd${n}`;t.extension="ogg",t.name="opus"',
        )
      if (url.endsWith('/large.png')) return new Response(new Uint8Array(7 * 1024 * 1024))
      if (url.includes('.opus.rsd')) return new Response(new Uint8Array(6 * 1024 * 1024))
      if (url.includes('.aac.rsd')) return new Response(new Uint8Array(9 * 1024 * 1024))
      return new Response(null, { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(result.resources?.map((r) => r.path)).toContain('/sfx/tetrio.opus.rsd?hv=v1')
    expect(result.resources?.map((r) => r.path)).not.toContain('/sfx/tetrio.aac.rsd?hv=v1')
    expect(result.warnings.join(' ')).toContain(
      'Optional resource skipped: aggregate size limit: /sfx/tetrio.aac.rsd',
    )
    expect(result.warnings.join(' ')).not.toContain('hv=v1')
    const larger = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 22 * 1024 * 1024,
      fetch,
    })
    expect(larger.resources?.map((r) => r.path)).toContain('/sfx/tetrio.aac.rsd?hv=v1')
    const oversized = async (url: string) =>
      url.includes('.opus.rsd')
        ? new Response(null, { headers: { 'content-length': String(10 * 1024 * 1024 + 1) } })
        : fetch(url)
    await expect(
      downloadClient({ ...options, downloadResources: true, fetch: oversized }),
    ).rejects.toThrow('too large')
  })

  test('collects explicit media and selected game AST literals without fetching APIs', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect(init?.credentials).toBe('omit')
      expect(init?.redirect).toBe('manual')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      if (url === 'https://tetr.io/')
        return new Response(
          [
            '<script src="/app.js"></script>',
            '<img src="https://tetr.io/res/icon/people.svg?v=1#x" srcset="/res/a.png 1x, /res/b.png 2x">',
            '<video poster="/res/banner.png"><source src="/res/movie.webm"></video>',
            '<audio src="/res/decode-test.ogg"></audio>',
            '<img src="https://evil.example/a.png"><img src="/api/private.png">',
            '<img src="/api%2fprivate.png"><!-- <img src="/res/comment.png"> -->',
          ].join(''),
        )
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response(
          [
            'const a="/res/zenith-mods/lockover-incompatible.png";',
            'const b="/res/icon/close.svg"; const c="/res/decode-test.ogg";',
            'const ignored="/res/skins/a.png"; // "/res/icon/comment.svg"',
            'const template=`/res/icon/${name}.svg`;',
          ].join('\n'),
        )
      return new Response('asset')
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    const paths = result.resources!.map((resource) => resource.path)
    for (const path of [
      '/res/icon/people.svg?v=1',
      '/res/a.png',
      '/res/b.png',
      '/res/banner.png',
      '/res/movie.webm',
      '/res/decode-test.ogg',
      '/res/zenith-mods/lockover-incompatible.png',
      '/res/icon/close.svg',
    ])
      expect(paths).toContain(path)
    expect(result.html).toContain('src="/res/icon/people.svg?v=1"')
    for (const path of [
      '/api/private.png',
      '/api%2fprivate.png',
      '/res/comment.png',
      '/res/icon/comment.svg',
      '/res/skins/a.png',
    ])
      expect(calls).not.toContain(`https://tetr.io${path}`)
    expect(calls).not.toContain('https://evil.example/a.png')
    expect(calls.filter((url) => url.endsWith('/res/decode-test.ogg'))).toHaveLength(1)
  })

  test('captures observed silence and actual background list under optional limits', async () => {
    const calls: string[] = []
    const backgrounds = Array.from({ length: 35 }, (_, i) => `../res/bg/${i + 1}.jpg`)
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect(init?.credentials).toBe('omit')
      expect(init?.redirect).toBe('manual')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response(
          `const bg=${JSON.stringify(backgrounds)};const silence="/res/silence.ogg";` +
            'const ignored=["../res/bg/100.jpg"];',
        )
      if (url.endsWith('/res/bg/2.jpg')) return new Response(null, { status: 404 })
      return new Response('asset')
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    const paths = result.resources!.map((resource) => resource.path)
    expect(paths).toContain('/res/silence.ogg')
    expect(paths).toContain('/res/bg/27.jpg')
    expect(paths).toContain('/res/bg/35.jpg')
    expect(paths).not.toContain('/res/bg/2.jpg')
    expect(result.warnings.join(' ')).toContain('/res/bg/2.jpg')
    expect(calls).not.toContain('https://tetr.io/res/bg/36.jpg')
    expect(calls).not.toContain('https://tetr.io/res/bg/100.jpg')
    expect(calls.indexOf('https://tetr.io/res/silence.ogg')).toBeLessThan(
      calls.indexOf('https://tetr.io/res/bg/1.jpg'),
    )
  })

  test('background discovery obeys the shared resource count cap', async () => {
    const backgrounds = Array.from({ length: 513 }, (_, i) => `../res/bg/${i + 1}.jpg`)
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response(`const bg=${JSON.stringify(backgrounds)}`)
      return new Response(null, { status: 404 })
    }
    await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
      'Too many client resources',
    )
  })

  test('prioritizes required and startup resources, skipping optional overflow', async () => {
    const calls: string[] = []
    const fetch = async (url: string) => {
      calls.push(url)
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><img src="/huge.png"><img src="/small.png"><img src="/required.png"><img src="/icon.svg"><link rel="icon" href="/required.png">',
        )
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response('const t=["/res/board-flash.png","/res/tutorial.png"];')
      if (url.endsWith('/huge.png') || url.endsWith('/required.png'))
        return new Response(new Uint8Array(7 * 1024 * 1024))
      if (url.endsWith('/res/board-flash.png')) return new Response(new Uint8Array(7 * 1024 * 1024))
      return new Response('x')
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    const paths = result.resources!.map((r) => r.path)
    expect(paths).toContain('/required.png')
    expect(paths).toContain('/res/board-flash.png')
    expect(paths).toContain('/small.png')
    expect(paths).not.toContain('/huge.png')
    expect(result.warnings.join(' ')).toContain(
      'Optional resource skipped: aggregate size limit: /huge.png',
    )
    expect(calls.indexOf('https://tetr.io/res/board-flash.png')).toBeLessThan(
      calls.indexOf('https://tetr.io/huge.png'),
    )
    expect(calls.indexOf('https://tetr.io/icon.svg')).toBeLessThan(
      calls.indexOf('https://tetr.io/huge.png'),
    )
    expect(
      result.resources!.reduce((sum, r) => sum + Buffer.from(r.bodyBase64, 'base64').length, 0),
    ).toBeLessThanOrEqual(20 * 1024 * 1024)
  })

  test('enforces the resource count cap', async () => {
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script>' +
            Array.from({ length: 513 }, (_, i) => `<img src="/res/${i}.png">`).join(''),
        )
      if (url.endsWith('/app.js')) return new Response('const x=1')
      return new Response(null, { status: 404 })
    }
    await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
      'Too many client resources',
    )
  })

  test('rejects cross-origin redirects before making another request and oversized resources', async () => {
    const calls: string[] = []
    const fetch = async (url: string) => {
      calls.push(url)
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><link rel="stylesheet" href="/a.css">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/a.css')
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/a.css' },
        })
      return new Response(null, { status: 404 })
    }
    await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
      'cross-origin',
    )
    expect(calls).not.toContain('https://evil.example/a.css')
    const oversized = async (url: string) =>
      url.endsWith('/a.css')
        ? new Response('x', { headers: { 'content-length': String(9 * 1024 * 1024) } })
        : fetch(url)
    await expect(
      downloadClient({ ...options, downloadResources: true, fetch: oversized }),
    ).rejects.toThrow('too large')
  })
  test('follows allowed optional redirect with exact query and omits credentials', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/res/foo.png">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/res/foo.png')
        return new Response(null, { status: 302, headers: { location: '/res/foo.png?v=2' } })
      if (url === 'https://tetr.io/res/foo.png?v=2') return new Response(new Uint8Array([1, 2, 3]))
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(calls.map((c) => c.url)).toContain('https://tetr.io/res/foo.png?v=2')
    expect(result.resources?.map((r) => r.path)).toContain('/res/foo.png')
    // Harmless percent-encoded query stays allowed.
    const queryCalls: { url: string; init?: RequestInit }[] = []
    const queryFetch = async (url: string, init?: RequestInit) => {
      queryCalls.push({ url, init })
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/res/bar.png">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/res/bar.png')
        return new Response(null, { status: 302, headers: { location: '/res/bar.png?v=%2F%2E' } })
      if (url === 'https://tetr.io/res/bar.png?v=%2F%2E') return new Response(new Uint8Array([4]))
      return new Response('missing', { status: 404 })
    }
    const queryResult = await downloadClient({
      ...options,
      downloadResources: true,
      fetch: queryFetch,
    })
    expect(queryCalls.map((c) => c.url)).toContain('https://tetr.io/res/bar.png?v=%2F%2E')
    expect(queryResult.resources?.map((r) => r.path)).toContain('/res/bar.png')
  })

  test('rejects optional redirects to non-public same-origin paths before fetching', async () => {
    const badTargets = [
      '/api/private',
      '/api/private.png',
      '/api/private.png?token=secret123',
      '/auth/session.png',
      '/users/me.png',
      '/user-content/x.png',
      '/socket.io/polling.png',
      '/res/%2e%2e/valid.png',
      '/res/%2E%2E/valid.png',
      '/res%2fprivate.png',
      '/res%2Fprivate.png',
      '/res%5cprivate.png',
      '/res%5Cprivate.png',
      '/res/../api/private.png',
      '../api/private.png',
      '/res/./foo.png',
      './foo.png',
      '/res/foo.exe',
      '/res/foo',
      '/res\\foo.png',
      '/res/foo.png\\evil',
    ]
    for (const target of badTargets) {
      const calls: string[] = []
      const inits: (RequestInit | undefined)[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        inits.push(init)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/')
          return new Response('<script src="/app.js"></script><img src="/res/foo.png">')
        if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
        if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
        if (url === 'https://tetr.io/res/foo.png')
          return new Response(null, { status: 302, headers: { location: target } })
        return new Response('missing', { status: 404 })
      }
      let message = ''
      try {
        await downloadClient({ ...options, downloadResources: true, fetch })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toMatch(/Invalid redirect|cross-origin/)
      // Never log raw query/credentials.
      expect(message).not.toContain('secret123')
      expect(message).not.toContain('token')
      for (const init of inits)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      // Resolve expected absolute URL without following the redirect.
      let resolved = ''
      try {
        resolved = new URL(target, 'https://tetr.io/res/foo.png').toString()
      } catch {
        resolved = target
      }
      // Encoded traversal normalizes away; same-URL resolutions (e.g. `./foo.png`)
      // still must not trigger an extra fetch beyond the initial asset request.
      if (resolved !== 'https://tetr.io/res/foo.png') expect(calls).not.toContain(resolved)
      // No extra request beyond index, script, fallback, and initial asset.
      expect(calls).toHaveLength(4)
      expect(calls).toEqual([
        'https://tetr.io/',
        'https://tetr.io/app.js',
        'https://tetr.io/js/tetrio.js',
        'https://tetr.io/res/foo.png',
      ])
    }
  })

  test('rejects optional redirects to other origins/ports/protocols and //host before fetching', async () => {
    const badTargets = [
      'https://evil.example/res/foo.png',
      '//evil.example/res/foo.png',
      'https://tetr.io:8443/res/foo.png',
      'http://tetr.io/res/foo.png',
      'https://user:pass@tetr.io/res/foo.png',
      'data:image/png;base64,AAA',
      'javascript:alert(1)',
    ]
    for (const target of badTargets) {
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/')
          return new Response('<script src="/app.js"></script><img src="/res/foo.png">')
        if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
        if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
        if (url === 'https://tetr.io/res/foo.png')
          return new Response(null, { status: 302, headers: { location: target } })
        return new Response('missing', { status: 404 })
      }
      await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
        /Invalid redirect|cross-origin|credentialed/,
      )
      expect(calls).not.toContain('https://evil.example/res/foo.png')
      expect(calls).not.toContain('https://tetr.io:8443/res/foo.png')
      expect(calls).toHaveLength(4)
    }
  })

  test('bounds optional redirect chains', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/res/foo.png">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      const chain = /^https:\/\/tetr\.io\/res\/chain(\d+)\.png$/.exec(url)
      if (url === 'https://tetr.io/res/foo.png')
        return new Response(null, { status: 302, headers: { location: '/res/chain1.png' } })
      if (chain) {
        const n = Number(chain[1])
        return new Response(null, { status: 302, headers: { location: `/res/chain${n + 1}.png` } })
      }
      return new Response('missing', { status: 404 })
    }
    await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
      'Invalid redirect',
    )
    expect(calls).not.toContain('https://tetr.io/res/chain6.png')
    expect(calls).toHaveLength(9)
  })

  test('preserves index and game redirect behavior and tolerates real-like Response.url', async () => {
    const withUrl = (body: BodyInit | null, url: string, init?: ResponseInit) => {
      const response = new Response(body, init)
      Object.defineProperty(response, 'url', { value: url })
      return response
    }
    // Same-origin index redirect stays allowed (HTML path preserves validated behavior).
    const indexCalls: string[] = []
    const indexFetch = async (url: string, init?: RequestInit) => {
      indexCalls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(null, { status: 302, headers: { location: '/index.html' } })
      if (url === 'https://tetr.io/index.html')
        return new Response('<script src="/app.js"></script>')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      return new Response('missing', { status: 404 })
    }
    const indexResult = await downloadClient({ ...options, fetch: indexFetch })
    expect(indexResult.scripts.map((s) => s.path)).toContain('/app.js')
    expect(indexCalls).toEqual([
      'https://tetr.io/',
      'https://tetr.io/index.html',
      'https://tetr.io/app.js',
      'https://tetr.io/js/tetrio.js',
    ])
    // Same-origin game script redirect stays allowed.
    const gameFetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url === 'https://tetr.io/app.js')
        return new Response(null, { status: 302, headers: { location: '/app.js?v=2' } })
      if (url === 'https://tetr.io/app.js?v=2') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      return new Response('missing', { status: 404 })
    }
    const gameResult = await downloadClient({ ...options, fetch: gameFetch })
    expect(gameResult.scripts.map((s) => s.path)).toContain('/app.js')
    // Cross-origin index redirect still rejected before fetching evil.
    const evilCalls: string[] = []
    const evilFetch = async (url: string) => {
      evilCalls.push(url)
      if (url === 'https://tetr.io/')
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })
      return new Response('missing', { status: 404 })
    }
    await expect(downloadClient({ ...options, fetch: evilFetch })).rejects.toThrow('cross-origin')
    expect(evilCalls).not.toContain('https://evil.example/')
    // Real-like non-empty Response.url must not reject scripts, bundle, worker, or public assets.
    const realCalls: string[] = []
    const realFetch = async (url: string, init?: RequestInit) => {
      realCalls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return withUrl(
          '<script src="/app.js"></script><img src="/res/foo.png">',
          'https://tetr.io/',
        )
      if (url === 'https://tetr.io/app.js')
        return withUrl('navigator.serviceWorker.register("/sw.js")', 'https://tetr.io/app.js')
      if (url === 'https://tetr.io/sw.js') return withUrl('const sw = 1', 'https://tetr.io/sw.js')
      if (url === 'https://tetr.io/js/tetrio.js')
        return withUrl('const bundle = 1', 'https://tetr.io/js/tetrio.js')
      if (url === 'https://tetr.io/res/foo.png')
        return withUrl(new Uint8Array([9]), 'https://tetr.io/res/foo.png')
      return withUrl('missing', url, { status: 404 })
    }
    const realResult = await downloadClient({
      ...options,
      downloadResources: true,
      fetch: realFetch,
    })
    expect(realResult.scripts.map((s) => s.path)).toContain('/app.js')
    expect(realResult.scripts.map((s) => s.path)).toContain('/js/tetrio.js')
    expect(realResult.resources?.map((r) => r.path)).toContain('/res/foo.png')
  })

  test('skips failing optional assets with warnings instead of failing', async () => {
    const fetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><img src="/good.png"><img src="/missing.png">',
        )
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/good.png') return new Response(new Uint8Array([7]))
      if (url === 'https://tetr.io/missing.png') return new Response('missing', { status: 404 })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    expect(result.resources?.map((r) => r.path)).toContain('/good.png')
    expect(result.resources?.map((r) => r.path)).not.toContain('/missing.png')
    expect(result.warnings.join(' ')).toContain('/missing.png')
  })

  test('omits query and token from 404 optional warnings while keeping snapshot paths', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/res/ok.png?hv=v1">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/res/ok.png?hv=v1') return new Response(new Uint8Array([7]))
      if (url === 'https://tetr.io/res/gone.png?token=secret123')
        return new Response('missing', { status: 404 })
      return new Response('missing', { status: 404 })
    }
    // The game bundle must exist for runtime-harvested extras to be processed.
    const withGame: typeof fetch = async (url, init) => {
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('const x = 1')
      return fetch(url, init)
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      extraResourcePaths: ['/res/gone.png?token=secret123'],
      fetch: withGame,
    })
    // Normal download continues; snapshot paths keep their exact query.
    expect(result.resources?.map((r) => r.path)).toContain('/res/ok.png?hv=v1')
    expect(result.resources?.map((r) => r.path)).not.toContain('/res/gone.png?token=secret123')
    expect(calls).toContain('https://tetr.io/res/gone.png?token=secret123')
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('Optional resource unavailable: /res/gone.png')
    expect(warnings).not.toContain('secret123')
    expect(warnings).not.toContain('token=')
    expect(warnings).not.toContain('?token=')
  })

  test('omits query and token from aggregate-limit skip warnings', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/res/ok.png?hv=v1">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/res/ok.png?hv=v1') return new Response(new Uint8Array([100]))
      if (url === 'https://tetr.io/res/big.png?token=secret456')
        return new Response(new Uint8Array(2 * 1024 * 1024))
      return new Response('missing', { status: 404 })
    }
    // The game bundle must exist for runtime-harvested extras to be processed.
    const withGame: typeof fetch = async (url, init) => {
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('const x = 1')
      return fetch(url, init)
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 1024 * 1024,
      extraResourcePaths: ['/res/big.png?token=secret456'],
      fetch: withGame,
    })
    // Normal download continues with the fitting resource stored under its full path.
    expect(result.resources?.map((r) => r.path)).toContain('/res/ok.png?hv=v1')
    expect(result.resources?.map((r) => r.path)).not.toContain('/res/big.png?token=secret456')
    expect(calls).toContain('https://tetr.io/res/big.png?token=secret456')
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('Optional resource skipped: aggregate size limit: /res/big.png')
    expect(warnings).not.toContain('secret456')
    expect(warnings).not.toContain('token=')
    expect(warnings).not.toContain('?token=')
  })

  test('requests and stores ten exact observed optional candidates on allowed MIME', async () => {
    const ten = [
      '/res/panelsoil/stars.png',
      '/res/panelsoil/stars_mask.png',
      '/res/panelsoil/moon.png',
      '/res/panelsoil/gradient.png',
      '/res/panelsoil/edge.png',
      '/res/scoreside.png',
      '/res/ruler.png',
      '/res/rulerpb.png',
      '/res/skins/board/zenith/zenithrank.png',
      '/res/bgm/zenith.rcd',
    ]
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/panelsoil/stars.png')
        return new Response(new Uint8Array([1, 2]), {
          headers: { 'content-type': 'Image/PNG; charset=binary' },
        })
      if (
        [
          'https://tetr.io/res/panelsoil/stars_mask.png',
          'https://tetr.io/res/panelsoil/moon.png',
          'https://tetr.io/res/panelsoil/gradient.png',
          'https://tetr.io/res/panelsoil/edge.png',
          'https://tetr.io/res/scoreside.png',
          'https://tetr.io/res/ruler.png',
          'https://tetr.io/res/rulerpb.png',
          'https://tetr.io/res/skins/board/zenith/zenithrank.png',
        ].includes(url)
      )
        return new Response(new Uint8Array([3, 4]), { headers: { 'content-type': 'image/png' } })
      if (url === 'https://tetr.io/res/bgm/zenith.rcd')
        return new Response(new Uint8Array([5, 6]), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    const paths = result.resources?.map((r) => r.path) ?? []
    for (const path of ten) {
      expect(calls).toContain(`https://tetr.io${path}`)
      expect(paths).toContain(path)
    }
    const byPath = new Map((result.resources ?? []).map((r) => [r.path, r]))
    expect(byPath.get('/res/panelsoil/stars.png')?.contentType).toBe('Image/PNG; charset=binary')
    expect(byPath.get('/res/bgm/zenith.rcd')?.contentType).toBe('application/octet-stream')
    // No inferred wildcards or unknown variants are requested.
    for (const unknown of [
      'https://tetr.io/res/panelsoil/unknown.png',
      'https://tetr.io/res/panelsoil/stars.png.bak',
      'https://tetr.io/res/bgm/other.rcd',
      'https://tetr.io/res/bgm/zenith.rcd.bak',
      'https://tetr.io/res/scoreside2.png',
    ])
      expect(calls).not.toContain(unknown)
  })

  test('skips new exact candidates on unexpected MIME and rejects wrong rcd paths', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/panelsoil/stars.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'text/html' } })
      if (url === 'https://tetr.io/res/bgm/zenith.rcd')
        return new Response(new Uint8Array([2]), { headers: { 'content-type': 'text/plain' } })
      if (url === 'https://tetr.io/res/panelsoil/stars_mask.png')
        return new Response(new Uint8Array([3]), { headers: { 'content-type': 'image/png' } })
      if (url.startsWith('https://tetr.io/res/panelsoil/stars.png?'))
        return new Response(new Uint8Array([4]), { headers: { 'content-type': 'text/html' } })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      extraResourcePaths: ['/res/bgm/other.rcd', '/res/panelsoil/stars.png?token=secret123'],
      fetch,
    })
    const paths = result.resources?.map((r) => r.path) ?? []
    expect(paths).toContain('/res/panelsoil/stars_mask.png')
    expect(paths).not.toContain('/res/panelsoil/stars.png')
    expect(paths).not.toContain('/res/bgm/zenith.rcd')
    expect(paths).not.toContain('/res/panelsoil/stars.png?token=secret123')
    // Wrong rcd path is rejected by allow-list and never requested.
    expect(calls).not.toContain('https://tetr.io/res/bgm/other.rcd')
    // Query-bearing exact candidate was requested but skipped on MIME mismatch.
    expect(calls).toContain('https://tetr.io/res/panelsoil/stars.png?token=secret123')
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('/res/panelsoil/stars.png')
    expect(warnings).toContain('/res/bgm/zenith.rcd')
    // Sanitized: never log raw query or token.
    expect(warnings).not.toContain('secret123')
    expect(warnings).not.toContain('token=')
  })

  test('allows exact rcd/rsd redirect targets while rejecting arbitrary ones', async () => {
    const makeRedirectFetch = (target: string) => async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/res/foo.png">')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/res/foo.png')
        return new Response(null, { status: 302, headers: { location: target } })
      if (url === 'https://tetr.io/res/bgm/zenith.rcd')
        return new Response(new Uint8Array([9]), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      if (url === 'https://tetr.io/sfx/tetrio.aac.rsd?hv=v1')
        return new Response(new Uint8Array([8]))
      if (url === 'https://tetr.io/sfx/tetrio.opus.rsd?hv=v1')
        return new Response(new Uint8Array([7]))
      return new Response('missing', { status: 404 })
    }
    // Exact rcd redirect is followed and stored under the original optional path.
    const rcdResult = await downloadClient({
      ...options,
      downloadResources: true,
      fetch: makeRedirectFetch('/res/bgm/zenith.rcd'),
    })
    expect(rcdResult.resources?.map((r) => r.path)).toContain('/res/foo.png')
    // Exact sfx redirects are followed.
    for (const target of ['/sfx/tetrio.aac.rsd?hv=v1', '/sfx/tetrio.opus.rsd?hv=v1']) {
      const result = await downloadClient({
        ...options,
        downloadResources: true,
        fetch: makeRedirectFetch(target),
      })
      expect(result.resources?.map((r) => r.path)).toContain('/res/foo.png')
    }
    // Arbitrary rcd/rsd redirect targets are rejected before fetching.
    for (const target of ['/res/bgm/other.rcd', '/sfx/evil.rsd', '/res/evil.rsd']) {
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/')
          return new Response('<script src="/app.js"></script><img src="/res/foo.png">')
        if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
        if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
        if (url === 'https://tetr.io/res/foo.png')
          return new Response(null, { status: 302, headers: { location: target } })
        return new Response('missing', { status: 404 })
      }
      await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
        /Invalid redirect|cross-origin/,
      )
      let resolved = target
      try {
        resolved = new URL(target, 'https://tetr.io/res/foo.png').toString()
      } catch {
        resolved = target
      }
      expect(calls).not.toContain(resolved)
    }
  })

  test('keeps aggregate, origin, and disabled-download behavior for new candidates', async () => {
    // Disabled downloads fetch no resources even though the ten exist.
    const disabledCalls: string[] = []
    const disabledFetch = async (url: string) => {
      disabledCalls.push(url)
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      return new Response('missing', { status: 404 })
    }
    const disabled = await downloadClient({ ...options, fetch: disabledFetch })
    expect(disabled.resources).toBeUndefined()
    expect(disabledCalls).toEqual([
      'https://tetr.io/',
      'https://tetr.io/app.js',
      'https://tetr.io/js/tetrio.js',
    ])
    // Malformed and cross-origin extras are never requested; valid exact still stores.
    const mixedCalls: string[] = []
    const mixedFetch = async (url: string, init?: RequestInit) => {
      mixedCalls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/ruler.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
      return new Response('missing', { status: 404 })
    }
    await downloadClient({
      ...options,
      downloadResources: true,
      extraResourcePaths: [
        'https://evil.example/a.png',
        '/api/private.png',
        '/res/%2fprivate.png',
        '::bad::',
      ],
      fetch: mixedFetch,
    })
    for (const bad of [
      'https://evil.example/a.png',
      'https://tetr.io/api/private.png',
      'https://tetr.io/res/%2fprivate.png',
    ])
      expect(mixedCalls).not.toContain(bad)
    // Aggregate cap still applies to the new candidates with valid MIME.
    const bigFetch = async (url: string) => {
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/ruler.png')
        return new Response(new Uint8Array(7 * 1024 * 1024), {
          headers: { 'content-type': 'image/png' },
        })
      return new Response('missing', { status: 404 })
    }
    const capped = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 1024 * 1024,
      fetch: bigFetch,
    })
    expect(capped.resources?.map((r) => r.path)).not.toContain('/res/ruler.png')
    expect(capped.warnings.join(' ')).toContain(
      'Optional resource skipped: aggregate size limit: /res/ruler.png',
    )
  })

  test('enforces streaming and aggregate size limits', async () => {
    const html =
      '<script src="/app.js"></script>' +
      [1, 2, 3].map((n) => `<link rel="icon" href="/${n}.png">`).join('')
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/') return new Response(html)
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('.png')) return new Response(new Uint8Array(7 * 1024 * 1024))
      return new Response(null, { status: 404 })
    }
    await expect(downloadClient({ ...options, downloadResources: true, fetch })).rejects.toThrow(
      'aggregate size',
    )
    const oversized = async (url: string) =>
      url.endsWith('.png') ? new Response(new Uint8Array(8 * 1024 * 1024 + 1)) : fetch(url)
    await expect(
      downloadClient({ ...options, downloadResources: true, fetch: oversized }),
    ).rejects.toThrow('too large')
  })

  test('downloads discovered scripts and the known fallback with warnings', async () => {
    const requests: string[] = []
    const bodies: Record<string, string> = {
      'https://tetr.io/':
        '<script src="https://tetr.io/js/bootstrap.js?v=1" integrity="sha256-test"></script><script src="https://cdn.example/x.js"></script>',
      'https://tetr.io/js/bootstrap.js?v=1': 'const asset = "https://tetr.io/image.png";',
      'https://tetr.io/js/tetrio.js': 'const api = "https://api.tetr.io/users";',
    }
    const mockFetch = async (input: string, init?: RequestInit) => {
      const url = String(input)
      requests.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      return new Response(bodies[url] ?? 'missing', { status: url in bodies ? 200 : 404 })
    }
    const result = await downloadClient({ ...options, fetch: mockFetch })
    expect(requests).toEqual([
      'https://tetr.io/',
      'https://tetr.io/js/bootstrap.js?v=1',
      'https://tetr.io/js/tetrio.js',
    ])
    expect(result.html).toContain('<script src="/js/bootstrap.js?v=1"></script>')
    expect(result.html).toContain('https://cdn.example/x.js')
    expect(result.scripts.map((script) => script.path)).toEqual([
      '/js/bootstrap.js?v=1',
      '/js/tetrio.js',
    ])
    expect(result.scripts[0].source).toBe(bodies['https://tetr.io/js/bootstrap.js?v=1'])
    expect(result.scripts[1].source).toContain('https://localhost:3000/users')
    expect(result.scripts[1].replacements).toBe(1)
    expect(result.warnings).toHaveLength(3)
    expect(result.warnings.join(' ')).toContain('does not establish')
    expect(result.warnings.join(' ')).toContain('packed, computed and template')
  })

  test('allows a missing fallback and warns when no URLs were patched', async () => {
    const mockFetch = async (input: string) => {
      const url = String(input)
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1;')
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, fetch: mockFetch })
    expect(result.scripts).toHaveLength(1)
    expect(result.warnings).toHaveLength(4)
    expect(result.warnings[3]).toContain(
      'No backend URL literals or verified domain guards were patched',
    )
  })

  test('requests all 54+34 exact new candidates exactly once with image/png', async () => {
    const prefixA = '/res/panelsoil/zenith/hx/'
    const basenamesA = [
      'Arena_A1-A1.png',
      'Arena_A1-A2.png',
      'Arena_B1-A1.png',
      'Arena_B1-A2.png',
      'Arena_B2-A1.png',
      'Arena_B3-A1.png',
      'Arena_B3-A2.png',
      'Arena_C1-A1.png',
      'Casino_A1-A1.png',
      'Casino_A1-A2.png',
      'Casino_B1-A1.png',
      'Casino_B2-A1.png',
      'Core_A1-A1.png',
      'Core_A1-A2.png',
      'Core_B1-A1.png',
      'Core_B1-A2.png',
      'Core_B2-A1.png',
      'Core_C1-A1.png',
      'Corruption_A1-A1.png',
      'Corruption_A1-A2.png',
      'Corruption_B1-A1.png',
      'Corruption_B1-A2.png',
      'Corruption_B2-A1.png',
      'Corruption_B2-A2.png',
      'Corruption_C1-A1.png',
      'Corruption_C1-A2.png',
      'Corruption_C2-A1.png',
      'Corruption_C2-A2.png',
      'Corruption_D1-A1.png',
      'Corruption_D2-A1.png',
      'Hall_1A-A1.png',
      'Hotel_A1-A1.png',
      'Hotel_A1-A2.png',
      'Hotel_B1-A1.png',
      'Lab_A1-A1.png',
      'Lab_A1-A2.png',
      'Lab_A2-A1.png',
      'Lab_A2-A2.png',
      'Lab_B1-A1.png',
      'Lab_B1-A2.png',
      'Lab_C1-A1.png',
      'Lab_C1-A2.png',
      'Museum_A1-A1.png',
      'Museum_A1-A2.png',
      'Museum_B1-A1.png',
      'Museum_B1-A2.png',
      'Museum_C1-A1.png',
      'Museum_C1-A2.png',
      'Museum_C2-A1.png',
      'Museum_C2-A2.png',
      'Office_A1-A1.png',
      'Office_A1-A2.png',
      'Office_B1-A1.png',
      'Office_B2-A1.png',
    ]
    const prefixB = '/res/zenith-mods/'
    const basenamesB = [
      'allspin-back.png',
      'allspin-throb.png',
      'allspin.png',
      'crystal-dark.png',
      'crystal-supporter.png',
      'crystal.png',
      'doublehole-back.png',
      'doublehole-throb.png',
      'doublehole.png',
      'duo-back.png',
      'duo.png',
      'expert-back.png',
      'expert-throb.png',
      'expert.png',
      'glass-a.png',
      'glass-b.png',
      'gravity-back.png',
      'gravity-throb.png',
      'gravity.png',
      'invisible-back.png',
      'invisible-throb.png',
      'invisible.png',
      'lockover-supporter.png',
      'messy-back.png',
      'messy-throb.png',
      'messy.png',
      'nohold-back.png',
      'nohold-throb.png',
      'nohold.png',
      'throb-a.png',
      'throb-b.png',
      'volatile-back.png',
      'volatile-throb.png',
      'volatile.png',
    ]
    expect(basenamesA).toHaveLength(54)
    expect(basenamesB).toHaveLength(34)
    // No query, IDs, wildcards, or ranges in the exact lists.
    for (const base of [...basenamesA, ...basenamesB]) {
      expect(base).toMatch(/^[A-Za-z0-9_-]+\.png$/)
      expect(base).not.toContain('?')
      expect(base).not.toContain('*')
    }
    const expected88 = new Set([
      ...basenamesA.map((b) => `${prefixA}${b}`),
      ...basenamesB.map((b) => `${prefixB}${b}`),
    ])
    expect(expected88.size).toBe(88)
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      const pathname = new URL(url).pathname
      if (expected88.has(pathname))
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { 'content-type': 'image/png' },
        })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    const paths = result.resources?.map((r) => r.path) ?? []
    // Every one of the 88 is stored; 21 overlaps dedupe to one request each.
    for (const path of expected88) {
      expect(calls.filter((u) => u === `https://tetr.io${path}`)).toHaveLength(1)
      expect(paths).toContain(path)
    }
    const byPath = new Map((result.resources ?? []).map((r) => [r.path, r]))
    for (const path of expected88) expect(byPath.get(path)?.contentType).toBe('image/png')
    // Future variations, IDs, query, or inferred ranges are never requested.
    for (const unknown of [
      'https://tetr.io/res/panelsoil/zenith/hx/Arena_A1-A3.png',
      'https://tetr.io/res/panelsoil/zenith/hx/Arena_A1-A1.png?v=1',
      'https://tetr.io/res/panelsoil/zenith/hx/Arena_A1-A1.png?token=secret123',
      'https://tetr.io/res/panelsoil/zenith/hx/Unknown_A1-A1.png',
      'https://tetr.io/res/zenith-mods/allspin-extra.png',
      'https://tetr.io/res/zenith-mods/duo.png?v=2',
      'https://tetr.io/res/zenith-mods/duo.png?token=secret123',
      'https://tetr.io/res/zenith-mods/unknown.png',
      'https://tetr.io/res/panelsoil/zenith/hx/',
      'https://tetr.io/res/zenith-mods/',
    ])
      expect(calls).not.toContain(unknown)
    // Bounded: 88 plus a handful of other exact candidates stays far under 512.
    expect(calls.length).toBeLessThan(512)
    expect(result.resources!.length).toBeLessThanOrEqual(512)
  })

  test('new 88 handle MIME mismatch, 404, and tiny budget with sanitized warnings', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/panelsoil/zenith/hx/Arena_A1-A1.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'text/html' } })
      if (url === 'https://tetr.io/res/zenith-mods/duo.png')
        return new Response(new Uint8Array(2 * 1024 * 1024), {
          headers: { 'content-type': 'image/png' },
        })
      if (url === 'https://tetr.io/res/zenith-mods/allspin.png')
        return new Response(new Uint8Array([3]), { headers: { 'content-type': 'image/png' } })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 1024 * 1024,
      fetch,
    })
    const paths = result.resources?.map((r) => r.path) ?? []
    expect(paths).toContain('/res/zenith-mods/allspin.png')
    expect(paths).not.toContain('/res/panelsoil/zenith/hx/Arena_A1-A1.png')
    expect(paths).not.toContain('/res/zenith-mods/duo.png')
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('/res/panelsoil/zenith/hx/Arena_A1-A1.png')
    expect(warnings).toContain('/res/zenith-mods/duo.png')
    // 404 case stays safe and sanitized (spot-check one of the 88 404s).
    expect(warnings).toContain('/res/panelsoil/zenith/hx/Arena_A1-A2.png')
    expect(warnings).not.toContain('secret')
    expect(warnings).not.toContain('token=')
    expect(warnings).not.toContain('?')
    for (const init of calls) expect(typeof init).toBe('string')
  })

  test('new 88 are skipped when downloads are disabled without auth or query leaks', async () => {
    const calls: string[] = []
    const inits: (RequestInit | undefined)[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      inits.push(init)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      return new Response('missing', { status: 404 })
    }
    const disabled = await downloadClient({ ...options, fetch })
    expect(disabled.resources).toBeUndefined()
    expect(disabled).toBeDefined()
    for (const prefix of ['/res/panelsoil/zenith/hx/', '/res/zenith-mods/duo.png']) {
      expect(calls.some((u) => u.includes(prefix))).toBe(false)
    }
    expect(calls).toEqual([
      'https://tetr.io/',
      'https://tetr.io/app.js',
      'https://tetr.io/js/tetrio.js',
    ])
    for (const init of inits)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
    // Enabled download still sends no credentials and keeps snapshot paths exact.
    const enabledCalls: string[] = []
    const enabledFetch = async (url: string, init?: RequestInit) => {
      enabledCalls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/zenith-mods/duo.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
      return new Response('missing', { status: 404 })
    }
    const enabled = await downloadClient({
      ...options,
      downloadResources: true,
      extraResourcePaths: ['/res/zenith-mods/duo.png?token=secret999'],
      fetch: enabledFetch,
    })
    expect(enabledCalls).toContain('https://tetr.io/res/zenith-mods/duo.png?token=secret999')
    const warnings = enabled.warnings.join('\n')
    // Sanitized: pathname only, never query or token.
    expect(warnings).not.toContain('secret999')
    expect(warnings).not.toContain('token=')
    expect(enabled.resources?.map((r) => r.path)).toContain('/res/zenith-mods/duo.png')
  })

  test('required duplicate of a new candidate fails closed on invalid MIME', async () => {
    const fetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><link rel="icon" href="/res/zenith-mods/duo.png">',
        )
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/zenith-mods/duo.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'text/html' } })
      return new Response('missing', { status: 404 })
    }
    let message = ''
    try {
      await downloadClient({ ...options, downloadResources: true, fetch })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/unexpected content type/)
    expect(message).toContain('/res/zenith-mods/duo.png')
    expect(message).not.toContain('token')
    expect(message).not.toContain('?')
  })

  test('requests all 41 exact HX difference candidates exactly once with image/png', async () => {
    const prefix = '/res/panelsoil/zenith/hx/'
    const basenames41 = [
      'Arena_Front-A1.png',
      'Arena_Front-A2.png',
      'Arena_Front-A3.png',
      'Casino_A1b-A1.png',
      'Casino_A1b-A2.png',
      'Casino_Front-A1.png',
      'Casino_Front-A2.png',
      'Casino_Front-A3.png',
      'Core_Front-A1.png',
      'Core_Front-A2.png',
      'Core_Front-A3.png',
      'Core_Front-A4.png',
      'Core_Front-A5.png',
      'Corruption_D1-A2.png',
      'Corruption_D2-A2.png',
      'Corruption_Front-A1.png',
      'Corruption_Front-A2.png',
      'Corruption_Front-A3.png',
      'Corruption_Front-A4.png',
      'Corruption_Front-A5.png',
      'Corruption_Front-A6.png',
      'Hall_Front-A1.png',
      'Hotel_Back1-A1.png',
      'Hotel_Back2-A1.png',
      'Hotel_Front-A1.png',
      'Hotel_Front-A2.png',
      'Lab_Front-A1.png',
      'Lab_Front-A2.png',
      'Lab_Front-A3.png',
      'Lab_Front-A4.png',
      'Lab_Front-A5.png',
      'Museum_Front-A1.png',
      'Museum_Front-A2.png',
      'Museum_Front-A3.png',
      'Museum_Front-A4.png',
      'Office_Front-A1.png',
      'Office_Front-A2.png',
      'Office_Front-A3.png',
      'Office_Front-A4.png',
      'Platform_Back-A1.png',
      'Platform_Front-A1.png',
    ]
    const basenames54 = [
      'Arena_A1-A1.png',
      'Arena_A1-A2.png',
      'Arena_B1-A1.png',
      'Arena_B1-A2.png',
      'Arena_B2-A1.png',
      'Arena_B3-A1.png',
      'Arena_B3-A2.png',
      'Arena_C1-A1.png',
      'Casino_A1-A1.png',
      'Casino_A1-A2.png',
      'Casino_B1-A1.png',
      'Casino_B2-A1.png',
      'Core_A1-A1.png',
      'Core_A1-A2.png',
      'Core_B1-A1.png',
      'Core_B1-A2.png',
      'Core_B2-A1.png',
      'Core_C1-A1.png',
      'Corruption_A1-A1.png',
      'Corruption_A1-A2.png',
      'Corruption_B1-A1.png',
      'Corruption_B1-A2.png',
      'Corruption_B2-A1.png',
      'Corruption_B2-A2.png',
      'Corruption_C1-A1.png',
      'Corruption_C1-A2.png',
      'Corruption_C2-A1.png',
      'Corruption_C2-A2.png',
      'Corruption_D1-A1.png',
      'Corruption_D2-A1.png',
      'Hall_1A-A1.png',
      'Hotel_A1-A1.png',
      'Hotel_A1-A2.png',
      'Hotel_B1-A1.png',
      'Lab_A1-A1.png',
      'Lab_A1-A2.png',
      'Lab_A2-A1.png',
      'Lab_A2-A2.png',
      'Lab_B1-A1.png',
      'Lab_B1-A2.png',
      'Lab_C1-A1.png',
      'Lab_C1-A2.png',
      'Museum_A1-A1.png',
      'Museum_A1-A2.png',
      'Museum_B1-A1.png',
      'Museum_B1-A2.png',
      'Museum_C1-A1.png',
      'Museum_C1-A2.png',
      'Museum_C2-A1.png',
      'Museum_C2-A2.png',
      'Office_A1-A1.png',
      'Office_A1-A2.png',
      'Office_B1-A1.png',
      'Office_B2-A1.png',
    ]
    // Exact bounded list: 41, unique, no query/wildcards, no overlap with the 54.
    expect(basenames41).toHaveLength(41)
    expect(new Set(basenames41).size).toBe(41)
    const set54 = new Set(basenames54)
    expect(set54.size).toBe(54)
    for (const base of basenames41) {
      expect(base).toMatch(/^[A-Za-z0-9_-]+\.png$/)
      expect(base).not.toContain('?')
      expect(base).not.toContain('*')
      expect(set54.has(base)).toBe(false)
    }
    const expected41 = new Set(basenames41.map((b) => `${prefix}${b}`))
    expect(expected41.size).toBe(41)
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      const pathname = new URL(url).pathname
      if (expected41.has(pathname))
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { 'content-type': 'image/png' },
        })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    const paths = result.resources?.map((r) => r.path) ?? []
    for (const path of expected41) {
      expect(calls.filter((u) => u === `https://tetr.io${path}`)).toHaveLength(1)
      expect(paths).toContain(path)
    }
    const byPath = new Map((result.resources ?? []).map((r) => [r.path, r]))
    for (const path of expected41) expect(byPath.get(path)?.contentType).toBe('image/png')
    // Future variations, IDs, query, or inferred ranges are never requested.
    for (const unknown of [
      'https://tetr.io/res/panelsoil/zenith/hx/Arena_Front-A4.png',
      'https://tetr.io/res/panelsoil/zenith/hx/Platform_Front-A2.png',
      'https://tetr.io/res/panelsoil/zenith/hx/Arena_Front-A1.png?v=1',
      'https://tetr.io/res/panelsoil/zenith/hx/Arena_Front-A1.png?token=secret123',
      'https://tetr.io/res/panelsoil/zenith/hx/Unknown_A1-A1.png',
      'https://tetr.io/res/panelsoil/zenith/hx/',
    ])
      expect(calls).not.toContain(unknown)
    // Bounded: 41 plus the other exact candidates stays far under 512.
    expect(calls.length).toBeLessThan(512)
    expect(result.resources!.length).toBeLessThanOrEqual(512)
  })

  test('new 41 keep required and startup first and isolate optional failures to warnings', async () => {
    const prefix = '/res/panelsoil/zenith/hx/'
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><link rel="icon" href="/required.png"><img src="/small.png">',
        )
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js'))
        return new Response('const t=["/res/board-flash.png","/res/tutorial.png"];')
      if (url === 'https://tetr.io/required.png')
        return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } })
      if (url === 'https://tetr.io/small.png')
        return new Response(new Uint8Array([3]), { headers: { 'content-type': 'image/png' } })
      if (url === 'https://tetr.io/res/board-flash.png') return new Response('startup')
      if (url === 'https://tetr.io/res/tutorial.png') return new Response('startup')
      if (url === `https://tetr.io${prefix}Arena_Front-A1.png`)
        return new Response('boom', { status: 500 })
      if (url === `https://tetr.io${prefix}Arena_Front-A2.png`)
        return new Response(new Uint8Array([9]), { headers: { 'content-type': 'text/html' } })
      if (url === `https://tetr.io${prefix}Arena_Front-A3.png`)
        return new Response(null, { status: 302, headers: { location: '/api/private.png' } })
      if (url === `https://tetr.io${prefix}Casino_A1b-A1.png`)
        return new Response(new Uint8Array(2 * 1024 * 1024), {
          headers: { 'content-type': 'image/png' },
        })
      if (url === `https://tetr.io${prefix}Casino_A1b-A2.png`)
        return new Response(new Uint8Array([7]), { headers: { 'content-type': 'image/png' } })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 1024 * 1024,
      fetch,
    })
    const paths = result.resources?.map((r) => r.path) ?? []
    // Required and startup succeed despite trailing optional failures.
    expect(paths).toContain('/required.png')
    expect(paths).toContain('/small.png')
    expect(paths).toContain('/res/board-flash.png')
    expect(paths).toContain(`${prefix}Casino_A1b-A2.png`)
    expect(paths).not.toContain(`${prefix}Arena_Front-A1.png`)
    expect(paths).not.toContain(`${prefix}Arena_Front-A2.png`)
    expect(paths).not.toContain(`${prefix}Arena_Front-A3.png`)
    expect(paths).not.toContain(`${prefix}Casino_A1b-A1.png`)
    // Required and startup stay before the 41 trailing candidates.
    expect(calls.indexOf('https://tetr.io/required.png')).toBeLessThan(
      calls.indexOf(`https://tetr.io${prefix}Casino_A1b-A2.png`),
    )
    expect(calls.indexOf('https://tetr.io/res/board-flash.png')).toBeLessThan(
      calls.indexOf(`https://tetr.io${prefix}Casino_A1b-A2.png`),
    )
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain(`${prefix}Arena_Front-A1.png`)
    expect(warnings).toContain(`${prefix}Arena_Front-A2.png`)
    expect(warnings).toContain(`${prefix}Arena_Front-A3.png`)
    expect(warnings).toContain(`${prefix}Casino_A1b-A1.png`)
    // 404 case stays sanitized (spot-check one trailing 404).
    expect(warnings).toContain(`${prefix}Arena_Front-A1.png`)
    expect(warnings).not.toContain('secret')
    expect(warnings).not.toContain('token=')
    // Invalid redirect target is never fetched.
    expect(calls).not.toContain('https://tetr.io/api/private.png')
  })

  test('new 41 skip without fetch once the aggregate budget is already full', async () => {
    const prefix = '/res/panelsoil/zenith/hx/'
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><link rel="icon" href="/required.png">')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/required.png')
        return new Response(new Uint8Array(1024 * 1024), {
          headers: { 'content-type': 'image/png' },
        })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      maxResourceBytes: 1024 * 1024,
      fetch,
    })
    expect(result.resources?.map((r) => r.path)).toContain('/required.png')
    // Latest source skips the trailing 41 without fetching once total is full.
    // Note: the phase-1 88 list still requests its own 54 hx paths (404s here),
    // so assert the 41 difference paths specifically, not the shared prefix.
    expect(calls).not.toContain(`https://tetr.io${prefix}Arena_Front-A1.png`)
    expect(calls).not.toContain(`https://tetr.io${prefix}Platform_Front-A1.png`)
    expect(result.resources?.map((r) => r.path)).not.toContain(`${prefix}Arena_Front-A1.png`)
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain(`${prefix}Arena_Front-A1.png`)
    expect(warnings).toContain('aggregate size limit')
    expect(warnings).not.toContain('secret')
    expect(warnings).not.toContain('token=')
  })

  test('new 41 are skipped when downloads are disabled and respect count cap; required duplicate fails closed', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      return new Response('missing', { status: 404 })
    }
    const disabled = await downloadClient({ ...options, fetch })
    expect(disabled.resources).toBeUndefined()
    expect(calls).toEqual([
      'https://tetr.io/',
      'https://tetr.io/app.js',
      'https://tetr.io/js/tetrio.js',
    ])
    expect(calls.some((u) => u.includes('/res/panelsoil/zenith/hx/'))).toBe(false)
    // Count cap: fill pending near 512 with synthetic optional extras; the
    // trailing 41 must warn with a resource limit instead of throwing, and the
    // required asset already stored in the first phase stays intact.
    const extraPaths = Array.from({ length: 400 }, (_, i) => `/res/fill${i}.png`)
    const cappedCalls: string[] = []
    const cappedFetch = async (url: string, init?: RequestInit) => {
      cappedCalls.push(url)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><link rel="icon" href="/required.png">')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/required.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
      const pathname = new URL(url).pathname
      if (pathname.startsWith('/res/panelsoil/zenith/hx/'))
        return new Response(new Uint8Array([2]), { headers: { 'content-type': 'image/png' } })
      return new Response('missing', { status: 404 })
    }
    const capped = await downloadClient({
      ...options,
      downloadResources: true,
      extraResourcePaths: extraPaths,
      fetch: cappedFetch,
    })
    expect(capped.resources?.map((r) => r.path)).toContain('/required.png')
    expect(capped.warnings.join('\n')).toContain('resource limit')
    expect(capped.resources!.length).toBeLessThanOrEqual(512)
    expect(cappedCalls.length).toBeLessThanOrEqual(512 + 3)
    // Required duplicate of a 41 path still fails closed on invalid MIME.
    const dupFetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><link rel="icon" href="/res/panelsoil/zenith/hx/Arena_Front-A1.png">',
        )
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/res/panelsoil/zenith/hx/Arena_Front-A1.png')
        return new Response(new Uint8Array([1]), { headers: { 'content-type': 'text/html' } })
      return new Response('missing', { status: 404 })
    }
    let message = ''
    try {
      await downloadClient({ ...options, downloadResources: true, fetch: dupFetch })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/unexpected content type/)
    expect(message).toContain('/res/panelsoil/zenith/hx/Arena_Front-A1.png')
    expect(message).not.toContain('token')
    expect(message).not.toContain('?')
  })

  test('requests the single observed zenith floor1 ogg exactly once with audio/ogg+OggS', async () => {
    const floor = '/res/bgm/zenith/floor1.ogg'
    const calls: string[] = []
    const inits: (RequestInit | undefined)[] = []
    const bytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3])
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(url)
      inits.push(init)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><link rel="icon" href="/required.png">')
      if (url.endsWith('/app.js')) return new Response('const x = 1')
      if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
      if (url === 'https://tetr.io/required.png')
        return new Response(new Uint8Array([9]), { headers: { 'content-type': 'image/png' } })
      if (url === `https://tetr.io${floor}`)
        return new Response(bytes, { headers: { 'content-type': 'audio/ogg; codecs=opus' } })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, downloadResources: true, fetch })
    // Exactly one same-origin request, no query/credentials/secret.
    expect(calls.filter((u) => u === `https://tetr.io${floor}`)).toHaveLength(1)
    expect(calls).not.toContain(`https://tetr.io${floor}?v=1`)
    expect(calls).not.toContain(`https://tetr.io${floor}?token=secret123`)
    for (const init of inits)
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
    // Valid response stored exact (parameters okay, OpusHead not required).
    const stored = result.resources?.find((r) => r.path === floor)
    expect(stored).toBeDefined()
    expect(stored?.url).toBe(`https://tetr.io${floor}`)
    expect(stored?.bodyBase64).toBe(Buffer.from(bytes).toString('base64'))
    expect(stored?.contentType).toBe('audio/ogg; codecs=opus')
    // Required stays before the single candidate, which stays before the 41.
    expect(calls.indexOf('https://tetr.io/required.png')).toBeLessThan(
      calls.indexOf(`https://tetr.io${floor}`),
    )
    expect(calls.indexOf(`https://tetr.io${floor}`)).toBeLessThan(
      calls.indexOf('https://tetr.io/res/panelsoil/zenith/hx/Arena_Front-A1.png'),
    )
    const warnings = result.warnings.join('\n')
    expect(warnings).not.toContain('secret')
    expect(warnings).not.toContain('token=')
  })

  test('floor1 skipped when downloads disabled, game missing, or MIME/magic malformed', async () => {
    const floor = '/res/bgm/zenith/floor1.ogg'
    const gameOk = 'const x = 1'
    // Disabled downloads fetch no resources.
    {
      const calls: string[] = []
      const fetch = async (url: string) => {
        calls.push(url)
        if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response(gameOk)
        return new Response('missing', { status: 404 })
      }
      const disabled = await downloadClient({ ...options, fetch })
      expect(disabled.resources).toBeUndefined()
      expect(calls).toEqual([
        'https://tetr.io/',
        'https://tetr.io/app.js',
        'https://tetr.io/js/tetrio.js',
      ])
      expect(calls.some((u) => u.includes(floor))).toBe(false)
    }
    // No known game bundle: no floor1 fetch.
    {
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({ ...options, downloadResources: true, fetch })
      expect(calls).not.toContain(`https://tetr.io${floor}`)
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
    }
    // Malformed MIME skipped with sanitized warning.
    {
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response(gameOk)
        if (url === `https://tetr.io${floor}`)
          return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), {
            headers: { 'content-type': 'text/html' },
          })
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({ ...options, downloadResources: true, fetch })
      expect(calls.filter((u) => u === `https://tetr.io${floor}`)).toHaveLength(1)
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
      const warnings = result.warnings.join('\n')
      expect(warnings).toContain(floor)
      expect(warnings).not.toContain('secret')
      expect(warnings).not.toContain('token=')
      expect(warnings).not.toContain('?')
    }
    // Malformed magic skipped with sanitized warning (correct MIME, bad bytes).
    {
      const fetch = async (url: string) => {
        if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response(gameOk)
        if (url === `https://tetr.io${floor}`)
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { 'content-type': 'audio/ogg' },
          })
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({ ...options, downloadResources: true, fetch })
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
      expect(result.warnings.join('\n')).toContain(floor)
    }
  })

  test('floor1 500/oversize/budget/count/unsafe redirect never fails required; dedupe keeps required wins', async () => {
    const floor = '/res/bgm/zenith/floor1.ogg'
    const requiredHtml =
      '<script src="/app.js"></script><link rel="icon" href="/required.png"><img src="/small.png">'
    const baseFetch =
      (floorHandler: (url: string) => Response | null) =>
      async (url: string, init?: RequestInit) => {
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/') return new Response(requiredHtml)
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
        if (url === 'https://tetr.io/required.png')
          return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
        if (url === 'https://tetr.io/small.png')
          return new Response(new Uint8Array([2]), { headers: { 'content-type': 'image/png' } })
        if (url === `https://tetr.io${floor}`)
          return floorHandler(url) ?? new Response('missing', { status: 404 })
        return new Response('missing', { status: 404 })
      }
    // 500 failure isolates to a warning; required/small still stored.
    {
      const calls: string[] = []
      const inner = baseFetch(() => new Response('boom', { status: 500 }))
      const wrapped = async (url: string, init?: RequestInit) => {
        calls.push(url)
        return inner(url, init)
      }
      const result = await downloadClient({ ...options, downloadResources: true, fetch: wrapped })
      expect(result.resources?.map((r) => r.path)).toContain('/required.png')
      expect(result.resources?.map((r) => r.path)).toContain('/small.png')
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
      expect(result.warnings.join('\n')).toContain(floor)
      expect(calls.filter((u) => u === `https://tetr.io${floor}`)).toHaveLength(1)
    }
    // Oversize (content-length beyond 8MiB) isolates to a warning.
    {
      const fetch = baseFetch(
        () => new Response(null, { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } }),
      )
      const result = await downloadClient({ ...options, downloadResources: true, fetch })
      expect(result.resources?.map((r) => r.path)).toContain('/required.png')
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
      expect(result.warnings.join('\n')).toContain(floor)
    }
    // Unsafe redirect target is never fetched; required still stored.
    {
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/') return new Response(requiredHtml)
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
        if (url === 'https://tetr.io/required.png') return new Response(new Uint8Array([1]))
        if (url === 'https://tetr.io/small.png') return new Response(new Uint8Array([2]))
        if (url === `https://tetr.io${floor}`)
          return new Response(null, { status: 302, headers: { location: '/api/private.png' } })
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({ ...options, downloadResources: true, fetch })
      expect(result.resources?.map((r) => r.path)).toContain('/required.png')
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
      expect(calls).not.toContain('https://tetr.io/api/private.png')
      expect(result.warnings.join('\n')).toContain(floor)
    }
    // Aggregate budget already full: floor1 skipped without fetch.
    {
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/')
          return new Response(
            '<script src="/app.js"></script><link rel="icon" href="/required.png">',
          )
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
        if (url === 'https://tetr.io/required.png')
          return new Response(new Uint8Array(1024 * 1024), {
            headers: { 'content-type': 'image/png' },
          })
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({
        ...options,
        downloadResources: true,
        maxResourceBytes: 1024 * 1024,
        fetch,
      })
      expect(result.resources?.map((r) => r.path)).toContain('/required.png')
      expect(calls).not.toContain(`https://tetr.io${floor}`)
      expect(result.resources?.map((r) => r.path)).not.toContain(floor)
      const warnings = result.warnings.join('\n')
      expect(warnings).toContain(floor)
      expect(warnings).toContain('aggregate size limit')
      expect(warnings).not.toContain('secret')
    }
    // Count pressure: many extras still keep required; trailing warns instead of throwing.
    {
      const extraPaths = Array.from({ length: 400 }, (_, i) => `/res/fill${i}.png?token=secret${i}`)
      const calls: string[] = []
      const fetch = async (url: string, init?: RequestInit) => {
        calls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/')
          return new Response(
            '<script src="/app.js"></script><link rel="icon" href="/required.png">',
          )
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
        if (url === 'https://tetr.io/required.png')
          return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/png' } })
        if (url === `https://tetr.io${floor}`)
          return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), {
            headers: { 'content-type': 'audio/ogg' },
          })
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({
        ...options,
        downloadResources: true,
        extraResourcePaths: extraPaths,
        fetch,
      })
      expect(result.resources?.map((r) => r.path)).toContain('/required.png')
      expect(result.warnings.join('\n')).toContain('resource limit')
      expect(result.resources!.length).toBeLessThanOrEqual(512)
      expect(calls.length).toBeLessThanOrEqual(512 + 3)
      const warnings = result.warnings.join('\n')
      expect(warnings).not.toContain('secret')
      expect(warnings).not.toContain('token=')
    }
    // Dedupe: optional extra already pending is requested once; required duplicate fails closed.
    {
      const dupCalls: string[] = []
      const dupFetch = async (url: string, init?: RequestInit) => {
        dupCalls.push(url)
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
        if (url === `https://tetr.io${floor}`)
          return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), {
            headers: { 'content-type': 'audio/ogg' },
          })
        return new Response('missing', { status: 404 })
      }
      const deduped = await downloadClient({
        ...options,
        downloadResources: true,
        extraResourcePaths: [floor],
        fetch: dupFetch,
      })
      expect(deduped.resources?.map((r) => r.path)).toContain(floor)
      expect(dupCalls.filter((u) => u === `https://tetr.io${floor}`)).toHaveLength(1)
      // Required duplicate keeps required-wins: invalid MIME throws, never silently warns.
      const requiredFetch = async (url: string) => {
        if (url === 'https://tetr.io/')
          return new Response(`<script src="/app.js"></script><link rel="icon" href="${floor}">`)
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        if (url.endsWith('/js/tetrio.js')) return new Response('const x = 1')
        if (url === `https://tetr.io${floor}`)
          return new Response(new Uint8Array([1]), { headers: { 'content-type': 'text/html' } })
        return new Response('missing', { status: 404 })
      }
      let message = ''
      try {
        await downloadClient({ ...options, downloadResources: true, fetch: requiredFetch })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toMatch(/unexpected content type/)
      expect(message).toContain(floor)
      expect(message).not.toContain('token')
      expect(message).not.toContain('?')
    }
  })

  test('required pending fetch that ignores signal times out within bound with abort', async () => {
    let seenSignal: AbortSignal | undefined
    const fetch = async (_url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      seenSignal = init?.signal as AbortSignal | undefined
      // Ignore the signal and reject late with a different error; the bounded
      // race must still surface the sanitized timeout without an unhandled rejection.
      return new Promise<Response>((_resolve, reject) => {
        setTimeout(() => reject(new Error('late failure')), 80)
      })
    }
    const start = Date.now()
    let message = ''
    try {
      await downloadClient({ ...options, requestTimeoutMs: 30, fetch })
    } catch (error) {
      message = (error as Error).message
    }
    const elapsed = Date.now() - start
    expect(message).toBe('Client download timed out: /')
    expect(message).not.toContain('?')
    expect(elapsed).toBeLessThan(1000)
    expect(seenSignal).toBeInstanceOf(AbortSignal)
    expect(seenSignal?.aborted).toBe(true)
    // Let the late rejection fire; it must already be handled via the race.
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(message).toBe('Client download timed out: /')
  })

  test('optional resource fetch hang warns and continues', async () => {
    const fetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script><img src="/res/foo.png"><img src="/res/ok.png">',
        )
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      if (url === 'https://tetr.io/res/ok.png') return new Response(new Uint8Array([7]))
      if (url === 'https://tetr.io/res/foo.png') return new Promise<Response>(() => {})
      return new Response('missing', { status: 404 })
    }
    const start = Date.now()
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      requestTimeoutMs: 30,
      fetch,
    })
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(1000)
    expect(result.resources?.map((r) => r.path)).toContain('/res/ok.png')
    expect(result.resources?.map((r) => r.path)).not.toContain('/res/foo.png')
    expect(result.warnings.join('\n')).toContain('/res/foo.png')
  })

  test('stalled stream read times out, cancels, and never hangs on unresolved cancel', async () => {
    let cancelCalls = 0
    let releaseCalls = 0
    const fetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') {
        const stalledReader = {
          read: () => new Promise<{ done: boolean; value: Uint8Array }>(() => {}),
          cancel: () => {
            cancelCalls++
            return new Promise<void>(() => {})
          },
          releaseLock: () => {
            releaseCalls++
          },
        }
        return {
          url: '',
          status: 200,
          ok: true,
          headers: { get: () => null },
          body: { getReader: () => stalledReader },
          arrayBuffer: async () => new ArrayBuffer(0),
        } as unknown as Response
      }
      return new Response('missing', { status: 404 })
    }
    const start = Date.now()
    let message = ''
    try {
      await downloadClient({ ...options, requestTimeoutMs: 30, fetch })
    } catch (error) {
      message = (error as Error).message
    }
    const elapsed = Date.now() - start
    expect(message).toBe('Client download timed out: /')
    expect(elapsed).toBeLessThan(1000)
    expect(cancelCalls).toBeGreaterThanOrEqual(1)
    expect(releaseCalls).toBeGreaterThanOrEqual(0)
  })

  test('detached download keeps Bun alive until its timeout settles', async () => {
    const modulePath = new URL('./client.ts', import.meta.url).pathname
    const program = `
      import { downloadClient } from ${JSON.stringify(modulePath)};
      downloadClient({ localOrigin: 'https://localhost:3000', requestTimeoutMs: 25,
        fetch: () => new Promise(() => {})
      }).then(() => console.log('unexpected success'), error => console.log('TIMEOUT:' + error.message));
    `
    const child = Bun.spawn([process.execPath, '-e', program], { stdout: 'pipe', stderr: 'pipe' })
    const [output, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exitCode).toBe(0)
    expect(stderr).toBe('')
    expect(output.trim()).toBe('TIMEOUT:Client download timed out: /')
  })

  test('cancelling a stalled optional stream cannot store its partial bytes', async () => {
    let cancelled = 0
    let pulls = 0
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/partial.png?token=secret">')
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.includes('/partial.png')) {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (++pulls === 1) controller.enqueue(new Uint8Array([1, 2, 3]))
            else return new Promise<void>(() => {})
          },
          cancel() {
            cancelled++
          },
        })
        return new Response(stream)
      }
      return new Response(null, { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      requestTimeoutMs: 30,
      fetch,
    })
    expect(pulls).toBeGreaterThanOrEqual(2)
    expect(cancelled).toBe(1)
    expect(result.resources?.map((r) => r.path)).not.toContain('/partial.png?token=secret')
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('Optional resource unavailable: /partial.png')
    expect(warnings).not.toContain('not found')
    expect(warnings).not.toContain('secret')
    expect(warnings).not.toContain('token')
  })

  test('oversized optional stream rejects size error without awaiting cancellation', async () => {
    let cancelled = 0
    const fetch = async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js"></script><img src="/big.png?token=secret">')
      if (url.endsWith('/app.js')) return new Response('const x=1')
      if (url.includes('/big.png'))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1))
            },
            cancel() {
              cancelled++
              return new Promise<void>(() => {})
            },
          }),
        )
      return new Response(null, { status: 404 })
    }
    const start = Date.now()
    let message = ''
    try {
      await downloadClient({ ...options, downloadResources: true, requestTimeoutMs: 5000, fetch })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe('Client resource too large: /big.png')
    expect(cancelled).toBe(1)
    expect(Date.now() - start).toBeLessThan(3000)
    expect(message).not.toContain('secret')
  })

  test('missing declared RCD MIME skips optional and rejects required candidate', async () => {
    const makeFetch = (required: boolean) => async (url: string) => {
      if (url === 'https://tetr.io/')
        return new Response(
          '<script src="/app.js"></script>' +
            (required ? '<link rel="icon" href="/res/bgm/zenith.rcd">' : ''),
        )
      if (url.endsWith('/app.js') || url.endsWith('/js/tetrio.js')) return new Response('const x=1')
      if (url.endsWith('/res/bgm/zenith.rcd')) return new Response(new Uint8Array([1, 2]))
      return new Response(null, { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      fetch: makeFetch(false),
    })
    expect(result.resources?.map((r) => r.path)).not.toContain('/res/bgm/zenith.rcd')
    expect(result.warnings.join('\n')).toContain(
      'Optional resource skipped: unexpected content type: /res/bgm/zenith.rcd',
    )
    await expect(
      downloadClient({ ...options, downloadResources: true, fetch: makeFetch(true) }),
    ).rejects.toThrow('Client resource has unexpected content type: /res/bgm/zenith.rcd')
  })

  test('one deadline covers redirect hops and stalled arrayBuffer fallback', async () => {
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
    const signals: AbortSignal[] = []
    const redirectFetch = async (url: string, init?: RequestInit) => {
      signals.push(init!.signal as AbortSignal)
      if (url === 'https://tetr.io/') {
        await delay(20)
        return new Response(null, {
          status: 302,
          headers: { location: '/index.html?token=secret' },
        })
      }
      await delay(35)
      return new Response('<script src="/app.js"></script>')
    }
    await expect(
      downloadClient({ ...options, requestTimeoutMs: 40, fetch: redirectFetch }),
    ).rejects.toThrow('Client download timed out: /')
    expect(signals).toHaveLength(2)
    expect(signals[0]).toBe(signals[1])
    expect(signals[0].aborted).toBe(true)
    // Allow the losing redirect request to settle while the race observes it.
    await delay(40)

    const fallbackFetch = async () =>
      ({
        url: '',
        status: 200,
        ok: true,
        headers: new Headers(),
        body: null,
        arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
      }) as unknown as Response
    await expect(
      downloadClient({ ...options, requestTimeoutMs: 25, fetch: fallbackFetch }),
    ).rejects.toThrow('Client download timed out: /')
  })

  test('successful and redirect fetches clean up deadlines without late aborts', async () => {
    const signals: AbortSignal[] = []
    const fetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      signals.push(init?.signal as AbortSignal)
      if (url === 'https://tetr.io/')
        return new Response(null, { status: 302, headers: { location: '/index.html' } })
      if (url === 'https://tetr.io/index.html')
        return new Response('<script src="/app.js"></script>')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('missing', { status: 404 })
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({ ...options, requestTimeoutMs: 50, fetch })
    expect(result.scripts.map((s) => s.path)).toContain('/app.js')
    expect(signals.length).toBeGreaterThanOrEqual(3)
    for (const signal of signals) {
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(signal.aborted).toBe(false)
    }
    // Wait past the deadline: cleared timers must never abort late.
    await new Promise((resolve) => setTimeout(resolve, 120))
    for (const signal of signals) expect(signal.aborted).toBe(false)
  })

  test('pathological requestTimeoutMs values reject before any fetch', async () => {
    for (const value of [
      0,
      24,
      60001,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      null,
      '30',
    ]) {
      let calls = 0
      const fetch = async () => {
        calls++
        return new Response('missing', { status: 404 })
      }
      await expect(
        downloadClient({ ...options, requestTimeoutMs: value as number, fetch }),
      ).rejects.toThrow('requestTimeoutMs')
      expect(calls).toBe(0)
    }
    // Boundaries are accepted and reach fetch.
    for (const value of [25, 60000]) {
      const fetch = async (url: string, init?: RequestInit) => {
        expect({
          ...init,
          signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
        }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
        if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
        if (url.endsWith('/app.js')) return new Response('const x = 1')
        return new Response('missing', { status: 404 })
      }
      const result = await downloadClient({ ...options, requestTimeoutMs: value, fetch })
      expect(result.scripts.map((s) => s.path)).toContain('/app.js')
    }
  })

  test('timeout errors and warnings never leak user-provided query tokens', async () => {
    // Required timeout with a query-bearing script URL throws pathname-only.
    const requiredFetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/')
        return new Response('<script src="/app.js?token=secretABC"></script>')
      if (url === 'https://tetr.io/app.js?token=secretABC') return new Promise<Response>(() => {})
      return new Response('missing', { status: 404 })
    }
    let message = ''
    try {
      await downloadClient({ ...options, requestTimeoutMs: 30, fetch: requiredFetch })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe('Client download timed out: /app.js')
    expect(message).not.toContain('secretABC')
    expect(message).not.toContain('token')
    expect(message).not.toContain('?')
    // Optional timeout with a query-bearing extra path warns pathname-only.
    const optionalFetch = async (url: string, init?: RequestInit) => {
      expect({
        ...init,
        signal: init?.signal instanceof AbortSignal ? 'signal' : init?.signal,
      }).toEqual({ redirect: 'manual', credentials: 'omit', signal: 'signal' })
      if (url === 'https://tetr.io/') return new Response('<script src="/app.js"></script>')
      if (url === 'https://tetr.io/app.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/js/tetrio.js') return new Response('const x = 1')
      if (url === 'https://tetr.io/res/gone.png?token=secret999')
        return new Promise<Response>(() => {})
      return new Response('missing', { status: 404 })
    }
    const result = await downloadClient({
      ...options,
      downloadResources: true,
      requestTimeoutMs: 30,
      extraResourcePaths: ['/res/gone.png?token=secret999'],
      fetch: optionalFetch,
    })
    expect(result.resources?.map((r) => r.path)).not.toContain('/res/gone.png?token=secret999')
    const warnings = result.warnings.join('\n')
    expect(warnings).toContain('/res/gone.png')
    expect(warnings).not.toContain('secret999')
    expect(warnings).not.toContain('token')
    expect(warnings).not.toContain('?token')
  })
})

describe('patchQuickPlayResultFallback', () => {
  const minimal =
    'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
  const replacement =
    'new Promise((resolve=>{t._submitResolve=resolve;if(location.hostname==="127.0.0.1"&&e?.options?.zenith===true)setTimeout(()=>{if(t._submitResolve!==resolve)return;const x=e.replay?.results;if(x?.stats&&x?.aggregatestats)t.HasSubmitted({xp:0,ranks:null,ally:null,submitted:false,record:{gamemode:"zenith",results:x,extras:{zenith:{mods:e.options.zenith_mods??[],peakPos:0,finalPos:0}}}})},1000)}))'

  function loadEr(
    code: string,
    location: { hostname: string },
    setTimeoutFn: (cb: () => void, ms: number) => unknown,
  ): (e: unknown, t: unknown) => Promise<unknown> {
    const factory = new Function('location', 'setTimeout', `${code}\nreturn er;`) as (
      loc: unknown,
      st: unknown,
    ) => (e: unknown, t: unknown) => Promise<unknown>
    return factory(location, setTimeoutFn)
  }

  test('applies the single Promise replacement inside async er(e,t)', () => {
    const result = patchQuickPlayResultFallback(minimal)
    expect(result.applied).toBe(true)
    expect(result.code).toBe(minimal.replace('new Promise((e=>{t._submitResolve=e}))', replacement))
    expect(result.code).toContain('await ' + replacement)
    expect(result.code).toContain('location.hostname==="127.0.0.1"')
    expect(result.code).toContain('submitted:false')
    // The target is gone, so a second pass must not apply.
    expect(patchQuickPlayResultFallback(result.code).applied).toBe(false)
    expect(patchQuickPlayResultFallback(result.code).code).toBe(result.code)
  })

  test('recognizes the 20261129 Zenith result handler and only replaces its Promise', () => {
    const wait = 'new Promise((e=>{t._submitResolve=e}))'
    const source =
      'async function ir(e,t){sr.TRANSITION_LOCK=!0,document.body.classList.add("multiplextransitionlock"),t._Refresh();' +
      `const n=Date.now(),s=await ${wait};s.stats&&ni.setZenithStats(s.stats),t.lastZenith=s,` +
      'await new Promise((e=>ni.setUnsafeTimeout(e,n+1500-Date.now())));return s}'
    const patched = patchQuickPlayResultFallback(source)
    expect(patched).toEqual({ applied: true, code: source.replace(wait, replacement) })
    for (const variant of [
      patched.code,
      minimal.replace('er(e,t)', 'ir(e,t)'),
      source.replace('ir(e,t)', 'is(e,t)'),
      source.replace('t._Refresh()', 't.other()'),
      source.replace('t.lastZenith=s', 't.other=s'),
      source.replace('_submitResolve=e', '_submitResolve = e'),
      source + 'async function other(e,t){return await ' + wait + '}',
      source + '{async function ir(e,t){}}',
      source + minimal,
    ]) {
      expect(patchQuickPlayResultFallback(variant)).toEqual({ applied: false, code: variant })
    }
    const legacy = minimal + 'async function ir(e,t){return t}'
    expect(patchQuickPlayResultFallback(legacy)).toEqual({
      applied: true,
      code: legacy.replace(wait, replacement),
    })
  })

  test('rejects near misses without changing text', () => {
    const variants = [
      // Not async.
      'function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Wrong name.
      'async function es(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Wrong params.
      'async function er(a,b){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      'async function er(e){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      'async function er(e,t,u){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Not a declaration.
      'const er=async(e,t)=>{const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Same AST shape but different original text (spacing / semicolon / executor name).
      'async function er(e,t){const s=await new Promise((e => {t._submitResolve=e}));return s}',
      'async function er(e,t){const s=await new Promise((e=>{t._submitResolve = e}));return s}',
      'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e;}));return s}',
      'async function er(e,t){const s=await new Promise((r=>{t._submitResolve=r}));return s}',
      // Missing await.
      'async function er(e,t){const s=new Promise((e=>{t._submitResolve=e}));return s}',
      // Unparsable.
      'async function er(e,t){const s=await new Promise((e=>{',
    ]
    for (const source of variants) {
      const result = patchQuickPlayResultFallback(source)
      expect(result.applied).toBe(false)
      expect(result.code).toBe(source)
    }
  })

  test('rejects duplicates and leaves other functions alone', () => {
    const twiceInside =
      'async function er(e,t){const a=await new Promise((e=>{t._submitResolve=e}));const b=await new Promise((e=>{t._submitResolve=e}));return b}'
    expect(patchQuickPlayResultFallback(twiceInside).applied).toBe(false)
    expect(patchQuickPlayResultFallback(twiceInside).code).toBe(twiceInside)
    const twiceFunctions =
      'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
    expect(patchQuickPlayResultFallback(twiceFunctions).applied).toBe(false)
    const otherFunction =
      minimal +
      'async function other(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
    const otherResult = patchQuickPlayResultFallback(otherFunction)
    expect(otherResult.applied).toBe(false)
    expect(otherResult.code).toBe(otherFunction)
  })

  test('ignores the target inside comments and string literals', () => {
    const commentOnly =
      '// await new Promise((e=>{t._submitResolve=e}))\nasync function er(e,t){return 1}'
    expect(patchQuickPlayResultFallback(commentOnly).applied).toBe(false)
    const stringOnly =
      'async function er(e,t){const s="await new Promise((e=>{t._submitResolve=e}))";return s}'
    const stringResult = patchQuickPlayResultFallback(stringOnly)
    expect(stringResult.applied).toBe(false)
    expect(stringResult.code).toBe(stringOnly)
    const blockComment = '/* await new Promise((e=>{t._submitResolve=e})) */\n' + minimal
    const blockResult = patchQuickPlayResultFallback(blockComment)
    // The real target still applies exactly once; the comment text is untouched.
    expect(blockResult.applied).toBe(true)
    expect(
      blockResult.code.startsWith('/* await new Promise((e=>{t._submitResolve=e})) */\n'),
    ).toBe(true)
    expect(blockResult.code).toContain(replacement)
  })

  test('local fallback reuses real e.replay.results with submitted:false', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results = { stats: { score: 7 }, aggregatestats: { pieces: 9 }, marker: 'real' }
    const e = { options: { zenith: true, zenith_mods: ['glass'] }, replay: { results } }
    let timer: { cb: () => void; ms: number } | null = null
    const fakeSetTimeout = ((cb: () => void, ms: number) => {
      timer = { cb, ms }
      return 0 as unknown
    }) as unknown as (cb: () => void, ms: number) => unknown
    const calls: unknown[] = []
    const t = {
      _submitResolve: null as null | ((value: unknown) => void),
      HasSubmitted(value: unknown) {
        calls.push(value)
        this._submitResolve?.(value)
        this._submitResolve = null
      },
    }
    const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
    const pending = er(e, t)
    expect(typeof t._submitResolve).toBe('function')
    expect(timer).not.toBeNull()
    expect(timer!.ms).toBe(1000)
    timer!.cb()
    expect(calls).toHaveLength(1)
    const submitted = calls[0] as {
      submitted: boolean
      record: { gamemode: string; results: unknown; extras: { zenith: { mods: unknown } } }
    }
    expect(submitted.submitted).toBe(false)
    expect(submitted.record.gamemode).toBe('zenith')
    // Real local data flows through by identity; nothing is hardcoded.
    expect(submitted.record.results).toBe(results)
    expect((submitted.record.results as typeof results).stats).toBe(results.stats)
    expect(submitted.record.extras.zenith.mods).toEqual(['glass'])
    expect(await pending).toBe(submitted)
    expect(t._submitResolve).toBeNull()
  })

  test('fallback respects an earlier server response and stays quiet off 127.0.0.1', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results = { stats: {}, aggregatestats: {} }
    const makeHarness = (hostname: string, zenith: boolean) => {
      let timer: { cb: () => void; ms: number } | null = null
      const fakeSetTimeout = ((cb: () => void, ms: number) => {
        timer = { cb, ms }
        return 0 as unknown
      }) as unknown as (cb: () => void, ms: number) => unknown
      const calls: unknown[] = []
      const t = {
        _submitResolve: null as null | ((value: unknown) => void),
        HasSubmitted(value: unknown) {
          calls.push(value)
        },
      }
      const e = { options: { zenith }, replay: { results } }
      const er = loadEr(patched.code, { hostname }, fakeSetTimeout)
      return { timer: () => timer, calls, t, e, er }
    }
    // Server wins: resolve and clear before the 1s timer fires.
    {
      const h = makeHarness('127.0.0.1', true)
      const pending = h.er(h.e, h.t)
      const resolve = h.t._submitResolve
      expect(typeof resolve).toBe('function')
      const serverValue = { server: true }
      resolve!(serverValue)
      h.t._submitResolve = null
      h.timer()!.cb()
      expect(h.calls).toHaveLength(0)
      expect(await pending).toBe(serverValue)
    }
    // Official hostname never arms the timer.
    {
      const h = makeHarness('tetr.io', true)
      const pending = h.er(h.e, h.t)
      // Let the microtask run so the executor has executed.
      await Promise.resolve()
      await Promise.resolve()
      expect(h.timer()).toBeNull()
      expect(h.calls).toHaveLength(0)
      h.t._submitResolve?.(null)
      await pending
    }
    // Non-zenith practice never arms the timer.
    {
      const h = makeHarness('127.0.0.1', false)
      const pending = h.er(h.e, h.t)
      await Promise.resolve()
      await Promise.resolve()
      expect(h.timer()).toBeNull()
      expect(h.calls).toHaveLength(0)
      h.t._submitResolve?.(null)
      await pending
    }
    // Results without stats never submit.
    {
      let timer: { cb: () => void; ms: number } | null = null
      const fakeSetTimeout = ((cb: () => void, ms: number) => {
        timer = { cb, ms }
        return 0 as unknown
      }) as unknown as (cb: () => void, ms: number) => unknown
      const calls: unknown[] = []
      const t = {
        _submitResolve: null as null | ((value: unknown) => void),
        HasSubmitted(value: unknown) {
          calls.push(value)
        },
      }
      const e = { options: { zenith: true }, replay: { results: { stats: {} } } }
      const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
      const pending = er(e, t)
      expect(timer).not.toBeNull()
      timer!.cb()
      expect(calls).toHaveLength(0)
      t._submitResolve?.(null)
      await pending
    }
  })

  test('stale timer after a server-completed first run cannot complete the next run', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results1 = { stats: { score: 1 }, aggregatestats: { pieces: 11 }, marker: 'first' }
    const results2 = { stats: { score: 2 }, aggregatestats: { pieces: 22 }, marker: 'second' }
    const e1 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results1 } }
    const e2 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results2 } }
    const timers: { cb: () => void; ms: number }[] = []
    const fakeSetTimeout = ((cb: () => void, ms: number) => {
      timers.push({ cb, ms })
      return timers.length as unknown
    }) as unknown as (cb: () => void, ms: number) => unknown
    const calls: unknown[] = []
    const t = {
      _submitResolve: null as null | ((value: unknown) => void),
      HasSubmitted(value: unknown) {
        calls.push(value)
        this._submitResolve?.(value)
        this._submitResolve = null
      },
    }
    const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
    // Defensive synthetic fence only: no claim the real client reuses one
    // controller across runs or that this browser race was observed.
    const pending1 = er(e1, t)
    const resolve1 = t._submitResolve
    expect(typeof resolve1).toBe('function')
    const serverValue = { server: true }
    resolve1!(serverValue)
    t._submitResolve = null
    expect(await pending1).toBe(serverValue)
    const pending2 = er(e2, t)
    const resolve2 = t._submitResolve
    expect(typeof resolve2).toBe('function')
    expect(resolve2).not.toBe(resolve1)
    expect(timers).toHaveLength(2)
    expect(timers[0].ms).toBe(1000)
    expect(timers[1].ms).toBe(1000)
    // Stale first timer must not complete the newer pending run.
    timers[0].cb()
    expect(calls).toHaveLength(0)
    let settled2 = false
    void pending2.then(
      () => {
        settled2 = true
      },
      () => {
        settled2 = true
      },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(settled2).toBe(false)
    expect(t._submitResolve).toBe(resolve2)
    // Current timer completes exactly one local fallback for the second results.
    timers[1].cb()
    expect(calls).toHaveLength(1)
    const submitted = calls[0] as { submitted: boolean; record: { results: unknown } }
    expect(submitted.submitted).toBe(false)
    expect(submitted.record.results).toBe(results2)
    expect(await pending2).toBe(submitted)
    expect(t._submitResolve).toBeNull()
    // Duplicate firing after the clearing HasSubmitted stays quiet.
    timers[1].cb()
    expect(calls).toHaveLength(1)
  })

  test('stale timer from an unresolved first run cannot complete the next run', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results1 = { stats: { score: 1 }, aggregatestats: { pieces: 11 }, marker: 'first' }
    const results2 = { stats: { score: 2 }, aggregatestats: { pieces: 22 }, marker: 'second' }
    const e1 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results1 } }
    const e2 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results2 } }
    const timers: { cb: () => void; ms: number }[] = []
    const fakeSetTimeout = ((cb: () => void, ms: number) => {
      timers.push({ cb, ms })
      return timers.length as unknown
    }) as unknown as (cb: () => void, ms: number) => unknown
    const calls: unknown[] = []
    const t = {
      _submitResolve: null as null | ((value: unknown) => void),
      HasSubmitted(value: unknown) {
        calls.push(value)
        this._submitResolve?.(value)
        this._submitResolve = null
      },
    }
    const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
    // Same defensive synthetic setup: one shared controller, two overlapping runs.
    const pending1 = er(e1, t)
    const resolve1 = t._submitResolve
    expect(typeof resolve1).toBe('function')
    const pending2 = er(e2, t)
    const resolve2 = t._submitResolve
    expect(typeof resolve2).toBe('function')
    expect(resolve2).not.toBe(resolve1)
    expect(timers).toHaveLength(2)
    // Stale first timer must not resolve the second run with first results.
    timers[0].cb()
    expect(calls).toHaveLength(0)
    let settled2 = false
    void pending2.then(
      () => {
        settled2 = true
      },
      () => {
        settled2 = true
      },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(settled2).toBe(false)
    expect(t._submitResolve).toBe(resolve2)
    // Explicit cleanup of the orphaned first run so the test never hangs.
    resolve1!(null)
    await pending1
    expect(calls).toHaveLength(0)
    // Current timer completes exactly one local fallback for the second results.
    timers[1].cb()
    expect(calls).toHaveLength(1)
    const submitted = calls[0] as { submitted: boolean; record: { results: unknown } }
    expect(submitted.submitted).toBe(false)
    expect(submitted.record.results).toBe(results2)
    expect(await pending2).toBe(submitted)
    expect(t._submitResolve).toBeNull()
    // Duplicate firing after the clearing HasSubmitted stays quiet.
    timers[1].cb()
    expect(calls).toHaveLength(1)
  })
})
