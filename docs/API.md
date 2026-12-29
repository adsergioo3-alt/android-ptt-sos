# API do Sentinela XP (v1) — servidor v1.0.0

Base: `http://IP-DO-SERVIDOR:3000/api/v1`

Qualquer plataforma (web, Android, iOS, desktop, outro servidor) cria um
cliente de rádio usando só estas APIs. O servidor cuida de: entrada na
sala, presença/status, **mensagens de voz gravadas** (geral e privado
central↔colaborador, online ou offline, com receipts por destinatário)
e, quando ligado, do **relay da voz ao vivo** num WebSocket
(`GET /api/v1/audio`) com PCM cru — sem WebRTC e sem TURN. Cada
transmissão ao vivo e cada mensagem geram **registro consultável**
(quem, quando, para quem, duração); gravar o áudio das transmissões
ao vivo é opcional e **desligado por padrão** (ver "Auditoria").

## Modo de comunicação (dirigido pelo servidor)

Desde a v1.0.0 o servidor decide como a equipe se comunica, pela
variável de ambiente **`SENTINELA_MODE`**:

| modo | o que funciona |
|------|----------------|
| `message` (**padrão**) | Mensagens de voz gravadas como modo principal (geral + privado). Voz ao vivo **desativada por configuração**: upgrade `/audio` recusado (`403 live_disabled`), `POST /ptt/start` nunca concede (`granted:false, code:"live_disabled"`), chamada privada recusada (`403 live_disabled`). |
| `live` | Só voz ao vivo (comportamento v1.6/v1.7). Mensagens continuam disponíveis pela API. |
| `hybrid` | Os dois: PTT ao vivo + mensagens gravadas. |

Valor inválido cai em `message` (nunca liga o ao vivo por engano).
**Reativar o ao vivo não exige novo cliente/APK**: troque
`SENTINELA_MODE` para `live` ou `hybrid` no servidor e redeploye/
reinicie; clientes que leem o `/config` (ou o snapshot do `/join`)
se adaptam sozinhos. O código ao vivo continua no servidor, só
desligado no modo `message`.

O cliente descobre tudo em **`GET /config`** — e o **`POST /join`
devolve o mesmo snapshot** no campo `config`, para entrar já sabendo:

```json
{ "version": "1.0.0",
  "protocolVersion": 2,
  "minSupportedProtocolVersion": 1,
  "communicationMode": "message",
  "features": { "voiceMessages": true, "generalMessages": true,
    "privateMessages": true, "messageReceipts": true,
    "messageReplay": true, "offlineQueue": true,
    "liveAudio": false, "privateCalls": false, "audit": true },
  "capabilities": { "voiceMessageMaxBytes": 2097152,
    "voiceMessageTtlMs": 86400000, "voiceMessageRetentionMs": 604800000,
    "voiceMessageMaxDurationSec": 60,
    "voiceMessageMimeTypes": ["audio/webm", "..."],
    "privateCallTimeoutMs": 300000 },
  "clientGuidance": { "primaryAction": "record-message",
    "recordToggle": true, "autoplayMessages": true,
    "beepBeforeMessage": true, "maxDurationSec": 60,
    "destinations": { "collaborator": ["general", "operator"],
                      "operator": ["general", "collaborator"] } },
  "negotiation": { "clientProtocolVersion": 2, "compatible": true,
    "updateRecommended": false, "updateRequired": false, "message": "..." },
  "audio": { "enabled": false, "transport": "websocket",
    "path": "/api/v1/audio", "format": "pcm_s16le", "sampleRate": 16000,
    "channels": 1, "frameMs": 20, "frameBytes": 640 },
  "recordingEnabled": false, "pinRequired": true,
  "operatorAvailable": true, "privateCallTimeoutMs": 300000,
  "voiceMessage": { "maxBytes": 2097152, "ttlMs": 86400000,
    "retentionMs": 604800000, "maxDurationSec": 60,
    "mimeTypes": ["audio/webm", "..."], "scopes": ["general", "private"],
    "receipts": true, "replay": true } }
```

