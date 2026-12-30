# API do Sentinela XP (v1) — servidor v1.12.0

Base: `http://IP-DO-SERVIDOR:3000/api/v1`

Qualquer plataforma (web, Android, iOS, desktop, outro servidor) cria um
cliente de rádio usando só estas APIs. O servidor cuida de: entrada na
sala, presença/status, **mensagens de voz gravadas** (geral e privado
central↔colaborador, online ou offline, com receipts por destinatário;
mensagem normal perdida (offline/fora/ocupado) não toca sozinha ao
voltar, mesmo recente — vira resumo de não ouvidas e lista manual — e
a central pode deixar **recado ao entrar** que toca mesmo dias depois;
qualquer um deixa **recado ao ocupado**, represado até sair da chamada),
**chamadas em grupo selecionável e individual** (em qualquer modo,
inclusive sem central; vários grupos simultâneos, status ocupado,
chamada em espera discreta e **interrupção pela central**, que pode
entrar em qualquer chamada ou puxar o alvo urgente), da transmissão
**quase ao vivo** (v1.5.0, preparada localmente: pedaços de PCM pelo
mesmo WebSocket enquanto a pessoa fala, virando a mensagem normal no
histórico ao encerrar — ver "Quase ao vivo") e do **relay da voz ao vivo** num WebSocket
(`GET /api/v1/audio`) com PCM cru — sem WebRTC e sem TURN. Cada
transmissão ao vivo e cada mensagem geram **registro consultável**
(quem, quando, para quem, duração); gravar o áudio das transmissões
ao vivo é opcional e **desligado por padrão** (ver "Auditoria").

## Modo de comunicação (dirigido pelo servidor)

Desde a v1.0.0 o servidor decide como a equipe se comunica, pela
variável de ambiente **`SENTINELA_MODE`**:

| modo | o que funciona |
|------|----------------|
| `message` (**padrão**) | Mensagens de voz gravadas como modo principal (geral + privado). Voz **geral** ao vivo desativada: `POST /ptt/start` fora de chamada nunca concede (`granted:false, code:"live_disabled"`). **Chamadas em grupo/individual funcionam** (capacidade aditiva, ver abaixo): o upgrade `/audio` é permitido para chamada e o relay só entrega dentro da sessão. |
| `live` | Só voz ao vivo (comportamento v1.6/v1.7). Mensagens continuam disponíveis pela API. |
| `hybrid` | Os dois: PTT ao vivo + mensagens gravadas. |

**Chamadas são capacidade aditiva sobre o modo**: `features.groupCall`
e `features.privateCall` são `true` por padrão **mesmo em
`communicationMode=message`** (inclusive sem PIN/senha, sem central —
colaborador inicia). Só `SENTINELA_CALLS=0` desliga. `communicationMode`
continua vindo de `SENTINELA_MODE` e `features.liveAudio` reflete o
canal de áudio disponível (geral ao vivo **ou** chamada).

Valor inválido cai em `message` (nunca liga o ao vivo por engano).
**Reativar o ao vivo não exige novo cliente/APK**: troque
`SENTINELA_MODE` para `live` ou `hybrid` no servidor e redeploye/
reinicie; clientes que leem o `/config` (ou o snapshot do `/join`)
se adaptam sozinhos. O código ao vivo continua no servidor, só
desligado no modo `message`.

O cliente descobre tudo em **`GET /config`** — e o **`POST /join`
devolve o mesmo snapshot** no campo `config`, para entrar já sabendo:

```json
{ "version": "1.6.0",
  "protocolVersion": 2,
  "minSupportedProtocolVersion": 1,
  "communicationMode": "message",
  "features": { "voiceMessages": true, "generalMessages": true,
    "privateMessages": true, "messageReceipts": true,
    "messageReplay": true, "offlineQueue": true,
    "liveAudio": true, "groupCall": true, "privateCall": true,
    "individualCall": true, "privateCalls": true, "audit": true,
    "recadoAoEntrar": true, "expiredSummary": true,
    "selectableGroupCall": true, "busyStatus": true,
    "callWaiting": true, "operatorInterrupt": true, "busyRecado": true,
    "nearLive": true, "groupMessages": true,
    "privateCallRing": true, "privateCallRinging": true },
  "capabilities": { "voiceMessageMaxBytes": 2097152,
    "voiceMessageTtlMs": 86400000, "voiceMessageAutoplayTtlMs": 7200000,
    "voiceMessageRetentionMs": 604800000,
    "voiceMessageMaxDurationSec": 60,
    "voiceMessageMimeTypes": ["audio/webm", "..."],
    "privateCallTimeoutMs": 300000, "callTimeoutMs": 300000,
    "nearLive": { "enabled": true, "chunkMs": 500, "bufferMs": 1500,
      "maxDurationSec": 60, "format": "pcm_s16le", "sampleRate": 16000,
      "channels": 1, "scopes": ["general", "private", "group"] } },
  "clientGuidance": { "primaryAction": "record-message",
    "recordToggle": true, "autoplayMessages": true,
    "beepBeforeMessage": true, "maxDurationSec": 60,
    "destinations": { "collaborator": ["general", "operator"],
                      "operator": ["general", "collaborator"] },
    "messages": { "autoplayTtlMs": 7200000, "expiredSummary": true,
                  "recadoAoEntrar": true, "recadoAutoplay": true },
    "calls": { "group": true, "individual": true,
               "autoJoinListen": true, "toggleTalk": true,
               "selectableParticipants": true, "busyStatus": true,
               "callWaiting": true, "operatorInterrupt": true,
               "busyRecado": true },
    "nearLive": { "enabled": true, "chunkMs": 500, "bufferMs": 1500,
                  "declareCapability": true,
                  "destinations": ["general", "private", "group"],
                  "recadoUsesNearLive": false,
                  "suppressAutoplayByMessageId": true } },
  "negotiation": { "clientProtocolVersion": 2, "compatible": true,
    "updateRecommended": false, "updateRequired": false, "message": "..." },
  "audio": { "enabled": true, "forGeneralLive": false, "forCalls": true,
    "forNearLive": true,
    "nearLive": { "enabled": true, "chunkMs": 500, "bufferMs": 1500 },
    "transport": "websocket",
    "path": "/api/v1/audio", "format": "pcm_s16le", "sampleRate": 16000,
    "channels": 1, "frameMs": 20, "frameBytes": 640 },
  "recordingEnabled": false, "pinRequired": true,
  "operatorAvailable": true, "privateCallTimeoutMs": 300000,
  "callsEnabled": true,
  "voiceMessage": { "maxBytes": 2097152, "ttlMs": 86400000,
    "autoplayTtlMs": 7200000, "retentionMs": 604800000, "maxDurationSec": 60,
    "mimeTypes": ["audio/webm", "..."],
    "scopes": ["general", "private", "group"],
    "receipts": true, "replay": true },
  "nearLive": { "enabled": true, "chunkMs": 500, "bufferMs": 1500 },
  "privateCallRing": { "enabled": true, "timeoutMs": 30000 } }
```

Regra para o cliente: **não fixe comportamento no aplicativo** — monte
a tela a partir de `communicationMode`/`features`/`clientGuidance`
(botão principal grava ou transmite, destinos oferecidos, duração
máxima, autoplay com bipe, botões de chamada se
`clientGuidance.calls`/`features.groupCall` estiverem ligados — se
vierem `false`, esconda os botões). As features v1.3.0
(`selectableGroupCall`, `busyStatus`, `callWaiting`,
`operatorInterrupt`, `busyRecado` e os equivalentes em
`clientGuidance.calls`) são `true` com chamadas ligadas e `false`
com `SENTINELA_CALLS=0`. Mudanças futuras de backend
(limites, features novas, voltar ao ao vivo) chegam por esse snapshot.

### Negociação de versão de protocolo

O cliente pode mandar sua versão de protocolo no header
**`X-Sentinela-Protocol: 2`** ou em **`?protocolVersion=2`** (no
`/join`, também o campo `protocolVersion` do corpo). A resposta traz
`negotiation`: `compatible`, `updateRecommended`, `updateRequired` e
uma `message` explicando. Cliente antigo que não manda nada é tratado
como protocolo 1: **funciona** (compatibilidade aditiva), só recebe o
aviso de que pode não conhecer o modo mensagem. Hoje nenhum cliente
conhecido é recusado (`updateRequired` é a alavanca futura se um dia
houver quebra real).

### Compatibilidade aditiva (regra do projeto)

Para mudar o backend sem refazer os clientes:

- Campos novos **entram** nas respostas; campos existentes não são
  removidos nem renomeados, e o significado deles não muda.
- Endpoints antigos continuam com o mesmo contrato (ex.:
  `POST /messages?to=<nome>` da central funciona igual).
- Mensagens gravadas por versões antigas no `data/state.json`
  continuam legíveis (o servidor normaliza na leitura; a migração
  persiste quando a mensagem é atualizada).
- Comportamento novo vem atrás de `features` no `/config`; cliente
  que ignora os campos novos continua operando no que já conhecia.
- Erros novos têm `code` próprio; clientes antigos tratam como erro
  genérico sem quebrar.

## Papéis

- **Colaborador** (`role: "collaborator"`, padrão): entra com nome
  (+ PIN da sala se o servidor tiver `ROOM_PIN`). No modo mensagem,
  grava para o **geral** ou **privado para a central** e ouve o que
  chega automaticamente. Pode iniciar chamada em grupo (com
  participantes selecionados) ou individual (qualquer par) e ouve
  chamadas sem interagir; microfone mudo por padrão, botão Falar/Parar
  por toque alternado só dentro da chamada. **Nunca interrompe**
  ocupado: recebe `409 target_busy`, o ocupado recebe `call-waiting`
  discreto e ele pode deixar **recado ao ocupado**.
  Nos modos ao vivo, ouve também o canal geral.
- **Operador da central** (`role: "operator"`): entra com nome + senha
  própria (`password`), definida no servidor pela variável de ambiente
  `OPERATOR_PASSWORD`. Vê presença/status de todos, grava para o
  **geral** ou **privado para um colaborador pelo nome** (online ou
  offline), acompanha receipts/histórico, inicia chamada em
  grupo/individual/privada, tem prioridade de floor e **pode
  interromper qualquer chamada**: entrar na chamada do alvo
  (`join`), puxar o alvo p/ individual urgente (`pull`), puxar
  ocupados selecionados p/ grupo e gerenciar participantes de
  qualquer grupo.
  - **Se `OPERATOR_PASSWORD` não estiver definida, o papel operator fica
    indisponível** (`403 operator_unavailable`). Não existe senha padrão.
  - O operador não usa o PIN da sala; a senha dele é a credencial.

## Fluxo do colaborador (modo mensagem)

1. `GET /config` (com `X-Sentinela-Protocol`) → monta a tela pelo modo.
2. Nome + entrar → `POST /join`; guarda o `token` e o snapshot `config`.
3. Escuta eventos (`GET /events` SSE ou `GET /events/poll`).
4. Mensagens aguardando vêm em `pendingMessages` no `/join` (e no
   evento `connected`); novas chegam por `voice-message-pending`.
   A fila já vem filtrada: normal velha (passada da validade de
   autoplay) **não** está nela — vem resumida em `expiredSummary`
   (mostre discreto, sem tocar); **recado da central** (`kind:"recado"`)
   está na fila mesmo antigo, destaque "Recado da Central".
   Para cada uma da fila, em sequência: **bipe, baixar
   `GET /messages/{id}/audio`, tocar automaticamente, confirmar
   `POST /messages/{id}/played` ao terminar**. Sem interação.
5. Gravar: um toque começa (indicador + tempo, microfone só agora),
   outro toque para e envia `POST /messages?scope=general` ou
   `?to=operator` com o áudio binário e `durationSec`; cancelar antes
   de enviar descarta. Ao parar, **libere o microfone**.
6. Lista de recentes: `GET /messages` (recebidas e enviadas, com
   status/receipts); ouvir de novo baixando o áudio enquanto
   `audioAvailable` for `true`.
7. Sai → `POST /leave` (ou para de mandar heartbeat/eventos por 20s).

