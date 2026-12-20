// Filmstrip da carga: o que a pessoa vê na tela, quadro a quadro, enquanto a
// página abre. Uma carga à parte (fora da estatística), nas mesmas condições
// de rede e CPU: parte de uma página em branco, grava o screencast do CDP (o
// navegador só manda quadro quando a tela muda) e escolhe quadros em
// intervalos fixos, marcando onde caem o FCP e o LCP dessa carga. Os tempos
// das marcas vêm de um trace do Chrome gravado junto: com tela simulada, o
// screencast sozinho às vezes faz a página não registrar o LCP. Sai em
// quadros soltos (filmstrip/NN.jpg), numa imagem só (filmstrip.jpg, via
// ffmpeg) e nos dados pro relatório.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { sleep } from './lib.mjs'
import { measure, settle } from './perf.mjs'

const STEPS = [100, 200, 250, 500, 1000, 1500, 2000, 3000, 5000, 10_000]

const run = (cmd, args) => new Promise(resolve => {
  execFile(cmd, args, { timeout: 60_000 }, err => resolve(!err))
})

/** Grava a carga de `url` e monta o filmstrip em `outDir`. */
export async function filmstrip(page, url, outDir, { maxFrames = 12, waitFor = null, screen = null, fit = null } = {}) {
  const dir = path.join(outDir, 'filmstrip')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  await page.goto('about:blank').catch(() => {})
  const cdp = await page.context().newCDPSession(page)
  const frames = []
  let meta = null
  let lastFrameAt = Date.now()
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    meta = metadata
    lastFrameAt = Date.now()
    // Tempo do quadro: o do navegador; se faltar ou destoar, o de chegada.
    const got = Date.now()
    const ts = metadata?.timestamp ? metadata.timestamp * 1000 : got
    frames.push({ t: Math.abs(ts - got) > 2000 ? got : ts, data })
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1600, maxHeight: 1600, everyNthFrame: 1 })
  await sleep(400) // o quadro da página em branco
  // Tela simulada maior que o painel: reduz a imagem pra caber (o screencast
  // só grava a parte visível). As medidas não mudam: só a imagem é reduzida.
  let scale = 1
  if (screen && fit && meta?.deviceWidth && meta?.deviceHeight) {
    scale = Math.min(1, meta.deviceWidth / screen[0], meta.deviceHeight / screen[1])
    if (scale < 0.98) { await fit(scale); await sleep(400) } else scale = 1
  }
  const browser = page.context().browser()
  const tracing = await browser?.startTracing(page, { screenshots: false, categories: ['loading', 'blink.user_timing'] }).then(() => true, () => false)
  const t0 = Date.now()
  let m = null
  let view = null
  let waitedAt = null
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 90_000 })
    if (waitFor) {
      await page.getByText(waitFor).first().waitFor({ timeout: 60_000 }).catch(() => {})
      waitedAt = Date.now() - t0
    }
    await settle(page)
    // Espera a tela parar de mudar (até 15 s a mais: carrossel muda pra sempre);
    // medir antes perde o LCP de quem aparece tarde.
    const until = Date.now() + 15_000
    while (Date.now() - lastFrameAt < 1500 && Date.now() < until) await sleep(250)
    m = await measure(page)
    // Tamanho da tela simulada; sem ela, o da janela (o site pode mexer no
    // viewport com a meta tag, então o da emulação vale mais).
    view = screen ? [screen[0] * scale, screen[1] * scale] : await page.evaluate(() => [innerWidth, innerHeight]).catch(() => null)
  } finally {
    if (scale < 1) await fit(1)
    await cdp.send('Page.stopScreencast').catch(() => {})
    await cdp.detach().catch(() => {})
    if (tracing) {
      const marks = await browser.stopTracing().then(b => traceMarks(b, url), () => null)
      if (marks && m) m = { ...m, FCP: marks.FCP ?? m.FCP, LCP: marks.LCP ?? m.LCP }
      else if (marks) m = marks
    }
  }
  frames.sort((a, b) => a.t - b.t)
  const before = frames.filter(f => f.t <= t0)
  const blank = before[before.length - 1] ?? null
  const after = frames.filter(f => f.t > t0).map(f => ({ ...f, rel: f.t - t0 }))
  const changes = after.filter(f => !blank || f.data !== blank.data)
  const firstChange = changes[0]?.rel ?? null
  const lastChange = changes[changes.length - 1]?.rel ?? null
  if (!changes.length) return { error: 'a tela ficou igual à página em branco a carga toda (tela de carregamento? tente --esperar "texto")', m }

  // Até onde mostrar: o último quadro que mudou, sem passar muito do LCP
  // (carrossel e animação mudam a tela pra sempre).
  const lcp = m?.LCP ?? lastChange
  // Com --esperar, vai pelo menos até o texto aparecer (o LCP pode ser o
  // spinner da tela de carregamento, bem antes do conteúdo).
  const end = Math.max(lcp, Math.min(lastChange, Math.max(lcp, m?.FCP ?? 0, waitedAt ?? 0) + 3000), firstChange, waitedAt ? Math.min(lastChange, waitedAt + 500) : 0)
  const step = STEPS.find(s => Math.ceil(end / s) + 1 <= maxFrames) ?? STEPS[STEPS.length - 1]
  const slots = Math.ceil(end / step) + 1
  const picked = []
  let fcpMarked = false
  let lcpMarked = false
  for (let i = 0; i < slots; i++) {
    const at = i * step
    let frame = blank
    for (const f of after) { if (f.rel <= at) frame = f; else break }
    if (!frame) frame = after[0]
    const file = path.join(dir, `${String(i + 1).padStart(2, '0')}.jpg`)
    fs.writeFileSync(file, Buffer.from(frame.data, 'base64'))
    const isFcp = !fcpMarked && m?.FCP != null && at >= m.FCP
    const isLcp = !lcpMarked && m?.LCP != null && at >= m.LCP
    if (isFcp) fcpMarked = true
    if (isLcp) lcpMarked = true
    picked.push({ file: path.relative(outDir, file), ms: at, fcp: isFcp, lcp: isLcp })
  }

  // Linha do tempo pra tocar a carga: cada mudança de tela, no máximo uma a
  // cada 100 ms, do início até um pouco depois do fim do filmstrip.
  const tlDir = path.join(dir, 'linha')
  fs.mkdirSync(tlDir)
  const timeline = []
  const tlEnd = Math.min(lastChange, (slots - 1) * step + 1000)
  let prev = null
  for (let at = 0; at <= tlEnd + 100; at += 100) {
    let frame = blank
    for (const f of after) { if (f.rel <= at) frame = f; else break }
    if (!frame) frame = after[0]
    if (frame.data === prev) continue
    prev = frame.data
    const n = timeline.length + 1
    fs.writeFileSync(path.join(tlDir, `${String(n).padStart(4, '0')}.jpg`), Buffer.from(frame.data, 'base64'))
    timeline.push({ ms: at, file: path.relative(outDir, path.join(tlDir, `${String(n).padStart(4, '0')}.jpg`)) })
  }

  // O screencast grava o painel inteiro; com a tela simulada (celular,
  // --tela) a página ocupa só o canto de cima à esquerda: recorta pra ela.
  let dims = jpegSize(Buffer.from(after[0].data, 'base64'))
  if (dims && view && meta?.deviceWidth && meta?.deviceHeight) {
    const fw = Math.min(1, view[0] / meta.deviceWidth)
    const fh = Math.min(1, view[1] / meta.deviceHeight)
    if (fw < 0.97 || fh < 0.97) {
      const cw = 2 * Math.floor((dims.w * fw) / 2)
      const ch = 2 * Math.floor((dims.h * fh) / 2)
      const crop = async (folder, pattern) => {
        const tmp = path.join(folder, 'crop')
        fs.mkdirSync(tmp)
        const ok = await run('ffmpeg', ['-y', '-loglevel', 'error', '-start_number', '1', '-i', path.join(folder, pattern), '-vf', `crop=${cw}:${ch}:0:0`, '-q:v', '3', '-start_number', '1', path.join(tmp, pattern)])
        if (ok) for (const f of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, f), path.join(folder, f))
        fs.rmSync(tmp, { recursive: true, force: true })
        return ok
      }
      if (await crop(dir, '%02d.jpg')) dims = { w: cw, h: ch }
      await crop(tlDir, '%04d.jpg')
    }
  }

  // Uma imagem só com todos os quadros, da esquerda pra direita.
  let composite = null
  if (dims) {
    const w = dims.w > dims.h ? 320 : 180
    const h = 2 * Math.round((w * dims.h) / dims.w / 2)
    const cols = picked.length <= 6 ? picked.length : Math.ceil(picked.length / 2)
    const rows = Math.ceil(picked.length / cols)
    const out = path.join(outDir, 'filmstrip.jpg')
    const ok = await run('ffmpeg', [
      '-y', '-loglevel', 'error', '-start_number', '1', '-i', path.join(dir, '%02d.jpg'),
      '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:white,tile=${cols}x${rows}:padding=10:margin=10:color=white`,
      '-frames:v', '1', '-q:v', '3', out,
    ])
    if (ok && fs.existsSync(out)) composite = out
  }
  fs.writeFileSync(path.join(dir, 'linha.json'), JSON.stringify({ end: tlEnd, frames: timeline }))
  return { frames: picked, step, firstChange, lastChange, composite, m, dir, waitedAt, timeline: { end: tlEnd, frames: timeline } }
}

