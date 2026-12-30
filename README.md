# Sentinela XP 📻 — v1.12.0

Backend novo do rádio PTT para equipes de segurança, já no desenho final:
**o servidor manda, o cliente obedece**. Nasceu da evolução do Sentinela
PTT (v1.10.0) como projeto limpo e independente — o repositório e o
serviço antigos não foram alterados.

## Novidade v1.12.0 — Seletor individual pelo grupo selecionado

Ao escolher a pessoa para mensagem individual, o seletor mostra
**somente quem é do grupo selecionado**: Portaria selecionada só
lista quem é da Portaria, Técnica idem, e a central em **Ambos**
vê todos, sem duplicar quem está nos dois. Trocar de grupo
atualiza o seletor na hora; se a pessoa escolhida não é do novo
grupo, a seleção é limpa com aviso discreto. O servidor garante o
isolamento: envio individual declarando grupo fora do qual a
pessoa está é recusado (`recipient_not_in_selected_group`).

## Novidade v1.10.0 — Portaria e Técnica + mensagem individual

- **Dois grupos de canal definidos pelo servidor** no `/config`
  (`groups`/`channelGroups`, padrão **Portaria** e **Técnica**;
  trocar com `SENTINELA_GROUPS="id:Rótulo,id2:Rótulo2"`). Sem conta
  duplicada: na entrada o colaborador escolhe um grupo ou os dois,
  e a central pode ajustar a participação de qualquer colaborador
  (online ou conhecido offline) em **Chamadas → Grupos**.
- **Isolamento total:** mensagem geral, quase-ao-vivo, PTT ao vivo
  e chamada de canal da Portaria só chegam a quem é da Portaria;
  idem Técnica. Quem está nos dois ouve os dois, com indicação do
  grupo e **bipe diferente por grupo** (Portaria 880 Hz ×1;
  Técnica 1320 Hz ×2, anunciados no `/config`).
- Seletor discreto sob o **FALAR GERAL**: colaborador dos dois
  grupos fala para um por vez; central escolhe Portaria, Técnica
  ou **Ambos** (aviso geral), além de privado e mensagem
  individual com qualquer um. Central enxerga todos.
- **Chamada em grupo respeita o grupo** (**Chamar Portaria/
  Técnica**); chamada mista continua possível marcando pessoas dos
  dois lados. Áudio perdido continua sem tocar automático e o
  recado da central está preservado.
- Junto vai a **mensagem individual** da v1.9.0 (abaixo): central
  envia só para um colaborador e só liga se necessário; o
  colaborador responde para a central pelo mesmo caminho.
- Web e Android com o mesmo comportamento e tela principal simples
  (**FALAR GERAL + CHAMADAS**). Contrato em `docs/API.md`
  ("Grupos Portaria/Técnica").

## Novidade v1.8.0 — Áudio perdido não toca sozinho

- Mensagem normal que chegou com a pessoa **offline, fora da sala ou
  ocupada em chamada** nunca toca automática ao entrar/voltar, mesmo
  recente. Fica na lista para ouvir manualmente, com resumo discreto
  de não ouvidas (`unreadSummary`).
- Quem já está **online e livre** continua ouvindo a mensagem nova
  na hora (entrega `delivery:"live"`, janela curta `autoplayUntil`).
- **Exceção intencional:** recado da central para quando entrar (e
  recado ao ocupado) continua tocando automático ao entrar/sair da
  chamada, porque foi deixado de propósito para isso.
- O servidor manda a regra no `/config`
  (`features.missedMessageAutoplay:false`,
  `clientGuidance.messages.missedMessageAutoplay:false`,
  `messageAutoplay`); web e Android obedecem e têm defesa própria.
  `SENTINELA_MISSED_MESSAGE_AUTOPLAY=1` restaura a fila antiga.

## Novidade v1.7.0 — Chamadas exclusiva, ligação full-duplex e aviso

- **Web:** **CHAMADAS** abre uma tela exclusiva (← Voltar, chamar
  grupo e cards pequenos). Cada card tem só **Ligar** e uma
  caixinha discreta para selecionar para grupo; sem Mensagem/
  Recado no card e sem mensagens/outros blocos nessa tela.
