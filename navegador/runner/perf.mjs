// Desempenho de página: medida com diagnóstico, simulação de rede e CPU,
// estatística de várias amostras, orçamento e comparação com uma medida
// anterior. Usado pelo tb-perf (medir uma URL a sério) e pelo tb-run
// (--desempenho, perf(), --rede/--cpu, --orcamento).
//
// Tudo sai da própria página (Performance API: navigation/resource timing,
// LCP, layout-shift, event timing, Long Animation Frames) e do CDP (rede, CPU,
// cobertura, heap). Limites "bom / precisa melhorar" do Google:
// https://web.dev/articles/vitals. TBT é aproximado (soma do que passou de
// 50 ms nas tarefas longas desde o carregamento).

import fs from 'node:fs'

export const LIMITS = {
  LCP: [2500, 4000],
  FCP: [1800, 3000],
  CLS: [0.1, 0.25],
  INP: [200, 500],
  TTFB: [800, 1800],
  TBT: [200, 600],
}

// Perfis de rede (kbit/s e ms de latência por requisição), os do DevTools e
// do Lighthouse em modo "devtools".
export const NETWORKS = {
  '4g': { label: '4G lento (o do Lighthouse celular)', latency: 562.5, down: 1474.56, up: 675 },
  '3g': { label: '3G lento', latency: 2000, down: 400, up: 400 },
  wifi: { label: 'wifi/cabo (o do Lighthouse desktop)', latency: 40, down: 10240, up: 10240 },
}

// Envio de evento dos pixels de anúncio/analytics (o script carrega, o
// evento não sai): medir checkout de terceiro sem sujar os dados do produtor.
export const PIXEL_URLS = [
  '*facebook.com/tr*', '*facebook.com/*/events*', '*google-analytics.com/*collect*', '*analytics.google.com/*collect*',
  '*googletagmanager.com/*collect*', '*doubleclick.net/*', '*googleadservices.com/*', '*google.com/pagead/*',
  '*analytics.tiktok.com/api/*', '*clarity.ms/collect*', '*hotjar.io/*', '*kwai*/*track*', '*pinterest.com/v3/*', '*t.co/i/adsct*',
]

// --- simulação de rede e CPU, cache frio ---

/**
 * Liga as condições na aba (sessão CDP própria, que fica aberta até o undo:
 * fechar a sessão desfaz a emulação). Devolve { undo, label }.
 */
export async function throttle(page, { network = null, cpu = null, cold = false, noPixel = false } = {}) {
  if (!network && !(cpu > 1) && !cold && !noPixel) return { undo: async () => {}, label: null }
  const net = network ? NETWORKS[network] : null
  if (network && !net) throw new Error(`--rede ${network}: use ${Object.keys(NETWORKS).join(', ')}`)
  const cdp = await page.context().newCDPSession(page)
  const parts = []
  if (net || cold || noPixel) await cdp.send('Network.enable')
  if (noPixel) {
    await cdp.send('Network.setBlockedURLs', { urls: PIXEL_URLS })
    parts.push('sem enviar pixel')
  }
  if (net) {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: net.latency,
      downloadThroughput: (net.down * 1024) / 8, uploadThroughput: (net.up * 1024) / 8,
    })
    parts.push(`rede ${net.label}`)
  }
  if (cpu > 1) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })
    parts.push(`CPU ${cpu}x mais lenta`)
  }
  if (cold) {
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
    await cdp.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {})
    parts.push('cache frio')
  }
  const undo = async () => {
    if (net) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {})
    if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
    if (noPixel) await cdp.send('Network.setBlockedURLs', { urls: [] }).catch(() => {})
    if (cold) {
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {})
      await cdp.send('Network.setBypassServiceWorker', { bypass: false }).catch(() => {})
    }
    await cdp.detach().catch(() => {})
  }
  return { undo, label: parts.join(' · ') }
}

// --- peso de verdade, pela rede do navegador ---
//
// A Performance API dá 0 byte pra arquivo de outro domínio sem
// Timing-Allow-Origin (quase todo CDN e terceiro). O CDP vê os bytes que
// passaram no fio: o tb-perf usa isto pro peso e deixa a página só pros tempos.

const CDP_KIND = { Script: 'js', Stylesheet: 'css', Image: 'img', Font: 'font', XHR: 'api', Fetch: 'api', EventSource: 'api', Media: 'media', Document: 'doc', Ping: 'api' }
const siteOf = h => h.split('.').slice(/\.(com|net|org|gov|edu|co)\.[a-z]{2}$/.test(h) ? -3 : -2).join('.')