Regra para o cliente: **não fixe comportamento no aplicativo** — monte
a tela a partir de `communicationMode`/`features`/`clientGuidance`
(botão principal grava ou transmite, destinos oferecidos, duração
máxima, autoplay com bipe). Mudanças futuras de backend (limites,
features novas, voltar ao ao vivo) chegam por esse snapshot.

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
  chega automaticamente. Nos modos ao vivo, ouve o canal geral e
  chamadas privadas da central sem interagir; microfone mudo por
  padrão, botão PTT só para falar/responder.
- **Operador da central** (`role: "operator"`): entra com nome + senha
  própria (`password`), definida no servidor pela variável de ambiente
  `OPERATOR_PASSWORD`. Vê presença/status de todos, grava para o
  **geral** ou **privado para um colaborador pelo nome** (online ou
  offline), acompanha receipts/histórico e, nos modos ao vivo, inicia
  chamada privada.
  - **Se `OPERATOR_PASSWORD` não estiver definida, o papel operator fica
    indisponível** (`403 operator_unavailable`). Não existe senha padrão.
  - O operador não usa o PIN da sala; a senha dele é a credencial.

## Fluxo do colaborador (modo mensagem)

1. `GET /config` (com `X-Sentinela-Protocol`) → monta a tela pelo modo.
2. Nome + entrar → `POST /join`; guarda o `token` e o snapshot `config`.
3. Escuta eventos (`GET /events` SSE ou `GET /events/poll`).
4. Mensagens aguardando vêm em `pendingMessages` no `/join` (e no
   evento `connected`); novas chegam por `voice-message-pending`.
   Para cada uma, em sequência: **bipe, baixar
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

Nos modos `live`/`hybrid`, some o fluxo ao vivo: abrir o WebSocket
`/audio`, autenticar, `POST /ptt/start` com `granted:true` para
enviar PCM, `POST /ptt/stop` ao desligar, e
`private-call-incoming` com bipe + áudio automático + confirmação
`POST /calls/{id}/delivered` (ver "Canal de áudio").

## Fluxo da central (operador)

1. Entra com `role: "operator"` + `password` → `POST /join`.
2. Acompanha presença/status (`GET /presence` + eventos `user-status`).
3. Grava mensagem para o **geral** (`?scope=general`) ou **privado
   para um colaborador pelo nome** (`?to=<nome>`, online ou offline;
   nomes conhecidos em `GET /known-names`).
4. Recebe mensagens gerais e privadas dos colaboradores do mesmo
   jeito (fila no join + evento; toca automaticamente).
5. Acompanha receipts em `GET /messages` (todas, com filtros) e nos
   eventos `voice-message-status`; exporta o histórico em
   `GET /messages?format=csv`. Pode cancelar enquanto ninguém ouviu.
6. Nos modos ao vivo: chama colaborador (`POST /calls/private`),
   fala com PTT, encerra (`POST /calls/{id}/end`), consulta a
   auditoria de transmissões (`GET /audit`).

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
  `deliveredByMe`, `playedByMe` do ponto de vista de quem pediu.
- **Replay:** o áudio **não é apagado quando alguém ouve** (geral tem
  vários ouvintes). Fica disponível (`audioAvailable: true`) até
  **expirar** (TTL), ser **cancelado** ou a retenção purgar os
  metadados. Baixar de novo não duplica receipt.
- **Cancelar:** remetente ou central, **enquanto ninguém ouviu**
  (entregue mas não ouvida ainda cancela). Depois da primeira ouvida:
  `409 already_played`. Cancelar apaga o áudio e avisa os
  destinatários online (`voice-message-cancelled`).
