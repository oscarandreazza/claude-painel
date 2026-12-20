#!/usr/bin/env node
// tb-perf: mede o desempenho de uma URL a sério, no navegador do painel (a
// pessoa vê as cargas) ou no Chrome de verdade (--chrome).
//
// Várias cargas frias (cache desligado), com rede e CPU simuladas se pedir;
// mediana, p75 e variação de cada métrica; diagnóstico da amostra mediana
// (elemento e fases do LCP, quem mexe no layout, scripts que travam, peso,
// bloqueios, compressão, imagens); uma carga a mais pra cobertura de JS/CSS e
// heap; orçamento, comparação com uma medida salva e Lighthouse com a sessão.
// Saída curta pro agente; código 1 se estourar orçamento ou piorar.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { asset, clip, connect, connectChrome, emulate, eventsWriter, fillIn, removeEndcard, shortError, sleep } from './lib.mjs'
import {
  METRICS, LIMITS, NETWORKS, aggregate, bytes, checkBudget, compare, coverage, measure, medianSample, ms,
  netRecorder, perfHints, rate, readBudget, settle, shortUrl, throttle, withNetwork,
} from './perf.mjs'
import { lighthouse } from './lighthouse.mjs'
import { filmstrip, filmstripPage } from './filmstrip.mjs'
import { runBatch } from './perf-batch.mjs'

const USAGE = `tb-perf [url] [opções]   mede o desempenho da URL (sem url: a página aberta no painel)
tb-perf url1 url2 … [opções]  ou  tb-perf --lote urls.tsv [opções]
                        mede várias URLs nas mesmas condições e sai com o ranking

amostras e condições:
  --amostras N          cargas medidas (padrão 5; mínimo 1). Mediana e p75 de cada métrica
  --rede 4g|3g|wifi     simula a rede (4g = o do Lighthouse celular; wifi = o desktop)
  --cpu N               CPU N vezes mais lenta (4 = celular médio, o do Lighthouse)
  --celular             tela de iPhone + toque; sem --rede/--cpu, liga 4g e CPU 4x
  --tela 1280[x800]     largura (e altura) da tela
  --quente              mede visitas repetidas (cache ligado; a 1ª carga só aquece)
  --esperar "texto"     em cada carga, espera esse texto aparecer antes de medir (página que
                        mostra uma tela de carregamento e só depois o conteúdo; até 60 s)
  --rolar               rola a página até o fim e volta antes de medir (CLS de quem
                        aparece mais abaixo, imagens lazy)
  --sem-pixel           não deixa sair evento de pixel (Meta, Google Ads/Analytics, TikTok,
                        Clarity, Hotjar…): medir página de terceiro sem sujar os dados dele
diagnóstico:
  --sem-cobertura       pula a carga extra de cobertura de JS/CSS e heap
  --lighthouse          Lighthouse num Chrome headless com os cookies e o localStorage da
                        página (mede a página logada); com --celular, perfil de celular
  --filme               filmstrip: uma carga a mais, gravada, com um quadro da tela a cada
                        intervalo (FCP e LCP marcados); sai filmstrip.jpg e filmstrip.html
lote:
  --lote arq            uma URL por linha, ou "nome<TAB>url" (# comenta); cada URL é medida
                        com as opções acima; sai a tabela do mais rápido ao mais lento,
                        lote.json e index.html (com os filmstrips, se --filme)
  --salvar / --comparar no lote, guardam e comparam o lote.json inteiro (por nome)
critério:
  --orcamento arq.json  limites ({"LCP":"2.5s","CLS":0.1,"js":"300kB","peso":"1.5MB",
                        "requisicoes":60,"js-nao-usado":"150kB"}); vale o p75; estourou = código 1
  --salvar arq.json     guarda esta medida (pra comparar depois)
  --comparar arq.json   compara as medianas com uma medida salva; piorou = código 1
outros:
  --chrome [perfil]     mede no seu Google Chrome (Playwright Extension), fora do painel
  --browser <chave>     navegador do painel, com mais de um aberto
  --relatorio-em <dir>  pasta do perf.json completo e do relatório do Lighthouse
  --json                saída inteira em JSON`

