// Roda dentro de ~/.tbab/lighthouse (copiado pra lá pelo lighthouse.mjs), onde
// estão o lighthouse e o puppeteer-core: os imports nus resolvem dali.
//
// Abre um Chrome headless próprio, põe os cookies e o localStorage da origem
// que o painel tinha (só os do site medido: cookie com domínio não vai pra
// terceiro) e mede com startFlow + navigate, sem limpar o storage. Assim uma
// página atrás de login mede a página, não a tela de login.

import fs from 'node:fs'
import * as chromeLauncher from 'chrome-launcher'
import puppeteer from 'puppeteer-core'
import { startFlow } from 'lighthouse'
import desktopConfig from 'lighthouse/core/config/desktop-config.js'

const jobFile = process.argv[2]
const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'))
fs.rmSync(jobFile, { force: true }) // tem cookie de sessão: some assim que lido

const chrome = await chromeLauncher.launch({
  chromeFlags: ['--headless=new', '--no-first-run', '--disable-extensions', '--disable-default-apps'],
  ...(job.chromePath ? { chromePath: job.chromePath } : {}),
})
let code = 0
try {
  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${chrome.port}`, defaultViewport: null })
  const page = await browser.newPage()
  if (job.cookies?.length) await page.setCookie(...job.cookies)
  if (job.storage && Object.keys(job.storage).length) {
    await page.evaluateOnNewDocument((origin, data) => {
      if (location.origin !== origin) return
      for (const [k, v] of Object.entries(data)) { try { localStorage.setItem(k, v) } catch {} }
    }, job.origin, job.storage)
  }
  const flags = { disableStorageReset: true, onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'] }
  const flow = await startFlow(page, job.mobile ? { flags } : { config: desktopConfig, flags })
  await flow.navigate(job.url)
  const result = await flow.createFlowResult()
  fs.writeFileSync(`${job.out}.report.json`, JSON.stringify(result.steps[0].lhr))
  fs.writeFileSync(`${job.out}.report.html`, await flow.generateReport())
  await browser.disconnect()
} catch (err) {
  console.error(String(err?.stack ?? err).split('\n').slice(0, 3).join('\n'))
  code = 1
} finally {
  await chrome.kill()
}
process.exit(code)