Chamadas (qualquer modo): `POST /calls/group` (com
`participantIds` p/ selecionar quem entra) ou
`POST /calls/individual` para iniciar; ao receber `call-started`,
**entrar ouvindo automaticamente** — bipe, abrir o WebSocket `/audio`,
autenticar (isso marca `audioReady` e emite `call-updated` aos
participantes) e mostrar quem está na chamada/quem fala/quem está sem
áudio pronto. Falar: `POST /calls/{id}/ptt/start` (toque alternado;
só capture/envie PCM com `granted:true`), parar:
`POST /calls/{id}/ptt/stop`. Sair: `POST /calls/{id}/leave`;
encerrar: `POST /calls/{id}/end`. Ao encerrar, voltar ao modo
mensagem (fechar o canal de áudio no modo `message`) e tocar
pendentes/recados represados (`voice-messages-pending`). Quem entra
na sala **não** entra em grupo existente (grupo é de selecionados);
`call` no `/join` só vem se já for participante (reconexão).
Ocupado na presença traz `busy:true` (selo Ocupado, sem revelar
participantes alheios); `call-waiting` é aviso discreto sem
interromper áudio e `call-interrupted` é o aviso claro da central.

**Presença sem duplicados (v1.3.4):** a identidade na sala é
papel + nome normalizado (sem acento/caixa/espaços extras).
Reentrar/reconectar com a mesma identidade **substitui** a sessão
antiga na presença e nas chamadas (token antigo invalidado,
`user-left` com `reason:"replaced"` + `user-joined` da sessão
nova) — a pessoa nunca aparece duas vezes na lista. Central e
colaborador com o mesmo nome coexistem, pois o papel faz parte da
identidade. Sessão sem heartbeat/eventos por 12s sai da sala.

Nos modos `live`/`hybrid`, some o fluxo geral ao vivo: abrir o
WebSocket `/audio`, autenticar, `POST /ptt/start` com `granted:true`
para enviar PCM no geral, `POST /ptt/stop` ao desligar.

## Fluxo da central (operador)

1. Entra com `role: "operator"` + `password` → `POST /join`.
2. Acompanha presença/status (`GET /presence` + eventos `user-status`).
3. Grava mensagem para o **geral** (`?scope=general`) ou **privado
   para um colaborador pelo nome** (`?to=<nome>`, online ou offline;
   nomes conhecidos em `GET /known-names`). Para deixar recado que
   toca quando a pessoa entrar (mesmo dias depois) ou sair da
   chamada: `?to=<nome>&recado=1`.
4. Recebe mensagens gerais e privadas dos colaboradores do mesmo
   jeito (fila no join + evento; toca automaticamente).
5. Acompanha receipts em `GET /messages` (todas, com filtros) e nos
   eventos `voice-message-status`; exporta o histórico em
   `GET /messages?format=csv`. Pode cancelar enquanto ninguém ouviu.
6. Chamadas: grupo selecionável (`POST /calls/group` com
   `participantIds`; ocupado selecionado é puxado), individual
   (`POST /calls/individual`: sem `urgent` entra na chamada do alvo
   ocupado, com `urgent:true` puxa urgente) ou privada legada
   (`POST /calls/private`, alvo ocupado é puxado), gerencia
   participantes (`POST /calls/{id}/participants`), fala com
   Falar/Parar, encerra (`POST /calls/{id}/end`), consulta a
   auditoria (`GET /audit`, inclui `callLog` com seleção, mudanças
   e interrupções).

## Mensagem de voz gravada — regras

- **Escopos:**
  - **Geral** (`?scope=general` ou `?to=general`): qualquer usuário
    autenticado envia; **todos os outros recebem**, inclusive quem
    entrar depois dentro da validade (fila offline). O remetente não
    recebe a própria como pendente, mas pode ouvir de novo.
  - **Privado central↔colaborador**: operador → colaborador pelo nome
    (`?to=<nome>`, como sempre foi) e colaborador → central
    (`?to=operator`, ou `?scope=private` sem `to`). Colaborador para
    outro colaborador pelo nome é recusado
    (`403 private_recipient_not_allowed`).
  - **Grupo selecionado** (`scope: "group"`, v1.5.0): só nasce do
    quase ao vivo p/ participantes online escolhidos; a mensagem
    traz `recipientKeys`/`recipients` e só eles veem/baixam/confirmam
    (isolamento igual ao privado). Ver "Quase ao vivo".
- **Isolamento no servidor:** terceiro não lista, não baixa, não
  confirma e não vê status de privado alheio (`403 not_recipient`).
  Quem baixa o áudio: destinatário(s) e remetente (replay) — a
  central acessa os privados porque é parte deles; outra sessão de
  central só vê metadados/receipts na lista de auditoria, não o
  áudio. Confirmar entregue/ouvida: só destinatário de verdade (a
  central não confirma pelo colaborador). Nomes `operator`, `central`,
  `general`, `geral` e `all` são destinos reservados no `?to=`.
- **Identidade por nome:** destinatário é o nome normalizado (sem
  acento, caixa ou espaços extras) + PIN compartilhado. Limitação
  conhecida: quem entrar com o mesmo nome e o PIN recebe as mensagens
  daquele nome. Não é conta individual. Receipts são por
  papel+nome normalizado.
- **Receipts por destinatário:** cada pessoa tem `deliveredAt`
  (baixou/começou) e `playedAt` (ouviu até o fim) próprios, na lista
  `receipts` da mensagem, com `receiptsSummary {delivered, played}`.
  O `status` agregado continua compatível: `pending` (ninguém
  recebeu) → `delivered` (alguém baixou) → `played` (pelo menos um
  ouviu); `cancelled`/`expired` são terminais. `deliveredAt`/
  `playedAt` do topo = primeira vez de qualquer um. Nas listas, cada
  item traz também `direction` (`sent`/`received`), `mine`,
  `deliveredByMe`, `playedByMe` do ponto de vista de quem pediu, e
  (v1.2.0, aditivo) `kind` (`"message"`|`"recado"`), `recado` (bool),
  `autoplayExpiresAt` (ISO; `null` no recado), `autoplayEligible`
  (bool p/ quem pediu), `expiredForMe` (bool) e `myStatus`
  (`"nova"`|`"ouvida"`|`"expirada"`|`"cancelada"`|`"enviada"`).
  Receipt também pode trazer `expiredAt` (ver validade de autoplay).
- **Validade de autoplay (mensagem normal):**
  `VOICE_MESSAGE_AUTOPLAY_TTL_MS` (padrão 7200000 = 2 h, exposto em
  `capabilities.voiceMessageAutoplayTtlMs`, `voiceMessage.autoplayTtlMs`
  e `clientGuidance.messages.autoplayTtlMs`). Normal (geral ou
  privada) **não ouvida** e mais velha que isso **não entra na fila de
  autoplay daquele destinatário** (`pendingMessages` do `/join`,
  `GET /messages/pending`, evento `voice-messages-pending`): ao
  entrar/consultar, o servidor grava preguiçosamente
  `receipt.expiredAt` p/ ele (uma vez) + auditoria `message-expired`,
  e a mensagem fica `myStatus:"expirada"`, `expiredForMe:true`,
  `autoplayEligible:false` **para ele** (outro destinatário que ouviu
  a tempo, ou ainda está dentro da validade, não é afetado). Ela
  **continua no histórico** (`GET /messages`) e **ouvível
  manualmente** enquanto o áudio existir (TTL de 24 h inalterado);
  depois de ouvir, `myStatus` vira `"ouvida"` e sai do resumo.
- **Resumo de expiradas (`expiredSummary`):**
  `{ "count": N, "senders": [{ "name", "role", "count" }], "from", "to" }`
  — normais destinadas a quem pediu, não ouvidas, passadas da
  validade de autoplay, não canceladas, dentro da retenção de
  metadados; `from`/`to` = `createdAt` da mais antiga/mais nova
  (`null` quando `count:0`). Vem na resposta do `POST /join`, no
  `GET /messages/pending`, no evento `connected` do SSE, no
  `voice-messages-pending` e (aditivo) no `GET /messages`. O cliente
  mostra discreto ("N expiradas sem ouvir, de X") e **não toca** a
  fila velha.
- **Recado (`kind:"recado"`):** `POST /messages?to=<nome>&recado=1`.
  Dois casos, mesmo formato persistente (não expira p/ autoplay,
  áudio retido até a retenção, toca até ser ouvido):
  1. **Recado ao entrar** — central → colaborador nomeado (online,
     offline, conhecido ou não), como antes: toca ao entrar mesmo
     dias depois.
  2. **Recado ao ocupado (v1.3.0)** — **qualquer autenticado** →
     pessoa **online ocupada** nomeada (colaborador ou central;
     `?to=operator&recado=1` vale se a central estiver ocupada).
     Fica **represado**: não toca durante a chamada
     (`autoplayEligible:false`, `recadoHeld:true` p/ o destinatário,
     fora da fila `pending` enquanto ocupado, sem evento
     `voice-message-pending` p/ a sessão ocupada) e toca automático
     quando a pessoa **sair da chamada** (evento
     `voice-messages-pending`) ou entrar de novo, até ser ouvido.
  Fora desses casos continua recusado como antes: colaborador p/
  colaborador livre/offline, recado geral, sem destinatário ou p/
  si mesmo (`403 recado_operator_only` p/ colaborador,
  `400 invalid_recado_recipient` p/ central; valor inválido de
  `recado` → `400 invalid_recado`; `recado=0`/ausente = normal).
  Recado é `scope:"private"` com `recipientRole` do destinatário
  (`collaborator` ou `operator` nomeada) e `autoplayExpiresAt:null`.
  Isolamento igual ao privado: só o destinatário nomeado
  recebe/baixa/confirma; terceiro não vê. Cancelar: mesmas regras
  da normal. Auditoria: `recado-created` e `recado-played`.
- **Replay:** o áudio **não é apagado quando alguém ouve** (geral tem
  vários ouvintes). Fica disponível (`audioAvailable: true`) até
  **expirar** (TTL), ser **cancelado** ou a retenção purgar os
  metadados. Baixar de novo não duplica receipt.
- **Cancelar:** remetente ou central, **enquanto ninguém ouviu**
  (entregue mas não ouvida ainda cancela). Depois da primeira ouvida:
  `409 already_played`. Cancelar apaga o áudio e avisa os
  destinatários online (`voice-message-cancelled`).
- **Expiração/retenção:** vencido `VOICE_MESSAGE_TTL_MS` (padrão
  24 h), o áudio da mensagem **normal** é apagado; se ninguém ouviu,
  status vira `expired`; se alguém ouviu, continua `played` com os
  receipts e só o áudio some. **Recado** só expira em
  `createdAt + VOICE_MESSAGE_RETENTION_MS` (o sweep não apaga recado
  não ouvido antes disso). Metadados (histórico/auditoria) ficam por
  `VOICE_MESSAGE_RETENTION_MS` (padrão 7 dias) e depois são purgados.
  Mantenha a retenção ≥ TTL. Expirar p/ autoplay (2 h) **não** apaga
  áudio nem muda o `status` agregado — é por destinatário.
- **Limites:** tamanho máximo `VOICE_MESSAGE_MAX_BYTES` (padrão 2 MB,
  acima `413 message_too_large` e nada é guardado); duração alvo de
  até 60 s (`maxDurationSec` no `/config`) — o cliente informa
  `durationSec` (query ou header `X-Duration-Sec`) e o servidor
  guarda com clamp no teto; inválido/ausente vira `null`.
- **Formatos:** `audio/webm`, `audio/ogg`, `audio/mp4`, `audio/mpeg`,
  `audio/wav` (Content-Type do upload). O servidor confere a
  assinatura inicial do arquivo; divergência retorna
  `415 unsupported_audio`.
- **Armazenamento:** áudio em `data/messages/` (nome gerado pelo
  servidor) e metadados em `data/state.json` (`messages`, últimas
  500): escopo, remetente, destinatário, duração, tamanho, mime,
  receipts, status e expiração.
- **Entrega automática:** online, evento `voice-message-pending` na
  hora; ao entrar/reconectar, `pendingMessages` no `/join`/`connected`
  e o evento `voice-messages-pending` (com `expiredSummary` ao lado;
  o evento também sai só com o resumo quando há expiradas e nada p/
  tocar). A fila só traz o que pode tocar sozinho (normal dentro da
  validade + recados). O cliente toca em sequência após o bipe, sem
  interação. Se o navegador bloquear o autoplay, o
  cliente web mostra um único botão de ouvir — no Android (foreground
  service) a reprodução é automática de verdade.

## Quase ao vivo — regras (v1.5.0, preparado localmente, não publicado)

