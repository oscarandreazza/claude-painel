# navegador

Um navegador de verdade num painel ao lado da conversa do Claude Code. A página
ocupa o painel inteiro; no canto de baixo ficam dois botões, **◎ Apontar**
(você clica num elemento e ele chega no prompt da conversa) e **⌥ DevTools**
(o DevTools do navegador, com Network, Console e Elements).

No **modo teste** (`modo: "teste"` na ferramenta `open`, ou sozinho ao rodar um
`tb-run`), o canto ganha o placar do teste (passo atual, verificações, `⚠` com
falha de rede ou erro no console), a legenda de cada passo aparece na página e,
no fim, uma tela final com o relatório. No modo padrão, **navegação**, só a
página e os botões: abrir um site pra ler não é teste.

## O que há de novo na 0.3.0

| Recurso | Pra quê |
|---|---|
| `tb-net --falhas` / `--api` / `--console` / `--detalhe <id>` / `--limpar` | o agente lê rede e console da página (corpo enviado, resposta, stack) sem DevTools nem print; coletor instalado em toda página do painel |
| `tb-run --chrome [perfil]` | roteiro no seu Google Chrome, com os logins dele, pela Playwright Extension |
| `tb-perf <url>` | desempenho a sério: N cargas frias (mediana/p75/variação), rede e CPU simuladas (`--celular`, `--rede`, `--cpu`), diagnóstico (elemento e fases do LCP, quem mexe no layout, scripts que travam, bloqueios, compressão, imagens, terceiros), cobertura de JS/CSS, heap, orçamento (`--orcamento`), comparação antes/depois (`--salvar`/`--comparar`) e Lighthouse com a sessão do painel; `--filme` (filmstrip da carga, FCP e LCP marcados) e `--lote` (várias URLs nas mesmas condições: ranking, `index.html` com os filmstrips, `lote.json` pra comparar depois) |
| `tb-run --desempenho` / `--orcamento` / `--rede` / `--cpu` / `--lighthouse` + `perf()` | o mesmo dentro de um fluxo e2e: Web Vitals por página (com INP das interações) e o porquê do que não estiver bom |
| botões ◎ Apontar e ⌥ DevTools | apontar um elemento pro agente; abrir o DevTools sem atalho |