/** FCP e LCP do documento principal, em ms desde o início da navegação, tirados do trace. */
export function traceMarks(buf, url) {
  let ev
  try { ev = JSON.parse(buf.toString()).traceEvents } catch { return null }
  if (!Array.isArray(ev)) return null
  const main = ev
    .filter(e => e.name === 'navigationStart' && e.args?.data?.isLoadingMainFrame && /^https?:/.test(e.args?.data?.documentLoaderURL ?? ''))
    .sort((a, b) => a.ts - b.ts)
  const nav = main.find(e => e.args.data.documentLoaderURL === url) ?? main[0]
  if (!nav) return null
  const navId = nav.args.data.navigationId
  const mine = e => e.ts >= nav.ts && (!navId || !e.args?.data?.navigationId || e.args.data.navigationId === navId)
  const at = e => Math.round((e.ts - nav.ts) / 1000)
  const fcp = ev.filter(e => e.name === 'firstContentfulPaint' && mine(e)).sort((a, b) => a.ts - b.ts)[0]
  const lcps = ev.filter(e => e.name === 'largestContentfulPaint::Candidate' && mine(e)).sort((a, b) => a.ts - b.ts)
  return { FCP: fcp ? at(fcp) : null, LCP: lcps.length ? at(lcps[lcps.length - 1]) : null }
}

