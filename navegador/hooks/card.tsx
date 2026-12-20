/* @jsx h */
// Botões por cima do canto de baixo à direita da página, como módulo de
// Client: anima o spinner sozinho, sem redesenhar o painel (e a imagem do
// navegador) a cada 120 ms. O register só manda props novas quando os dados
// mudam.
//
// ◎ Apontar: a pessoa escolhe um elemento na página e ele chega no prompt da
// conversa (o "Send to agent" do terminal-browser). ⌥ DevTools: abre o
// DevTools do próprio navegador (rede, console, elementos). Era um card de 10
// linhas com passos e rede, depois uma linha própria; o DevTools faz isso
// melhor e a página fica com a altura toda.
//
// Sem import de valor de outro arquivo do plugin: o módulo de superfície roda
// no fio de desenho. Tipos, sim (somem na compilação).
import type { ClientSurface } from 'claude-code'
import type { Step } from './activity.ts'

export type Req = { m: string; u: string; s: number | null; t: string }
export type ConsoleMsg = { type: string; text: string }

export type CardProps = {
  /** Modo teste: placar do teste e falhas junto do botão. Navegação: só o botão. */
  test: boolean
  /** $.clock.now() quando as props foram montadas (ms desde a época). */
  now: number
  steps: Step[]
  finishedAt: number | null
  requests: Req[]
  console: ConsoleMsg[]
}

/**
 * Clique num botão do chip: o register manda o atalho do terminal-browser pro
 * navegador. `devtools`: abre/fecha o DevTools (F12). `grab`: liga o modo
 * "Send to agent" (Ctrl+G), em que a pessoa escolhe um elemento e ele chega
 * no prompt da conversa (texto + print).
 */
export type ChipAction = 'devtools' | 'grab'
export type ChipMessage = { type: ChipAction }
export const isChipMessage = (data: unknown): data is ChipMessage => {
  const type = typeof data === 'object' && data !== null ? (data as { type?: unknown }).type : null
  return type === 'devtools' || type === 'grab'
}

export const DEVTOOLS_LABEL = ' ⌥ DevTools '
export const GRAB_LABEL = ' ◎ Apontar '
const TICK_MS = 120

// Roxo do cursor "Claude" que aparece na página, pra barra e página combinarem.
export const ACCENT = '#a855f7'
// Fundo padrão: quase preto, some na maioria dos temas escuros. Pintar é
// obrigatório: célula sem tinta deixa vazar o texto da conversa por trás do
// painel. Quem usa tema claro troca pela opção `background` do plugin.
export const BG = '#050505'
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const ICON: Record<Step['status'], string> = { working: '●', next: '○', done: '✓', failed: '✗' }
// Cores fixas, não as do tema: em alguns temas o "success" sai azul.
const GREEN = '#22c55e'
const RED = '#ef4444'
const CHIP_BG = '#2e1a47'

