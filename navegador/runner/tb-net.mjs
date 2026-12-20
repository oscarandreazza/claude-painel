// tb-net (visões do agente): lê do stdin o JSON que assets/net.js devolveu de
// dentro da página do painel e imprime só o que interessa, curto, pra entrar
// na conversa sem print nem DevTools.
//
//   node tb-net.mjs falhas|api|console|json|detalhe [id]  < saída do net.js
//
// Falha = resposta 4xx/5xx, requisição sem resposta (status 0, CORS, rede
// fora) ou erro/aviso do console. O corpo enviado e a resposta saem numa linha
// (JSON compacto, cortado); --detalhe <id> mostra o registro inteiro.

import fs from 'node:fs'

const [view = 'falhas', idArg] = process.argv.slice(2)
const raw = fs.readFileSync(0, 'utf8').trim()
let data
try {
  data = JSON.parse(raw || '{}')
} catch {
  console.log('✗ tb-net: a página não respondeu (navegador fechado ou trocando de página?)')
  process.exit(2)
}

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const time = at => (at ? new Date(at).toTimeString().slice(0, 8) : '')
const size = z => (!z ? '' : z < 1024 ? `${z} B` : z < 1048576 ? `${(z / 1024).toFixed(1)} kB` : `${(z / 1048576).toFixed(1)} MB`)
const host = (() => { try { return new URL(data.page?.url ?? '').host } catch { return '' } })()
const path = u => {
  let p = u
  try {
    const x = new URL(u)
    p = x.host === host ? `${x.pathname}${x.search}` : `${x.host}${x.pathname}${x.search}`
  } catch {}
  return p.length > 120 ? `${p.slice(0, 119)}…` : p
}
// Rastreamento e anúncio: bloqueado ou cancelado o tempo todo, e quase nunca é
// o bug. Sai da lista de falhas (só a contagem fica).
const TRACKING = /(google-analytics|googletagmanager|doubleclick|googlesyndication|facebook\.(com|net)\/tr|connect\.facebook|hotjar|clarity\.ms|segment\.(io|com)|mixpanel|amplitude|tiktok|analytics\.|\/collect\?|\/cdn-cgi\/rum)/i
const noise = r => TRACKING.test(r.u)
const kind = r => ({ Fetch: 'fetch', XHR: 'xhr', Document: 'doc', Script: 'js', Stylesheet: 'css', Image: 'img', Font: 'font', Media: 'media' })[r.t] ?? String(r.t ?? '').toLowerCase()
const failed = r => r.err || r.s === 0 || (typeof r.s === 'number' && r.s >= 400)
const statusOf = r => (r.s === null || r.s === undefined ? '…' : r.s === 0 ? 'sem resposta' : String(r.s))
const reqLine = r => [
  `#${r.id}`, statusOf(r), r.m || 'GET', path(r.u),
  `· ${kind(r)}`, r.d != null ? `· ${r.d}ms` : '', r.z ? `· ${size(r.z)}` : '',
].filter(Boolean).join(' ')

if (view === 'json') {
  console.log(JSON.stringify(data))
  process.exit(0)
}