- **Expiração/retenção:** vencido `VOICE_MESSAGE_TTL_MS` (padrão
  24 h), o áudio é apagado; se ninguém ouviu, status vira `expired`;
  se alguém ouviu, continua `played` com os receipts e só o áudio
  some. Metadados (histórico/auditoria) ficam por
  `VOICE_MESSAGE_RETENTION_MS` (padrão 7 dias) e depois são purgados.
  Mantenha a retenção ≥ TTL.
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
  e o evento `voice-messages-pending`. O cliente toca em sequência
  após o bipe, sem interação. Se o navegador bloquear o autoplay, o
  cliente web mostra um único botão de ouvir — no Android (foreground
  service) a reprodução é automática de verdade.

## Chamada privada — regras (modos live/hybrid)

- Só operador inicia, para um colaborador online. Colaborador chamando
  recebe `403 operator_only`. No modo `message`: `403 live_disabled`.
- **Prioridade da central:** iniciar o privado libera o floor geral do
  colaborador (e do operador). Dentro do privado, o operador toma o
  floor do colaborador ao apertar o PTT; o colaborador só fala com o
  floor privado livre.
- **Isolamento:** eventos da chamada vão só para o par e o **áudio é
  isolado no servidor**: em privado, os frames PCM só são repassados
  ao par, e quem está em privado não recebe o canal geral. Os demais
  veem apenas o status público `"private"`, sem conteúdo.
- **Timeout de inatividade:** `PRIVATE_CALL_TIMEOUT_MS` (padrão
  5 minutos) sem atividade encerra com `reason: "timeout"`.
- Encerrar: operador ou colaborador via `POST /calls/{id}/end`;
  se um sair da sala, `reason: "peer-left"`.
- **Registro:** metadados em `data/state.json` (`callLog`, últimas
  200) e cada transmissão na auditoria. **Áudio só com
  `RECORD_AUDIO=1`**.
- Offline retorna `404 peer_offline`: use a mensagem gravada.

## Canal de áudio (voz ao vivo pelo servidor)

Só nos modos `live`/`hybrid` (`features.liveAudio: true`,
`audio.enabled: true`). No modo `message` o upgrade é recusado com
`403` + JSON `live_disabled` — **nem tente abrir o canal**; leia o
`/config` antes.

- **Transporte:** WebSocket (RFC 6455) no mesmo serviço, upgrade em
  `GET /api/v1/audio` (`wss://` atrás de HTTPS). Implementado em
  `src/ws.js`, sem dependências.
- **Autenticação:** primeira mensagem de texto JSON, em até 5 s:
  `{ "type": "auth", "token": "<token do /join>" }`. Resposta
  `{ "type": "ready", "user": {...}, "audio": {...},
  "recordingEnabled": false }` ou erro `unauthorized` e fecha.
  **Token nunca em URL nem em log** (upgrade com `?token=` é recusado).
- **Formato:** PCM 16-bit little-endian, **16000 Hz, mono**, frames de
  **20 ms** (640 bytes). Aceita frames binários de 320–1280 bytes
  (múltiplo de 2); taxa limitada (balde de fichas: rajada 64 KB,
  reposição 48 KB/s; PCM normal usa 32 KB/s) — excesso é descartado.
- **Floor:** frame só é repassado se o transmissor tiver o floor no
  escopo atual, decidido pelo servidor. Sem floor = descartado (e
  contado em log/auditoria). Peça o floor antes (`POST /ptt/start`) e
  só capture/envie com `granted: true`.
- **Recepção:** `tx-start` (`from`, `fromId`, `scope`), frames
  binários PCM e `tx-end` ao parar. No geral ouvem todos os outros
  fora de privado; no privado, **só o par**. Nunca volta ao
  transmissor. Quem entra no meio recebe `tx-start` antes dos frames.
