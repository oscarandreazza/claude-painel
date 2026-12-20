// Lighthouse da página do painel, com a sessão dela.
//
// O navegador do painel (Electron) não abre aba nova pelo CDP
// (Target.createTarget), que o Lighthouse exige; então ele roda num Chrome
// headless à parte (lighthouse-job.mjs), que recebe os cookies e o
// localStorage da origem medida. As dependências (lighthouse, com puppeteer-core
// e chrome-launcher) ficam em ~/.tbab/lighthouse, instaladas na primeira vez,
// pra não pesar no plugin.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clip } from './lib.mjs'
import { ms } from './perf.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = path.join(os.homedir(), '.tbab', 'lighthouse')
const VERSION = '12'

const run = (cmd, args, opts) => new Promise(resolve => {
  execFile(cmd, args, { maxBuffer: 1 << 24, ...opts }, (err, stdout, stderr) => resolve({ err, stdout, stderr }))
})

async function ensureInstalled() {
  if (fs.existsSync(path.join(HOME, 'node_modules', 'lighthouse', 'package.json'))) return null
  fs.mkdirSync(HOME, { recursive: true })
  if (!fs.existsSync(path.join(HOME, 'package.json'))) fs.writeFileSync(path.join(HOME, 'package.json'), '{ "private": true, "type": "module" }\n')
  const { err, stderr } = await run('npm', ['install', '--no-audit', '--no-fund', '--silent', '--no-bin-links', `lighthouse@${VERSION}`], { cwd: HOME, timeout: 300_000 })
  return err ? `não consegui instalar o lighthouse em ${HOME} (${clip(String(stderr || err.message).trim().split('\n').pop(), 140)})` : null
}

/** Cookies (só os que valem pra URL) e localStorage da origem, tirados da aba. */
async function sessionOf(page, url) {
  const origin = new URL(url).origin
  let cookies = []
  try {
    cookies = (await page.context().cookies(url)).map(c => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path, httpOnly: c.httpOnly, secure: c.secure,
      ...(c.expires > 0 ? { expires: c.expires } : {}),
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    }))
  } catch {}
  let storage = {}
  try {
    if (new URL(page.url()).origin === origin) storage = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)))
  } catch {}
  return { origin, cookies, storage }
}

/**
 * Mede a URL (com a sessão da aba, se `page` vier). Devolve as linhas da saída.
 * mobile: emulação de celular com rede e CPU lentas (o padrão do Lighthouse);
 * sem ele, o preset desktop.
 */
export async function lighthouse(url, { page = null, mobile = false, dir }) {
  if (!/^https?:/.test(url)) return [`lighthouse: pulado (${url} não é http)`]
  const failed = await ensureInstalled()
  if (failed) return [`lighthouse: ${failed}`]
  fs.copyFileSync(path.join(HERE, 'lighthouse-job.mjs'), path.join(HOME, 'job.mjs'))
  const out = path.join(dir, 'lighthouse')
  fs.mkdirSync(dir, { recursive: true })
  const session = page ? await sessionOf(page, url) : { origin: new URL(url).origin, cookies: [], storage: {} }
  const jobFile = path.join(HOME, `job-${process.pid}-${Date.now()}.json`)
  fs.writeFileSync(jobFile, JSON.stringify({ url, mobile, out, ...session, chromePath: process.env.TB_CHROME ?? null }), { mode: 0o600 })
  const { err, stderr } = await run('node', [path.join(HOME, 'job.mjs'), jobFile], { cwd: HOME, timeout: 240_000 })
  fs.rmSync(jobFile, { force: true })
  let lhr = null
  try { lhr = JSON.parse(fs.readFileSync(`${out}.report.json`, 'utf8')) } catch {}
  if (err || !lhr) return [`lighthouse: falhou (${clip(String(stderr || err?.message || 'sem relatório').trim().split('\n')[0], 180)})`]
  return summarize(lhr, { mobile, out, session, url })
}

function summarize(lhr, { mobile, out, session, url }) {
  const NAME = { performance: 'desempenho', accessibility: 'acessibilidade', 'best-practices': 'boas práticas', seo: 'SEO' }
  const scores = Object.entries(lhr.categories).map(([k, c]) => `${NAME[k] ?? k} ${c.score == null ? '—' : Math.round(c.score * 100)}`)
  const a = lhr.audits
  const num = id => a[id]?.numericValue
  const sessionTxt = session.cookies.length || Object.keys(session.storage).length
    ? `com a sessão do painel: ${session.cookies.length} cookie(s), ${Object.keys(session.storage).length} chave(s) de localStorage`
    : 'sem sessão'
  const lines = [`lighthouse (${mobile ? 'celular: 4G lento + CPU 4x' : 'desktop'}, Chrome headless ${sessionTxt}): ${scores.join(' · ')}`]
  lines.push(`  laboratório: FCP ${ms(num('first-contentful-paint'))} · LCP ${ms(num('largest-contentful-paint'))} · TBT ${ms(num('total-blocking-time'))} · CLS ${a['cumulative-layout-shift']?.displayValue ?? '—'} · Speed Index ${ms(num('speed-index'))}`)
  const final = lhr.finalDisplayedUrl ?? lhr.finalUrl
  if (final && new URL(final).pathname !== new URL(url).pathname) lines.push(`  ⚠ terminou em ${final}: redirecionou (login vencido? a sessão do painel não valeu?)`)
  // Oportunidades: o que mais economiza (tempo ou bytes).
  const opps = Object.values(a)
    .filter(x => x.score != null && x.score < 0.9 && (x.metricSavings?.LCP || x.metricSavings?.FCP || x.metricSavings?.TBT || x.details?.overallSavingsMs || x.details?.overallSavingsBytes))
    .map(x => ({ title: x.title, msSave: x.details?.overallSavingsMs ?? Math.max(x.metricSavings?.LCP ?? 0, x.metricSavings?.FCP ?? 0, x.metricSavings?.TBT ?? 0), bytesSave: x.details?.overallSavingsBytes ?? 0, display: x.displayValue }))
    .filter(x => x.msSave >= 50 || x.bytesSave >= 20 * 1024)
    .sort((p, q) => q.msSave - p.msSave || q.bytesSave - p.bytesSave)
    .slice(0, 5)
    .map(x => `${x.title}${x.msSave >= 50 ? ` (−${ms(x.msSave)})` : x.display ? ` (${x.display})` : ''}`)
  if (opps.length) lines.push(`  oportunidades: ${opps.join(' | ')}`)
  const diag = ['bootup-time', 'mainthread-work-breakdown', 'dom-size', 'third-party-summary', 'total-byte-weight']
    .map(id => a[id]).filter(x => x && x.score != null && x.score < 0.9 && x.displayValue).map(x => `${x.title}: ${x.displayValue}`)
  if (diag.length) lines.push(`  diagnósticos: ${diag.join(' | ')}`)
  const failedOf = cat => (lhr.categories[cat]?.auditRefs ?? [])
    .map(r => a[r.id]).filter(x => x && x.score === 0 && x.scoreDisplayMode === 'binary').slice(0, 4).map(x => x.title)
  const a11y = failedOf('accessibility')
  if (a11y.length) lines.push(`  acessibilidade: ${a11y.join(' | ')}`)
  const bp = failedOf('best-practices')
  if (bp.length) lines.push(`  boas práticas: ${bp.join(' | ')}`)
  lines.push(`  relatório: ${out}.report.html`)
  return lines
}
