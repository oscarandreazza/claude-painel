import { expect, test } from 'claude-code/testing'
import { actionAt, chipSegs, chipWidth, DEVTOOLS_LABEL, GRAB_LABEL, isChipMessage, type CardProps } from './card.tsx'
import type { Step } from './activity.ts'

const base = (over: Partial<CardProps> = {}): CardProps => ({
  test: true,
  now: 10_000,
  steps: [],
  finishedAt: null,
  requests: [],
  console: [],
  ...over,
})

const step = (over: Partial<Step>): Step => ({
  label: 'clicar', status: 'done', startedAt: 0, ms: 500, check: false, chapter: 0, ...over,
})

const text = (segs: { t: string }[]) => segs.map(s => s.t).join('')

test('navegação: o chip é só os botões Apontar e DevTools', () => {
  const props = base({ test: false, requests: [{ m: 'GET', u: 'https://a/', s: 500, t: 'Document' }] })
  expect(text(chipSegs(props, 0))).toBe(`${GRAB_LABEL} ${DEVTOOLS_LABEL}`)
  expect(chipWidth(props)).toBe([...`${GRAB_LABEL} ${DEVTOOLS_LABEL}`].length)
})

test('o clique cai no botão certo; placar e vão não fazem nada', () => {
  const props = base({ finishedAt: 1, steps: [step({ check: true })] })
  const segs = chipSegs(props, 0)
  const line = text(segs)
  const grabAt = line.indexOf(GRAB_LABEL) + 2
  const devAt = line.indexOf(DEVTOOLS_LABEL) + 2
  expect(actionAt(segs, 1)).toBe(null)
  expect(actionAt(segs, grabAt)).toBe('grab')
  expect(actionAt(segs, devAt)).toBe('devtools')
  expect(actionAt(segs, line.indexOf(DEVTOOLS_LABEL) - 1)).toBe(null)
})

test('rodando: spinner e passo atual; a largura não muda com o relógio', () => {
  const props = base({ steps: [step({ status: 'done' }), step({ label: 'digitar', status: 'working', startedAt: 9_000, ms: null })] })
  const a = text(chipSegs(props, 10_000))
  const b = text(chipSegs(props, 10_120))
  expect(a).toContain('2/2')
  expect(a).toContain(DEVTOOLS_LABEL)
  expect(a).not.toBe(b)
  expect([...a].length).toBe(chipWidth(props))
  expect([...b].length).toBe(chipWidth(props))
})

test('fim: placar das verificações e alerta de falhas de rede e console', () => {
  const props = base({
    finishedAt: 20_000,
    steps: [step({}), step({ check: true, label: 'verificar texto' })],
    requests: [
      { m: 'GET', u: 'https://a/', s: 200, t: 'Document' },
      { m: 'POST', u: 'https://a/api', s: 500, t: 'Fetch' },
    ],
    console: [{ type: 'error', text: 'boom' }],
  })
  const chip = text(chipSegs(props, 20_000))
  expect(chip).toContain('✓ 1/1')
  expect(chip).toContain('⚠ 2')
  expect(chip.endsWith(DEVTOOLS_LABEL)).toBe(true)
})

test('o clique dos botões chega ao register como mensagem própria', () => {
  expect(isChipMessage({ type: 'devtools' })).toBe(true)
  expect(isChipMessage({ type: 'grab' })).toBe(true)
  expect(isChipMessage({ type: 'size', cols: 1, rows: 1 })).toBe(false)
  expect(isChipMessage(null)).toBe(false)
})