/** Largura e altura de um JPEG (marcador SOF). */
function jpegSize(buf) {
  let i = 2
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null
    const marker = buf[i + 1]
    const len = buf.readUInt16BE(i + 2)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
    }
    i += 2 + len
  }
  return null
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const fmtMs = ms => (ms >= 1000 ? `${(ms / 1000).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} s` : `${Math.round(ms)} ms`)

export const STRIP_CSS = `
  .strip { display: flex; gap: 8px; overflow-x: auto; padding: 4px 0 8px; }
  .strip figure { margin: 0; flex: none; display: flex; flex-direction: column; gap: 4px; align-items: center; }
  .strip img { width: 120px; border: 1px solid #8884; border-radius: 4px; background: #fff; display: block; }
  .strip figcaption { font: 12px/1.3 system-ui, sans-serif; font-variant-numeric: tabular-nums; opacity: .75; white-space: nowrap; }
  .strip figure.fcp img { outline: 2px solid #e0a400; outline-offset: 1px; }
  .strip figure.lcp img { outline: 2px solid #1a9e5c; outline-offset: 1px; }
  .strip figure.fcp figcaption, .strip figure.lcp figcaption { opacity: 1; font-weight: 600; }`

/** Fita de quadros em HTML; `prefix` antes de cada caminho (pasta da URL num lote). */
export function filmstripHtml(film, { prefix = '' } = {}) {
  if (!film?.frames?.length) return ''
  const figs = film.frames.map(f => {
    const cls = f.lcp ? 'lcp' : f.fcp ? 'fcp' : ''
    const tag = [f.fcp ? 'FCP' : null, f.lcp ? 'LCP' : null].filter(Boolean).join(' · ')
    return `<figure class="${cls}"><img src="${esc(prefix + f.file)}" alt="tela em ${fmtMs(f.ms)}" loading="lazy"><figcaption>${fmtMs(f.ms)}${tag ? ` · ${tag}` : ''}</figcaption></figure>`
  }).join('')
  return `<div class="strip">${figs}</div>`
}

/** Página só com o filmstrip de uma medida. */
export function filmstripPage(title, film, conditions) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;color:#222;background:#fafafa}@media (prefers-color-scheme:dark){body{color:#ddd;background:#161616}}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 12px;opacity:.75}${STRIP_CSS}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(conditions)} · um quadro a cada ${fmtMs(film.step)} · contorno amarelo = primeira coisa na tela (FCP), verde = conteúdo principal (LCP)</p>${filmstripHtml(film)}</body></html>`
}