if (view === 'detalhe') {
  const d = data.detail
  if (!d) {
    console.log(`✗ tb-net: não achei o #${idArg} (a página guarda as últimas 150 requisições e 120 mensagens; trocou de página?)`)
    process.exit(1)
  }
  const out = []
  if (d.u) {
    out.push(`${d.m || 'GET'} ${d.u}`)
    out.push(`status ${statusOf(d)} · ${kind(d)}${d.d != null ? ` · ${d.d}ms` : ''}${d.z ? ` · ${size(d.z)}` : ''} · ${time(d.at)}`)
    if (d.err) out.push(`erro: ${d.err}`)
    if (!d.api) out.push('(recurso carregado pela página: sem cabeçalhos nem corpo, só status, tempo e tamanho)')
    const headers = (title, h) => {
      const entries = Object.entries(h ?? {})
      if (!entries.length) return
      out.push(`${title}:`)
      for (const [k, v] of entries) out.push(`  ${k}: ${clip(v, 200)}`)
    }
    const body = (title, b) => {
      if (b == null || b === '') return
      let pretty = b
      try { pretty = JSON.stringify(JSON.parse(b), null, 2) } catch {}
      out.push(`${title}:`)
      for (const line of pretty.split('\n').slice(0, 80)) out.push(`  ${line}`)
    }
    headers('cabeçalhos enviados', d.reqH)
    body('corpo enviado', d.reqB)
    headers('cabeçalhos da resposta', d.resH)
    body('resposta', d.resB)
  } else {
    out.push(`console.${d.type} · ${time(d.at)}${d.where ? ` · ${d.where}` : ''}`)
    out.push(d.text)
    if (d.stack) out.push(...d.stack.split('\n').slice(0, 25).map(l => `  ${l.trim()}`))
  }
  console.log(out.join('\n'))
  process.exit(0)
}

const reqs = data.requests ?? []
const logs = data.console ?? []
const apis = reqs.filter(r => r.api || r.t === 'Fetch' || r.t === 'XHR')
const badAll = reqs.filter(failed)
const bad = badAll.filter(r => !noise(r))
const hidden = badAll.length - bad.length
const errors = logs.filter(l => l.type === 'error')
const warns = logs.filter(l => l.type === 'warn')
const head = `${host || data.page?.url || 'página'} · ${reqs.length} req (${apis.length} api) · ${bad.length} ${bad.length === 1 ? 'falha' : 'falhas'} · console: ${errors.length} ${errors.length === 1 ? 'erro' : 'erros'}, ${warns.length} ${warns.length === 1 ? 'aviso' : 'avisos'} · desde ${time(data.since)}`
const out = [head]

if (view === 'falhas') {
  if (!bad.length && !errors.length && !warns.length) out.push('✓ nenhuma falha de rede nem erro no console')
  for (const r of bad.slice(-15)) {
    out.push(`✗ ${reqLine(r)}`)
    if (r.err) out.push(`    erro: ${clip(r.err, 200)}`)
    if (r.reqB) out.push(`    enviado: ${clip(r.reqB, 300)}`)
    if (r.resB) out.push(`    resposta: ${clip(r.resB, 400)}`)
  }
  for (const l of [...errors, ...warns].sort((a, b) => a.at - b.at).slice(-10)) {
    out.push(`${l.type === 'error' ? '✗' : '⚠'} #${l.id} console.${l.type} ${time(l.at)}: ${clip(l.text, 300)}`)
    if (l.where) out.push(`    em ${l.where}`)
    if (l.stack) for (const s of l.stack.split('\n').slice(1, 4)) out.push(`    ${s.trim()}`)
  }
  if (hidden) out.push(`(${hidden} ${hidden === 1 ? 'falha' : 'falhas'} de rastreamento/anúncio fora da lista: analytics, tag manager…)`)
  if (bad.length > 15 || errors.length + warns.length > 10) out.push('(mostrando as mais recentes; tudo com --json)')
} else if (view === 'api') {
  if (!apis.length) out.push('nenhuma chamada de API (fetch/XHR) desde que a página carregou')
  for (const r of apis.slice(-25)) out.push(`${failed(r) ? '✗' : ' '} ${reqLine(r)}`)
} else if (view === 'console') {
  if (!logs.length) out.push('console vazio')
  const icon = { error: '✗', warn: '⚠', info: '·', debug: '·' }
  for (const l of logs.slice(-40)) out.push(`${icon[l.type] ?? '·'} #${l.id} ${time(l.at)} ${l.type}: ${clip(l.text, 240)}`)
}
out.push('mais: tb-net --detalhe <id> (cabeçalhos, corpos, stack) · --api · --console · --json · --limpar')
console.log(out.join('\n'))
