// Rede e console da página do painel. Roda dentro da própria página
// (bin/tb-net), então só enxerga a aba do painel: o log do agent-browser junta
// as abas de todos os navegadores do mesmo processo do terminal-browser, e com
// duas sessões abertas a rede vinha misturada com a da outra.
//
// Na primeira chamada instala (o plugin chama a cada página nova carregada):
// - um observador de Resource Timing: tudo que a página baixa, com tempo,
//   tamanho e status;
// - um invólucro em fetch e XMLHttpRequest: método, status, cabeçalhos e corpo
//   das chamadas de API, com segredo mascarado;
// - a captura do console (log/info/warn/error/debug) e dos erros da página,
//   com stack.
// As chamadas seguintes só leem. Modo (trocado pelo tb-net no texto):
// "list" (resumo, pro chip do plugin), "full" (tudo, pro tb-net do agente),
// "detail" (um registro, id em $ID) ou "clear".
(() => {
  const KEEP = 150
  const KEEP_LOG = 120
  const BODY_MAX = 4000
  const w = window
  const now = () => Math.round(performance.timeOrigin + performance.now())

  // --- mascaramento: a saída vai pra conversa e pode ir pra relatório ---
  const SECRET_KEY = /pass(word)?|senha|token|secret|auth|cookie|session|cpf|cnpj|card|cart[aã]o|cvv|api[-_]?key/i
  const SECRET_HEADER = /^(authorization|cookie|set-cookie|x-api-key|x-auth-token|proxy-authorization)$/i
  const maskHeaders = headers => {
    const out = {}
    for (const [k, v] of Object.entries(headers || {})) out[k] = SECRET_HEADER.test(k) ? '•••' : String(v).slice(0, 500)
    return out
  }
  const maskJson = value => {
    if (Array.isArray(value)) return value.map(maskJson)
    if (value && typeof value === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) && (typeof v !== 'object' || v === null) ? '•••' : maskJson(v)
      return out
    }
    return value
  }
  const maskBody = text => {
    if (typeof text !== 'string' || text === '') return null
    const t = text.trim()
    if (t.startsWith('{') || t.startsWith('[')) {
      try { return JSON.stringify(maskJson(JSON.parse(t))).slice(0, BODY_MAX) } catch {}
    }
    if (/=/.test(t) && !/\s/.test(t)) {
      try {
        const p = new URLSearchParams(t)
        for (const k of [...p.keys()]) if (SECRET_KEY.test(k)) p.set(k, '•••')
        return p.toString().slice(0, BODY_MAX)
      } catch {}
    }
    return t.slice(0, BODY_MAX)
  }
  const maskUrl = url => {
    try {
      const u = new URL(url, location.href)
      for (const k of [...u.searchParams.keys()]) if (SECRET_KEY.test(k)) u.searchParams.set(k, '•••')
      return u.href
    } catch {
      return String(url)
    }
  }
  const bodyText = body => {
    if (body == null) return null
    if (typeof body === 'string') return body
    if (body instanceof URLSearchParams) return body.toString()
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const parts = []
      for (const [k, v] of body.entries()) parts.push(`${k}=${typeof v === 'string' ? v : `[arquivo ${v.name}]`}`)
      return parts.join('&')
    }
    if (body instanceof Blob) return `[blob ${body.size} bytes]`
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return `[binário ${body.byteLength} bytes]`
    return null
  }
  const textual = type => !type || /json|text|xml|javascript|x-www-form-urlencoded|graphql/i.test(type)

  if (!w.__tbNet2) {
    const net = { seq: 0, req: [], log: [], since: now() }
    w.__tbNet2 = net
    const TYPE = {
      fetch: 'Fetch', xmlhttprequest: 'XHR', beacon: 'Fetch', script: 'Script', img: 'Image', image: 'Image',
      css: 'Stylesheet', link: 'Stylesheet', font: 'Font', video: 'Media', audio: 'Media', iframe: 'Document',
      navigation: 'Document', other: 'Other',
    }
    const push = rec => {
      rec.id = ++net.seq
      net.req.push(rec)
      if (net.req.length > KEEP) net.req.splice(0, net.req.length - KEEP)
      return rec
    }

    // fetch/XHR: o invólucro cria o registro; o Resource Timing só completa
    // tempo e tamanho (e não duplica a linha). Chamada feita antes da
    // instalação entra só pelo Resource Timing (sem método nem corpo).
    const pendingApi = []
    const timing = entry => ({ d: Math.round(entry.duration), z: entry.transferSize || entry.encodedBodySize || 0 })
    const fromTiming = (entry, type) => {
      if (/^(data|blob|chrome|devtools|about):/.test(entry.name)) return
      const t = type ?? TYPE[entry.initiatorType] ?? 'Other'
      if (t === 'Fetch' || t === 'XHR') {
        const i = pendingApi.findIndex(r => r.u === maskUrl(entry.name))
        if (i >= 0) {
          Object.assign(pendingApi[i], timing(entry))
          pendingApi.splice(i, 1)
          return
        }
      }
      const status = typeof entry.responseStatus === 'number' && entry.responseStatus > 0 ? entry.responseStatus : null
      push({ m: '', u: maskUrl(entry.name), s: status, t, at: Math.round(performance.timeOrigin + entry.startTime), ...timing(entry) })
    }
    for (const nav of performance.getEntriesByType('navigation')) fromTiming(nav, 'Document')
    try {
      new PerformanceObserver(list => { for (const entry of list.getEntries()) fromTiming(entry) })
        .observe({ type: 'resource', buffered: true })
    } catch {
      for (const entry of performance.getEntriesByType('resource')) fromTiming(entry)
    }

    const apiRecord = (t, method, url, reqHeaders, body) => {
      const rec = push({
        m: String(method || 'GET').toUpperCase(), u: maskUrl(url), s: null, t, at: now(), d: null, z: 0,
        api: true, reqH: maskHeaders(reqHeaders), reqB: maskBody(bodyText(body)),
      })
      pendingApi.push(rec)
      if (pendingApi.length > 50) pendingApi.shift()
      return rec
    }
    const finish = (rec, started, status, resHeaders, text, error) => {
      rec.s = status
      if (rec.d === null) rec.d = Math.round(performance.now() - started)
      rec.resH = maskHeaders(resHeaders)
      if (text != null) rec.resB = maskBody(text)
      if (error) rec.err = String(error).slice(0, 300)
    }

    const origFetch = w.fetch
    if (typeof origFetch === 'function') {
      w.fetch = function (input, init) {
        let rec = null
        const started = performance.now()
        try {
          const req = input instanceof Request ? input : null
          const headers = {}
          new Headers((init && init.headers) || (req && req.headers) || {}).forEach((v, k) => { headers[k] = v })
          rec = apiRecord('Fetch', (init && init.method) || (req && req.method) || 'GET', req ? req.url : String(input), headers, init && init.body)
        } catch {}
        const p = origFetch.apply(this, arguments)
        if (!rec) return p
        return p.then(res => {
          const headers = {}
          try { res.headers.forEach((v, k) => { headers[k] = v }) } catch {}
          const type = headers['content-type'] || ''
          const len = Number(headers['content-length'] || 0)
          if (textual(type) && (!len || len < 2_000_000)) {
            res.clone().text().then(text => finish(rec, started, res.status, headers, text), () => finish(rec, started, res.status, headers, null))
          } else {
            finish(rec, started, res.status, headers, `[${type || 'binário'}${len ? ` ${len} bytes` : ''}]`)
          }
          return res
        }, err => {
          finish(rec, started, 0, {}, null, (err && err.message) || err || 'falhou')
          throw err
        })
      }
    }

    const XHR = w.XMLHttpRequest
    if (XHR && XHR.prototype) {
      const open = XHR.prototype.open
      const send = XHR.prototype.send
      const setHeader = XHR.prototype.setRequestHeader
      XHR.prototype.open = function (method, url) {
        this.__tb = { method, url, headers: {} }
        return open.apply(this, arguments)
      }
      XHR.prototype.setRequestHeader = function (k, v) {
        if (this.__tb) this.__tb.headers[k] = v
        return setHeader.apply(this, arguments)
      }
      XHR.prototype.send = function (body) {
        const info = this.__tb
        if (info) {
          const started = performance.now()
          let rec = null
          try { rec = apiRecord('XHR', info.method, info.url, info.headers, body) } catch {}
          if (rec) {
            this.addEventListener('loadend', () => {
              const headers = {}
              try {
                for (const line of this.getAllResponseHeaders().trim().split(/\r?\n/)) {
                  const i = line.indexOf(':')
                  if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
                }
              } catch {}
              let text = null
              try { if (this.responseType === '' || this.responseType === 'text') text = this.responseText } catch {}
              if (text === null && this.responseType === 'json') try { text = JSON.stringify(this.response) } catch {}
              finish(rec, started, this.status, headers, text, this.status === 0 ? 'sem resposta (rede, CORS ou cancelada)' : null)
            })
          }
        }
        return send.apply(this, arguments)
      }
    }

    // Console: todos os níveis, com horário e stack dos erros.
    const fmt = a => {
      if (a instanceof Error) return `${a.name}: ${a.message}`
      if (a && typeof a === 'object') {
        try { return JSON.stringify(a) } catch { return String(a) }
      }
      return String(a)
    }
    const log = (type, text, extra) => {
      net.log.push({ id: ++net.seq, type, text: String(text).slice(0, 2000), at: now(), ...extra })
      if (net.log.length > KEEP_LOG) net.log.shift()
    }
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level] && console[level].bind(console)
      if (!original) continue
      console[level] = (...args) => {
        try {
          const err = args.find(a => a instanceof Error)
          log(level === 'log' ? 'info' : level, args.map(fmt).join(' '), err && err.stack ? { stack: String(err.stack).slice(0, 2000) } : undefined)
        } catch {}
        original(...args)
      }
    }
    addEventListener('error', e => {
      if (e.target && e.target !== w && (e.target.src || e.target.href)) log('error', `falha ao carregar ${e.target.src || e.target.href}`)
      else log('error', e.message || 'erro', { where: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined, stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 2000) : undefined })
    }, true)
    addEventListener('unhandledrejection', e => {
      const r = e.reason
      log('error', `promise rejeitada: ${(r && r.message) || r}`, { stack: r && r.stack ? String(r.stack).slice(0, 2000) : undefined })
    })
  }

  const net = w.__tbNet2
  const mode = '$MODE'
  if (mode === 'clear') {
    net.req = []
    net.log = []
    net.since = now()
    return { ok: true }
  }
  if (mode === 'detail') {
    const id = Number('$ID')
    return { detail: net.req.find(r => r.id === id) || net.log.find(l => l.id === id) || null }
  }
  if (mode === 'full') {
    return { page: { url: location.href, title: document.title }, since: net.since, requests: net.req, console: net.log }
  }
  // Resumo: o que o chip do plugin conta (sem cabeçalhos nem corpos).
  return {
    requests: net.req.slice(-100).map(r => ({ id: r.id, m: r.m, u: r.u.slice(0, 300), s: r.err && !r.s ? 0 : r.s, t: r.t })),
    console: net.log.slice(-80).map(l => ({ id: l.id, type: l.type, text: l.text.slice(0, 300) })),
  }
})()