function parseArgs(argv) {
  const opts = { url: null, urls: [], batch: null, filmstrip: false, label: null, waitFor: null, samples: 5, network: null, cpu: null, mobile: false, size: null, warm: false, scroll: false, coverage: true, lighthouse: false, noPixel: false, budget: null, save: null, compare: null, chrome: null, browser: null, dir: null, json: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      const v = argv[++i]
      if (v == null) throw new Error(`${a} precisa de um valor`)
      return v
    }
    if (a === '--amostras' || a === '-n') opts.samples = Math.max(1, parseInt(next(), 10) || 1)
    else if (a === '--rede') opts.network = next().toLowerCase()
    else if (a === '--cpu') opts.cpu = Math.max(1, parseFloat(next()) || 1)
    else if (a === '--celular') opts.mobile = true
    else if (a === '--tela') {
      const [w, h] = next().split('x').map(n => parseInt(n, 10))
      opts.size = [w, h || null]
    } else if (a === '--quente') opts.warm = true
    else if (a === '--rolar') opts.scroll = true
    else if (a === '--sem-cobertura') opts.coverage = false
    else if (a === '--sem-pixel') opts.noPixel = true
    else if (a === '--lighthouse') opts.lighthouse = true
    else if (a === '--filme' || a === '--filmstrip') opts.filmstrip = true
    else if (a === '--lote') opts.batch = next()
    else if (a === '--rotulo') opts.label = next()
    else if (a === '--esperar') opts.waitFor = next()
    else if (a === '--orcamento' || a === '--budget') opts.budget = next()
    else if (a === '--salvar') opts.save = next()
    else if (a === '--comparar') opts.compare = next()
    else if (a === '--chrome') opts.chrome = argv[i + 1] && !argv[i + 1].startsWith('-') && !/^https?:|^localhost|\//.test(argv[i + 1]) ? argv[++i] : 'Default'
    else if (a === '--browser') opts.browser = next()
    else if (a === '--relatorio-em') opts.dir = next()
    else if (a === '--json') opts.json = true
    else if (a === '-h' || a === '--help') opts.help = true
    else if (a.startsWith('-')) throw new Error(`opção desconhecida: ${a}`)
    else opts.urls.push(/^[a-z]+:/i.test(a) ? a : `http://${a}`)
  }
  if (opts.network && !NETWORKS[opts.network]) throw new Error(`--rede ${opts.network}: use ${Object.keys(NETWORKS).join(', ')}`)
  if (opts.mobile && !opts.network && opts.cpu == null) { opts.network = '4g'; opts.cpu = 4 }
  opts.url = opts.urls[0] ?? null
  if (opts.urls.length > 1 && opts.batch) throw new Error('use --lote ou várias URLs, não os dois')
  return opts
}