- **Feedback ao transmissor:** quando o número de ouvintes **com
  canal de áudio aberto** muda, o servidor manda
  `{ "type": "tx-status", "listeners": N, "listenerNames": [...] }`
  para quem está transmitindo. `listeners: 0` = ninguém ouvindo
  agora (mostre isso na tela; não é erro do cliente).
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
  `durationMs`, `speaker`, `scope`, `peer`, `frames`,
  `relayedFrames`, `framesWithoutListeners`, `bytes`,
  `rejectedFrames`, `droppedFrames`, `listeners` + `listenerNames`,
  `result` (`delivered` | `no-listeners` | `interrupted`),
  `endReason`, `recording`. Sem segredos.
- Mensagens gravadas têm o próprio histórico consultável:
  `GET /messages` (central vê todas; filtros e CSV — ver endpoints).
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
`{ "ok": true, "version": "1.0.0", "protocolVersion": 2,
"communicationMode": "message" }`

### GET /room — sala, quem está online e quem fala (sem token)
`{ "room": {...}, "online": [{ "id", "name", "role", "status" }],
"speaker": null, "communicationMode": "message" }`
`status`: `online`, `speaking` ou `private`.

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
  "pendingMessages": [ "..." ], "cursor": 12,
  "config": { "...snapshot igual ao GET /config..." } }
```
`pendingMessages` = fila do usuário (geral não ouvida + privadas para
ele; vale também para a central), mais antigas primeiro — toque em
sequência, automaticamente. `cursor` = ponto de partida dos eventos.

### POST /leave — sair da sala
### POST /heartbeat — "ainda estou aqui" (a cada ~5s, se não usar SSE)
Inclui `status`, `privateCall` e `communicationMode`.
### GET /presence — online (role/status), quem fala, seu usuário, sua chamada, modo
### GET /ptt — quem transmite (`speaker`/`privateSpeaker`), modo e `liveEnabled`

### GET /events — eventos em tempo real (SSE)
`text/event-stream`, `id: <seq>` por evento. Passe
`?cursor=<cursor do /join>` na primeira conexão; nas reconexões o
`Last-Event-ID` faz o mesmo papel. O evento `connected` traz
`speaker`, `privateCall`, `communicationMode`, `config` (snapshot) e
`pendingMessages` atuais — use para se ressincronizar após queda.

### GET /events/poll?cursor=N&timeout=20 — eventos via long-polling
Espera até 20s por eventos novos. `{ "events": [...], "cursor": 15 }`.
Cada poll conta como heartbeat.

### POST /ptt/start — ligar a transmissão (toque para falar)
Geral livre: `{ "granted": true, "scope": "general", "speaker": "SEU_ID" }`;
ocupado: `granted: false`. Em chamada privada, responde no privado.
**Modo `message`: sempre `granted: false` com
`code: "live_disabled"` e `communicationMode`** — grave uma mensagem.
Só ligue o microfone se `granted` for `true`.

### POST /ptt/stop — desligar a transmissão (geral ou privado)

### POST /calls/private — central inicia chamada privada (somente operador, live/hybrid)
`{ "targetId": "ID_DO_COLABORADOR" }` → `201 { "call": {...} }`.
Erros: `403 operator_only`, `403 live_disabled` (modo message),
`404 peer_offline`, `400 invalid_target`, `409 operator_busy` /
`target_busy`.

### GET /calls/current — sua chamada privada atual (ou `{ "call": null }`)
### POST /calls/{id}/delivered — colaborador confirma que a chamada chegou
### POST /calls/{id}/ptt/start e /ptt/stop — PTT dentro do privado
No modo `message`, `ptt/start` responde `granted: false` +
`code: "live_disabled"` (encerrar/confirmar continuam funcionando).
### POST /calls/{id}/end — encerrar a chamada privada
### GET /calls/history — registro de chamadas (somente operador)

### POST /messages — enviar mensagem de voz gravada
Corpo: **áudio binário puro** (sem multipart), `Content-Type` do
formato. Destino na query (ver "Mensagem de voz gravada — regras"):

- `?scope=general` — geral (qualquer autenticado)
- `?to=<nome>` — privado da central p/ colaborador (ou header
  `X-Recipient-Name`)
- `?to=operator` — privado do colaborador p/ central

Opcional: `&durationSec=12.5` (ou header `X-Duration-Sec`), guardado
com clamp no teto. Resposta `201`:
```json
{ "message": { "id": "...", "scope": "general",
  "sender": { "id": "...", "name": "Eli", "role": "collaborator", "normalized": "eli" },
  "recipient": null, "recipientNormalized": null, "recipientRole": null,
  "durationSec": 12.5, "createdAt": "...", "expiresAt": "...",
  "sizeBytes": 12345, "mime": "audio/webm", "status": "pending",
  "deliveredAt": null, "playedAt": null, "audioAvailable": true,
  "receipts": [], "receiptsSummary": { "delivered": 0, "played": 0 },
  "direction": "sent", "mine": true, "playedByMe": false } }