export async function netRecorder(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  let reqs = new Map()
  cdp.on('Network.responseReceived', e => {
    const r = reqs.get(e.requestId) ?? {}
    const h = Object.fromEntries(Object.entries(e.response.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    reqs.set(e.requestId, { ...r, url: e.response.url, type: e.type, status: e.response.status, encoding: h['content-encoding'] ?? '', cached: e.response.fromDiskCache || e.response.fromServiceWorker || e.response.fromPrefetchCache })
  })
  cdp.on('Network.loadingFinished', e => {
    const r = reqs.get(e.requestId)
    if (r) r.bytes = e.encodedDataLength
  })
  return {
    reset() { reqs = new Map() },
    /** Resumo do que passou desde o reset; pageUrl decide o que é terceiro. */
    summary(pageUrl) {
      let mine = ''
      try { mine = siteOf(new URL(pageUrl).hostname) } catch {}
      const byType = {}
      const third = { n: 0, bytes: 0, hosts: {} }
      const list = []
      for (const r of reqs.values()) {
        if (!r.url || r.url.startsWith('data:')) continue
        const kind = CDP_KIND[r.type] ?? 'outro'
        const b = r.bytes ?? 0
        const t = (byType[kind] ??= { n: 0, bytes: 0 })
        t.n += 1
        t.bytes += b
        let host = ''
        try { host = new URL(r.url).hostname } catch {}
        if (host && mine && siteOf(host) !== mine) {
          third.n += 1
          third.bytes += b
          third.hosts[host] = (third.hosts[host] ?? 0) + b
        }
        list.push({ u: shortUrl(r.url), kind, bytes: b, encoding: r.encoding, status: r.status })
      }
      // Sem compressão pelo cabeçalho de verdade (o navegador relata errado às vezes).
      const TEXT = new Set(['js', 'css', 'doc', 'api'])
      const uncompressed = list
        .filter(x => TEXT.has(x.kind) && x.status === 200 && !x.encoding && x.bytes > 20 * 1024)
        .sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(x => ({ u: x.kind === 'doc' ? '(documento HTML)' : x.u, bytes: x.bytes }))
      const sum = k => byType[k]?.bytes ?? 0
      return {
        requests: list.length,
        transfer: list.reduce((a, x) => a + x.bytes, 0),
        js: sum('js'), css: sum('css'), img: sum('img'), font: sum('font'), third: third.bytes,
        byType,
        thirdInfo: { n: third.n, bytes: third.bytes, hosts: Object.entries(third.hosts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h, b]) => ({ h, bytes: b })) },
        heaviest: [...list].sort((a, b) => b.bytes - a.bytes).slice(0, 5).filter(x => x.bytes > 0).map(({ u, kind, bytes }) => ({ u, kind, bytes })),
        uncompressed,
      }
    },
    async stop() { await cdp.detach().catch(() => {}) },
  }
}

/** Troca o peso medido pela página (incompleto) pelo da rede. */
export function withNetwork(m, net) {
  if (!m || !net || !net.requests) return m
  const { byType, thirdInfo, heaviest, uncompressed, ...totals } = net
  const keep = m.diag?.byType ?? {}
  return {
    ...m,
    ...totals,
    weightFrom: 'rede',
    diag: m.diag && {
      ...m.diag,
      byType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, { ...keep[k], ...v }])),
      third: thirdInfo,
      heaviest,
      uncompressed,
      opaque: 0,
    },
  }
}

// --- medida (roda dentro da página) ---