No modo `message`, a mensagem de voz pode ser enviada **em pedaços
numerados enquanto a pessoa ainda fala**: quem está online e declarou
a capacidade ouve com ~`bufferMs` de atraso (padrão 1500 ms), e ao
encerrar o servidor monta o WAV e cria a **mensagem normal no
histórico** — mesmas regras da gravada (validade de autoplay de 2 h,
TTL do áudio, fila offline, receipts por destinatário, replay,
cancelamento enquanto ninguém ouviu). **Recado NÃO usa quase ao
vivo** (continua gravado e enviado de uma vez, `recado=1`). O
servidor manda `enabled`/`chunkMs`/`bufferMs` no `/config`
(`features.nearLive`, `capabilities.nearLive`,
`clientGuidance.nearLive`, `audio.nearLive`/`audio.forNearLive` e o
campo aditivo `nearLive`); **o cliente obedece** — não fixe os
valores no aplicativo. Desligável com `SENTINELA_NEAR_LIVE=0`
(`chunkMs`: `SENTINELA_NEAR_LIVE_CHUNK_MS`, padrão 500;
`bufferMs`: `SENTINELA_NEAR_LIVE_BUFFER_MS`, padrão 1500). Com o
quase ao vivo ligado, o canal de áudio abre também no modo `message`
p/ ouvir os pedaços; desligado (e sem chamadas/ao vivo), o upgrade
volta a ser recusado. Cliente sem a capacidade usa o caminho
gravado de sempre (fallback).

**Capacidade declarada no auth:** só recebe pedaços quem declarou
no WebSocket `/api/v1/audio`:

```json
{ "type": "auth", "token": "...", "capabilities": { "nearLive": true } }
```

Aplicativo antigo (sem `capabilities`) **não recebe pedaço nenhum** —
recebe a mensagem final normalmente (`voice-message-pending`/fila do
join). A resposta `ready` traz `nearLive: {enabled, chunkMs,
bufferMs, ...}` (aditivo; cliente antigo ignora).

**Protocolo (texto JSON no mesmo WS; PCM16 16 kHz mono em base64):**

| direção | mensagem |
|---------|----------|
| remetente → servidor | `{ "type": "near-live-start", "destination": { "scope": "general" } }` ou `{ "scope": "private", "to": "<nome\|operator>" }` ou `{ "scope": "group", "participants": ["<nomes>"] }` (`participants` só p/ `group`) |
| servidor → remetente | `{ "type": "near-live-started", "txId": "...", "chunkMs": 500, "bufferMs": 1500 }` ou `{ "type": "near-live-error", "code": "...", "message": "..." }` |
| servidor → destinatários capazes | `{ "type": "near-live-start", "txId", "from", "fromId", "scope", "chunkMs", "bufferMs" }` |
| remetente → servidor | `{ "type": "near-live-chunk", "txId", "seq": 0, "pcm": "<base64, ~0,5 s = 16000 bytes>" }`, em ordem, `seq` a partir de 0; o último pedaço pode ser menor |
| servidor → destinatários capazes | `{ "type": "near-live-chunk", "txId", "seq", "pcm" }` (repasse imediato; o servidor guarda cópia) |
| servidor → remetente | `{ "type": "near-live-ack", "txId", "seq" }` por pedaço aceito |
| receptor → servidor | `{ "type": "near-live-request", "txId", "seqs": [3, 4] }` — pede os que faltaram |
| servidor → só quem pediu | reenvio dos `near-live-chunk` pedidos, **só se for destinatário** da transmissão; terceiro não recebe nada |
| remetente → servidor | `{ "type": "near-live-end", "txId", "totalChunks": N }` |
| servidor → remetente | faltando pedaço: `{ "type": "near-live-missing", "txId", "seqs": [...] }` e aguarda — reenvie os faltantes da sua cópia e mande `near-live-end` de novo |
| servidor → destinatários capazes | completo: `{ "type": "near-live-end", "txId", "messageId" }` |
| servidor → remetente | `{ "type": "near-live-ended", "txId", "messageId", "message": {...} }` (confirmação aditiva) |
| remetente → servidor | `{ "type": "near-live-cancel", "txId" }` — cancela **sem criar mensagem** |
| servidor → destinatários / remetente | `{ "type": "near-live-cancel", "txId", "reason" }` / `{ "type": "near-live-cancelled", "txId" }` |

**Destinos e isolamento (decididos no servidor):**

- **`general`**: todos os outros. Quem está em chamada não ouve os
  pedaços (recebe só a mensagem final como pendente normal); quem
  entrar depois pega a mensagem final na fila, dentro da validade.
- **`private`**: mesmas regras da mensagem privada —
  colaborador → central (`to: "operator"`), central → colaborador
  pelo nome (online ou **offline**: offline recebe a mensagem final
  na fila). Colaborador → colaborador é recusado
  (`private_recipient_not_allowed`).
- **`group`**: selecionados **online** pelo nome
  (`participants`), isolamento total — só eles ouvem os pedaços e só
  eles veem a mensagem final. Nome offline/desconhecido recusa o
  start (`participant_offline`); nome ambíguo (central e colaborador
  com o mesmo nome online), `ambiguous_participant`. Selecionado
  ocupado não ouve os pedaços, mas continua destinatário da
  mensagem final. A mensagem final nasce com `scope: "group"`,
  `recipientKeys` (chaves papel+nome dos selecionados) e
  `recipients: [{name, role, normalized, key}]`; cliente antigo só
  vê a mensagem se for um dos destinatários (terceiro não lista,
  não baixa, não confirma — `403 not_recipient`, igual ao privado).
  Grupo **não** é criado por `POST /messages` — só pelo quase ao vivo.
- Remetente em chamada não inicia (`sender_busy`): quase ao vivo é
  do modo mensagem, fora de chamada. Um quase ao vivo por remetente
  (`near_live_busy` no segundo start).

**Mensagem final e receipts:** ao completar, o servidor monta o WAV
(PCM concatenado na ordem dos `seq`), guarda como mensagem normal
(`kind: "message"`, `mime: "audio/wav"`, `durationSec` calculado,
`nearLive: true`, `nearLiveTxId: txId` — campos aditivos) e dispara
o evento normal `voice-message-pending` p/ os destinatários online
+ `voice-message-status` p/ central/remetente. Quem ouviu os
pedaços já entra com receipt **`delivered`**; confirma **`played`**
pela API existente (`POST /messages/{id}/played`) ao terminar de
tocar, e **suprime o autoplay duplicado** da mensagem final pelo
`messageId` (do `near-live-end`) ou pelo `nearLiveTxId` do resumo —
cobre a corrida entre o evento SSE e o fim no WS. Quem não ouviu os
pedaços (app antigo, offline, ocupado, sem canal) recebe e toca a
mensagem final como sempre. Se a recepção ficar incompleta (faltante
que não chega), o cliente deve **não** suprimir: ouve a mensagem
final inteira pelo autoplay.

**Limites:** duração máxima 60 s (total de PCM e `seq` limitados
pelo `chunkMs`); pedaço até ~1,25× o tamanho esperado
(`chunkMs × 32` bytes), par e não vazio, base64 válido
(`invalid_chunk`); taxa por sessão em balde de fichas (rajada de
4 s de áudio, reposição de 2× o tempo real — excesso é
`rate_limited`, guarde a cópia e reenvie o faltante); sessão ociosa
sem pedaço por 15 s (`SENTINELA_NEAR_LIVE_IDLE_MS`) ou acima do teto
de sessão de 90 s (`SENTINELA_NEAR_LIVE_MAX_SESSION_MS`) é cancelada
sem criar mensagem (`session_timeout`, destinatários recebem
`near-live-cancel`); remetente que cai/sai cancela a sessão do mesmo
jeito. Pedaço repetido idêntico é confirmado de novo sem repassar
duplicado; mesmo `seq` com conteúdo diferente é `chunk_conflict`
(vale o primeiro). `near-live-end` repetido depois de finalizar
devolve o mesmo `messageId`. Erros de pedaço trazem `seq`; erros da
sessão, não — o cliente trata os primeiros como recuperáveis
(reenvio no `near-live-missing`) e os segundos como fim da tentativa.
Códigos: `near_live_disabled`, `near_live_busy`,
`invalid_destination`, `recado_not_supported`, `sender_busy`,
`private_recipient_not_allowed`, `invalid_recipient`,
`invalid_participants`, `participant_offline`,
`ambiguous_participant`, `unknown_tx`, `not_sender`,
`invalid_chunk`, `chunk_conflict`, `too_long`, `rate_limited`,
`invalid_total_chunks`, `session_timeout`, `finalize_failed`.

**Por que PCM e não Opus (por enquanto):** PCM16 16 kHz é o formato
que o canal de áudio já usa e é confiável em todos os clientes
(web/Android/desktop) sem codec, sem dependência e sem CPU de
codificação no servidor — o WAV final toca em qualquer player e o
pedaço é só agrupar os frames de 20 ms que a captura já produz.
Opus economizaria banda (~256 kbps por ouvinte em PCM contra
~16–32 kbps), mas exige encoder/decoder compatível em cada cliente,
mux p/ o arquivo final tocável e negociação de formato com os apps
antigos — fica p/ depois, como evolução aditiva atrás de uma nova
capacidade declarada no auth (ex.: `capabilities.nearLiveOpus`),
sem quebrar quem fala PCM.

## Chamadas em grupo e individual — regras (v1.3.0)

Capacidade aditiva em **qualquer modo** (inclusive `message` sem
central/PIN): qualquer autenticado inicia. `SENTINELA_CALLS=0`
desliga (`403 calls_disabled`, features/guidance `false`). Uma chamada
por pessoa por vez, mas **vários grupos simultâneos** (subconjuntos
diferentes) coexistem. Quem entra na sala **não** entra em grupo
existente. Presença traz `busy:boolean` (em qualquer chamada) sem
revelar participantes de chamada alheia; `status` continua
`group`/`private`/`online`/`speaking`.

- **Grupo selecionável** (`POST /calls/group` com
  `{ "participantIds": ["ID", ...] }`): quem iniciou sempre entra;
  só escolhidos online entram ouvindo. Não escolhidos não recebem
  `call-started` nem áudio e seguem livres p/ mensagem. Resposta
  `201 { call, busyParticipants:[publicUser],
  unavailableParticipantIds:[...], canLeaveRecado:boolean,
  interruptedParticipants:[publicUser] }`.
  - Escolhido **ocupado** + quem inicia é **colaborador**: não entra,
    vai em `busyParticipants` (`canLeaveRecado:true`) e recebe
    `call-waiting { from, kind:"group", callId, message:"X está chamando" }`
    discreto, sem interromper o áudio dele.
  - Escolhido **ocupado** + quem inicia é **central**: é
    **puxado/interrompido** p/ o grupo (sai da chamada anterior;
    individual anterior encerra, grupo anterior continua sem ele),
    com `call-interrupted {mode:"pull",...}` aos envolvidos e
    auditoria. Vai em `interruptedParticipants`, não em
    `busyParticipants`.
  - Lista inválida: `400 invalid_participants`. Colaborador já em
    chamada iniciando outro grupo: `409 caller_busy`. Central em
    chamada pode iniciar grupo (sai da dela; selecionados da chamada
    anterior são puxados).
- **Grupo sem lista** (compatibilidade): sem grupo ativo, cria com
  todos os presentes livres (`busyParticipants` = ocupados presentes,
  que não entram). Se quem pede já está num grupo, retorna o dele
  (`200`, mesmo formato). Com grupo(s) ativo(s): **central entra/
  interrompe** o grupo existente mais antigo (`200`,
  `interrupted:true, mode:"join"`; p/ outro grupo use lista);
  **colaborador não convidado não entra à força**:
  `409 group_in_progress` com `{busy:true, canLeaveRecado:true,
  groupCount}` (sem `call-waiting`: ele não chamou uma pessoa) —
  ele pode criar o próprio grupo com `participantIds`.
- **Gerenciar participantes** (`POST /calls/{id}/participants` com
  `{ "addIds":[...], "removeIds":[...] }`): só quem iniciou o grupo
  ou a central (qualquer grupo, mesmo sem participar). Adicionar
  livre: entra ouvindo (`call-started` p/ ele, `call-updated` p/ os
  demais). Adicionar ocupado: colaborador gestor recebe
  `busyParticipants` + `call-waiting` ao ocupado; central puxa/
  interrompe. Remover: sai da sessão, recebe
  `call-ended {reason:"removed", groupContinues:true}` (e recados
  represados tocam), demais recebem `call-updated`; remover a si
  mesmo por esta rota é `400 cannot_remove_self` (use `/leave`).
  Resposta `{ call, busyParticipants, unavailableParticipantIds,
  canLeaveRecado, interruptedParticipants }`. Erros:
  `403 participants_not_allowed`, `400 invalid_call_type` (individual),
  `400 invalid_participants`, `400 conflicting_participants`,
  `404 call_not_found`. Mudanças ficam na auditoria
  (`participantChanges`).