```
Erros: `400 invalid_recipient` / `invalid_scope` / `empty_audio`,
`403 private_recipient_not_allowed`, `413 message_too_large`,
`415 unsupported_audio`.

### GET /known-names — nomes conhecidos (somente operador)
`{ "names": [{ "name": "Maria Silva", "lastSeen": "...", "online": false }] }`

### GET /messages/pending — sua fila (geral não ouvida + privadas p/ você)
Mais antigas primeiro. É a mesma fila do `pendingMessages` do join.

### GET /messages — recentes / histórico-auditoria
Mais recentes primeiro; `{ "messages": [...], "total": N }`.
- Central sem filtro: **todas** (uso de acompanhamento/auditoria).
- Colaborador, ou central com `?mine=1`: só enviadas + recebidas dele.
- Filtros: `?scope=general|private`, `?status=pending|delivered|played|expired|cancelled`,
  `?direction=sent|received`, `?person=<nome parcial>` (remetente,
  destinatário ou quem ouviu), `?limit=N` (padrão 100, máx. 500).
- `?format=csv` (só central): exporta quem/escopo/pra quem/quando/
  duração/status/entregue para/ouvida por, separador `;` (Excel).

### GET /messages/{id} — status de uma mensagem (quem pode acessar)
Terceiro em privado alheio: `403 not_recipient`.

### GET /messages/{id}/audio — baixar o áudio (replay até expirar)
Bytes com o mime original; aceita `Range: bytes=inicio-fim` (`206`).
Baixar sendo destinatário marca o receipt `delivered` da pessoa.
Expirada: `410 message_expired`; cancelada/sem áudio:
`410 message_unavailable`; sem acesso: `403 not_recipient`.

### POST /messages/{id}/delivered — destinatário confirma entrega/início
### POST /messages/{id}/played — destinatário confirma que ouviu até o fim
Receipt por pessoa; o áudio **continua** no servidor (replay/outros
ouvintes). Remetente e central recebem `voice-message-status`.

### POST /messages/{id}/cancel — cancelar (remetente ou central)
Enquanto ninguém ouviu. Já ouvida: `409 already_played`; já cancelada:
`409 already_cancelled`; expirada: `409 message_expired`; sem
permissão: `403 cancel_not_allowed`. Apaga o áudio e emite
`voice-message-cancelled` para os destinatários online.

### GET /audit — auditoria de transmissões ao vivo (somente operador)
`?from=<ISO>&to=<ISO>&person=<nome parcial ou id>&limit=N&format=json|csv`.
```json
{ "total": 42, "recordingEnabled": false,
  "transmissions": [{ "id": "...", "startedAt": "...", "endedAt": "...",
    "durationMs": 3200, "speaker": { "id": "...", "name": "Central", "role": "operator" },
    "scope": "private", "peer": { "id": "...", "name": "Eli" },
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
| `connected`               | `speaker`, `privateCall`, `communicationMode`, `config`, `pendingMessages` | você, ao abrir SSE |
| `user-joined`             | `user {id,name,role,status}` | todos (menos quem entrou) |
| `user-left`               | `userId`, `reason`        | todos              |
| `user-status`             | `user {id,name,role,status}` | todos           |
| `floor`                   | `speaker` (ou null)       | todos (canal geral)|
| `private-call-incoming`   | `call`                    | só o colaborador   |
| `private-call-started`    | `call`                    | só o operador      |
| `private-call-delivered`  | `call`                    | só o operador      |
| `private-floor`           | `callId`, `speaker`       | só o par           |
| `private-call-ended`      | `call`, `reason`          | só o par           |
| `voice-messages-pending`  | `messages`                | só você, ao entrar |
| `voice-message-pending`   | `message`                 | destinatários online |
| `voice-message-status`    | `message` (com receipts)  | central + remetente |
| `voice-message-cancelled` | `message`                 | destinatários + central + remetente |

No canal de áudio (WebSocket): `ready`, `error`, `tx-start`,
`tx-status` (ouvintes do transmissor), `tx-end` e frames binários.
Todo evento SSE/poll tem `seq` crescente e `ts` ISO.

## Erros

```json
{ "error": { "code": "live_disabled", "message": "...",
             "communicationMode": "message" } }
```
Códigos: `invalid_name` (400), `invalid_role` (400),
`invalid_target` (400), `invalid_format` (400),
`invalid_recipient` (400), `invalid_scope` (400), `empty_audio` (400),
`unauthorized` (401), `invalid_pin` (401),
`invalid_operator_password` (401), `operator_unavailable` (403),
`operator_only` (403), `not_participant` (403), `target_only` (403),
`not_recipient` (403), `private_recipient_not_allowed` (403),
`cancel_not_allowed` (403), `live_disabled` (403),
`peer_offline` (404), `call_not_found` (404), `not_found` (404),
`message_not_found` (404), `audit_not_found` (404),
`recording_unavailable` (404), `operator_busy` (409),
`target_busy` (409), `already_played` (409), `already_cancelled` (409),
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

# fila, baixar, confirmar ouvida, ouvir de novo (replay)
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
```

## Variáveis de ambiente do servidor

| variável | uso |
|----------|-----|
| `PORT` | porta HTTP (padrão 3000) |
| `SENTINELA_MODE` | `message` (padrão) \| `live` \| `hybrid` — modo de comunicação |
| `ROOM_PIN` | PIN de entrada dos colaboradores (opcional, recomendado na internet) |
| `OPERATOR_PASSWORD` | senha da central; **sem ela, papel operator indisponível** |
| `PRIVATE_CALL_TIMEOUT_MS` | inatividade até encerrar o privado (padrão 300000 = 5 min) |
| `VOICE_MESSAGE_MAX_BYTES` | tamanho máximo da mensagem (padrão 2097152 = 2 MB) |
| `VOICE_MESSAGE_TTL_MS` | validade p/ ouvir/replay antes de expirar (padrão 86400000 = 24 h) |
| `VOICE_MESSAGE_RETENTION_MS` | retenção dos metadados/histórico (padrão 7 dias; manter ≥ TTL) |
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
  Se o aparelho estava offline, a fila chega no próximo join — nada
  se perde dentro da validade.
- **Modos live/hybrid:** WebSocket em `GET /api/v1/audio`, auth na
  primeira mensagem, PCM 16 kHz mono só com floor concedido, jitter
  buffer ~60–100 ms, bipe + áudio automático em
  `private-call-incoming`. Mostre `tx-status` (ouvintes) para o
  transmissor saber se alguém está ouvindo.
- Sem HTTPS, o Android bloqueia HTTP comum por padrão: libere
  cleartext só para o endereço do servidor, ou use HTTPS para uso
  real/venda. No navegador, microfone/autoplay exigem `localhost`
  ou **HTTPS** e um primeiro gesto do usuário (o clique em "Entrar").