// Instalado na primeira medida: o buffer do navegador só guarda interações de
// 104 ms pra cima, este observador pega as de 16 ms pra cima dali em diante
// (as do roteiro) e guarda a pior com alvo e fases.
function pageMeasure() {
  if (!window.__tbInp) {
    window.__tbInp = { worst: null, count: 0 }
    try {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          if (!e.interactionId) continue
          window.__tbInp.count += 1
          if (!window.__tbInp.worst || e.duration > window.__tbInp.worst.duration) window.__tbInp.worst = e
        }
      }).observe({ type: 'event', durationThreshold: 16 })
    } catch {}
  }
  const observe = (type, extra = {}) => new Promise(resolve => {
    const got = []
    try {
      const po = new PerformanceObserver(list => got.push(...list.getEntries()))
      po.observe({ type, buffered: true, ...extra })
      setTimeout(() => { try { got.push(...po.takeRecords()) } catch {} po.disconnect(); resolve(got) }, 80)
    } catch {
      resolve(got)
    }
  })
  const desc = el => {
    if (!el || !el.tagName) return null
    let s = el.tagName.toLowerCase()
    if (el.id) s += `#${el.id.length > 28 ? `${el.id.slice(0, 27)}…` : el.id}`
    else if (el.classList && el.classList.length) s += `.${[...el.classList].slice(0, 2).join('.')}`
    const text = String(el.getAttribute?.('aria-label') || el.alt || el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 40)
    return text ? `${s} "${text}"` : s
  }
  const short = u => {
    try {
      const x = new URL(u, location.href)
      const p = x.host === location.host ? x.pathname : `${x.host}${x.pathname}`
      return p.length > 70 ? `${p.slice(0, 24)}…${p.slice(-45)}` : p
    } catch {
      return String(u).slice(0, 70)
    }
  }
  const site = h => h.split('.').slice(/\.(com|net|org|gov|edu|co)\.[a-z]{2}$/.test(h) ? -3 : -2).join('.')
  const mySite = site(location.hostname)
  const kindOf = r => {
    const u = r.name.split(/[?#]/)[0].toLowerCase()
    const it = r.initiatorType
    if (/\.(m?js)$/.test(u)) return 'js'
    if (/\.css$/.test(u)) return 'css'
    if (/\.(woff2?|ttf|otf|eot)$/.test(u)) return 'font'
    if (/\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)$/.test(u)) return 'img'
    if (/\.(mp4|webm|m3u8|mp3|ogg|mov)$/.test(u) || it === 'video' || it === 'audio') return 'media'
    if (it === 'fetch' || it === 'xmlhttprequest' || it === 'beacon') return 'api'
    if (it === 'script') return 'js'
    if (it === 'img' || it === 'image') return 'img'
    if (it === 'link' && /css/.test(u)) return 'css'
    return 'outro'
  }

  return Promise.all(['largest-contentful-paint', 'layout-shift', 'longtask', 'long-animation-frame', 'event'].map(t =>
    observe(t, t === 'event' ? { durationThreshold: 16 } : {}),
  )).then(([lcps, shifts, longtasks, loafs, events]) => {
    const nav = performance.getEntriesByType('navigation')[0]
    const resources = performance.getEntriesByType('resource')
    const fcp = performance.getEntriesByName('first-contentful-paint')[0]
    const ttfb = nav ? Math.max(0, nav.responseStart) : null

    // LCP: elemento, fases e o que costuma atrasar.
    let lcp = null
    const lcpE = lcps[lcps.length - 1]
    if (lcpE) {
      const el = lcpE.element
      const r = lcpE.url ? resources.find(x => x.name === lcpE.url) : null
      const t = lcpE.startTime
      const t0 = ttfb ?? 0
      const reqStart = r ? (r.requestStart || r.startTime) : null
      lcp = {
        el: desc(el) ?? '(elemento removido)',
        url: lcpE.url ? short(lcpE.url) : null,
        phases: r
          ? { ttfb: t0, espera: Math.max(0, reqStart - t0), download: Math.max(0, r.responseEnd - reqStart), render: Math.max(0, t - Math.max(r.responseEnd, t0)) }
          : { ttfb: t0, render: Math.max(0, t - t0) },
        lazy: el?.getAttribute?.('loading') === 'lazy',
        priority: el?.getAttribute?.('fetchpriority') ?? null,
        preloaded: lcpE.url ? [...document.querySelectorAll('link[rel=preload]')].some(l => l.href === lcpE.url) : null,
        viaCss: r?.initiatorType === 'css',
      }
      for (const k of Object.keys(lcp.phases)) lcp.phases[k] = Math.round(lcp.phases[k])
    }

    // CLS: a pior janela de sessão (até 5 s, intervalos menores que 1 s) e
    // quem se mexeu nela.
    let cls = 0
    let win = 0
    let first = 0
    let last = 0
    let winEntries = []
    let worstWin = []
    for (const e of shifts) {
      if (e.hadRecentInput) continue
      if (win && e.startTime - last < 1000 && e.startTime - first < 5000) { win += e.value; winEntries.push(e) }
      else { win = e.value; first = e.startTime; winEntries = [e] }
      last = e.startTime
      if (win > cls) { cls = win; worstWin = [...winEntries] }
    }
    const culprits = new Map()
    for (const e of worstWin) {
      const srcs = e.sources?.length ? e.sources : [{ node: null }]
      for (const s of srcs) {
        const k = desc(s.node) ?? '(elemento removido)'
        culprits.set(k, (culprits.get(k) ?? 0) + e.value / srcs.length)
      }
    }

    // Scripts que seguram a página (Long Animation Frames: quem, quanto, layout forçado).
    const scripts = new Map()
    let blocking = 0
    for (const f of loafs) {
      blocking += f.blockingDuration || 0
      for (const s of f.scripts || []) {
        const where = s.sourceURL ? short(s.sourceURL) : (s.invoker || '?')
        const k = `${where}${s.sourceFunctionName ? ` · ${s.sourceFunctionName}` : ''}`
        const v = scripts.get(k) ?? { ms: 0, n: 0, layout: 0 }
        v.ms += s.duration
        v.n += 1
        v.layout += s.forcedStyleAndLayoutDuration || 0
        scripts.set(k, v)
      }
    }

    // INP: a pior interação (buffer + observador próprio), com alvo e fases.
    const cands = events.filter(e => e.interactionId)
    if (window.__tbInp.worst) cands.push(window.__tbInp.worst)
    const worstI = cands.reduce((a, e) => (!a || e.duration > a.duration ? e : a), null)
    const inp = worstI ? {
      ms: Math.round(worstI.duration), name: worstI.name, el: desc(worstI.target) ?? '(elemento removido)',
      atraso: Math.round(worstI.processingStart - worstI.startTime),
      processamento: Math.round(worstI.processingEnd - worstI.processingStart),
      pintura: Math.round(worstI.startTime + worstI.duration - worstI.processingEnd),
    } : null

    // Recursos: peso por tipo, terceiros, pesados, lentos, bloqueantes, sem compressão.
    const byType = {}
    const third = { n: 0, bytes: 0, hosts: {} }
    let opaque = 0
    const list = []
    for (const r of resources) {
      const kind = kindOf(r)
      const bytes = r.transferSize || r.encodedBodySize || 0
      if (!bytes && !r.decodedBodySize && r.responseStatus !== 304) opaque += 1
      const t = (byType[kind] ??= { n: 0, bytes: 0, decoded: 0 })
      t.n += 1
      t.bytes += bytes
      t.decoded += r.decodedBodySize || 0
      let host = ''
      try { host = new URL(r.name).hostname } catch {}
      if (host && site(host) !== mySite) {
        third.n += 1
        third.bytes += bytes
        third.hosts[host] = (third.hosts[host] ?? 0) + bytes
      }
      list.push({ u: short(r.name), kind, bytes, ms: Math.round(r.duration), r })
    }
    const docBytes = nav ? (nav.transferSize || nav.encodedBodySize || 0) : 0
    const transfer = list.reduce((a, x) => a + x.bytes, 0) + docBytes
    // Sem compressão: pelo contentEncoding (Chrome 132+); sem ele, tamanho
    // codificado igual ao decodificado (o navegador às vezes relata assim
    // mesmo comprimido, então só sem o campo).
    // Só do próprio site: de outro domínio o navegador às vezes relata sem
    // codificação o que veio com gzip (o tb-perf confere pelo cabeçalho).
    const plain = e => e.encodedBodySize > 0 && e.encodedBodySize === e.decodedBodySize
      && (typeof e.contentEncoding !== 'string' || !e.contentEncoding || e.contentEncoding === 'identity')
      && (typeof e.contentEncoding !== 'string' || e === nav || (() => { try { return new URL(e.name).host === location.host } catch { return false } })())
    const text = new Set(['js', 'css', 'api', 'outro'])
    const uncompressed = list
      .filter(x => text.has(x.kind) && x.r.decodedBodySize > 20 * 1024 && x.r.encodedBodySize > 0 && plain(x.r))
      .map(x => ({ u: x.u, bytes: x.r.decodedBodySize }))
    if (nav && nav.decodedBodySize > 20 * 1024 && nav.encodedBodySize > 0 && plain(nav)) uncompressed.unshift({ u: '(documento HTML)', bytes: nav.decodedBodySize })

    // Imagens: maiores que o exibido, formato antigo pesado, sem dimensões.
    const dpr = window.devicePixelRatio || 1
    const oversized = []
    let noDims = 0
    for (const img of document.images) {
      if (!img.hasAttribute('width') || !img.hasAttribute('height')) {
        const ar = getComputedStyle(img).aspectRatio
        if (!ar || ar === 'auto') noDims += 1
      }
      if (!img.complete || !img.naturalWidth || !img.clientWidth || !img.clientHeight) continue
      const ratio = (img.naturalWidth * img.naturalHeight) / (img.clientWidth * img.clientHeight * dpr * dpr)
      const r = list.find(x => x.r.name === img.currentSrc)
      if (ratio > 4 && (r?.bytes ?? 0) > 20 * 1024) {
        oversized.push({ u: short(img.currentSrc), bytes: r.bytes, natural: `${img.naturalWidth}x${img.naturalHeight}`, shown: `${img.clientWidth}x${img.clientHeight}` })
      }
    }
    const legacy = list.filter(x => x.kind === 'img' && /\.(png|jpe?g|gif|bmp)(\?|#|$)/i.test(x.r.name) && x.bytes > 100 * 1024).map(x => ({ u: x.u, bytes: x.bytes }))

    // DOM: tamanho e profundidade.
    let depth = 0
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT)
    let n = 0
    for (let node = walker.currentNode; node && n < 60000; node = walker.nextNode(), n++) {
      let d = 0
      for (let p = node; p; p = p.parentElement) d++
      if (d > depth) depth = d
    }

    const top = (arr, key, k = 5) => [...arr].sort((a, b) => b[key] - a[key]).slice(0, k)
    return {
      url: location.href,
      at: Date.now(),
      TTFB: ttfb != null ? Math.round(ttfb) : null,
      FCP: fcp ? Math.round(fcp.startTime) : null,
      LCP: lcpE ? Math.round(lcpE.startTime) : null,
      CLS: Math.round(cls * 1000) / 1000,
      INP: inp?.ms ?? null,
      TBT: Math.round(longtasks.reduce((a, t) => a + Math.max(0, t.duration - 50), 0)),
      load: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
      dcl: nav && nav.domContentLoadedEventEnd > 0 ? Math.round(nav.domContentLoadedEventEnd) : null,
      requests: resources.length + 1,
      transfer,
      js: byType.js?.bytes ?? 0,
      css: byType.css?.bytes ?? 0,
      img: byType.img?.bytes ?? 0,
      font: byType.font?.bytes ?? 0,
      third: third.bytes,
      dom: document.getElementsByTagName('*').length,
      heap: performance.memory ? performance.memory.usedJSHeapSize : null,
      cached: Boolean(nav && nav.transferSize === 0 && nav.decodedBodySize > 0),
      diag: {
        lcp,
        cls: [...culprits.entries()].filter(([, v]) => v >= 0.001).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([el, v]) => ({ el, v: Math.round(v * 1000) / 1000 })),
        inp,
        loafBlocking: Math.round(blocking),
        scripts: top([...scripts.entries()].map(([k, v]) => ({ k, ms: Math.round(v.ms), n: v.n, layout: Math.round(v.layout) })), 'ms', 4),
        byType,
        third: { n: third.n, bytes: third.bytes, hosts: Object.entries(third.hosts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h, b]) => ({ h, bytes: b })) },
        opaque,
        heaviest: top(list, 'bytes', 5).filter(x => x.bytes > 0).map(({ u, kind, bytes, ms }) => ({ u, kind, bytes, ms })),
        slowest: top(list, 'ms', 3).map(({ u, kind, bytes, ms }) => ({ u, kind, bytes, ms })),
        blocking: list.filter(x => x.r.renderBlockingStatus === 'blocking').map(({ u, ms }) => ({ u, ms })),
        uncompressed: uncompressed.slice(0, 5),
        oversized: top(oversized, 'bytes', 3),
        legacy: top(legacy, 'bytes', 3),
        noDims,
        domDepth: depth,
      },
    }
  })
}