Feito sobre o [terminal-browser](https://terminal-browser.sh). É um fork do
plugin `terminal-browser` 0.0.2 da zenbu-labs (MIT).

## O que precisa

- **Terminal com o protocolo de imagens do kitty e "unicode placeholders"**:
  [Ghostty](https://ghostty.org) ou [kitty](https://sw.kovidgoyal.net/kitty/).
  No Warp, no Terminal.app e dentro do tmux o painel não desenha a página.
- **terminal-browser**: `brew install terminal-browser` (ou
  `curl -fsSL https://terminal-browser.sh/install | bash`). Versão 0.15 ou mais nova.
- **jq**: `brew install jq`. Sem ele o navegador abre, mas o placar só avança
  no fim de cada comando, não há desenho na página e o `tb-net` não funciona.
- **python3** (já vem no macOS com as ferramentas de linha de comando): só pra
  digitação letra por letra; sem ele, o texto entra de uma vez.
- Claude Code recente, com hooks de função ligados. Se o painel não aparecer,
  ponha em `~/.claude/settings.json`: `{ "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" } }`.

Ao abrir pela primeira vez, o plugin avisa se faltar `jq` ou `python3`.

## Instalar

```
claude plugin marketplace add <repositório ou pasta do marketplace>
claude plugin install navegador@oscar-mods
```

Desligue o plugin original `terminal-browser@terminal-browser` se ele estiver
instalado: os dois registram `/browser`.

## Usar

- `/browser [url]` abre o painel (sem url: a última página, ou a inicial).
  `/browser` de novo, ou `/browser close`, fecha.
- O agente abre sozinho com a ferramenta `mcp__navegador__open` e mexe na
  página com `terminal-browser action -- …`. A skill `navegador`, que vem no
  plugin, ensina o fluxo a ele: abrir, agir, verificar, `action done`.
- **Code mode:** `tb-look [escopo | --secao "Título"]` mostra um pedaço enxuto
  da página pra explorar; `tb-run roteiro.mjs` (ou `pasta/`, ou `-` com
  heredoc) roda roteiros Playwright inteiros no navegador do painel e devolve
  só o resumo; `tb-record` grava o que a pessoa faz no painel e gera o roteiro.
  O `tb-run` tem helpers com cursor e contorno no alvo, `see` com região,
  `api()` pra conferir a requisição que a tela dispara, `--limpo`,
  `--repetir N`, `--falhar-em-5xx`, `--falhar-em-erro-js`, `--celular`/`--tela`,
  `--relatorio` (HTML com print por passo e abas Rede e Console sincronizadas
  ao vídeo, com segredo mascarado), `--video` (mp4, precisa de ffmpeg; selo
  ● REC na tela enquanto grava), `--evidencia` (os dois), `--enviar` (manda a
  evidência pro Worker das evidências e devolve um link curto `…/e/<uuid>`; config
  em `~/.config/navegador/evidencias.env` com `EVIDENCE_URL` e `EVIDENCE_TOKEN`) e
  `--sessao`/`--salvar-sessao`, `--desempenho`/`--falhar-em-desempenho`/
  `--lighthouse` e `--chrome [perfil]`. O placar no canto acompanha ao vivo.
  Precisa de node 18+; na primeira vez instala o `playwright-core` em
  `runner/` (sem baixar navegador).
- **Rede e console pro agente:** `tb-net --falhas` (4xx/5xx, sem resposta,
  erros e avisos do console, com corpo e stack), `--api`, `--console`,
  `--detalhe <id>`, `--limpar`, `--json`. Segredo sai mascarado.
- **Desempenho:** `tb-perf [url]` (ver `tb-perf --help`): mede no navegador do
  painel, com o progresso no canto; saída curta com veredito, tabela, diagnóstico,
  orçamento e comparação; `perf.json` completo em `~/.tbab/<navegador>/desempenho/`.
  `--lighthouse` instala o lighthouse em `~/.tbab/lighthouse` na primeira vez.
  `--filme` grava uma carga a mais (screencast do CDP + trace pras marcas de
  FCP/LCP; ffmpeg monta `filmstrip.jpg`). `--lote` roda um `tb-perf` por URL
  e junta tudo em `index.html` e `lote.json`.
  Testes das partes puras: `node --test runner/`.
- **Chrome de verdade:** `tb-run --chrome` precisa da
  [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)
  no perfil; a primeira conexão pede aprovação numa aba do Chrome
  (`PLAYWRIGHT_MCP_EXTENSION_TOKEN` dispensa). `TB_CHROME` aponta outro
  executável.
- **Botões do canto:** ◎ Apontar manda Ctrl+G ao navegador (o "Send to agent"
  do terminal-browser: o elemento clicado vai pro prompt); ⌥ DevTools manda F12.
- **Margem cinza em volta da página:** `"window.padding": "off"` e
  `"window.border": "off"` em `~/.config/terminal-browser/settings.json`.
- **Modo de trabalho:** quando a página do painel é um editor (título
  terminando em "Visual Studio Code" ou "code-server"), os botões somem e o
  navegador é reaberto sem a barra de endereço (`TERMINAL_BROWSER_NO_CHROME=1`),
  ocupando o painel inteiro. Ao sair do editor para outro site, ele volta com a
  barra. Cada troca reabre o navegador: pisca uma vez e a aba perde o histórico
  de voltar.

## Opções

Em `/plugin` → navegador → configurar, ou em `~/.claude/settings.json` em
`pluginConfigs`:

| opção | padrão | o que faz |
|---|---|---|
| `agentTool` | `true` | registra `mcp__navegador__open` e `mcp__navegador__close` pro agente |
| `background` | `#050505` | cor pintada atrás do navegador (e embaixo dele, no painel inteiro); em tema claro, use o fundo do seu terminal |

## Como funciona (pra quem for mexer)

- `hooks/register.tsx`: o módulo do plugin. Sobe a ponte do terminal-browser
  (`terminal-browser claude-bridge launch`), desenha o painel e manda cada
  quadro da página por `$.ui.blit`. Lê os comandos Bash do agente pra contar os
  passos e pôr a legenda na página, sem alterá-los, e define `TERMINAL_BROWSER_AGENT` (o wrapper
  `bin/tb-agent-browser`) no ambiente da sessão. Reescrever o comando num hook
  faz o auto mode recusar a chamada, por isso o plugin não faz isso.
- `hooks/card.tsx`: o chip do canto (placar + ◎ Apontar + ⌥ DevTools), como
  módulo de `Client` sobreposto à imagem da página. Anima o spinner sozinho e
  manda o clique dos botões pro `register.tsx` (`surface.post`), que repassa
  Ctrl+G ou F12 à ponte (`/input`).
- `hooks/picture.ts`: qual quadro vai no desenho e qual vai por blit. O
  terminal apaga cada quadro (shm) ao ler; mandar o mesmo duas vezes fazia a
  imagem piscar. Os testes em `picture.test.ts` guardam essa regra.
- `bin/tb-agent-browser`: wrapper do agent-browser. Desenha o cursor e a
  legenda na página (`assets/`) e grava um evento por ação em
  `~/.tbab/<navegador>/events.jsonl`, que o card lê pra avançar.
- `bin/tb-net` + `assets/net.js` + `runner/tb-net.mjs`: o coletor de rede e
  console (`window.__tbNet2`, instalado pelo plugin a cada página nova) e a
  saída curta pro agente. `bin/tb-page-js`: tela final e legenda.
- `bin/tb-run`, `bin/tb-look`, `bin/tb-record` + `runner/`: o code mode.
  `lib.mjs` conecta com `chromium.connectOverCDP` na porta CDP do navegador
  (`terminal-browser ls --json`), acha a aba pelo `targetId`, emula tela e
  limpa origem; `tb-run.mjs` grava eventos `phase: "add"`/`"chapter"` no mesmo
  `events.jsonl` e o card cria passos e etapas conforme eles chegam;
  `report.mjs` faz o relatório e o vídeo (screencast do CDP + ffmpeg);
  `capture.mjs` grava rede e console com o tempo do vídeo e mascara segredo;
  `perf.mjs` mede Web Vitals e diagnóstico pela Performance API da página e o
  peso pela rede (CDP), simula rede/CPU, faz cobertura, estatística, orçamento e
  comparação; `tb-perf.mjs` é o comando; `filmstrip.mjs` grava o filmstrip;
  `perf-batch.mjs` é o modo lote; `lighthouse.mjs` + `lighthouse-job.mjs`
  rodam o Lighthouse num Chrome headless com a sessão da aba; `connectChrome`
  (em `lib.mjs`) liga no Chrome pela Playwright Extension;
  `recorder.js` é o gravador injetado na página pelo `tb-record.mjs`. Prints
  saem por `Page.captureScreenshot`: o `page.screenshot` do Playwright desfaz
  a emulação de tela depois de uma navegação. O texto que o plugin desenha na
  página (legenda, cursor, selos, selo de gravação) fica em shadow root
  fechado, pra o `getByText` dos roteiros não achar.
- `skills/navegador/SKILL.md`: o fluxo que o agente segue.

Testes: `claude plugin test .` na pasta do plugin. Validação: `claude plugin validate .`.
