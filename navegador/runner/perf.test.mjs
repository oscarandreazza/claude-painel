// node --test runner/  (as partes puras do desempenho: estatística, orçamento, comparação, diagnóstico)
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { aggregate, checkBudget, compare, medianSample, perfHints, perfLine, readBudget } from './perf.mjs'
import { readTargets, site } from './perf-batch.mjs'
import { filmstripHtml, traceMarks } from './filmstrip.mjs'

test('aggregate: mediana, p75, faixa', () => {
  const st = aggregate([{ LCP: 1000, CLS: 0 }, { LCP: 3000, CLS: 0.2 }, { LCP: 2000, CLS: 0.1 }, { LCP: 4000, CLS: 0.05 }])
  assert.equal(st.LCP.median, 2000)
  assert.equal(st.LCP.p75, 3000)
  assert.equal(st.LCP.min, 1000)
  assert.equal(st.LCP.max, 4000)
  assert.equal(st.LCP.n, 4)
})

test('orçamento: unidades, apelidos em pt-BR e o que estoura', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'perf-')), 'b.json')
  fs.writeFileSync(file, JSON.stringify({ LCP: '2,5s', peso: '1.5MB', 'js-nao-usado': '150kB', 'requisições': 60, CLS: 0.1 }))
  const b = readBudget(file)
  assert.deepEqual(b, { LCP: 2500, transfer: 1.5 * 1048576, unusedJs: 150 * 1024, requests: 60, CLS: 0.1 })
  const r = checkBudget({ LCP: 2600, transfer: 1000, unusedJs: 1, requests: 60, CLS: 0.1 }, b)
  assert.equal(r.broken, 1)
  assert.match(r.lines[0], /^✗ LCP 2.6s > 2.5s/)
  fs.writeFileSync(file, JSON.stringify({ velocidade: 1 }))
  assert.throws(() => readBudget(file), /não conheço "velocidade"/)
})

test('comparação: só conta piora acima dos dois limites; peso de método diferente fica de fora', () => {
  const c = compare({ LCP: 2000, TTFB: 510, transfer: 2e6 }, { LCP: 1500, TTFB: 500, transfer: 1e6 })
  assert.equal(c.worse, 2) // LCP e peso; TTFB +10 ms é ruído
  assert.equal(compare({ transfer: 2e6 }, { transfer: 1e6 }, { skipWeight: true }).worse, 0)
  assert.equal(compare({ LCP: 1000 }, { LCP: 2000 }).better, 1)
})

test('amostra mediana e diagnóstico', () => {
  assert.equal(medianSample([{ LCP: 3 }, { LCP: 1 }, { LCP: 2 }]).LCP, 2)
  assert.deepEqual(perfHints({}), [])
  const m = {
    LCP: 5000, FCP: 900, CLS: 0, TTFB: 200, TBT: 0, requests: 3, transfer: 1000, dom: 10,
    diag: {
      lcp: { el: 'img.hero', url: '/hero.jpg', phases: { ttfb: 200, espera: 2000, download: 2500, render: 300 }, lazy: true, priority: null, preloaded: false, viaCss: false },
      cls: [], inp: null, loafBlocking: 0, scripts: [], byType: {}, third: { n: 0, bytes: 0, hosts: [] },
      opaque: 0, heaviest: [], slowest: [], blocking: [], uncompressed: [], oversized: [], legacy: [], noDims: 0, domDepth: 3,
    },
  }
  const h = perfHints(m)
  assert.match(h[0], /^LCP 5.0s: img.hero/)
  assert.match(h[0], /maior: download/)
  assert.ok(h.some(x => /loading="lazy"/.test(x)))
  assert.ok(h.some(x => /preload/.test(x)))
  assert.match(perfLine(m), /LCP 5.0s ✗/)
})

test('lote: lê url solta, nome<TAB>url com colunas a mais, nome url, comentário e nome repetido', () => {
  const t = readTargets('# lista\nCakto\thttps://pay.cakto.com.br/a\tobs\nhttps://ex.com/p/\nMeu site https://b.com\nex.com\n\nCakto\thttps://c.com')
  assert.deepEqual(t, [
    { name: 'Cakto', url: 'https://pay.cakto.com.br/a' },
    { name: 'ex.com/p', url: 'https://ex.com/p/' },
    { name: 'Meu site', url: 'https://b.com' },
    { name: 'ex.com', url: 'http://ex.com' },
    { name: 'Cakto (2)', url: 'https://c.com' },
  ])
})

test('filmstrip: FCP e LCP do trace contam da navegação principal, sem iframe nem navegação anterior', () => {
  const url = 'https://a.com/x'
  const nav = (ts, id, u, main = true) => ({ name: 'navigationStart', ts, args: { data: { isLoadingMainFrame: main, documentLoaderURL: u, navigationId: id } } })
  const ev = [
    nav(1_000_000, 'n1', url),
    nav(1_500_000, 'n2', 'https://www.google.com/recaptcha', false),
    { name: 'firstContentfulPaint', ts: 4_000_000, args: { data: { navigationId: 'n1' } } },
    { name: 'largestContentfulPaint::Candidate', ts: 4_000_000, args: { data: { navigationId: 'n1' } } },
    { name: 'largestContentfulPaint::Candidate', ts: 6_250_000, args: { data: { navigationId: 'n1' } } },
    { name: 'largestContentfulPaint::Candidate', ts: 7_000_000, args: { data: { navigationId: 'n2' } } },
  ]
  assert.deepEqual(traceMarks(Buffer.from(JSON.stringify({ traceEvents: ev })), url), { FCP: 3000, LCP: 5250 })
  assert.equal(traceMarks(Buffer.from('nada'), url), null)
})

test('filmstrip: HTML marca FCP e LCP e usa a pasta da URL no lote', () => {
  const h = filmstripHtml({ step: 500, frames: [
    { file: 'filmstrip/01.jpg', ms: 0, fcp: false, lcp: false },
    { file: 'filmstrip/02.jpg', ms: 500, fcp: true, lcp: false },
    { file: 'filmstrip/03.jpg', ms: 1500, fcp: false, lcp: true },
  ] }, { prefix: '04/' })
  assert.match(h, /src="04\/filmstrip\/02.jpg"/)
  assert.match(h, /class="fcp".*500 ms · FCP/)
  assert.match(h, /class="lcp".*1,5 s · LCP/)
  assert.equal(filmstripHtml(null), '')
})

test('lote: domínio do site ignora subdomínio e entende .com.br', () => {
  assert.equal(site('https://go.perfectpay.com.br/x'), site('https://checkout.perfectpay.com.br/y'))
  assert.notEqual(site('https://app.monetizze.com.br/r/1'), site('https://liftsculpy.com.br/'))
  assert.equal(site('https://www.pay.hub.la/a'), 'hub.la')
  assert.equal(site('https://a.b.example.co.uk'), 'example.co.uk')
})