/** Mede a página atual. Devolve null se a página não deixou (about:blank, erro). */
export async function measure(page) {
  return page.evaluate(pageMeasure).catch(() => null)
}

/** Espera a página assentar (load, rede quieta, LCP/CLS fecharem). */
export async function settle(page, { idleMs = 5_000, lcpQuietMs = 2_500, maxMs = 25_000 } = {}) {
  await page.waitForLoadState('load', { timeout: 30_000 }).catch(() => {})
  await page.waitForLoadState('networkidle', { timeout: idleMs }).catch(() => {})
  // Página lenta: o conteúdo principal pode aparecer depois da rede quieta.
  // Espera o LCP parar de mudar (nenhum candidato novo por lcpQuietMs; até
  // maxMs desde o início da navegação), senão a medida pega um LCP menor ou nenhum.
  await page.evaluate(({ quiet, max }) => new Promise(resolve => {
    let last = 0
    let po
    try {
      po = new PerformanceObserver(l => { for (const e of l.getEntries()) last = Math.max(last, e.startTime) })
      po.observe({ type: 'largest-contentful-paint', buffered: true })
    } catch { return resolve() }
    const tick = () => {
      const now = performance.now()
      if ((last && now - last >= quiet) || now >= max) { po.disconnect(); return resolve() }
      setTimeout(tick, 250)
    }
    tick()
  }), { quiet: lcpQuietMs, max: maxMs }).catch(() => {})
  await new Promise(r => setTimeout(r, 600))
}

