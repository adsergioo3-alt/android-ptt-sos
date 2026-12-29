# Sentinela XP 📻 — v1.2.0

Backend novo do rádio PTT para equipes de segurança, já no desenho final:
**o servidor manda, o cliente obedece**. Nasceu da evolução do Sentinela
PTT (v1.8.0) como projeto limpo e independente — o repositório e o
serviço antigos não foram alterados.

## A ideia central: cliente fino dirigido pelo backend

O aplicativo (web, Android, desktop) implementa uma única vez as
capacidades genéricas — gravar, tocar, listar, confirmar — e descobre
**como se comportar** perguntando ao servidor:

- `GET /api/v1/config` (e o snapshot no `POST /join`) devolve
  `protocolVersion`, `communicationMode`, `features`, `capabilities`,
  limites e `clientGuidance`.
- Mudou o modo de comunicação no servidor? Os clientes se adaptam na
  próxima entrada, **sem APK novo**.
- O contrato é versionado e **aditivo**: campos novos entram sem quebrar
  cliente antigo; cliente deve ignorar o que não conhece. Se o servidor
  pedir uma capacidade que o aplicativo não tem, ele avisa na tela sem
  quebrar.
- Limite honesto: permissão nova do Android, hardware novo ou recurso
  nativo novo ainda exige APK novo. Comportamento, regra e modo de
  comunicação são só backend.

Contrato completo em [`docs/API.md`](docs/API.md).

## Modos de comunicação (`SENTINELA_MODE`)

| modo | comportamento |
|------|---------------|
| `message` (**padrão**) | Mensagens de voz gravadas tipo WhatsApp: canal geral e privado central↔colaborador com isolamento no servidor, fila offline (quem entra recebe e ouve em sequência), status entregue/ouvida por destinatário, replay, histórico/auditoria e retenção configurável. Voz geral ao vivo desativada por configuração — mas as **chamadas em grupo/individual funcionam** (ver abaixo). |
| `live` | Voz ao vivo pelo servidor via WebSocket, PCM 16 kHz mono, frames de 20 ms — sem WebRTC, sem STUN/TURN, funciona em qualquer rede. Logs de diagnóstico por transmissão. |
| `hybrid` | Os dois ao mesmo tempo. |

Trocar o modo é só mudar a variável de ambiente e reiniciar/redeployar.

## Chamadas em grupo e individual (v1.1.0)

Capacidade **aditiva sobre qualquer modo** — inclusive `message` sem
central/PIN: qualquer pessoa autenticada inicia **chamada em grupo**
(todos os presentes entram ouvindo automaticamente; quem entra na sala
durante a chamada entra ouvindo) ou **chamada individual** com outra
pessoa da sala (só o par recebe eventos e áudio; terceiro só vê o
status ocupado). Dentro da chamada, falar é por toque alternado
(Falar/Parar), um por vez, com prioridade da central quando houver
operador. O resumo da chamada mostra quem está nela, quem fala e quem
está **sem áudio pronto** (`audioReady`, confirmado no handshake do
canal de áudio). Encerrar/sair volta ao modo mensagem. Desligável com
`SENTINELA_CALLS=0`. A chamada privada antiga da central continua
funcionando como alias. Contrato completo em `docs/API.md`.

Mãos livres/VOX é foco do cliente Android; no web o falar é por toque
manual de propósito (microfone só captura transmitindo).

## O que o backend faz

- **Entrada**: colaborador com nome + PIN da sala (`ROOM_PIN`); central
  (operador) com senha de ambiente (`OPERATOR_PASSWORD`, sem valor
  padrão — sem ela, ninguém entra como central). Proteção contra força
  bruta nos dois.
- **Presença** em tempo real via SSE (com replay por cursor) e
  long-polling de reserva; heartbeat mantém quem está online.
- **Mensagens de voz**: geral para a sala e privada central↔colaborador,
  online ou offline, com confirmação entregue/ouvida, cancelamento
  enquanto ninguém ouviu, validade do áudio (`VOICE_MESSAGE_TTL_MS`,
  padrão 24 h) e retenção do histórico configurável.
- **Mensagem atrasada x recado ao entrar (v1.2.0)**: normal não ouvida
  só toca sozinha dentro da validade de autoplay
  (`VOICE_MESSAGE_AUTOPLAY_TTL_MS`, padrão 2 h); depois sai da fila
  daquele destinatário, aparece no resumo de expiradas ao entrar e
  continua ouvível manualmente no histórico enquanto o áudio existir.
  A central pode deixar **recado** (`?to=<nome>&recado=1`, botão
  "Recado" por pessoa no web): não expira p/ autoplay, toca sozinho
  quando o colaborador entrar — mesmo dias depois — até ser ouvido.
- **Auditoria**: cada mensagem e cada transmissão ao vivo geram registro
  consultável pela central (quem, para quem, quando, duração, resultado),
  com exportação CSV. **Gravação do áudio desligada por padrão**
  (`RECORD_AUDIO=1` liga, com retenção configurável) — antes de ligar em
  produção, avalie consentimento e legislação trabalhista/LGPD.
- **Logs sem segredos**: PIN, senha da central e token de sessão nunca
  aparecem em log.
- **Cliente web incluído** em `public/`: colaborador e central slim,
  botão de falar proporcional com toque alternado (um toque grava/
  transmite, o próximo para), botões de chamada em grupo e individual
  por pessoa (escondidos se o servidor desligar as chamadas), tema
  escuro/compacto, modal de logs 📋 e selo de versão vindo do servidor.
- **Sem banco de dados e sem dependências**: Node.js puro; estado em
  JSON e arquivos em `data/` (defina `SENTINELA_DATA_DIR` se quiser outro
  lugar). Em hospedagem com disco efêmero (ex.: Render free), mensagens
  aguardando, auditoria e gravações somem em restart — auditoria
  permanente pede servidor próprio ou disco persistente.

## Como rodar

```bash
npm start          # sobe em http://localhost:3000 (PORT configurável)
npm test           # suíte completa
```

Use `.env.example` como referência das variáveis (ou defina no painel da
hospedagem) e ajuste pelo menos `ROOM_PIN` e `OPERATOR_PASSWORD`. Nunca
commite valores reais.

## Deploy no Render

O `render.yaml` já vem pronto (serviço `sentinela-xp`, health check em
`/api/v1/health`, `SENTINELA_MODE=message` com chamadas ligadas). `ROOM_PIN` e
`OPERATOR_PASSWORD` são pedidos no painel (`sync: false`), nunca vão
para o Git.

## Versionamento

A versão visível (selo no layout, `/health`, `/config`) vem de
`package.json`, fonte única. Regra do projeto: correção = patch,
recurso novo = minor, quebra de contrato = major — e toda mudança
entregue sobe a versão no layout.
