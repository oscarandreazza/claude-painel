// tb-perf em lote: mede várias URLs nas mesmas condições, uma depois da outra
// (um tb-perf por URL, cada um com a sua pasta), e sai com o ranking: tabela
// do mais rápido ao mais lento, lote.json pra comparar depois e index.html com
// a tabela e os filmstrips. Uma URL que falha não para o lote.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { STRIP_CSS, filmstripHtml } from './filmstrip.mjs'
import { bytes, lcpIsLoader, ms, rate } from './perf.mjs'

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length))
const host = u => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return '' } }
/** Domínio do site (go.loja.com.br e checkout.loja.com.br são o mesmo: loja.com.br). */
export function site(u) {
  const parts = host(u).split('.')
  const n = parts.length >= 3 && /^(com|net|org|gov|edu|co|ac)$/.test(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? 3 : 2
  return parts.slice(-n).join('.')
}

/** Lê o arquivo do lote: "url", "nome<TAB>url" (colunas a mais são ignoradas) ou "nome url". */
export function readTargets(text) {
  const out = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const cols = line.includes('\t') ? line.split('\t').map(c => c.trim()) : null
    let name
    let url
    if (cols) {
      const i = cols.findIndex(c => /^https?:\/\//i.test(c))
      url = i >= 0 ? cols[i] : cols[1] ?? cols[0]
      name = i > 0 ? cols[0] : i === 0 ? cols[1] || null : cols[0]
    } else {
      const m = line.match(/^(.*?)\s*(https?:\/\/\S+)$/i)
      if (m) { name = m[1] || null; url = m[2] } else url = line
    }
    if (!/^[a-z]+:/i.test(url)) url = `http://${url}`
    out.push({ name: name || host(url) + new URL(url).pathname.replace(/\/$/, ''), url })
  }
  // Nome repetido ganha número, pra a comparação por nome não confundir.
  const seen = new Map()
  for (const t of out) {
    const n = (seen.get(t.name) ?? 0) + 1
    seen.set(t.name, n)
    if (n > 1) t.name = `${t.name} (${n})`
  }
  return out
}

/** As opções do lote que valem pra cada URL. */
function passthrough(opts) {
  const a = ['--amostras', String(opts.samples)]
  if (opts.network) a.push('--rede', opts.network)
  if (opts.cpu != null) a.push('--cpu', String(opts.cpu))
  if (opts.mobile) a.push('--celular')
  if (opts.size) a.push('--tela', opts.size[1] ? `${opts.size[0]}x${opts.size[1]}` : String(opts.size[0]))
  if (opts.warm) a.push('--quente')
  if (opts.scroll) a.push('--rolar')
  if (!opts.coverage) a.push('--sem-cobertura')
  if (opts.noPixel) a.push('--sem-pixel')
  if (opts.lighthouse) a.push('--lighthouse')
  if (opts.filmstrip) a.push('--filme')
  if (opts.budget) a.push('--orcamento', opts.budget)
  if (opts.waitFor) a.push('--esperar', opts.waitFor)
  if (opts.chrome) a.push('--chrome', opts.chrome)
  if (opts.browser) a.push('--browser', opts.browser)
  return a
}

function runOne(script, args) {
  return new Promise(resolve => {
    execFile(process.execPath, [script, ...args], { maxBuffer: 256 * 1024 * 1024, timeout: 20 * 60_000 }, (err, stdout) => {
      const text = String(stdout ?? '')
      const start = text.indexOf('{')
      if (start >= 0) {
        try { return resolve({ data: JSON.parse(text.slice(start)) }) } catch {}
      }
      const first = text.trim().split('\n')[0]
      const msg = (first && first !== '{' ? first : null) || (err ? String(err.message).split('\n')[0] : 'saída ilegível')
      resolve({ error: msg.replace(/^✗ tb-perf:\s*/, '') })
    })
  })
}

function rowFrom(t, i, data, sub) {
  const md = data.medians ?? {}
  const p75 = data.p75 ?? {}
  const lcp = data.median?.diag?.lcp ?? {}
  const phases = lcp.phases ?? {}
  const worst = Object.keys(phases).sort((a, b) => phases[b] - phases[a])[0] ?? null
  // Fora do ranking só quem saiu do site (link que vai pra página de vendas, login):
  // trocar de subdomínio no mesmo site (go. → checkout.) é o próprio checkout.
  const redirected = data.finalUrl && host(data.finalUrl) && site(data.finalUrl) !== site(t.url) ? data.finalUrl : null
  return {
    n: i + 1, name: t.name, url: t.url, finalUrl: data.finalUrl ?? null, redirected,
    ok: data.ok !== false, samples: data.samples, conditions: data.conditions,
    LCP_p75: p75.LCP ?? null, LCP: md.LCP ?? null, FCP: md.FCP ?? null, TTFB: md.TTFB ?? null,
    TBT: md.TBT ?? null, CLS: md.CLS ?? null, transfer: md.transfer ?? null, js: md.js ?? null,
    requests: md.requests != null ? Math.round(md.requests) : null,
    lcpEl: lcp.el ?? null, lcpPhase: worst, lcpPhases: phases, lcpLoader: lcpIsLoader(lcp.el),
    filmstrip: data.filmstrip ?? null, filmstripError: data.filmstripError ?? null, dir: sub, head: data.head ?? null,
  }
}

const PHASE = { ttfb: 'servidor', espera: 'espera pra começar a baixar', download: 'download', render: 'desenho na tela' }

/** Roda o lote; devolve o código de saída. */
export async function runBatch(opts, { script }) {
  let targets
  if (opts.batch) {
    let text
    try { text = fs.readFileSync(opts.batch, 'utf8') } catch (err) { console.log(`✗ tb-perf: --lote ${opts.batch}: ${String(err.message).split('\n')[0]}`); return 2 }
    targets = readTargets(text)
  } else targets = readTargets(opts.urls.join('\n'))
  if (!targets.length) { console.log('✗ tb-perf: o lote não tem nenhuma URL'); return 2 }

  let base = null
  if (opts.compare) {
    try { base = JSON.parse(fs.readFileSync(opts.compare, 'utf8')) } catch (err) { console.log(`✗ tb-perf: --comparar ${opts.compare}: ${String(err.message).split('\n')[0]}`); return 2 }
    if (!Array.isArray(base.rows)) { console.log(`✗ tb-perf: --comparar ${opts.compare} não é um lote.json`); return 2 }
  }

  const started = Date.now()
  const outDir = path.resolve(opts.dir ?? path.join(os.tmpdir(), 'tb-perf', `lote-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`))
  fs.mkdirSync(outDir, { recursive: true })
  const common = passthrough(opts)
  const rows = []
  const failed = []
  for (const [i, t] of targets.entries()) {
    const sub = String(i + 1).padStart(2, '0')
    const label = `${i + 1}/${targets.length} ${t.name}`
    const res = await runOne(script, [t.url, ...common, '--rotulo', label, '--relatorio-em', path.join(outDir, sub), '--json'])
    if (res.error) {
      failed.push({ n: i + 1, name: t.name, url: t.url, error: res.error })
      console.log(`  ✗ ${label}: ${res.error}`)
      continue
    }
    const row = rowFrom(t, i, res.data, sub)
    rows.push(row)
    console.log(`  ${row.ok ? '·' : '✗'} ${label}: LCP p75 ${ms(row.LCP_p75)} · FCP ${ms(row.FCP)}${row.redirected ? ` · ⚠ foi parar em ${host(row.redirected)}` : ''}${row.lcpLoader ? ' · ⚠ LCP é tela de carregamento' : ''}${row.filmstripError ? ` · filmstrip não saiu: ${row.filmstripError}` : ''}`)
  }

  // Fora do ranking: quem saiu do site e quem teve como LCP a tela de carregamento.
  const ranked = rows.filter(r => !r.redirected && !r.lcpLoader).sort((a, b) => (a.LCP_p75 ?? Infinity) - (b.LCP_p75 ?? Infinity))
  const out = rows.filter(r => r.redirected || r.lcpLoader)
  // Linha salva da mesma URL: pelo nome e, se não achar, pelo endereço.
  const baseRows = base?.rows ?? []
  const before = r => baseRows.find(b => b.name === r.name) ?? baseRows.find(b => b.url === r.url)
  const delta = (cur, old) => {
    if (cur == null || old == null) return ''
    const d = cur - old
    if (Math.abs(d) < Math.max(100, old * 0.1)) return '≈'
    return d > 0 ? `+${ms(d)} ✗` : `−${ms(-d)} ✓`
  }

  const conditions = rows[0]?.conditions ?? ''
  const lines = []
  const cols = [['', 4], ['nome', 24], ['LCP p75', 13], ['FCP', 12], ['TTFB', 12], ['TBT', 11], ['CLS', 9], ['peso', 9], ['JS', 9], ['req', 5]]
  if (base) cols.push(['LCP vs antes', 14])
  lines.push(`  ${cols.map(([h, w]) => pad(h, w)).join('')}`)
  const fmtRow = (r, pos) => {
    const cells = [
      pos, r.name.slice(0, 23),
      `${ms(r.LCP_p75)} ${rate('LCP', r.LCP_p75)}`, `${ms(r.FCP)} ${rate('FCP', r.FCP)}`, `${ms(r.TTFB)} ${rate('TTFB', r.TTFB)}`,
      `${ms(r.TBT)} ${rate('TBT', r.TBT)}`, r.CLS == null ? '—' : `${r.CLS.toFixed(3)} ${rate('CLS', r.CLS)}`,
      r.transfer == null ? '—' : bytes(r.transfer), r.js == null ? '—' : bytes(r.js), r.requests == null ? '—' : String(r.requests),
    ]
    if (base) cells.push(delta(r.LCP_p75, before(r)?.LCP_p75))
    return `  ${cells.map((c, k) => pad(String(c), cols[k][1])).join('')}`
  }
  ranked.forEach((r, k) => lines.push(fmtRow(r, `${k + 1}.`)))
  for (const r of out) {
    lines.push(`${fmtRow(r, '–')}  ⚠ fora do ranking: ${r.redirected ? `foi parar em ${host(r.redirected)}` : 'o LCP foi a tela de carregamento (meça sozinho com --esperar "<texto da página pronta>")'}`)
  }
  for (const f of failed) lines.push(`  ✗   ${f.name.slice(0, 23)}  não mediu: ${f.error}`)

  // Onde cada um perde mais tempo até o LCP.
  const why = ranked.filter(r => r.lcpPhase && r.lcpEl).map(r => `  ${r.name}: ${PHASE[r.lcpPhase] ?? r.lcpPhase} ${ms(r.lcpPhases[r.lcpPhase])} · LCP = ${String(r.lcpEl).slice(0, 70)}`)
  if (why.length) lines.push('', 'maior fase do LCP (amostra mediana):', ...why)
  if (base) {
    const gone = baseRows.filter(b => !rows.some(r => before(r) === b)).map(b => b.name)
    lines.push('', `comparado com ${opts.compare} (${base.at ? new Date(base.at).toLocaleString('pt-BR') : '?'})${base.conditions && base.conditions !== conditions ? ` ⚠ condições diferentes (antes: ${base.conditions})` : ''}${gone.length ? ` · não medidos agora: ${gone.join(', ')}` : ''}`)
  }

  const record = { at: Date.now(), conditions, samples: opts.samples, rows, failed }
  fs.writeFileSync(path.join(outDir, 'lote.json'), JSON.stringify(record, null, 2))
  fs.writeFileSync(path.join(outDir, 'index.html'), batchHtml(record, ranked, out, failed))
  if (opts.save) {
    fs.mkdirSync(path.dirname(path.resolve(opts.save)), { recursive: true })
    fs.writeFileSync(opts.save, JSON.stringify(record, null, 2))
    lines.push('', `salvo pra comparar depois: ${opts.save} (tb-perf --lote ${opts.batch ?? '…'} --comparar ${opts.save})`)
  }
  lines.push(`relatório: ${path.join(outDir, 'index.html')}`, `tudo: ${outDir}`)

  const worse = base ? ranked.filter(r => delta(r.LCP_p75, before(r)?.LCP_p75).endsWith('✗')).length : 0
  const budgetBroken = rows.filter(r => !r.ok).length
  const bad = failed.length + budgetBroken + worse
  const fastest = ranked[0]
  const slowest = ranked[ranked.length - 1]
  const head = [
    `${bad ? '✗' : '✓'} lote · ${targets.length} URL(s) · ${ranked.length} no ranking`,
    conditions,
    fastest ? `mais rápido ${fastest.name} (${ms(fastest.LCP_p75)})` : null,
    slowest && slowest !== fastest ? `mais lento ${slowest.name} (${ms(slowest.LCP_p75)})` : null,
    failed.length ? `${failed.length} falhou` : null,
    budgetBroken ? `${budgetBroken} estourou o orçamento` : null,
    worse ? `${worse} piorou` : null,
    `${((Date.now() - started) / 1000).toFixed(0)}s`,
  ].filter(Boolean).join(' · ')
  const text = opts.json ? JSON.stringify({ ok: !bad, head, dir: outDir, ...record }, null, 2) : [head, ...lines].join('\n')
  await new Promise(r => process.stdout.write(`${text}\n`, r))
  return bad ? 1 : 0
}

function batchHtml(record, ranked, out, failed) {
  const cls = (k, v) => ({ '✓': 'ok', '⚠': 'meh', '✗': 'bad' })[rate(k, v)] ?? ''
  const td = (k, v, txt) => `<td class="${cls(k, v)}">${esc(txt)}</td>`
  const tr = (r, pos) => `<tr><td>${pos}</td><td><a href="#u${r.n}">${esc(r.name)}</a>${r.redirected ? ` <small>⚠ foi parar em ${esc(host(r.redirected))}</small>` : r.lcpLoader ? ' <small>⚠ LCP foi a tela de carregamento</small>' : ''}</td>${td('LCP', r.LCP_p75, ms(r.LCP_p75))}${td('FCP', r.FCP, ms(r.FCP))}${td('TTFB', r.TTFB, ms(r.TTFB))}${td('TBT', r.TBT, ms(r.TBT))}${td('CLS', r.CLS, r.CLS == null ? '—' : r.CLS.toFixed(3))}<td>${r.transfer == null ? '—' : esc(bytes(r.transfer))}</td><td>${r.js == null ? '—' : esc(bytes(r.js))}</td><td>${r.requests ?? '—'}</td></tr>`
  const strips = [...ranked, ...out].map(r => {
    const f = r.filmstrip
    const phases = Object.entries(r.lcpPhases ?? {}).map(([k, v]) => `${PHASE[k] ?? k} ${ms(v)}`).join(' · ')
    return `<section id="u${r.n}"><h2>${esc(r.name)}</h2><p><a href="${esc(r.url)}">${esc(r.url)}</a>${r.lcpEl ? `<br>LCP: <code>${esc(String(r.lcpEl).slice(0, 120))}</code>` : ''}${phases ? `<br>${esc(phases)}` : ''}</p>${f ? filmstripHtml(f, { prefix: `${r.dir}/` }) : ''}</section>`
  }).join('\n')
  const when = new Date(record.at).toLocaleString('pt-BR')
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Desempenho em lote · ${esc(when)}</title>
<style>
  body { font: 14px/1.5 system-ui, sans-serif; margin: 24px; color: #222; background: #fafafa; max-width: 1200px; }
  @media (prefers-color-scheme: dark) { body { color: #ddd; background: #161616; } a { color: #7ab7ff; } }
  h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 28px 0 4px; } p { margin: 0 0 8px; opacity: .85; }
  table { border-collapse: collapse; font-variant-numeric: tabular-nums; margin: 12px 0; }
  th, td { padding: 5px 10px; border-bottom: 1px solid #8884; text-align: right; white-space: nowrap; }
  th:nth-child(2), td:nth-child(2) { text-align: left; } th { font-weight: 600; opacity: .7; }
  td.ok { color: #1a9e5c; } td.meh { color: #c98a00; } td.bad { color: #d23c3c; font-weight: 600; }
  .wrap { overflow-x: auto; } small { opacity: .7; }
  ${STRIP_CSS}
</style></head><body>
<h1>Desempenho em lote</h1>
<p>${esc(when)} · ${esc(record.conditions)} · ${record.samples} carga(s) por URL · LCP no p75, demais na mediana · verde bom, amarelo precisa melhorar, vermelho ruim (limites do Google)</p>
<div class="wrap"><table><thead><tr><th></th><th>nome</th><th>LCP p75</th><th>FCP</th><th>TTFB</th><th>TBT</th><th>CLS</th><th>peso</th><th>JS</th><th>req</th></tr></thead><tbody>
${ranked.map((r, k) => tr(r, `${k + 1}.`)).join('\n')}
${out.map(r => tr(r, '–')).join('\n')}
${failed.map(f => `<tr><td>✗</td><td>${esc(f.name)} <small>não mediu: ${esc(f.error)}</small></td><td colspan="8"></td></tr>`).join('\n')}
</tbody></table></div>
${strips}
</body></html>`
}