// --- cobertura de JS/CSS e heap (uma carga à parte, sem contar tempo) ---

export async function coverage(page, url) {
  const out = { js: null, css: null, heap: null, files: [] }
  try {
    // Página em branco antes: sem ela, a cobertura soma os scripts do documento anterior.
    await page.goto('about:blank').catch(() => {})
    await page.coverage.startJSCoverage({ resetOnNavigation: false })
    await page.coverage.startCSSCoverage({ resetOnNavigation: false })
    await page.goto(url, { waitUntil: 'load', timeout: 60_000 })
    await settle(page)
    const js = await page.coverage.stopJSCoverage()
    const css = await page.coverage.stopCSSCoverage()
    const sum = (entries, kind) => {
      let total = 0
      let used = 0
      for (const e of entries) {
        const size = e.source?.length ?? e.text?.length ?? 0
        if (!size || !e.url || /^(extensions|chrome-extension):/.test(e.url)) continue
        let u = 0
        if (kind === 'js') {
          // V8: ranges com count 0 são trechos não executados (unidos, sem
          // contar sobreposição duas vezes).
          const zero = []
          for (const f of e.functions) for (const r of f.ranges) if (r.count === 0) zero.push([r.startOffset, r.endOffset])
          zero.sort((a, b) => a[0] - b[0])
          let unused = 0
          let end = -1
          for (const [s, t] of zero) {
            if (s >= end) { unused += t - s; end = t }
            else if (t > end) { unused += t - end; end = t }
          }
          u = Math.max(0, size - unused)
        } else {
          for (const r of e.ranges) u += r.end - r.start
        }
        total += size
        used += u
        out.files.push({ url: e.url, kind, size, unused: size - u })
      }
      return total ? { total, unused: total - used } : null
    }
    out.js = sum(js, 'js')
    out.css = sum(css, 'css')
    const byUrl = new Map()
    for (const f of out.files) {
      const g = byUrl.get(f.url) ?? { url: f.url, kind: f.kind, size: 0, unused: 0, copies: 0 }
      g.size += f.size
      g.unused += f.unused
      g.copies += 1
      byUrl.set(f.url, g)
    }
    out.files = [...byUrl.values()].sort((a, b) => b.unused - a.unused).slice(0, 4)
  } catch (err) {
    out.error = String(err?.message ?? err).split('\n')[0]
  }
  try {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('HeapProfiler.collectGarbage').catch(() => {})
    const { usedSize } = await cdp.send('Runtime.getHeapUsage')
    out.heap = usedSize
    await cdp.detach().catch(() => {})
  } catch {}
  return out
}

// --- formato ---

export const rate = (name, v) => {
  const l = LIMITS[name]
  if (!l || v == null) return ''
  return v <= l[0] ? '✓' : v <= l[1] ? '⚠' : '✗'
}
export const ms = v => (v == null ? '—' : v >= 1000 ? `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}s` : `${Math.round(v)}ms`)
export const bytes = z => (z == null ? '—' : z < 1024 ? `${Math.round(z)} B` : z < 1048576 ? `${(z / 1024).toFixed(0)} kB` : `${(z / 1048576).toFixed(1)} MB`)
export const shortUrl = (u, max = 80) => {
  let p = u
  try {
    const x = new URL(u)
    p = `${x.host}${x.pathname}`.replace(/\/$/, '')
  } catch {}
  return p.length > max ? `${p.slice(0, 28)}…${p.slice(-(max - 29))}` : p
}