- **Individual como telefonema:** toca com Aceitar/Recusar; depois
  de aceitar, o microfone fica aberto dos dois lados
  (**full-duplex**, sem apertar botão), com cancelamento de eco do
  navegador/Android. **Grupo mantém um falante por vez** (PTT/VOX).
  Se a central entrar numa individual e virar 3 pessoas, volta a
  um por vez. Central continua podendo interromper.
- **Não atendeu:** recusar ou deixar tocar até o timeout gera
  automaticamente uma mensagem de texto persistente
  (`kind:"missed-call"`, sem áudio/autoplay) para quem chamou e,
  se quem chamou é colaborador, cópia para a central. A opção de
  deixar recado de voz continua.
- Contrato aditivo no `protocolVersion: 2`:
  `features.privateCallFullDuplex`, `features.missedCallNotice`,
  resumo da chamada com `audioMode/fullDuplex/requiresPtt` e
  evento `missed-call-notice`. Desligável com
  `SENTINELA_PRIVATE_CALL_FULL_DUPLEX=0` /
  `SENTINELA_MISSED_CALL_NOTICE=0`.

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

> **v1.5.0 (quase ao vivo) e v1.6.0 (chamada privada com toque +
> web simples) — preparados localmente, NÃO publicados:** ver as
> seções próprias abaixo. Nada disto está no ar ainda; o serviço em
> produção continua na versão anterior (v1.4.0) até o Adriano
> mandar publicar. Nenhum push/deploy foi feito nesta preparação.
>
> **Web v1.6.0 — uma tela só, óbvia:** estado em palavra simples
> (Livre/Gravando/Chamando/Ocupado), botão **FALAR retangular grande
> no topo**, no máximo **3 ações secundárias** (Chamar grupo,
> Participantes, Recado p/ central), mensagens sempre visíveis e
> participantes na mesma tela — listas com 3 itens e rolagem
> interna. Sem abas, selos, duplicados ou texto técnico. Pensado
> p/ o painel estreito do Conecta Hub.


## Quase ao vivo (v1.5.0) — preparado localmente, não publicado

Transmissão **quase ao vivo** da mensagem de voz no modo `message`:
o botão falar captura PCM (mesmo worklet da chamada) e envia
**pedaços numerados** pelo WebSocket `/api/v1/audio` enquanto a
pessoa ainda fala; quem está online e declarou
`capabilities.nearLive` no auth ouve com ~1,5 s de atraso
(`bufferMs`), pede os pedaços que faltarem e confirma `played` ao
terminar, sem tocar a mensagem final de novo. Ao encerrar, o
servidor monta o WAV e cria a **mensagem normal no histórico**
(validade de autoplay de 2 h, receipts, fila offline, replay) —
quem não declarou a capacidade (app antigo), estava offline ou
ocupado recebe só a mensagem final, como sempre. **Recado não usa
quase ao vivo** (continua gravado); desligado/sem WS, o fallback é
o caminho gravado (MediaRecorder). Destinos: **geral**, **privado
central↔colaborador** e **grupo de selecionados online**
(`scope: "group"` + `recipientKeys`, isolamento total — só os
selecionados veem a mensagem). O servidor manda `enabled`/
`chunkMs`/`bufferMs` no `/config` (`features.nearLive` e
`capabilities`/`clientGuidance`/`audio.nearLive`); o cliente
obedece. Desligável com `SENTINELA_NEAR_LIVE=0`
(`SENTINELA_NEAR_LIVE_CHUNK_MS` padrão 500,
`SENTINELA_NEAR_LIVE_BUFFER_MS` padrão 1500). Formato PCM (o que já
existe e é confiável); Opus fica p/ depois por compatibilidade —
motivo e protocolo completo em [`docs/API.md`](docs/API.md)
("Quase ao vivo"). Implementação: `src/near-live.js` (protocolo/
sessão), relay só transporta, servidor resolve destino/isolamento
e cria a mensagem; web em `public/app.js` sem mudar o layout
(botão retangular no topo continua). Testes em
`tests/quase-ao-vivo.test.js`.

**O que falta p/ publicar (nada foi feito ainda):**

1. Adriano aprovar publicar a v1.5.0 (push/deploy são dele ou com
   ordem explícita dele — esta preparação foi só local).