- **Individual** (`POST /calls/individual` com `{ "toId": "..." }` ou
  `{ "to": "Nome" }`, opcionais `urgent`/`interrupt` booleanos):
  sessão só entre os dois (qualquer par). Alvo livre: como antes
  (`201 {call}`). Já na mesma chamada: `200 {call,
  interrupted:false, mode:"already"}` (central com `urgent` num grupo
  puxa os dois p/ individual).
  - Alvo **ocupado** + chamador **colaborador**: `409 target_busy`
    com `{busy:true, target:publicUser, canLeaveRecado:true}` (no
    topo e dentro de `error`); alvo recebe `call-waiting
    {from, kind:"individual", message}` discreto, sem interromper
    áudio. Colaborador **nunca** interrompe, mesmo com
    `urgent/interrupt:true`.
  - Alvo **ocupado** + **central sem `urgent`**: a central **entra**
    na chamada atual do alvo (grupo ou individual), com
    `call-interrupted {mode:"join", by, target, callId,
    fromCallId, toCallId}` aos envolvidos e floor prioritário.
    Se a central estava em outra chamada, sai dela primeiro (grupo
    continua; individual encerra). Resposta `200 {call,
    interrupted:true, mode:"join"}`.
  - Alvo **ocupado** + **central com `urgent:true`** (ou
    `interrupt:true`): **puxa** o alvo p/ nova individual com a
    central; chamada anterior do alvo: grupo continua sem ele,
    individual encerra; `call-interrupted {mode:"pull",...}` aos
    envolvidos, `call-started` ao par, auditoria. Resposta
    `201 {call, interrupted:true, mode:"pull"}`.
  - Nome com mais de uma sessão: `409 ambiguous_target` (use `toId`);
    offline: `404 peer_offline`; chamador ocupado (colaborador, ou
    central p/ alvo livre sem urgência): `409 caller_busy`.
    **Terceiro nunca recebe áudio nem eventos da sessão.**
  - **Toque (v1.6.0):** se o alvo livre declarou a capacidade
    `privateCallRing`, a sessão nasce `state:"ringing"` (ver
    "Chamada privada com toque" abaixo) e a resposta traz
    `{state:"ringing", ringing:true, sessionId, timeoutMs, call}`;
    sem a capacidade (cliente antigo), entra direto como antes
    (`state:"active"`). Central chamando livre também toca, com
    `priority:true` — não entra muda. Interrupção explícita
    (`urgent`/puxar/entrar em chamada existente) continua direta.
- **Resumo (summary)** em respostas e eventos:
  `{ "id", "type": "group"|"individual", "startedBy": {"id","name","role"},
  "startedAt", "participants": [{"id","name","role","audioReady"}],
  "speaker": id|null, "selectedParticipantIds": [...] }`.
  `GET /calls/current` devolve `{ "call": summary|null }` da chamada
  de quem pede. O campo `call` também vem no `/join`, `/heartbeat`,
  `/presence`, `/ptt` e no evento `connected`.
- **Entrar ouvindo / prontidão:** ao receber `call-started`, o cliente
  abre o WS de áudio e autentica; o servidor marca `audioReady` do
  usuário, emite `call-updated` aos participantes e responde `ready`
  (com `audioReady: true` e o resumo em `call`). Ao desconectar o WS,
  `audioReady` volta a `false` (+ `call-updated`). O log do servidor
  registra quem está sem canal pronto na chamada, e o `tx-status`
  indica destinatários prontos/ausentes (ver "Canal de áudio").
- **Floor da sessão** (`POST /calls/{id}/ptt/start|stop`): um por vez;
  **operador preempta** (toma de quem está falando); os outros só com o
  floor livre. Resposta `{ "granted", "speaker", "callId",
  "scope": "group"|"individual" }`. O botão geral `POST /ptt/start|stop`
  dentro de chamada delega para o floor da sessão (mesma resposta).
  Iniciar chamada libera o floor geral de quem entra nela.
- **Encerrar/sair:** `POST /calls/{id}/end` — quem iniciou, o operador
  (participante ou não) ou qualquer participante da individual
  encerra; no grupo, iniciador/operador encerra para todos e
  participante comum usa `POST /calls/{id}/leave` para sair sem
  encerrar (grupo continua; quem saiu recebe `call-ended` com
  `reason: "left"` e `groupContinues: true`; grupo vazio encerra).
  Na individual, `leave` encerra. Participante comum tentando `end`
  no grupo: `403 end_not_allowed`. Ao sair/encerrar, quem ficou livre
  recebe pendentes/recados represados (`voice-messages-pending`).
- **Eventos SSE:** `call-started`, `call-updated`, `call-floor`
  (`{callId, speaker, call}`), `call-ended` (`{call, reason}`),
  `call-waiting` (`{from, kind, callId?, message}` — só o ocupado,
  discreto) e `call-interrupted` (`{mode:"join"|"pull", by, target,
  callId, fromCallId, toCallId, message}` — envolvidos). Grupo:
  participantes; individual: só o par. Quem é puxado recebe
  `call-ended {reason:"interrupted"}` da chamada anterior e
  `call-started` da nova; quem é removido, `reason:"removed"`.
- **Áudio:** upgrade WS `/audio` permitido com chamadas ligadas mesmo
  em `mode=message`, mas o relay **só entrega dentro de sessão ativa**
  (ou floor geral nos modos live/hybrid); fora de chamada no modo
  message, frames são rejeitados e registrados. Destinatários são
  decididos pelo servidor: grupo = outros participantes; individual =
  só o par. Quem está em chamada não recebe o canal geral.
- **Timeout de inatividade:** `PRIVATE_CALL_TIMEOUT_MS` (padrão
  5 minutos) sem atividade (floor/fala/entrada/saída) encerra com
  `reason: "timeout"` e limpa o floor. Sair da sala: individual
  encerra (`peer-left`); grupo continua sem a pessoa.
- **Auditoria:** início/fim de sessão no `callLog` (quem iniciou,
  tipo, participantes, duração, `selectedParticipantIds`,
  `participantChanges: [{at, action, user, by, reason}]` e
  `interruptions: [{at, by, target, fromCallId, toCallId, mode}]` —
  exposto em `GET /audit` e `GET /calls/history`, só operador) e cada
  transmissão na auditoria com `scope: "group"|"individual"` e
  `callId`. Sem segredos; áudio só com `RECORD_AUDIO=1`.
- **Chamada privada antiga** (`POST /calls/private`, só operador para
  colaborador): continua como alias interno — sessão individual
  legada, eventos `private-*`, campos `operator`/`target`/
  `deliveredAt`, `scope: "private"` e `POST /calls/{id}/delivered`.
  **Alvo ocupado: a central puxa** (urgente implícito), mantendo os
  eventos legados + `call-interrupted {mode:"pull"}`; resposta
  `201 {call, interrupted:true, mode:"pull"}`. Com chamadas ligadas
  funciona também no modo `message`.

## Chamada privada com toque — ringing (v1.6.0, local, não publicado)

Preparada **localmente** junto com a web simples de uma tela; **nada
foi publicado** (no ar continua a versão anterior) e o Android não
foi alterado por esta etapa — o contrato abaixo é o que o cliente
novo deve implementar para tocar/aceitar (inclusive pelo botão do
headset, que só chama o endpoint de aceitar).

- **Capacidade:** o destinatário declara `privateCallRing` para
  receber toque em vez de entrar direto. Formas aceitas (aditivas):
  `POST /join` com `{ "capabilities": { "privateCallRing": true } }`
  (ou `"privateCallRing": true` no topo), `POST /heartbeat` com o
  mesmo formato, ou no auth do WebSocket `/audio`:
  `{ "type": "auth", "token": "...",
     "capabilities": { "nearLive": true, "privateCallRing": true } }`.
  A presença expõe `capabilities: { "privateCallRing": boolean }`.
  **Sem declarar (cliente antigo), a chamada entra direto** como
  antes — compatibilidade total.
- **Config:** `protocolVersion` continua **2** (aditivo). `/config`
  (e o snapshot do `/join`) expõe
  `"privateCallRing": { "enabled": true, "timeoutMs": 30000 }` no
  topo e em `capabilities.privateCallRing`,
  `features.privateCallRing`/`features.privateCallRinging` e
  `clientGuidance.calls.privateCallRing` (+ timeout, declarar
  capacidade, aceitar/recusar, oferecer recado). O `ready` do WS
  também traz `privateCallRing {enabled, timeoutMs}`.
- **Estados:** individual/privada nova p/ destinatário capaz nasce
  `ringing`; vira `active` só no aceite. Grupo **nunca** toca:
  selecionados entram direto ouvindo. Enquanto toca, os dois estão
  **ocupados** p/ terceiros (`busy:true`, sem revelar o par):
  terceiro chamando o destinatário recebe `409 target_busy`, quem
  chama chamando outra pessoa recebe `409 caller_busy`, e recado ao
  ocupado continua represado. **Áudio/floor só após aceite:**
  `POST /calls/{id}/ptt/start` (e o botão geral) responde
  `granted:false, code:"call_ringing"` e frames PCM são rejeitados.