const count = v => (v == null ? '—' : String(Math.round(v)))
// Como mostrar cada métrica.
export const METRICS = {
  LCP: { fmt: ms, label: 'LCP' },
  FCP: { fmt: ms, label: 'FCP' },
  CLS: { fmt: v => (v == null ? '—' : String(Math.round(v * 1000) / 1000)), label: 'CLS' },
  INP: { fmt: ms, label: 'INP' },
  TTFB: { fmt: ms, label: 'TTFB' },
  TBT: { fmt: ms, label: 'TBT~' },
  load: { fmt: ms, label: 'load' },
  requests: { fmt: count, label: 'requisições' },
  transfer: { fmt: bytes, label: 'peso' },
  js: { fmt: bytes, label: 'JS' },
  css: { fmt: bytes, label: 'CSS' },
  img: { fmt: bytes, label: 'imagens' },
  font: { fmt: bytes, label: 'fontes' },
  third: { fmt: bytes, label: 'terceiros' },
  dom: { fmt: count, label: 'DOM (nós)' },
}

/** Uma linha: métricas com ✓/⚠/✗ pelos limites do Google, depois o peso. */
export function perfLine(m) {
  if (!m) return 'não deu pra medir esta página'
  const parts = ['LCP', 'FCP', 'CLS', 'INP', 'TTFB', 'TBT']
    .filter(k => k !== 'INP' || m.INP != null)
    .map(k => `${METRICS[k].label} ${METRICS[k].fmt(m[k])} ${rate(k, m[k])}`.trim())
  const weight = [`${m.requests} req`, bytes(m.transfer), m.js ? `JS ${bytes(m.js)}` : null, `DOM ${m.dom} nós`, m.heap ? `heap ${bytes(m.heap)}` : null].filter(Boolean)
  return `${parts.join(' · ')} | ${weight.join(' · ')}${m.cached ? ' | do cache: tempos de carga otimistas' : ''}`
}

/** Quais métricas passaram do "ruim". */
export function perfBad(m) {
  if (!m) return []
  return Object.keys(LIMITS).filter(k => m[k] != null && m[k] > LIMITS[k][1])
}

const PHASE = { ttfb: 'TTFB (servidor)', espera: 'espera pra começar o download', download: 'download', render: 'render' }

/**
 * O diagnóstico, do mais importante pro menos: o que está ruim e por quê.
 * `all`: tudo (tb-perf); sem ele, só o que explica uma métrica que não está ✓
 * e os achados baratos de corrigir (compressão, imagem grande).
 */
/** O elemento do LCP parece um indicador de carregamento (spinner, loader, skeleton)? */
export const lcpIsLoader = el => /load(ing|er)|spinner|skeleton|placeholder|carregando|preloader/i.test(String(el ?? ''))