2. Conferir as variáveis no serviço (opcionais; os padrões já
   ligam o quase ao vivo): `SENTINELA_NEAR_LIVE`,
   `SENTINELA_NEAR_LIVE_CHUNK_MS`, `SENTINELA_NEAR_LIVE_BUFFER_MS`.
   P/ publicar **sem** ligar de cara, definir
   `SENTINELA_NEAR_LIVE=0` antes do deploy e ligar depois.
3. Android com o mesmo contrato (capacidade no auth, pedaços,
   buffer, supressão do autoplay duplicado) — em andamento em
   paralelo; app antigo continua funcionando sem os pedaços.
4. Teste em aparelho real (web + Android) com a equipe antes de
   considerar o recurso entregue: atraso percebido, rede móvel,
   ocupado em chamada, offline recebendo a mensagem final.
5. Depois do deploy, confirmar `/api/v1/health` na v1.5.0 e
   `features.nearLive` no `/config` do serviço no ar.

## Chamada privada com toque + web simples (v1.6.0) — preparado localmente, não publicado

**Chamada privada como telefonema:** quem declara a capacidade
`privateCallRing` (no `/join`, no heartbeat ou no auth do WebSocket)
não entra mais direto na chamada individual/privada — o telefone
**toca** (`state:"ringing"`, evento `call-ringing` com quem chama,
papel, prioridade da central, `sessionId` e timeout) e o áudio/floor
só libera depois do **aceite** (`POST /calls/{id}/accept`; recusar
`/reject`, cancelar enquanto toca `/cancel`). Quem chamou vê
"Chamando... aguardando aceitar" (`call-ringing-state`); recusada
ou sem resposta (`call-rejected`/`call-timeout`, padrão 30 s —
`PRIVATE_CALL_RING_TIMEOUT_MS`), recebe a oferta de **recado** pelo
caminho que já existia, com janela de 10 minutos só p/ aquela
pessoa. **Cliente antigo sem a capacidade entra direto**, como
antes — nada quebra. Grupo continua entrando direto ouvindo (não
toca), ocupado continua ocupado enquanto toca (terceiro não recebe
toque nem áudio), a **central chamando pessoa livre toca com
prioridade** (não entra muda) e a interrupção explícita dela
(urgente/puxar/entrar em chamada existente) continua direta.
Auditoria registra ringing/accepted/rejected/timeout/cancelled.
`/config` segue `protocolVersion: 2`, aditivo, com
`privateCallRing {enabled, timeoutMs}` e features. Desligável com
`SENTINELA_PRIVATE_CALL_RING=0`. Contrato completo em
[`docs/API.md`](docs/API.md) ("Chamada privada com toque").

**Web de uma tela só, óbvia p/ operador leigo** (painel estreito do
Conecta Hub): estado em palavra simples no topo (**Livre /
Gravando / Chamando / Ocupado**), botão **FALAR retangular grande**
logo abaixo, no máximo **3 ações secundárias** com nomes claros
(**Chamar grupo**, **Participantes**, **Recado** — recado só p/
central; colaborador vê 2) e **Mensagens** sempre visíveis com o
destino em palavras (Todos / Central ou Uma pessoa). Participantes
abre embaixo, na mesma tela: lista simples (3 visíveis, rolagem
interna, igual às mensagens), **Ligar** por pessoa, mensagem/recado
por pessoa, mãos livres e, p/ central, recado p/ quem está fora +
histórico recolhidos. Sem abas, sem selos, sem controles duplicados
e sem texto técnico: um botão só fala na chamada, grava a mensagem
ou fala ao vivo conforme o contexto. Ao chamar privado mostra
"Chamando... aguardando aceitar" com **Cancelar chamada**; ao
receber, alerta sonoro (WebAudio) + tela **Aceitar/Recusar**;
recusada/sem resposta oferece **Deixar recado**.

**Limitações honestas:** o toque vive em memória (restart do
servidor perde chamada tocando); o alerta da web pode não soar sem
um gesto prévio no navegador (política de autoplay), mas a tela
Aceitar/Recusar aparece mesmo assim; quem não declara a capacidade
continua entrando direto; aceite pelo botão do headset depende do
cliente Android chamar `/accept` (o Android não foi alterado nesta
etapa). **Nada foi publicado** — sem push, sem deploy; produção
continua na versão anterior até o Adriano mandar subir e validar
em aparelho real. Testes: `tests/chamada-privada-toque.test.js` e
`tests/layout-web.test.js`; prévia do painel estreito em
`preview-web-painel-estreito-v1.6.0.png`.