- **Eventos SSE** (só o par; terceiro não recebe toque nem áudio):
  - `call-ringing` → destinatário: `{ call, sessionId, callId,
    state:"ringing", ringing:true, from/caller {id,name,role},
    to/recipient, priority, priorityLevel:"high"|"normal",
    timeoutMs, ringTimeoutMs, expiresAt, ringExpiresAt }`.
    Toque da central vem com `priority:true`/`"high"`.
  - `call-ringing-state` → quem chamou (mostrar "Chamando...
    aguardando aceitar"), mesmo formato.
  - `call-accepted` → os dois, seguido de `call-started` (e, na
    privada legada, `private-call-incoming`/`private-call-started`
    só então). Antes do aceite **não** há `call-started`.
  - `call-rejected` / `call-timeout` / `call-cancelled` → os dois,
    com `{ call, sessionId, reason, outcome, canLeaveRecado,
    offerRecado, recadoFor }` (legada também `private-call-ended`;
    sem `call-ended`). Recusada/timeout: quem chamou oferece
    **recado** pelo caminho existente
    `POST /messages?to=<nome>&recado=1` — o servidor concede uma
    janela de **10 minutos**, só p/ quem chamou e só p/ aquela
    pessoa (consumida ao enviar; funciona mesmo se ela sair —
    toca ao entrar). Fora da janela vale a regra normal do recado.
  - Reconexão da mesma identidade durante o toque reenvia
    `call-ringing`/`call-ringing-state` (timeout **não** reinicia);
    `/join`, `/heartbeat`, `/presence`, `connected` e
    `GET /calls/current` trazem `ringingCall` quando tocando.
    `POST /calls/{id}/delivered` confirma que o toque chegou, mas
    **não** é aceite e não libera áudio.
- **Endpoints:**
  - `POST /calls/{id}/accept` — só o destinatário aceita →
    `200 {state:"active", sessionId, call}`. Chamador/terceiro:
    `403 recipient_only`.
  - `POST /calls/{id}/reject` — só o destinatário recusa →
    `200 {state:"rejected", ...}` (`403 recipient_only` p/ outros).
  - `POST /calls/{id}/cancel` — só quem chamou cancela enquanto
    toca → `200 {state:"cancelled", ...}` (`403 caller_only`).
  - Aliases: `POST /calls/{id}/ringing/accept|reject|cancel`.
  - Chamada inexistente/já resolvida: `404 call_not_found`;
    existente mas não tocando: `409 call_not_ringing`.
  - `end`/`leave` durante o toque também resolvem (recusar/
    cancelar/interromper conforme quem pede). Destinatário que
    some/sai = recusada; chamador que some/sai = cancelada.
- **Central:** chamada normal p/ pessoa livre **toca com
  prioridade** (não entra muda). Interrupção explícita continua
  **direta**: `urgent/interrupt` puxando ocupado, entrar na chamada
  existente do alvo, privada legada p/ ocupado e grupo. Se a
  central entra numa individual ainda tocando de terceiros, a
  sessão ativa direto (`call-accepted` por interrupção +
  `call-interrupted`) e a central entra como terceiro participante.
- **Timeout:** `PRIVATE_CALL_RING_TIMEOUT_MS` (padrão **30000**,
  teto interno 10 min); vencido sem aceite → `call-timeout` p/ os
  dois e oferta de recado. `SENTINELA_PRIVATE_CALL_RING=0` desliga
  o toque (volta a entrar direto); `SENTINELA_CALLS=0` também.
- **Auditoria:** `callLog` ganha `state`, `priority`, `caller`,
  `recipient`, `ringStartedAt`, `ringTimeoutMs`, `ringExpiresAt`,
  `acceptedAt`, `ringOutcome` e `ringEvents[]`
  (`{at, outcome, by, reason}` com ringing/accepted/rejected/
  timeout/cancelled); `audit.jsonl` ganha linhas
  `private-call-ringing|accepted|rejected|timeout|cancelled`
  (fora da listagem/CSV de transmissões).
- **Limitações:** o toque vive em memória — reiniciar o servidor
  perde chamadas tocando (presença/chamadas já eram em memória);
  o alerta sonoro da web depende da política de autoplay do
  navegador (sem gesto prévio pode não tocar, mas a tela
  Aceitar/Recusar aparece); cliente que não declara a capacidade
  continua entrando direto; aceite pelo botão do headset depende
  do cliente Android chamar `/accept` (não implementado aqui).
  **Nada publicado:** validar em aparelho real antes de subir.

## Áudio perdido não toca sozinho (v1.8.0)

Regra padrão, mandada pelo servidor no `/config`
(`features.missedMessageAutoplay:false`,
`clientGuidance.messages.missedMessageAutoplay:false` e objeto
`messageAutoplay`): mensagem normal que chegou enquanto a pessoa
estava offline, fora da sala ou ocupada em chamada **nunca** toca
automática ao entrar/voltar, independente de ser recente. Ela fica
na lista/histórico para ouvir manualmente e aparece no resumo
discreto `unreadSummary` (`count`, `senders`, `from`, `to`,
`recentCount`, `expiredCount`) no `/join`, no evento `connected`,
em `voice-messages-pending`, em `GET /messages/pending` e em
`GET /messages`. `expiredSummary` continua existindo para as
antigas sem ouvir.

Quem já está online e livre continua ouvindo na hora: o evento
`voice-message-pending` dessa entrega traz `delivery:"live"`,
`liveDelivery:true`, `autoplayEligible:true` e `autoplayUntil`
(janela curta contra replay tardio). Para ocupado, o mesmo evento
traz `delivery:"missed"`, `missed:true` e
`autoplayEligible:false`. `pendingMessages`/`GET /messages/pending`
só trazem **recados intencionais** na fila de autoplay.

**Exceção:** recado da central para quando entrar — e recado ao
ocupado — continua tocando automático ao entrar/sair da chamada,
porque foi deixado de propósito para isso.

`SENTINELA_MISSED_MESSAGE_AUTOPLAY=1` restaura o comportamento
antigo de fila pending dentro da validade de autoplay.

## Ligação full-duplex e aviso de não atendimento (v1.7.0)

- **Config aditiva:** `features.privateCallFullDuplex`,
  `features.missedCallNotice`,
  `clientGuidance.calls.individualAudioMode:"full-duplex"`,
  `groupAudioMode:"push-to-talk"` e
  `openMicOnIndividualAccept:true`.
- **Resumo da chamada:** individual ativa com exatamente 2
  pessoas traz `audioMode:"full-duplex"`, `fullDuplex:true`,
  `requiresPtt:false`, `speaker:null` e
  `openMicParticipantIds:[...]`. Os dois podem enviar PCM ao mesmo
  tempo pelo WS; cliente novo abre o microfone ao aceitar/entrar
  (com cancelamento de eco) e fecha ao encerrar. `ptt/start` de
  cliente antigo é concedido para os dois e `ptt/stop` não fecha a
  ligação. Grupo — e individual em que a central entrou, virando
  3 pessoas — traz `audioMode:"push-to-talk"` e mantém floor de um
  falante por vez, com prioridade da central.
- **Aviso automático:** `call-rejected`/`call-timeout` criam
  mensagem persistente `kind:"missed-call"`, `system:true`,
  `text:"<nome> não pôde atender sua chamada."` (ou "não
  atendeu"), `audioAvailable:false`, `autoplayEligible:false`,
  para quem chamou; se quem chamou é colaborador, uma cópia vai
  para a central (`recipientRole:"operator"`). O evento terminal
  traz `missedCallNotice`/`missedCallNoticeText` e um evento
  `missed-call-notice` avisa quem chamou/central online. Não entra
  em `/messages/pending`, não toca sozinho e não pode ser
  cancelado. O recado de voz continua opcional.
- Desligável com `SENTINELA_PRIVATE_CALL_FULL_DUPLEX=0` e
  `SENTINELA_MISSED_CALL_NOTICE=0`.

## Canal de áudio (voz ao vivo pelo servidor)

Disponível quando `audio.enabled` for `true`: voz geral nos modos
`live`/`hybrid` (`audio.forGeneralLive`), chamadas em qualquer modo
(`audio.forCalls`) e/ou quase ao vivo (`audio.forNearLive`, v1.5.0).
No modo `message`, abra o canal **para a chamada** (ao receber
`call-started` ou ao iniciar uma) e **p/ ouvir o quase ao vivo**:
frame binário fora de sessão ativa continua rejeitado e registrado;
as mensagens de texto `near-live-*` seguem o protocolo da seção
"Quase ao vivo". Sem canal nenhum (message + `SENTINELA_CALLS=0` +
`SENTINELA_NEAR_LIVE=0`), o upgrade é recusado com `403` + JSON
`live_disabled` — leia o `/config` antes.

- **Transporte:** WebSocket (RFC 6455) no mesmo serviço, upgrade em
  `GET /api/v1/audio` (`wss://` atrás de HTTPS). Implementado em
  `src/ws.js`, sem dependências.
- **Autenticação:** primeira mensagem de texto JSON, em até 5 s:
  `{ "type": "auth", "token": "<token do /join>",
  "capabilities": { "nearLive": true } }` (`capabilities` é aditivo:
  só quem declara `nearLive` recebe os pedaços do quase ao vivo).
  Resposta
  `{ "type": "ready", "user": {...}, "audioReady": true,
  "call": summary|null, "audio": {...},
  "nearLive": { "enabled": true, "chunkMs": 500, "bufferMs": 1500 },
  "recordingEnabled": false }` ou erro `unauthorized` e fecha.
  Autenticar marca `audioReady` no servidor (e emite `call-updated`
  se estiver em chamada); fechar a última conexão desmarca.
  **Token nunca em URL nem em log** (upgrade com `?token=` é recusado).
- **Formato:** PCM 16-bit little-endian, **16000 Hz, mono**, frames de
  **20 ms** (640 bytes). Aceita frames binários de 320–1280 bytes
  (múltiplo de 2); taxa limitada (balde de fichas: rajada 64 KB,
  reposição 48 KB/s; PCM normal usa 32 KB/s) — excesso é descartado.
- **Floor:** frame só é repassado se o transmissor tiver o floor no
  escopo atual, decidido pelo servidor: floor da sessão em chamada
  (grupo/individual/privada) ou floor geral nos modos live/hybrid.
  Sem floor — inclusive fora de chamada no modo `message` — o frame é
  rejeitado, contado e registrado em log. Peça o floor antes
  (`POST /calls/{id}/ptt/start` ou `POST /ptt/start`) e só
  capture/envie com `granted: true`.
- **Recepção:** `tx-start` (`from`, `fromId`, `scope`, `callId`),
  frames binários PCM e `tx-end` ao parar. `scope`:
  `general` | `group` | `individual` | `private` (legado). No geral
  ouvem todos os outros fora de chamada; no grupo, os outros
  participantes; na individual/privada, **só o par**. Nunca volta ao
  transmissor. Quem entra no meio recebe `tx-start` antes dos frames.
- **Feedback ao transmissor:** quando o conjunto de destinatários
  prontos/ausentes muda (inclusive no primeiro frame), o servidor
  manda `{ "type": "tx-status", "scope", "callId", "listeners": N,
  "listenerNames": [...], "recipients": [{"id","name","audioReady"}],
  "readyRecipients": [...], "absentRecipients": [...] }` para quem
  está transmitindo. `listeners: 0` com `absentRecipients` = ninguém
  com canal pronto agora (mostre isso na tela; não é erro do cliente).
- **Reprodução:** automática, sem interação, com jitter buffer de
  ~60–100 ms (o cliente web usa 90 ms).
- **Reconexão:** backoff + reautenticação com o mesmo token; auth
  recusada = `/join` de novo. Ping do servidor a cada 25 s; fecha
  conexão sem atividade por 60 s; responda pong.
- **Banda:** PCM 16 kHz × 16 bits = **256 kbps por ouvinte**. Por que
  PCM e não codec: zero dependência/CPU de codec, latência mínima;
  o custo é banda, aceitável para equipes pequenas.

### Diagnóstico do "às vezes o áudio não chega"

O servidor loga por transmissão (início/fim, frames
recebidos/repassados/**sem ouvinte**/rejeitados/descartados para
ouvinte lento, destinatários, resultado) e por queda de WebSocket
(código + motivo + duração + frames rejeitados na conexão). A
auditoria (`GET /audit`) guarda os mesmos contadores por transmissão
(`frames`, `relayedFrames`, `framesWithoutListeners`,
`rejectedFrames`, `droppedFrames`, `listeners`, `result`,
`endReason`). Causas prováveis encontradas no código, em ordem:

1. **Destinatário presente mas sem canal de áudio aberto** (WS caído,
   reconectando ou ainda não autenticado): a presença conta pelo
   SSE/heartbeat, o floor é concedido, mas os frames não têm para
   quem ir — antes isso era silencioso. Sinais: `result:
   "no-listeners"`, `framesWithoutListeners > 0`, log "frame sem
   ouvinte com canal de áudio aberto" e `tx-status` com
   `listeners: 0` para o transmissor.
2. **Floor concedido antes do microfone/canal prontos** no cliente:
   frames descartados no aparelho antes de sair. Sinal: transmissão
   curta/ausente na auditoria com floor concedido nos logs do cliente.
3. **Ouvinte lento** (rede móvel): acima de 256 KB pendentes o
   servidor descarta frames daquele ouvinte (`droppedFrames`); acima
   de 1 MB fecha o canal dele (log + código 1008).
4. **Rajada acima do balde de fichas** (frames represados na rede e
   liberados de uma vez): excesso rejeitado (`rejectedFrames`).
5. **Frame fora do formato** (tamanho ímpar ou fora de 320–1280
   bytes): tudo rejeitado; log do servidor no máximo 1×/min por
   conexão, contador completo na auditoria/queda.
6. **Sessão/presença expirada ou servidor reiniciado** (Render free
   dorme/reinicia): sessões são em memória; o cliente precisa
   reentrar (`/join`) — auth recusada no canal é o sinal.

Enquanto o ao vivo não estiver confiável, o modo `message` é o
caminho principal justamente porque a entrega gravada não depende de
todos estarem com o canal aberto no mesmo instante.

## Auditoria e gravação de transmissões

- Cada transmissão ao vivo gera um registro em `data/audit.jsonl`
  (rotação: 5 MB × 3 arquivos): `id`, `startedAt`/`endedAt`,
  `durationMs`, `speaker`, `scope`
  (`general`|`group`|`individual`|`private`), `peer`, `participants`
  (sessão), `callId`, `frames`,
  `relayedFrames`, `framesWithoutListeners`, `bytes`,
  `rejectedFrames`, `droppedFrames`, `listeners` + `listenerNames`,
  `result` (`delivered` | `no-listeners` | `interrupted`),
  `endReason`, `recording`. Sem segredos.
- Mensagens gravadas têm o próprio histórico consultável:
  `GET /messages` (central vê todas; filtros e CSV — ver endpoints).
  Eventos de mensagem também vão p/ `data/audit.jsonl` com `type`
  próprio — `message-expired` (expiração p/ autoplay por
  destinatário), `recado-created`, `recado-played` — com `messageId`,
  remetente/destinatário e horários, sem segredos. Eles **não** são
  transmissões: `GET /audit` (json/csv) filtra esses tipos fora de
  `transmissions`.
- Sessões de chamada geram registro no `callLog` (quem iniciou, tipo,
  participantes, início/fim/duração/motivo), exposto em `GET /audit`
  (campo `callLog`) e `GET /calls/history`.
- Consulta/exportação só para o operador: `GET /audit` (filtros
  `from`/`to`/`person`/`limit`, `format=json|csv`) e
  `GET /audit/{id}/audio`.
- **Gravação de áudio DESLIGADA por padrão.** Com `RECORD_AUDIO=1`,
  cada transmissão vira `data/recordings/<id>.wav`, com retenção de
  `RECORDING_RETENTION_DAYS` dias (padrão 7). `recordingEnabled` no
  `/config` e no `ready` avisa os clientes. **Antes de ligar em
  produção, leia o aviso de consentimento/legislação no README.**

## Autenticação

Depois do `/join`, envie o token em todas as chamadas:

```
Authorization: Bearer SEU_TOKEN
```

No SSE, também aceita `GET /events?token=SEU_TOKEN`. No canal de
áudio, o token vai na primeira mensagem, nunca na URL.

## Endpoints

### GET /config — configuração do cliente (sem token)
Snapshot completo do modo/features/limites/orientações/negociação
(ver "Modo de comunicação"). Aceita `X-Sentinela-Protocol` ou
`?protocolVersion=`. `operatorAvailable: false` = servidor sem
`OPERATOR_PASSWORD`; não ofereça entrada de central.

### GET /health — servidor vivo? (sem token)
`{ "ok": true, "version": "1.5.0", "protocolVersion": 2,
"communicationMode": "message", "callsEnabled": true,
"nearLiveEnabled": true }`

### GET /room — sala, quem está online e quem fala (sem token)
`{ "room": {...}, "online": [{ "id", "name", "role", "status",
"busy", "audioReady" }], "speaker": null,
"communicationMode": "message" }`
`status`: `online`, `speaking`, `private` (em chamada individual —
ocupado, sem revelar com quem) ou `group` (em chamada em grupo).
`busy:true` = em qualquer chamada (selo Ocupado, sem participantes
alheios). Cada usuário traz `audioReady` (canal de áudio autenticado).

### POST /join — entrar na sala (sem token)
Colaborador: `{ "name": "Adriano", "pin": "1234", "protocolVersion": 2 }`
Central: `{ "name": "Central", "role": "operator", "password": "...",
"protocolVersion": 2 }`

PIN/senha errados: `401`; 5 tentativas erradas bloqueiam o IP por
1 minuto (`429`). Resposta:
```json
{ "user": { "id": "...", "name": "Adriano", "role": "collaborator", "status": "online" },
  "token": "...", "room": { "id": "geral", "name": "Sala Geral" },
  "peers": [ "..." ], "speaker": null, "privateCall": null,
  "call": null, "pendingMessages": [ "..." ],
  "expiredSummary": { "count": 0, "senders": [], "from": null, "to": null },
  "cursor": 12,
  "config": { "...snapshot igual ao GET /config..." } }
```
`pendingMessages` = fila de autoplay do usuário (geral/privadas não
ouvidas **dentro da validade de autoplay** + recados; vale também
para a central), mais antigas primeiro — toque em sequência,
automaticamente. `expiredSummary` = resumo das normais expiradas p/
ele sem ouvir (não tocar; ver regras). `call` = resumo da sua chamada
se já for participante (reconexão) ou `null` — entrar na sala **não**
coloca ninguém em grupo existente;
`privateCall` é o campo legado (só chamada privada antiga).
`cursor` = ponto de partida dos eventos.

### POST /leave — sair da sala
### POST /heartbeat — "ainda estou aqui" (a cada ~5s, se não usar SSE)
Inclui `status`, `call` (resumo ou null), `privateCall` (legado) e
`communicationMode`.
### GET /presence — online (role/status/audioReady), quem fala, seu usuário, sua chamada (`call`), modo
### GET /ptt — quem transmite (`speaker` geral, `callSpeaker` na sua chamada, `privateSpeaker` legado), `call`, modo, `liveEnabled` e `callsEnabled`

### GET /events — eventos em tempo real (SSE)
`text/event-stream`, `id: <seq>` por evento. Passe
`?cursor=<cursor do /join>` na primeira conexão; nas reconexões o
`Last-Event-ID` faz o mesmo papel. O evento `connected` traz
`speaker`, `call`, `privateCall` (legado), `communicationMode`,
`config` (snapshot), `pendingMessages` e `expiredSummary` atuais —
use para se
ressincronizar após queda (inclusive entrar ouvindo se houver grupo).

### GET /events/poll?cursor=N&timeout=20 — eventos via long-polling
Espera até 20s por eventos novos. `{ "events": [...], "cursor": 15 }`.
Cada poll conta como heartbeat.

### POST /ptt/start — ligar a transmissão (toque para falar)
Geral livre: `{ "granted": true, "scope": "general", "speaker": "SEU_ID" }`;
ocupado: `granted: false`. **Dentro de chamada, delega para o floor
da sessão** (`scope: "group"|"individual"|"private"`, com `callId`) —
vale no modo `message`. Fora de chamada no modo `message`: sempre
`granted: false` com `code: "live_disabled"` — grave uma mensagem ou
inicie uma chamada. Só ligue o microfone se `granted` for `true`.

### POST /ptt/stop — desligar a transmissão (geral ou da chamada)

### POST /calls/group — iniciar chamada em grupo (selecionável)
Autenticado, qualquer papel/modo.
- Com `{ "participantIds": ["ID", ...] }`: só escolhidos online +
  quem iniciou entram (vários grupos simultâneos) →
  `201 { call, busyParticipants, unavailableParticipantIds,
  canLeaveRecado, interruptedParticipants }`. Ocupado escolhido:
  colaborador → `busyParticipants` + `call-waiting`; central →
  puxado/interrompido p/ o grupo.
- Sem lista (compatibilidade): sem grupo ativo, cria com todos os
  presentes livres → `201` (mesmo formato). Já num grupo: retorna o
  seu → `200`. Com grupo ativo: central entra/interrompe o mais
  antigo → `200 {call, interrupted:true, mode:"join", ...}`;
  colaborador não convidado → `409 group_in_progress`.
Erros: `400 invalid_participants`, `409 caller_busy`,
`409 group_in_progress`, `403 calls_disabled`.

### POST /calls/individual — chamada individual com uma pessoa
`{ "toId": "ID" }` ou `{ "to": "Nome" }`, opcionais
`"urgent": true` / `"interrupt": true` (só têm efeito p/ central).
Alvo livre → `201 {call, state, sessionId, timeoutMs}` (`state:"ringing"`
se o alvo declarou `privateCallRing`; `"active"` se cliente antigo).
Alvo ocupado: colaborador →
`409 target_busy {busy:true, target, canLeaveRecado:true}` +
`call-waiting` ao alvo; central sem urgência **entra** na chamada do
alvo → `200 {call, interrupted:true, mode:"join"}`; central urgente
**puxa** o alvo → `201 {call, interrupted:true, mode:"pull"}`.
Erros: `400 invalid_target`, `404 peer_offline`,
`409 caller_busy`/`target_busy`/`ambiguous_target`,
`403 calls_disabled`. Só o par recebe eventos/áudio.

### POST /calls/{id}/participants — gerenciar participantes do grupo
`{ "addIds": [...], "removeIds": [...] }`, só quem iniciou ou a
central → `200 { call, busyParticipants, unavailableParticipantIds,
canLeaveRecado, interruptedParticipants }`. Adicionar ocupado:
colaborador gestor → `busyParticipants` + `call-waiting`; central →
puxa. Remover: `call-ended {reason:"removed"}` p/ quem saiu.
Erros: `403 participants_not_allowed`, `400 invalid_call_type`,
`400 invalid_participants`, `400 cannot_remove_self`,
`400 conflicting_participants`, `404 call_not_found`.

### POST /calls/private — central inicia chamada privada (legado, somente operador)
`{ "targetId": "ID_DO_COLABORADOR" }` → `201 { "call": summary }`
(sessão individual legada, com `operator`/`target`). **Alvo ocupado:
puxa** (urgente implícito, eventos legados + `call-interrupted`) →
`201 {call, interrupted:true, mode:"pull"}`. Funciona em qualquer
modo com chamadas ligadas.
Erros: `403 operator_only`, `403 calls_disabled`,
`404 peer_offline`, `400 invalid_target`, `409 operator_busy`
(central em chamada chamando alvo livre).

### POST /calls/{id}/accept — destinatário aceita a chamada tocando (v1.6.0)
Só o destinatário → `200 {state:"active", sessionId, call}` +
`call-accepted`/`call-started` ao par. Outros: `403 recipient_only`;
não tocando: `409 call_not_ringing`; resolvida: `404 call_not_found`.
### POST /calls/{id}/reject — destinatário recusa a chamada tocando (v1.6.0)
Só o destinatário → `200 {state:"rejected", canLeaveRecado:true,
recadoFor, call}` + `call-rejected` ao par.
### POST /calls/{id}/cancel — quem chamou cancela enquanto toca (v1.6.0)
Só o chamador → `200 {state:"cancelled", call}` + `call-cancelled`
ao par. Outros: `403 caller_only`. Aliases dos três:
`/calls/{id}/ringing/accept|reject|cancel`.
### GET /calls/current — sua chamada atual, grupo ou individual (ou `{ "call": null }`)
### POST /calls/{id}/ptt/start e /ptt/stop — falar/parar dentro da chamada
`{ "granted", "speaker", "callId", "scope": "group"|"individual" }`
(legada: `scope: "private"`). Um por vez; operador preempta.
Não-participante: `403 not_participant`.
### POST /calls/{id}/leave — sair sem encerrar (grupo continua; individual encerra)
`{ "ok": true, "ended": false, "call": summary }`.
### POST /calls/{id}/end — encerrar a chamada
Iniciador, operador ou qualquer participante da individual.
Participante comum do grupo: `403 end_not_allowed` (use `/leave`).
### POST /calls/{id}/delivered — quem recebeu confirma que a chamada chegou
### GET /calls/history — registro de chamadas (somente operador)
`{ "calls": [callLog] }` com tipo, quem iniciou, participantes,
início/fim/duração/motivo.

### POST /messages — enviar mensagem de voz gravada
Corpo: **áudio binário puro** (sem multipart), `Content-Type` do
formato. Destino na query (ver "Mensagem de voz gravada — regras"):

- `?scope=general` — geral (qualquer autenticado)
- `?to=<nome>` — privado da central p/ colaborador (ou header
  `X-Recipient-Name`)
- `?to=<nome>&recado=1` — **recado**: central p/ colaborador
  nomeado (toca ao entrar) ou qualquer autenticado p/ pessoa online
  ocupada nomeada (represado; toca ao sair da chamada)
- `?to=operator` — privado do colaborador p/ central

Opcional: `&durationSec=12.5` (ou header `X-Duration-Sec`), guardado
com clamp no teto. Resposta `201`:
```json
{ "message": { "id": "...", "kind": "message", "recado": false,
  "scope": "general",
  "sender": { "id": "...", "name": "Eli", "role": "collaborator", "normalized": "eli" },
  "recipient": null, "recipientNormalized": null, "recipientRole": null,
  "durationSec": 12.5, "createdAt": "...", "expiresAt": "...",
  "sizeBytes": 12345, "mime": "audio/webm", "status": "pending",
  "deliveredAt": null, "playedAt": null, "audioAvailable": true,
  "receipts": [], "receiptsSummary": { "delivered": 0, "played": 0 },
  "autoplayExpiresAt": "...", "autoplayEligible": false,
  "expiredForMe": false, "myStatus": "enviada",
  "direction": "sent", "mine": true, "playedByMe": false } }
```
Recado: `kind:"recado"`, `recado:true`, `scope:"private"`,
`recipientRole` do destinatário, `autoplayExpiresAt:null`,
`expiresAt = createdAt + retenção`; p/ ocupado, `recadoHeld:true`
na resposta e `autoplayEligible:false` p/ o destinatário enquanto
estiver em chamada.
Erros: `400 invalid_recipient` / `invalid_scope` / `empty_audio` /
`invalid_recado` / `invalid_recado_recipient`,
`403 private_recipient_not_allowed` / `recado_operator_only`,
`413 message_too_large`, `415 unsupported_audio`.

### GET /known-names — nomes conhecidos (somente operador)
`{ "names": [{ "name": "Maria Silva", "lastSeen": "...", "online": false }] }`

### GET /messages/pending — sua fila de autoplay + resumo de expiradas
`{ "messages": [...], "expiredSummary": {...} }`, mais antigas
primeiro. É a mesma fila do `pendingMessages` do join (normal velha
fora; recado dentro mesmo antigo — mas recado represado fica fora
enquanto o destinatário estiver ocupado).

### GET /messages — recentes / histórico-auditoria
Mais recentes primeiro; `{ "messages": [...], "total": N,
"expiredSummary": {...} }` (resumo de quem pediu).
- Central sem filtro: **todas** (uso de acompanhamento/auditoria).
- Colaborador, ou central com `?mine=1`: só enviadas + recebidas dele.
- Filtros: `?scope=general|private|group`, `?kind=message|recado`,
  `?status=pending|delivered|played|expired|cancelled`,
  `?direction=sent|received`, `?person=<nome parcial>` (remetente,
  destinatário ou quem ouviu), `?limit=N` (padrão 100, máx. 500).
- `?format=csv` (só central): exporta quem/escopo/pra quem/quando/
  duração/status/entregue para/ouvida por + `tipo`/`recado`/
  `autoplay_expira_em`/`autoplay_expirada_para`, separador `;` (Excel).

### GET /messages/{id} — status de uma mensagem (quem pode acessar)
Terceiro em privado alheio: `403 not_recipient`.

### GET /messages/{id}/audio — baixar o áudio (replay até expirar)
Bytes com o mime original; aceita `Range: bytes=inicio-fim` (`206`).
Baixar sendo destinatário marca o receipt `delivered` da pessoa.
Normal expirada p/ autoplay continua baixável manualmente enquanto o
áudio existir. Áudio expirado (TTL): `410 message_expired`;
cancelada/sem áudio:
`410 message_unavailable`; sem acesso: `403 not_recipient`.

### POST /messages/{id}/delivered — destinatário confirma entrega/início
### POST /messages/{id}/played — destinatário confirma que ouviu até o fim
Receipt por pessoa; o áudio **continua** no servidor (replay/outros
ouvintes). Remetente e central recebem `voice-message-status`.

### POST /messages/{id}/cancel — cancelar (remetente ou central)
Vale p/ normal e recado, enquanto ninguém ouviu. Já ouvida: `409 already_played`; já cancelada:
`409 already_cancelled`; expirada: `409 message_expired`; sem
permissão: `403 cancel_not_allowed`. Apaga o áudio e emite
`voice-message-cancelled` para os destinatários online.

### GET /audit — auditoria de transmissões ao vivo (somente operador)
`?from=<ISO>&to=<ISO>&person=<nome parcial ou id>&limit=N&format=json|csv`.
```json
{ "total": 42, "recordingEnabled": false,
  "callLog": [{ "id": "...", "type": "group",
    "startedBy": { "id": "...", "name": "Eli", "role": "collaborator" },
    "participants": [{ "id": "...", "name": "Eli", "role": "collaborator" }],
    "selectedParticipantIds": ["..."],
    "participantChanges": [{ "at": "...", "action": "added",
      "user": {"id":"...","name":"Maria","role":"collaborator"},
      "by": {"id":"...","name":"Central","role":"operator"},
      "reason": "interrupted" }],
    "interruptions": [{ "at": "...",
      "by": {"id":"...","name":"Central","role":"operator"},
      "target": {"id":"...","name":"Maria","role":"collaborator"},
      "fromCallId": "...", "toCallId": "...", "mode": "pull" }],
    "startedAt": "...", "endedAt": "...", "durationMs": 60000,
    "endReason": "ended-by-starter" }],
  "transmissions": [{ "id": "...", "startedAt": "...", "endedAt": "...",
    "durationMs": 3200, "speaker": { "id": "...", "name": "Central", "role": "operator" },
    "scope": "individual", "peer": { "id": "...", "name": "Eli" },
    "participants": ["..."], "callId": "...",
    "frames": 160, "relayedFrames": 160, "framesWithoutListeners": 0,
    "bytes": 102400, "rejectedFrames": 0, "droppedFrames": 0,
    "listeners": 1, "listenerNames": ["Eli"],
    "result": "delivered", "endReason": "floor-released", "recording": null }] }
```

### GET /audit/{id}/audio — baixar gravação da transmissão (somente operador)
WAV se `RECORD_AUDIO=1` estava ligado e a retenção não apagou.
Sem gravação: `404 recording_unavailable`.

## Eventos recebidos

| type                      | campos                    | quem recebe        |
|---------------------------|---------------------------|--------------------|
| `connected`               | `speaker`, `call`, `privateCall`, `communicationMode`, `config`, `pendingMessages`, `expiredSummary` | você, ao abrir SSE |
| `user-joined`             | `user {id,name,role,status,busy,audioReady}` | todos (menos quem entrou) |
| `user-left`               | `userId`, `reason`        | todos              |
| `user-status`             | `user {id,name,role,status,busy,audioReady}` | todos     |
| `floor`                   | `speaker` (ou null)       | todos (canal geral)|
| `call-started`            | `call` (summary)          | participantes (grupo: todos; individual: só o par) |
| `call-updated`            | `call` (summary)          | participantes      |
| `call-floor`              | `callId`, `speaker`, `call` | participantes    |
| `call-ended`              | `call`, `reason` (`left`/`removed`/`interrupted`/...) | participantes (quem saiu/removido/puxado recebe o próprio, com `groupContinues` no grupo) |
| `call-waiting`            | `from`, `kind`, `callId` (grupo), `message` | só o ocupado (discreto, sem interromper áudio) |
| `call-ringing`            | `call`, `sessionId`, `from/caller`, `priority`, `timeoutMs`, `expiresAt` | só o destinatário (v1.6.0) |
| `call-ringing-state`      | idem | só quem chamou ("Chamando...") |
| `call-accepted`           | `call`, `sessionId`, `acceptedAt` | só o par; depois vem `call-started` |
| `call-rejected`           | `call`, `sessionId`, `reason`, `canLeaveRecado`, `recadoFor` | só o par |
| `call-timeout`            | idem | só o par (sem resposta) |
| `call-cancelled`          | idem | só o par |
| `call-interrupted`        | `mode` (`join`/`pull`), `by`, `target`, `callId`, `fromCallId`, `toCallId`, `message` | envolvidos na interrupção da central |
| `private-call-incoming`   | `call`                    | só o colaborador (legado) |
| `private-call-started`    | `call`                    | só o operador (legado) |
| `private-call-delivered`  | `call`                    | só o operador (legado) |
| `private-floor`           | `callId`, `speaker`       | só o par (legado)  |
| `private-call-ended`      | `call`, `reason`          | só o par (legado)  |
| `voice-messages-pending`  | `messages`, `expiredSummary` | só você, ao entrar e ao sair/encerrar chamada (pendentes/recados represados) |
| `voice-message-pending`   | `message`                 | destinatários online |
| `voice-message-status`    | `message` (com receipts)  | central + remetente |
| `voice-message-cancelled` | `message`                 | destinatários + central + remetente |

No canal de áudio (WebSocket): `ready` (com `audioReady`, `call` e
`nearLive`), `error`, `tx-start`, `tx-status` (destinatários
prontos/ausentes do transmissor), `tx-end`, frames binários e as
mensagens do quase ao vivo (`near-live-started`/`near-live-start`,
`near-live-chunk`, `near-live-ack`, `near-live-missing`,
`near-live-end`/`near-live-ended`, `near-live-cancel`/
`near-live-cancelled`, `near-live-error` — ver "Quase ao vivo").
Todo evento SSE/poll tem `seq` crescente e `ts` ISO.

## Erros

```json
{ "error": { "code": "live_disabled", "message": "...",
             "communicationMode": "message" } }
```
Códigos: `invalid_name` (400), `invalid_role` (400),
`invalid_target` (400), `invalid_format` (400),
`invalid_recipient` (400), `invalid_scope` (400), `empty_audio` (400),
`invalid_recado` (400), `invalid_recado_recipient` (400),
`invalid_participants` (400), `invalid_call_type` (400),
`cannot_remove_self` (400), `conflicting_participants` (400),
`unauthorized` (401), `invalid_pin` (401),
`invalid_operator_password` (401), `operator_unavailable` (403),
`operator_only` (403), `not_participant` (403), `target_only` (403),
`not_recipient` (403), `private_recipient_not_allowed` (403),
`recado_operator_only` (403),
`cancel_not_allowed` (403), `live_disabled` (403),
`calls_disabled` (403), `end_not_allowed` (403),
`participants_not_allowed` (403), `recipient_only` (403),
`caller_only` (403), `call_not_ringing` (409),
`peer_offline` (404), `call_not_found` (404), `not_found` (404),
`message_not_found` (404), `audit_not_found` (404),
`recording_unavailable` (404), `operator_busy` (409),
`caller_busy` (409), `target_busy` (409, com `busy`/`target`/
`canLeaveRecado`), `group_in_progress` (409), `ambiguous_target` (409),
`already_played` (409), `already_cancelled` (409),
`message_expired` (409 no cancel, 410 no download/confirmação),
`message_unavailable` (410), `message_too_large` (413),
`unsupported_audio` (415), `too_many_attempts` (429).

## Exemplo rápido (curl)

```bash
# config: modo, features e negociação (mande sua versão de protocolo)
curl http://localhost:3000/api/v1/config -H 'X-Sentinela-Protocol: 2'

# colaborador entra (PIN só se o servidor exigir)
curl -X POST http://localhost:3000/api/v1/join \
  -H 'Content-Type: application/json' \
  -d '{"name":"Adriano","pin":"1234","protocolVersion":2}'

# central entra (senha definida em OPERATOR_PASSWORD no servidor)
curl -X POST http://localhost:3000/api/v1/join \
  -H 'Content-Type: application/json' \
  -d '{"name":"Central","role":"operator","password":"SENHA_DO_OPERADOR","protocolVersion":2}'

# mensagem GERAL (qualquer autenticado) com duração informada
curl -X POST "http://localhost:3000/api/v1/messages?scope=general&durationSec=8" \
  -H 'Authorization: Bearer TOKEN' \
  -H 'Content-Type: audio/webm' --data-binary @mensagem.webm

# privado colaborador -> central
curl -X POST "http://localhost:3000/api/v1/messages?to=operator" \
  -H 'Authorization: Bearer TOKEN_DO_COLABORADOR' \
  -H 'Content-Type: audio/mp4' --data-binary @mensagem.m4a

# privado central -> colaborador pelo nome (online ou offline)
curl -X POST "http://localhost:3000/api/v1/messages?to=Maria%20Silva" \
  -H 'Authorization: Bearer TOKEN_DA_CENTRAL' \
  -H 'Content-Type: audio/webm' --data-binary @mensagem.webm

# recado (central -> colaborador: toca ao entrar; qualquer um ->
# pessoa ocupada nomeada: represado, toca ao sair da chamada)
curl -X POST "http://localhost:3000/api/v1/messages?to=Maria%20Silva&recado=1" \
  -H 'Authorization: Bearer TOKEN' \
  -H 'Content-Type: audio/webm' --data-binary @recado.webm

# fila (+ expiredSummary), baixar, confirmar ouvida, ouvir de novo (replay)
curl http://localhost:3000/api/v1/messages/pending -H 'Authorization: Bearer TOKEN'
curl http://localhost:3000/api/v1/messages/ID_DA_MENSAGEM/audio \
  -H 'Authorization: Bearer TOKEN' -o mensagem.webm
curl -X POST http://localhost:3000/api/v1/messages/ID_DA_MENSAGEM/played \
  -H 'Authorization: Bearer TOKEN'

# recentes (as minhas) e histórico da central com exportação
curl "http://localhost:3000/api/v1/messages?limit=30" -H 'Authorization: Bearer TOKEN'
curl "http://localhost:3000/api/v1/messages?format=csv" \
  -H 'Authorization: Bearer TOKEN_DA_CENTRAL' -o mensagens.csv

# cancelar enquanto ninguém ouviu
curl -X POST http://localhost:3000/api/v1/messages/ID_DA_MENSAGEM/cancel \
  -H 'Authorization: Bearer TOKEN'

# escutar eventos
curl -N "http://localhost:3000/api/v1/events?token=TOKEN"

# chamada em grupo selecionável (só escolhidos entram; sem corpo =
# todos os presentes livres, compatibilidade)
curl -X POST http://localhost:3000/api/v1/calls/group \
  -H 'Authorization: Bearer TOKEN' -H 'Content-Type: application/json' \
  -d '{"participantIds":["ID_DA_MARIA","ID_DO_ELI"]}'

# gerenciar participantes do grupo (starter ou central)
curl -X POST http://localhost:3000/api/v1/calls/ID_DA_CHAMADA/participants \
  -H 'Authorization: Bearer TOKEN' -H 'Content-Type: application/json' \
  -d '{"addIds":["ID_DO_ELI"],"removeIds":["ID_DA_MARIA"]}'

# chamada individual pelo nome (ou {"toId":"ID"}); central p/ alvo
# ocupado: sem urgent entra na chamada dele, com urgent puxa
curl -X POST http://localhost:3000/api/v1/calls/individual \
  -H 'Authorization: Bearer TOKEN' -H 'Content-Type: application/json' \
  -d '{"to":"Maria Silva"}'
curl -X POST http://localhost:3000/api/v1/calls/individual \
  -H 'Authorization: Bearer TOKEN_DA_CENTRAL' -H 'Content-Type: application/json' \
  -d '{"to":"Maria Silva","urgent":true}'

# falar/parar dentro da chamada, sair, encerrar, chamada atual
curl -X POST http://localhost:3000/api/v1/calls/ID_DA_CHAMADA/ptt/start \
  -H 'Authorization: Bearer TOKEN'
curl -X POST http://localhost:3000/api/v1/calls/ID_DA_CHAMADA/ptt/stop \
  -H 'Authorization: Bearer TOKEN'
curl -X POST http://localhost:3000/api/v1/calls/ID_DA_CHAMADA/leave \
  -H 'Authorization: Bearer TOKEN'
curl -X POST http://localhost:3000/api/v1/calls/ID_DA_CHAMADA/end \
  -H 'Authorization: Bearer TOKEN'
curl http://localhost:3000/api/v1/calls/current -H 'Authorization: Bearer TOKEN'
```

## Variáveis de ambiente do servidor

| variável | uso |
|----------|-----|
| `PORT` | porta HTTP (padrão 3000) |
| `SENTINELA_MODE` | `message` (padrão) \| `live` \| `hybrid` — modo de comunicação |
| `SENTINELA_CALLS` | chamadas em grupo/individual: ligadas por padrão em qualquer modo; `0` desliga |
| `SENTINELA_NEAR_LIVE` | quase ao vivo (v1.5.0): ligado por padrão; `0` desliga (clientes voltam ao caminho gravado) |
| `SENTINELA_NEAR_LIVE_CHUNK_MS` | tamanho do pedaço do quase ao vivo em ms (padrão 500; o servidor manda no `/config`) |
| `SENTINELA_NEAR_LIVE_BUFFER_MS` | buffer de reprodução do quase ao vivo em ms (padrão 1500; idem) |
| `SENTINELA_NEAR_LIVE_IDLE_MS` | ociosidade até cancelar a sessão quase ao vivo (padrão 15000) |
| `SENTINELA_NEAR_LIVE_MAX_SESSION_MS` | teto absoluto da sessão quase ao vivo (padrão 90000) |
| `ROOM_PIN` | PIN de entrada dos colaboradores (opcional, recomendado na internet) |
| `OPERATOR_PASSWORD` | senha da central; **sem ela, papel operator indisponível** |
| `PRIVATE_CALL_TIMEOUT_MS` | inatividade até encerrar a chamada (grupo/individual/privada; padrão 300000 = 5 min) |
| `PRIVATE_CALL_RING_TIMEOUT_MS` | toque da chamada privada até `call-timeout` (v1.6.0; padrão 30000) |
| `SENTINELA_PRIVATE_CALL_RING` | toque da privada: ligado por padrão; `0` volta a entrar direto |
| `SENTINELA_PRIVATE_CALL_FULL_DUPLEX` | individual de 2 pessoas com microfone aberto dos dois lados (v1.7.0; padrão ligado, `0` volta ao PTT) |
| `SENTINELA_MISSED_CALL_NOTICE` | aviso automático de não atendimento (v1.7.0; padrão ligado, `0` desliga) |
| `SENTINELA_MISSED_MESSAGE_AUTOPLAY` | autoplay de áudio normal perdido ao voltar (v1.8.0; padrão desligado — perdido não toca; `1` restaura a fila antiga; recado sempre toca) |
| `VOICE_MESSAGE_MAX_BYTES` | tamanho máximo da mensagem (padrão 2097152 = 2 MB) |
| `VOICE_MESSAGE_TTL_MS` | validade do áudio da normal p/ ouvir/replay antes de expirar (padrão 86400000 = 24 h) |
| `VOICE_MESSAGE_AUTOPLAY_TTL_MS` | validade de autoplay da normal: passou sem ouvir, não toca sozinha p/ aquele destinatário (padrão 7200000 = 2 h; recado não tem essa validade) |
| `VOICE_MESSAGE_RETENTION_MS` | retenção dos metadados/histórico e do áudio do recado (padrão 7 dias; manter ≥ TTL) |
| `SENTINELA_DATA_DIR` | pasta de dados alternativa (testes; padrão `data/`) |
| `RECORD_AUDIO` | `1` grava WAV de cada transmissão ao vivo (padrão: desligado) |
| `RECORDING_RETENTION_DAYS` | dias até apagar gravações (padrão 7) |
| `AUDIT_MAX_BYTES` | tamanho p/ rotacionar `audit.jsonl` (padrão 5 MB, mantém 3) |
| `AUDIO_AUTH_TIMEOUT_MS` | prazo p/ autenticar no canal de áudio (padrão 5000) |

## Observações para clientes nativos (Android)

- **Monte a tela pelo `/config`**: modo, features, destinos, duração
  máxima e autoplay vêm do servidor. Assim, trocar o modo ou os
  limites no backend não exige novo APK. Mande
  `X-Sentinela-Protocol: 2` e trate `negotiation.updateRecommended`
  como aviso (não bloqueio).
- **Modo mensagem:** botão principal grava por toque alternado
  (um toque grava com indicador/tempo, outro para e envia; cancelar
  antes de enviar), seletor Geral/Central (colaborador) ou
  Geral/colaborador (central), lista de recentes com replay.
  Gravação AAC/M4A (`audio/mp4`) ou Opus, até `maxDurationSec`,
  upload binário direto com `durationSec`. Microfone só gravando;
  libere ao parar.
- **Ouvir sem interagir:** foreground service com notificação
  persistente, SSE/long-polling vivo com a tela apagada; ao receber
  `voice-message-pending` (ou a fila do join), bipe + tocar em
  sequência com audio focus, confirmar `played` ao fim de cada uma.
  Se o aparelho estava offline, a fila chega no próximo join — mas
  normal passada da validade de autoplay **não toca**: mostre o
  `expiredSummary` discreto e deixe ouvir manualmente na lista
  (`myStatus:"expirada"`). **Recado** (`kind:"recado"`) toca ao
  entrar mesmo dias depois, com destaque p/ quem deixou; recado ao
  ocupado fica represado (`recadoHeld`) e chega em
  `voice-messages-pending` ao sair da chamada — toque então, nunca
  durante. Deixe recado com `?to=<nome>&recado=1` se
  `features.busyRecado`/`clientGuidance.calls.busyRecado` ligados.
- **Chamadas (qualquer modo):** botões de grupo (com seleção de
  participantes, selo Ocupado; central avisada de que interrompe
  ocupados selecionados) e individual por pessoa se
  `features.groupCall`/`clientGuidance.calls` ligados; ocupado
  mostra Ocupado (`busy`), colaborador chamando ocupado vê
  ocupado + deixar recado, central escolhe Entrar/Puxar urgente/
  Recado; `call-waiting` discreto, `call-interrupted` claro;
  starter/central gerencia participantes durante o grupo. Ao
  receber `call-started` (ou `call` no join/`connected`), bipe +
  abrir o WebSocket `/audio` e autenticar para confirmar
  `audioReady`, ouvindo automaticamente com o microfone mudo. Mostrar
  participantes, quem fala (`call-floor`) e quem está sem áudio
  pronto (`participants[].audioReady`). Falar por toque alternado
  (`POST /calls/{id}/ptt/start|stop`, PCM só com `granted:true`) —
  ou mãos livres/VOX no Android, respeitando o floor do servidor
  (detectar voz, pedir floor, fechar após silêncio; nunca enviar sem
  floor). Sair/encerrar volta ao modo mensagem. Mostre o `tx-status`
  (prontos/ausentes) para quem transmite.
- **Chamada privada com toque (v1.6.0):** declare
  `capabilities.privateCallRing` no `/join` (e no auth do WS);
  ao receber `call-ringing`, toque o alerta, mostre Aceitar/
  Recusar (botão do headset = `POST /calls/{id}/accept`) e só abra
  o áudio após `call-accepted`/`call-started`; chamando, mostre
  "Chamando..." com Cancelar (`/cancel`); recusada/sem resposta,
  ofereça recado. Grupo continua entrando direto; interrupção da
  central continua direta. Sem declarar, entra direto (legado).
- **Quase ao vivo (v1.5.0):** se `features.nearLive` ligado, no modo
  mensagem (sem recado) capture PCM16 16 kHz, declare
  `capabilities.nearLive` no auth do WS, envie pedaços numerados de
  `chunkMs` mantendo cópia, reenvie os `near-live-missing` e encerre
  com `totalChunks`; ouvindo, toque com `bufferMs` de atraso, peça
  faltantes com `near-live-request`, confirme `played` ao terminar
  e suprima o autoplay duplicado pelo `messageId`/`nearLiveTxId`.
  Recado e fallback (desligado/sem WS) pelo caminho gravado. Grupo
  de selecionados online é `destination.scope: "group"` com
  `participants` (nomes). Contrato completo em "Quase ao vivo".
- **Modos live/hybrid:** além das chamadas, o floor geral
  (`POST /ptt/start`) com o mesmo WebSocket/PCM e jitter buffer
  ~60–100 ms.
- Sem HTTPS, o Android bloqueia HTTP comum por padrão: libere
  cleartext só para o endereço do servidor, ou use HTTPS para uso
  real/venda. No navegador, microfone/autoplay exigem `localhost`
  ou **HTTPS** e um primeiro gesto do usuário (o clique em "Entrar").
## Mensagem individual a partir de Chamadas (v1.9.0)

`features.individualMessage` e `features.privateMessageFromCalls` anunciam a ação **Mensagem** no contato. Ela usa os caminhos privados existentes: gravada `POST /api/v1/messages?to=<nome>` (central→colaborador) ou `?to=operator` (colaborador→central), e quase-ao-vivo `destination:{scope:"private",to}`. O isolamento é do servidor; online e livre ouve quase-ao-vivo, offline/ocupado recebe como áudio perdido sem autoplay. Recado continua `&recado=1`, separado da mensagem normal.

## Grupos Portaria/Técnica (v1.10.0)

Grupos de canal são definidos pelo servidor e anunciados no
`/config` em `groups`/`channelGroups` (e
`clientGuidance.groups.list`), com `id`, `label` e `beep`
(`hz`/`repeat`/`durationMs`). Padrão: `portaria` (Portaria,
880 Hz ×1) e `tecnica` (Técnica, 1320 Hz ×2); trocar com
`SENTINELA_GROUPS="id:Rótulo,id2:Rótulo2"`.
`features.channelGroups`/`features.groups` anunciam o recurso.

- **Entrada:** `POST /join` do colaborador aceita
  `groups:["portaria"]`, `["tecnica"]` ou os dois. Sem escolha,
  vale o ajuste salvo pela central; sem ajuste, compatibilidade
  antiga ouve os dois. Central sempre pertence a todos. Presença,
  `known-names` e participantes trazem `groups`/`groupLabels`.
- **Ajuste pela central:** `POST /groups/membership` (só operador)
  com `{userId|name, groups:[...]}`. Vale na hora se online
  (evento `groups-updated` + `user-status`) e fica salvo para a
  próxima entrada se offline. Colaborador não ajusta o próprio.
- **Mensagem geral:** `POST /messages?scope=general&groups=portaria`
  (ou `tecnica`, ou `portaria,tecnica` só para a central).
  Colaborador envia para exatamente um dos seus grupos; sem o
  parâmetro, central = ambos e colaborador = primeiro grupo dele.
  A mensagem traz `channelGroups`, `channelGroupLabels` e `beep`;
  quem não é do grupo não recebe evento, não lista, não baixa e
  não entra em resumo/pending. Mensagem antiga sem
  `channelGroups` vale para todos.
- **Quase-ao-vivo:** `destination:{scope:"general",groups:[...]}`
  com as mesmas regras; `near-live-start` traz
  `channelGroups`/`channelGroupLabels`/`beep` e os chunks só vão
  para membros online e livres (+ central).
- **PTT ao vivo:** `POST /ptt/start` com `{groups:[...]}`; o relay
  e o evento `floor` respeitam o canal e trazem o `beep`.
- **Chamada de grupo:** `POST /calls/group` sem `participantIds`
  e com `{groups:["portaria"]}` chama só membros livres daquele
  canal (+ central). Com `participantIds`, é chamada mista de
  selecionados dos dois lados. O resumo traz
  `channelGroups`/`channelGroupLabels`/`beep` (mista sem canal =
  `channelGroups:[]`).
- Áudio perdido continua sem autoplay; recado e mensagem
  individual central↔colaborador não mudam.


## Seletor individual por grupo (v1.12.0)

`features.individualMessageSelectByGroup` anuncia: o seletor de
mensagem individual só mostra quem é do grupo selecionado
(Portaria/Técnica; central em Ambos mostra todos, sem duplicar quem
está nos dois). Trocar de grupo atualiza o seletor na hora e limpa
a seleção se a pessoa não é do novo grupo, com aviso discreto.
Clientes novos declaram o grupo ativo também no envio individual —
gravada `POST /messages?to=<nome>&groups=portaria` e quase-ao-vivo
`destination:{scope:"private",to,groups:[...]}` — e o servidor
recusa com `403 recipient_not_in_selected_group` se a pessoa não
pertence ao grupo declarado. Sem `groups` = cliente antigo, como
antes. Central pertence a todos os grupos.