const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length))

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.log(`✗ tb-perf: ${err.message}\n\n${USAGE}`)
    process.exit(2)
  }
  if (opts.help) { console.log(USAGE); process.exit(0) }
  if (opts.batch || opts.urls.length > 1) {
    const code = await runBatch(opts, { script: fileURLToPath(import.meta.url) })
    process.exit(code)
  }
  const budget = opts.budget ? readBudget(opts.budget) : null
  let base = null
  if (opts.compare) {
    try { base = JSON.parse(fs.readFileSync(opts.compare, 'utf8')) } catch (err) { throw new Error(`--comparar ${opts.compare}: ${String(err.message).split('\n')[0]}`) }
  }

  const { browser, page, dir, viewport, external } = opts.chrome ? await connectChrome(opts.chrome) : await connect(opts.browser)
  await removeEndcard(page)
  const url = opts.url ?? page.url()
  if (!/^https?:/.test(url)) throw new Error(`a página aberta (${url}) não é http: passe a URL`)
  const outDir = path.resolve(opts.dir ?? path.join(dir, 'desempenho', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)))

  // Progresso no painel: cada carga é um passo (o plugin mostra o placar).
  const emit = external ? () => {} : eventsWriter(dir)
  const capJs = asset('caption.js')
  const capTitle = (() => { try { return fs.readFileSync(path.join(dir, 'caption.txt'), 'utf8').trim() } catch { return '' } })()
  const caption = async sub => { if (capJs && capTitle) await page.evaluate(fillIn(capJs, '$DATA', JSON.stringify({ title: capTitle, sub }))).catch(() => {}) }
  const step = async (label, fn) => {
    if (opts.label) label = `${opts.label}: ${label}`
    emit({ cmd: 'step', ok: true, out: '', target: '', phase: 'add', label, check: false })
    let ok = false
    let err = null
    try {
      const out = await fn()
      ok = true
      return out
    } catch (e) {
      err = e
      throw e
    } finally {
      emit({ cmd: 'step', ok, out: ok ? '✓' : clip(shortError(err), 200), target: '' })
    }
  }

  const started = Date.now()
  const { undo: undoEmulation, label: screenLabel, screen, fit } = await emulate(page, { mobile: opts.mobile, size: opts.size, panel: viewport })
  const thr = await throttle(page, { network: opts.network, cpu: opts.cpu, cold: !opts.warm, noPixel: opts.noPixel })
  const conditions = [screenLabel, thr.label, opts.warm ? 'cache quente (visitas repetidas)' : null].filter(Boolean).join(' · ') || 'sem simulação, cache frio'
  const samples = []
  const failures = []
  let finalUrl = null
  let film = null
  const net = await netRecorder(page).catch(() => null)
  try {
    const load = async () => {
      await page.goto(url, { waitUntil: 'load', timeout: 90_000 })
      if (opts.waitFor) await page.getByText(opts.waitFor).first().waitFor({ timeout: 60_000 }).catch(() => { throw new Error(`"${opts.waitFor}" não apareceu em 60 s`) })
      await settle(page)
      if (opts.scroll) {
        await page.evaluate(async () => {
          const h = document.documentElement.scrollHeight
          for (let y = 0; y < h; y += innerHeight * 0.8) { scrollTo(0, y); await new Promise(r => setTimeout(r, 120)) }
          scrollTo(0, 0)
        }).catch(() => {})
        await sleep(400)
      }
    }
    if (opts.warm) await step('aquecer o cache', load)
    for (let i = 1; i <= opts.samples; i++) {
      try {
        const m = await step(`amostra ${i}/${opts.samples}`, async () => {
          net?.reset()
          await load()
          const got = await measure(page)
          if (!got) throw new Error('a página não deixou medir')
          return withNetwork(got, net?.summary(url))
        })
        samples.push(m)
        await caption(`amostra ${i}/${opts.samples}: LCP ${ms(m.LCP)}`)
      } catch (err) {
        failures.push(`amostra ${i}: ${shortError(err)}`)
      }
    }
    if (samples.length) finalUrl = page.url()
    // Filmstrip: uma carga a mais, nas mesmas condições, fora da estatística.
    if (opts.filmstrip && samples.length) {
      // Uma segunda tentativa: a gravação às vezes não pega quadro nenhum.
      for (let tries = 0; tries < 2 && (!film || film.error); tries++) {
        film = await step(tries ? 'filmstrip da carga (de novo)' : 'filmstrip da carga', async () => {
          const f = await filmstrip(page, url, outDir, { waitFor: opts.waitFor, screen, fit })
          if (f.error) throw new Error(f.error)
          return f
        }).catch(err => ({ error: shortError(err) }))
      }
    }
  } finally {
    await thr.undo()
    await net?.stop()
  }
  let cov = null
  if (opts.coverage && samples.length) cov = await step('cobertura de JS/CSS e memória', () => coverage(page, url)).catch(() => null)
  await undoEmulation()
  if (!samples.length) {
    console.log(`✗ tb-perf: nenhuma amostra deu certo em ${url}\n  ${failures.join('\n  ')}`)
    process.exit(1)
  }

  const stats = aggregate(samples)
  const median = medianSample(samples)
  const medians = Object.fromEntries(Object.entries(stats).map(([k, s]) => [k, s.median]))
  const p75s = Object.fromEntries(Object.entries(stats).map(([k, s]) => [k, s.p75]))
  if (cov?.js) { medians.unusedJs = cov.js.unused; p75s.unusedJs = cov.js.unused }

  const lines = []
  if (opts.waitFor) lines.push(`  esperou "${opts.waitFor}" aparecer em cada carga antes de medir`)
  // Tabela: mediana, p75 (vale pra nota, como no CrUX), faixa e variação.
  lines.push(`  ${pad('', 12)}${pad('mediana', 12)}${pad('p75', 12)}${pad('faixa', 18)}variação`)
  const unstable = []
  for (const k of ['LCP', 'FCP', 'CLS', 'TTFB', 'TBT', 'load', 'requests', 'transfer', 'js', 'css', 'img', 'font', 'third', 'dom']) {
    const s = stats[k]
    if (!s) continue
    if (['js', 'css', 'img', 'font', 'third'].includes(k) && !s.max) continue
    const f = METRICS[k].fmt
    const r = LIMITS[k] ? ` ${rate(k, s.p75)}` : ''
    const cv = s.n > 1 ? `${Math.round(s.cv * 100)}%` : '—'
    if (s.n > 2 && s.cv > 0.2 && LIMITS[k] && s.max - s.min > (k === 'CLS' ? 0.02 : 100)) unstable.push(k)
    lines.push(`  ${pad(METRICS[k].label, 12)}${pad(f(s.median), 12)}${pad(f(s.p75) + r, 12)}${pad(s.n > 1 ? `${f(s.min)}–${f(s.max)}` : '', 18)}${cv}`)
  }
  if (unstable.length) lines.push(`  ⚠ instável: ${unstable.join(', ')} variam mais de 20% entre amostras; rode com mais --amostras (ou o servidor oscila)`)
  if (failures.length) lines.push(`  ⚠ ${failures.length} amostra(s) falharam: ${failures.join(' | ')}`)

  const hints = perfHints(median, { all: true })
  if (hints.length) {
    lines.push('', `diagnóstico (amostra mediana, LCP ${ms(median.LCP)}):`)
    for (const h of hints) lines.push(`  ${h}`)
  }
  if (cov) {
    const parts = []
    if (cov.js) parts.push(`JS não usado ${bytes(cov.js.unused)} de ${bytes(cov.js.total)} (${Math.round((cov.js.unused / cov.js.total) * 100)}%)`)
    if (cov.css) parts.push(`CSS não usado ${bytes(cov.css.unused)} de ${bytes(cov.css.total)} (${Math.round((cov.css.unused / cov.css.total) * 100)}%)`)
    if (parts.length) lines.push(`  cobertura (na carga, sem interação): ${parts.join(' · ')}`)
    const big = cov.files.filter(f => f.unused > 20 * 1024)
    if (big.length) lines.push(`    mais sobra: ${big.map(f => `${shortUrl(f.url, 60)} ${bytes(f.unused)} (${Math.round((f.unused / f.size) * 100)}%)${f.copies > 1 ? `, carregado ${f.copies}x` : ''}`).join(' · ')}`)
    if (cov.heap) lines.push(`  memória: heap ${bytes(cov.heap)} depois do GC`)
    if (cov.error) lines.push(`  (cobertura não rodou: ${clip(cov.error, 120)})`)
  }

  let broken = 0
  if (budget) {
    const res = checkBudget(p75s, budget)
    broken = res.broken
    lines.push('', `orçamento (${opts.budget}, p75): ${broken ? `${broken} estourado(s)` : 'dentro'}`)
    for (const l of res.lines) lines.push(`  ${l}`)
  }
  let worse = 0
  if (base) {
    const baseMedians = base.medians ?? {}
    const weightFrom = samples.every(x => x.weightFrom === 'rede') ? 'rede' : 'página'
    const skipWeight = base.weightFrom !== weightFrom
    const res = compare(medians, baseMedians, { skipWeight })
    if (skipWeight) res.lines.push(`– peso não comparado: a medida salva contou bytes ${base.weightFrom ? `pela ${base.weightFrom}` : 'de outro jeito'}, esta pela ${weightFrom}`)
    worse = res.worse
    const when = base.at ? new Date(base.at).toLocaleString('pt-BR') : '?'
    const sameCond = base.conditions === conditions ? '' : ` ⚠ condições diferentes (antes: ${base.conditions})`
    lines.push('', `comparado com ${opts.compare} (${when}, ${base.samples ?? '?'} amostras)${sameCond}: ${res.worse ? `${res.worse} piorou` : 'nada piorou'}${res.better ? `, ${res.better} melhorou` : ''}`)
    for (const l of res.lines) lines.push(`  ${l}`)
  }

  if (film) {
    if (film.error) lines.push('', `filmstrip: não saiu (${clip(film.error, 160)})`)
    else {
      const f = film.frames
      lines.push('', `filmstrip (carga à parte, ${f.length} quadros a cada ${ms(film.step)}): tela muda pela 1ª vez em ${ms(film.firstChange)}${film.m?.FCP != null ? ` · FCP ${ms(film.m.FCP)}` : ''}${film.m?.LCP != null ? ` · LCP ${ms(film.m.LCP)}` : ''}`)
      const iFcp = f.findIndex(x => x.fcp)
      if (iFcp > 1) lines.push(`  ${iFcp} quadros (até ${ms(f[iFcp - 1].ms)}) com a tela ainda sem conteúdo`)
      fs.writeFileSync(path.join(outDir, 'filmstrip.html'), filmstripPage(`Filmstrip · ${shortUrl(url)}`, film, conditions))
      lines.push(`  ver: ${path.join(outDir, 'filmstrip.html')}${film.composite ? ` · imagem: ${film.composite}` : ''}`)
    }
  }

  if (opts.lighthouse) {
    lines.push('')
    const lh = await step('Lighthouse', () => lighthouse(url, { page, mobile: opts.mobile, dir: outDir })).catch(err => [`lighthouse: falhou (${shortError(err)})`])
    lines.push(...lh)
  }

  const record = {
    url, finalUrl, at: Date.now(), conditions, samples: samples.length, medians, p75: p75s, stats,
    weightFrom: samples.every(x => x.weightFrom === 'rede') ? 'rede' : 'página',
    coverage: cov ? { js: cov.js, css: cov.css, heap: cov.heap, files: cov.files } : null,
    median, all: samples.map(({ diag, ...rest }) => rest),
    filmstripError: film?.error ?? null,
    filmstrip: film && !film.error ? { step: film.step, firstChange: film.firstChange, lastChange: film.lastChange, fcp: film.m?.FCP ?? null, lcp: film.m?.LCP ?? null, frames: film.frames, timeline: film.timeline, waitedAt: film.waitedAt ?? null, composite: film.composite ? path.relative(outDir, film.composite) : null } : null,
  }
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'perf.json'), JSON.stringify(record, null, 2))
  if (opts.save) {
    const { median: _m, all: _a, ...light } = record
    fs.mkdirSync(path.dirname(path.resolve(opts.save)), { recursive: true })
    fs.writeFileSync(opts.save, JSON.stringify(light, null, 2))
    lines.push('', `salvo pra comparar depois: ${opts.save} (tb-perf ${shortUrl(url)} --comparar ${opts.save})`)
  }
  lines.push(`tudo: ${path.join(outDir, 'perf.json')}`)

  const bad = Object.keys(LIMITS).filter(k => stats[k] && rate(k, stats[k].p75) === '✗')
  const meh = Object.keys(LIMITS).filter(k => stats[k] && rate(k, stats[k].p75) === '⚠')
  const failed = broken > 0 || worse > 0
  const mark = failed || bad.length ? '✗' : meh.length ? '⚠' : '✓'
  const verdict = [
    bad.length ? `ruim: ${bad.join(', ')}` : null,
    meh.length ? `precisa melhorar: ${meh.join(', ')}` : null,
    broken ? `orçamento estourado (${broken})` : null,
    worse ? `piorou (${worse})` : null,
  ].filter(Boolean).join(' · ') || 'Web Vitals bons (p75)'
  const head = `${mark} desempenho ${shortUrl(url)} · ${samples.length} amostra(s) · ${conditions} · ${verdict} · ${((Date.now() - started) / 1000).toFixed(1)}s`
  if (external) lines.unshift(`  chrome: ${external}`)
  const text = opts.json ? JSON.stringify({ ok: !failed, head, ...record }, null, 2) : [head, ...lines].join('\n')
  // Sem browser.close(): o navegador é o do painel (ou o Chrome da pessoa), só
  // desconecta. Sai só depois de escrever: num pipe, exit corta a saída grande.
  void browser
  process.stdout.write(`${text}\n`, () => process.exit(failed ? 1 : 0))
}

main().catch(err => {
  console.log(`✗ tb-perf: ${shortError(err)}`)
  process.exit(2)
})