## Modos de comunicação (`SENTINELA_MODE`)

| modo | comportamento |
|------|---------------|
| `message` (**padrão**) | Mensagens de voz gravadas tipo WhatsApp: canal geral e privado central↔colaborador com isolamento no servidor, fila offline (quem entra recebe e ouve em sequência), status entregue/ouvida por destinatário, replay, histórico/auditoria e retenção configurável. Voz geral ao vivo desativada por configuração — mas as **chamadas em grupo/individual funcionam** (ver abaixo). |
| `live` | Voz ao vivo pelo servidor via WebSocket, PCM 16 kHz mono, frames de 20 ms — sem WebRTC, sem STUN/TURN, funciona em qualquer rede. Logs de diagnóstico por transmissão. |
| `hybrid` | Os dois ao mesmo tempo. |

Trocar o modo é só mudar a variável de ambiente e reiniciar/redeployar.

## Chamadas: grupo selecionável, ocupado e interrupção da central (v1.3.0)

Capacidade **aditiva sobre qualquer modo** — inclusive `message` sem
central/PIN: qualquer pessoa autenticada inicia **chamada em grupo
com participantes selecionados** (só escolhidos entram ouvindo;
vários grupos simultâneos; quem entra na sala não entra em grupo
existente; sem lista, compatibilidade = todos os presentes livres)
ou **chamada individual** com outra pessoa da sala (só o par recebe
eventos e áudio; terceiro só vê `busy`/Ocupado, sem participantes
alheios). Starter/central gerencia participantes durante o grupo
(adicionar/remover).

**Ocupado:** colaborador chamando ocupado recebe `409 target_busy`,
o ocupado recebe `call-waiting` discreto (sem interromper o áudio) e
pode receber **recado ao ocupado**, represado até sair da chamada.
Colaborador nunca interrompe. **A central pode interromper qualquer
chamada:** entra na chamada do alvo (`join`), puxa o alvo urgente
p/ individual (`pull`), puxa ocupados selecionados p/ grupo e a
privada legada também puxa — sempre com `call-interrupted` aos
envolvidos e auditoria (`selectedParticipantIds`,
`participantChanges`, `interruptions` no `callLog`, só operador).

Dentro da chamada, falar é por toque alternado (Falar/Parar), um por
vez, com prioridade da central. O resumo mostra quem está nela, quem
fala e quem está **sem áudio pronto** (`audioReady`). Encerrar/sair
volta ao modo mensagem e toca recados represados. Desligável com
`SENTINELA_CALLS=0` (features v1.3.0 acompanham). Contrato completo
em `docs/API.md`.

Mãos livres/VOX é foco do Android; no web há toggle simples dentro
de chamada/ao vivo (monitora o nível e fala/para sozinho) e, fora
disso, o falar é por toque (microfone só captura transmitindo).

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
- **Mensagem atrasada x recado**: normal não ouvida só toca sozinha
  dentro da validade de autoplay (`VOICE_MESSAGE_AUTOPLAY_TTL_MS`,
  padrão 2 h); depois sai da fila daquele destinatário, aparece no
  resumo de expiradas ao entrar e continua ouvível manualmente no
  histórico enquanto o áudio existir. **Recado**
  (`?to=<nome>&recado=1`, botão "Recado" por pessoa no web): central
  p/ colaborador toca ao entrar mesmo dias depois; qualquer um p/
  pessoa **ocupada** fica represado e toca ao sair da chamada — até
  ser ouvido, sem expirar p/ autoplay.
- **Auditoria**: cada mensagem e cada transmissão ao vivo geram registro
  consultável pela central (quem, para quem, quando, duração, resultado),
  com exportação CSV. **Gravação do áudio desligada por padrão**
  (`RECORD_AUDIO=1` liga, com retenção configurável) — antes de ligar em
  produção, avalie consentimento e legislação trabalhista/LGPD.