export function formatMs(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

export type Chapter = { title: string; status: Step['status']; actions: number; checks: number; checksOk: number; ms: number; failedStep: string | null }

// Tempo ativo: soma do que cada passo levou, sem o tempo pensando entre comandos.
export function activeMs(steps: Step[], now: number): number {
  return steps.reduce((sum, step) => sum + (step.ms ?? (step.status === 'working' ? now - step.startedAt : 0)), 0)
}

export function chaptersOf(steps: Step[], titles: string[], now: number): Chapter[] {
  return titles.map((title, i) => {
    const own = steps.filter(step => step.chapter === i)
    const checks = own.filter(step => step.check)
    const status: Step['status'] = own.some(step => step.status === 'failed')
      ? 'failed'
      : own.some(step => step.status === 'working' || step.status === 'next')
        ? 'working'
        : 'done'
    return {
      title,
      status,
      actions: own.length,
      checks: checks.length,
      checksOk: checks.filter(step => step.status === 'done').length,
      ms: activeMs(own, now),
      failedStep: own.find(step => step.status === 'failed')?.label ?? null,
    }
  }).filter(chapter => chapter.actions > 0)
}

// No relatório, falhas primeiro (nunca somem da lista curta), depois as
// etapas mais recentes, na ordem em que aconteceram.
export function reportChapters(chapters: Chapter[], room: number): Chapter[] {
  const failed = chapters.filter(chapter => chapter.status === 'failed')
  const rest = chapters.filter(chapter => chapter.status !== 'failed')
  return [...failed, ...rest.slice(-Math.max(0, room - failed.length))].slice(0, room)
}

type Seg = { t: string; color?: string; bg?: string; bold?: boolean; dim?: boolean; act?: ChipAction }

// Espaço comum no fim de um Text some ao desenhar; o não separável conta e é pintado.
const NBSP = ' '

// O botão: um chip só, por cima do canto de baixo à direita da página (sem
// linha própria embaixo do navegador). No modo teste, o placar vai junto,
// antes do rótulo. A largura só depende das props (não do relógio), pra o
// register reservar o lugar certo.
export function chipSegs(props: CardProps, now: number): Seg[] {
  const out: Seg[] = []
  if (props.test && props.steps.length > 0) {
    const { steps, finishedAt } = props
    const failed = steps.some(step => step.status === 'failed')
    const done = steps.filter(step => step.status === 'done' || step.status === 'failed').length
    const checks = steps.filter(step => step.check && (step.status === 'done' || step.status === 'failed'))
    const checksOk = checks.filter(step => step.status === 'done').length
    if (finishedAt !== null) {
      const color = failed ? RED : GREEN
      const score = checks.length > 0 ? `${checksOk}/${checks.length}` : `${steps.length}`
      out.push({ t: ` ${failed ? ICON.failed : ICON.done} ${score} `, color, bg: CHIP_BG, bold: true })
    } else {
      const frame = SPINNER[Math.floor(now / TICK_MS) % SPINNER.length]!
      out.push({ t: ` ${frame} ${Math.min(done + 1, steps.length)}/${steps.length} `, color: ACCENT, bg: CHIP_BG, bold: true })
    }
  }
  if (props.test) {
    const fails = props.requests.filter(r => r.s !== null && r.s >= 400).length
      + props.console.filter(c => c.type === 'error').length
    if (fails > 0) out.push({ t: ` ⚠ ${fails} `, color: RED, bg: CHIP_BG, bold: true })
  }
  out.push({ t: GRAB_LABEL, color: '#ffffff', bg: CHIP_BG, bold: true, act: 'grab' })
  out.push({ t: ' ', bg: undefined })
  out.push({ t: DEVTOOLS_LABEL, color: '#ffffff', bg: CHIP_BG, bold: true, act: 'devtools' })
  return out
}

/** Qual botão está na coluna `x` do chip (null: placar ou vão). */
export function actionAt(segs: Seg[], x: number): ChipAction | null {
  let at = 0
  for (const seg of segs) {
    const w = [...seg.t].length
    if (x >= at && x < at + w) return seg.act ?? null
    at += w
  }
  return null
}

/** Células que o chip ocupa (o register põe a caixa dele com essa largura). */
export const chipWidth = (props: CardProps): number =>
  chipSegs(props, 0).reduce((n, s) => n + [...s.t].length, 0)

const isWorking = (props: CardProps | null) =>
  props !== null && props.finishedAt === null && props.steps.some(step => step.status === 'working')

// Um chip por painel: as props da última chamada, pro relógio decidir se gira
// e o clique saber qual botão está embaixo.
let current: CardProps | null = null

const wallNow = () => (typeof Date === 'function' ? Date.now() : 0)

export default function Card(props: CardProps, surface: ClientSurface<{ tick: number }>) {
  const { Box, Text } = surface.elements
  current = props
  if (surface.state === undefined) {
    surface.setState({ tick: 0 })
    // Gira só com um passo rodando; parado, nenhum redesenho.
    surface.every(TICK_MS, () => {
      if (isWorking(current)) surface.setState({ tick: (surface.state?.tick ?? 0) + 1 })
    })
    surface.onPointer(event => {
      if (event.type !== 'down' || event.button !== 'left' || current === null) return
      const act = actionAt(chipSegs(current, 0), event.x)
      if (act) surface.post({ type: act })
    })
  }
  const segs = chipSegs(props, Math.max(props.now, wallNow()))
  return (
    <Box flexDirection="row" width={chipWidth(props)} height={1} overflow="hidden">
      {segs.map((s, j) => (
        <Text key={`s${j}`} color={s.color ?? 'text'} backgroundColor={s.bg} bold={s.bold === true} dimColor={s.dim === true}>
          {s.t.replace(/ /g, NBSP)}
        </Text>
      ))}
    </Box>
  )
}