export function perfHints(m, { all = false } = {}) {
  const d = m?.diag
  if (!d) return []
  const out = []
  if (d.lcp && lcpIsLoader(d.lcp.el)) {
    out.push(`⚠ o LCP (${d.lcp.el}) parece um indicador de carregamento: o conteúdo de verdade aparece depois e o LCP não vale. Rode com --esperar "<texto da página pronta>"`)
  }
  const notGood = k => all || (m[k] != null && rate(k, m[k]) !== '✓')
  if (d.lcp && notGood('LCP')) {
    const ph = Object.entries(d.lcp.phases)
    const [worst] = [...ph].sort((a, b) => b[1] - a[1])
    out.push(`LCP ${ms(m.LCP)}: ${d.lcp.el}${d.lcp.url ? ` (${d.lcp.url})` : ''} · ${ph.map(([k, v]) => `${k} ${ms(v)}`).join(' · ')} → maior: ${PHASE[worst[0]]}`)
    if (d.lcp.lazy) out.push('  ↳ a imagem do LCP tem loading="lazy": tire o lazy dela (atrasa o download)')
    if (d.lcp.url && (d.lcp.phases.espera ?? 0) > 300 && !d.lcp.preloaded) {
      out.push(`  ↳ a imagem do LCP só começa a baixar ${ms(d.lcp.phases.espera)} depois do HTML${d.lcp.viaCss ? ' (vem do CSS, descoberta tarde)' : ''}: <link rel="preload" as="image"> ou fetchpriority="high"`)
    } else if (d.lcp.url && d.lcp.priority !== 'high' && (d.lcp.phases.download ?? 0) > 500) {
      out.push(`  ↳ o download da imagem do LCP leva ${ms(d.lcp.phases.download)}: comprima, use webp/avif, ou fetchpriority="high"`)
    }
    if ((d.lcp.phases.render ?? 0) > 500 && d.blocking.length) out.push(`  ↳ render atrasado, com ${d.blocking.length} recurso(s) bloqueando a renderização`)
    if ((d.lcp.phases.ttfb ?? 0) > 800) out.push(`  ↳ o servidor demora ${ms(d.lcp.phases.ttfb)} pra começar a responder: cache no servidor/CDN`)
  }
  if (d.cls.length && notGood('CLS') && m.CLS > 0) {
    out.push(`CLS ${METRICS.CLS.fmt(m.CLS)}: quem se mexeu: ${d.cls.map(c => `${c.el} ${c.v}`).join(' · ')}`)
    if (d.noDims) out.push(`  ↳ ${d.noDims} imagem(ns) sem width/height nem aspect-ratio: o espaço só aparece quando carregam`)
  }
  if (d.inp && notGood('INP')) {
    out.push(`INP ${ms(d.inp.ms)}: ${d.inp.name} em ${d.inp.el} · atraso ${ms(d.inp.atraso)} · processamento ${ms(d.inp.processamento)} · pintura ${ms(d.inp.pintura)}`)
  }
  if (d.scripts.length && (notGood('TBT') || notGood('INP'))) {
    out.push(`scripts que travam a página (${ms(d.loafBlocking)} bloqueando): ${d.scripts.map(s => `${s.k} ${ms(s.ms)}${s.n > 1 ? ` (${s.n}x)` : ''}${s.layout > 30 ? `, ${ms(s.layout)} de layout forçado` : ''}`).join(' | ')}`)
  }
  if (d.blocking.length && (all || notGood('FCP') || notGood('LCP'))) {
    out.push(`bloqueiam a renderização (${d.blocking.length}): ${d.blocking.slice(0, 4).map(b => `${b.u} ${ms(b.ms)}`).join(' · ')}`)
  }
  if (d.uncompressed.length) out.push(`sem compressão (gzip/brotli): ${d.uncompressed.map(u => `${u.u} ${bytes(u.bytes)}`).join(' · ')}`)
  if (d.oversized.length) out.push(`imagens maiores que o exibido: ${d.oversized.map(o => `${o.u} ${o.natural}→${o.shown} ${bytes(o.bytes)}`).join(' · ')}`)
  if (d.legacy.length) out.push(`imagens pesadas em formato antigo (webp/avif economiza): ${d.legacy.map(o => `${o.u} ${bytes(o.bytes)}`).join(' · ')}`)
  if (all) {
    const T = { js: 'JS', css: 'CSS', img: 'imagens', font: 'fontes', api: 'API', media: 'mídia', outro: 'outros' }
    const types = Object.entries(d.byType).sort((a, b) => b[1].bytes - a[1].bytes).map(([k, v]) => `${T[k] ?? k} ${bytes(v.bytes)} (${v.n})`)
    const share = m.transfer ? Math.round((d.third.bytes / m.transfer) * 100) : 0
    if (types.length) out.push(`peso por tipo: ${types.join(' · ')}`)
    if (d.third.n) out.push(`terceiros: ${d.third.n} req, ${bytes(d.third.bytes)} (${share}% do peso)${d.third.hosts.length ? `: ${d.third.hosts.map(h => `${h.h} ${bytes(h.bytes)}`).join(' · ')}` : ''}`)
    if (d.heaviest.length) out.push(`mais pesados: ${d.heaviest.map(h => `${h.u} ${bytes(h.bytes)}`).join(' · ')}`)
    if (d.slowest.length) out.push(`mais lentos: ${d.slowest.map(h => `${h.u} ${ms(h.ms)}`).join(' · ')}`)
    if (d.opaque && m.weightFrom !== 'rede') out.push(`(${d.opaque} recurso(s) de outro domínio sem tamanho: o servidor não manda Timing-Allow-Origin; o peso real é maior)`)
    out.push(`DOM: ${m.dom} nós, profundidade ${d.domDepth}${m.dom > 1500 ? ' (grande: deixa estilo, layout e interação mais lentos)' : ''}`)
  } else if (d.third.bytes && m.transfer && d.third.bytes / m.transfer > 0.5 && notGood('LCP')) {
    out.push(`terceiros são ${Math.round((d.third.bytes / m.transfer) * 100)}% do peso: ${d.third.hosts.map(h => h.h).join(', ')}`)
  }
  return out
}

// --- várias amostras ---

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]

/** Mediana, p75, mínimo, máximo e variação (desvio/média) de cada métrica. */
export function aggregate(samples) {
  const stats = {}
  for (const k of Object.keys(METRICS)) {
    const v = samples.map(s => s?.[k]).filter(x => typeof x === 'number').sort((a, b) => a - b)
    if (!v.length) continue
    const mean = v.reduce((a, x) => a + x, 0) / v.length
    const sd = Math.sqrt(v.reduce((a, x) => a + (x - mean) ** 2, 0) / v.length)
    stats[k] = { median: quantile(v, 0.5), p75: quantile(v, 0.75), min: v[0], max: v[v.length - 1], cv: mean ? sd / mean : 0, n: v.length }
  }
  return stats
}

/** A amostra cujo LCP é o mediano (o diagnóstico mostrado sai dela). */
export function medianSample(samples) {
  const ok = samples.filter(Boolean)
  if (!ok.length) return null
  const sorted = [...ok].sort((a, b) => (a.LCP ?? 0) - (b.LCP ?? 0))
  return sorted[Math.floor((sorted.length - 1) / 2)]
}