- **Logs sem segredos**: PIN, senha da central e token de sessão nunca
  aparecem em log.
- **Cliente web incluído** em `public/`, **uma tela só**: login
  simples (Colaborador/Central, nome, ENTRAR), estado em palavra
  simples, **FALAR retangular grande no topo**, até 3 ações
  secundárias (Chamar grupo, Participantes, Recado p/ central),
  mensagens sempre visíveis (3 + rolagem interna) com destino em
  palavras, participantes na mesma tela com Ligar por pessoa,
  chamada privada com toque (Aceitar/Recusar + alerta), grupo
  selecionável, ocupado/recado, central interrompendo e quase ao
  vivo — sem abas, selos ou controles duplicados. Versão visível
  vinda do servidor.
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

## Web dentro do Conecta Hub (WebView2/C#): liberar o microfone

A página **não pede microfone no login**: entrar e ouvir mensagens/
chamadas funciona sem ele. O microfone só é capturado ao tocar para
falar/gravar ou ligar mãos livres. Se o programa hospedeiro negar,
a página mostra um aviso não bloqueante e a pessoa continua ouvindo.

Para a central conseguir **falar** dentro do WebView2, o Conecta Hub
precisa conceder a permissão de microfone para a origem do Sentinela.
Cole no C# logo após `EnsureCoreWebView2Async` (ajuste o nome do
controle `webView` e, se quiser, restrinja à sua origem):

```csharp
// Sentinela XP no WebView2: libera microfone (e câmera, se um dia
// precisar) só para a origem do rádio. Sem isto, getUserMedia é
// negado pelo hospedeiro mesmo com HTTPS.
webView.CoreWebView2.PermissionRequested += (sender, e) =>
{
    var uri = new Uri(e.Uri);
    bool origemSentinela =
        uri.Host.Equals("sentinela-xp.onrender.com",
            StringComparison.OrdinalIgnoreCase);

    if (origemSentinela &&
        (e.PermissionKind == CoreWebView2PermissionKind.Microphone ||
         e.PermissionKind == CoreWebView2PermissionKind.Camera))
    {
        e.State = CoreWebView2PermissionState.Allow;
        e.Handled = true; // não mostra prompt do WebView2
    }
};

// Recomendado p/ rádio: não suspender a página em segundo plano e
// permitir autoplay do áudio recebido (mensagens/chamadas tocam
// sozinhas). Requer Microsoft.Web.WebView2 recente.
webView.CoreWebView2.Settings.IsGeneralAutofillEnabled = false;
```

Observações:

- Também é preciso o Windows permitir o microfone para aplicativos
  da área de trabalho (Configurações → Privacidade → Microfone) e
  haver um microfone/headset conectado.
- Se mesmo assim negar, confira nos Logs da página (botão 📋) a
  linha `getUserMedia falhou` — ela diz se foi ambiente embutido,
  falta de HTTPS ou nenhum dispositivo.
- Não use `--use-fake-ui-for-media-stream` em produção: ele aprova
  tudo para qualquer site aberto no mesmo WebView2.

> **Nota de regressão (v1.3.1/v1.3.2):** o fluxo de microfone da web
> nova era idêntico ao da antiga (sondagem de permissão na entrada,
> mesmas constraints `echoCancellation/noiseSuppression/autoGainControl`,
> mesmo AudioWorklet). O que mudou foi a **origem**: a permissão estava
> concedida no WebView2 para `sentinella-gazi.onrender.com`; o XP roda
> em `sentinela-xp.onrender.com`, origem nova que o hospedeiro ainda
> não liberou — por isso o erro só apareceu no XP. Correção: a
> sondagem continua (para disparar o `PermissionRequested`), mas
> negar não bloqueia mais a entrada; e o trecho C# acima deve liberar
> a nova origem.
## Novidade v1.9.0 — Mensagem individual sem ligar

Na tela **Chamadas**, cada contato central↔colaborador tem **Mensagem** discreta ao lado de **Ligar**: a central grava/envia só para aquela pessoa (quase-ao-vivo se online e livre; offline/ocupada não toca automático e fica na lista), e o colaborador responde para a central pelo mesmo caminho. **Recado** continua discreto para a central, sem lista duplicada. A tela principal segue **FALAR GERAL + CHAMADAS**.