// --- orçamento ---

const ALIASES = {
  lcp: 'LCP', fcp: 'FCP', cls: 'CLS', inp: 'INP', ttfb: 'TTFB', tbt: 'TBT', load: 'load', carga: 'load',
  requests: 'requests', requisicoes: 'requests', 'requisições': 'requests', req: 'requests',
  transfer: 'transfer', peso: 'transfer', total: 'transfer',
  js: 'js', css: 'css', img: 'img', imagens: 'img', font: 'font', fontes: 'font',
  third: 'third', terceiros: 'third', dom: 'dom',
  'js-nao-usado': 'unusedJs', 'js-não-usado': 'unusedJs', unusedjs: 'unusedJs',
}
const BYTE_KEYS = new Set(['transfer', 'js', 'css', 'img', 'font', 'third', 'unusedJs'])

function parseValue(key, raw) {
  if (typeof raw === 'number') return raw
  const s = String(raw).trim().toLowerCase().replace(',', '.')
  const n = parseFloat(s)
  if (Number.isNaN(n)) throw new Error(`orçamento: valor inválido em ${key}: ${raw}`)
  if (BYTE_KEYS.has(key)) {
    if (/mb$/.test(s)) return n * 1048576
    if (/kb$/.test(s)) return n * 1024
    return n
  }
  if (/ms$/.test(s)) return n
  if (/s$/.test(s)) return n * 1000
  return n
}

/**
 * Lê o arquivo de orçamento: JSON com limites, por exemplo
 * { "LCP": "2.5s", "CLS": 0.1, "js": "300kB", "peso": "1.5MB", "requisicoes": 60, "js-nao-usado": "150kB" }.
 */
export function readBudget(file) {
  let raw
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (err) { throw new Error(`orçamento ${file}: ${String(err.message).split('\n')[0]}`) }
  const budget = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = ALIASES[k.toLowerCase()] ?? (METRICS[k] ? k : null)
    if (!key) throw new Error(`orçamento: não conheço "${k}" (use ${[...new Set(Object.keys(ALIASES))].join(', ')})`)
    budget[key] = parseValue(key, v)
  }
  return budget
}

const fmtAny = (k, v) => (k === 'unusedJs' ? bytes(v) : METRICS[k]?.fmt(v) ?? String(v))
const labelOf = k => (k === 'unusedJs' ? 'JS não usado' : METRICS[k]?.label ?? k)

/** values: { chave: número }. Devolve as linhas (✓/✗) e quantas estouraram. */
export function checkBudget(values, budget) {
  const lines = []
  let broken = 0
  for (const [k, limit] of Object.entries(budget)) {
    const v = values[k]
    if (v == null) { lines.push(`– ${labelOf(k)}: sem medida`); continue }
    const ok = v <= limit
    if (!ok) broken += 1
    lines.push(`${ok ? '✓' : '✗'} ${labelOf(k)} ${fmtAny(k, v)} ${ok ? '≤' : '>'} ${fmtAny(k, limit)}`)
  }
  return { lines, broken }
}

// --- comparação com uma medida anterior ---

// Piora que conta como regressão: passa dos dois limites (relativo e
// absoluto), pra ruído de poucos ms ou bytes não reprovar.
const REGRESSION = {
  LCP: [0.1, 150], FCP: [0.1, 150], TTFB: [0.15, 100], TBT: [0.2, 50], load: [0.15, 300], INP: [0.2, 50],
  CLS: [0.2, 0.03], transfer: [0.1, 50 * 1024], js: [0.1, 20 * 1024], css: [0.1, 10 * 1024], img: [0.15, 50 * 1024],
  font: [0.15, 20 * 1024], third: [0.15, 30 * 1024], requests: [0.1, 5], dom: [0.15, 200],
}

const WEIGHT_KEYS = new Set(['transfer', 'js', 'css', 'img', 'font', 'third', 'requests'])

/**
 * current/base: { chave: número } (medianas). Linhas com a diferença e quantas
 * pioraram. skipWeight: o peso das duas foi medido de jeitos diferentes.
 */
export function compare(current, base, { skipWeight = false } = {}) {
  const lines = []
  let worse = 0
  let better = 0
  for (const [k, [rel, abs]] of Object.entries(REGRESSION)) {
    if (skipWeight && WEIGHT_KEYS.has(k)) continue
    const a = base?.[k]
    const b = current?.[k]
    if (a == null || b == null) continue
    const diff = b - a
    const pct = a ? diff / a : diff ? Infinity : 0
    if (Math.abs(diff) < abs || Math.abs(pct) < rel) continue
    const fmt = METRICS[k].fmt
    const pctTxt = Number.isFinite(pct) ? ` (${diff > 0 ? '+' : '−'}${Math.abs(Math.round(pct * 100))}%)` : ''
    if (diff > 0) { worse += 1; lines.push(`✗ ${METRICS[k].label} ${fmt(a)} → ${fmt(b)}${pctTxt} piorou`) }
    else { better += 1; lines.push(`✓ ${METRICS[k].label} ${fmt(a)} → ${fmt(b)}${pctTxt} melhorou`) }
  }
  return { lines, worse, better }
}
