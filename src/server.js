// Servidor Sentinela PTT — API-first, só Node puro, sem dependências.
// Qualquer plataforma (web, Android, iOS, desktop) cria seu cliente
// usando apenas estas APIs. Ver docs/API.md.
//
// - Uma sala fixa ("Sala Geral"), guardada em data/state.json
// - Colaborador entra só com o nome (+ PIN se ROOM_PIN) via POST /api/v1/join
// - Operador da central entra com role:"operator" + senha própria
//   (OPERATOR_PASSWORD). Sem essa variável, o papel operator fica
//   indisponível — nunca existe senha padrão.
// - Presença e controle de quem fala (floor) em memória
// - Chamadas (v1.1.0, capacidade ADITIVA sobre qualquer modo,
//   inclusive "message"): sessão em GRUPO e INDIVIDUAL (só o par).
//   Quem recebe ouve automaticamente (cliente abre o canal de áudio
//   e confirma prontidão), microfone mudo, botão de falar por toque
//   alternado só dentro da chamada. Desligável com SENTINELA_CALLS=0.
//   A chamada privada antiga central->colaborador continua como alias
//   interno (sessão individual legada, eventos private-* mantidos).
// - Grupo selecionável + ocupado + interrupção (v1.3.0): grupo aceita
//   participantIds (só escolhidos entram; vários grupos simultâneos;
//   quem entra na sala NÃO entra em grupo existente). Presença traz
//   busy sem revelar participantes alheios. Colaborador chamando
//   ocupado recebe 409 target_busy, o ocupado recebe call-waiting
//   discreto e pode receber recado represado. A CENTRAL PODE
//   INTERROMPER QUALQUER CHAMADA: entra na chamada do alvo (join),
//   puxa o alvo p/ individual urgente (pull), puxa ocupados
//   selecionados p/ grupo e gerencia participantes de qualquer grupo.
// - MODO DE COMUNICAÇÃO dirigido pelo servidor (v1.0.0, SENTINELA_MODE):
//   "message" (padrão) = mensagens de voz gravadas como modo principal
//   e voz ao vivo GERAL desativada por configuração (chamadas em
//   grupo/individual continuam disponíveis, ver acima); "live" = só ao vivo;
//   "hybrid" = os dois. O cliente lê o modo/features em GET /config
//   (e no snapshot que o /join devolve) e se adapta sem novo APK:
//   reativar o ao vivo é trocar a variável no servidor, sem deploy de
//   cliente. O código ao vivo v1.6/v1.7 continua aqui, só desligado.
// - Mensagem de voz gravada (tipo WhatsApp), online ou offline:
//   escopo GERAL (qualquer autenticado envia, todos os outros ouvem,
//   inclusive quem entrar depois dentro da validade) e PRIVADO
//   central<->colaborador (operador->colaborador pelo nome, como
//   antes; colaborador->central com ?to=operator). Áudio em
//   data/messages/, metadados em JSON, entrega automática ao
//   entrar/reconectar (ouve sem interagir), receipts de
//   entregue/ouvida POR DESTINATÁRIO, replay até expirar (o áudio
//   NÃO é apagado quando o primeiro ouve), cancelável pelo remetente
//   ou pela central enquanto ninguém ouviu. Isolamento no servidor:
//   terceiro não lista/baixa/confirma privado alheio.
// - Áudio perdido x recado (v1.8.0): mensagem NORMAL que chegou
//   enquanto a pessoa estava offline/fora da sala (ou ocupada em
//   chamada) NUNCA toca automática ao entrar/voltar, mesmo recente.
//   Fica na lista p/ ouvir manualmente, com unreadSummary discreto;
//   expiredSummary continua marcando as antigas sem ouvir. Quem já
//   está online e livre ouve a mensagem nova na hora (evento ao vivo
//   com autoplayEligible=true só nesse contexto). O servidor manda
//   a regra no /config (missedMessageAutoplay=false por padrão;
//   SENTINELA_MISSED_MESSAGE_AUTOPLAY=1 restaura a fila antiga).
//   RECADO AO ENTRAR (?to=<nome>&recado=1, central -> colaborador
//   nomeado) não expira p/ autoplay: fica na fila até ser ouvido,
//   mesmo dias depois (áudio retido até VOICE_MESSAGE_RETENTION_MS).
//   Recado ao OCUPADO (v1.3.0): qualquer autenticado deixa recado p/
//   pessoa online ocupada nomeada (colaborador ou central); fica
//   represado durante a chamada e toca ao sair dela ou ao entrar.
// - Eventos em tempo real: SSE (/api/v1/events) ou long-polling
//   (/api/v1/events/poll) para plataformas sem suporte a SSE
// - Voz ao vivo PELO SERVIDOR (v1.6.0, sem WebRTC/TURN): WebSocket em
//   GET /api/v1/audio com PCM 16 kHz; o servidor valida o floor e
//   repassa só para quem deve ouvir (geral ou par do privado).
//   Cada transmissão gera registro de auditoria (data/audit.jsonl) e
//   log de diagnóstico; gravação de áudio só com RECORD_AUDIO=1
//   (desligada por padrão).
// - Quase ao vivo (v1.5.0, PREPARADO LOCALMENTE, não publicado): no
//   modo message, a mensagem é enviada em pedaços numerados de PCM
//   pelo mesmo WS enquanto a pessoa fala; quem declarou
//   capabilities.nearLive no auth ouve com ~bufferMs de atraso e,
//   ao encerrar, o servidor monta o WAV e cria a mensagem normal no
//   histórico (receipts e lista manual; perdido não toca sozinho).
//   App antigo não recebe pedaço — só a mensagem final. Recado NÃO
//   usa quase ao vivo. Escopos: geral, privado central<->colaborador
//   e grupo de selecionados online (scope "group" + recipientKeys,
//   isolamento total). Desligável com SENTINELA_NEAR_LIVE=0; o
//   servidor manda chunkMs/bufferMs no /config e o cliente obedece.
//   Protocolo completo em docs/API.md ("Quase ao vivo").
// - Chamada privada como telefonema (v1.6.0, PREPARADO LOCALMENTE,
//   não publicado): individual/privada nova p/ destinatário que
//   declarou capabilities.privateCallRing (no /join, no heartbeat
//   ou no auth do WS de áudio) nasce em estado "ringing": toca p/
//   ele (call-ringing), quem chamou vê "chamando"
//   (call-ringing-state) e áudio/floor só liberam no aceite
//   (call-accepted + call-started). Recusa/timeout/cancelamento
//   têm eventos próprios e oferecem recado a quem chamou.
//   Destinatário antigo, sem a capacidade, entra direto como antes
//   (compatibilidade). Grupo continua entrando direto ouvindo;
//   interrupção explícita da central (join/pull/urgente/privada
//   puxando ocupado) continua direta; chamada normal da central
//   p/ pessoa livre toca com prioridade indicada, sem entrar muda.
//   Timeout PRIVATE_CALL_RING_TIMEOUT_MS (padrão 30000);
//   SENTINELA_PRIVATE_CALL_RING=0 desliga (volta ao direto).
//   Web v1.6.0: tela única simples p/ painel estreito (FALAR
//   retangular no topo, no máximo 3 ações secundárias visíveis,
//   estados Livre/Gravando/Chamando/Ocupado, listas de 3 com
//   rolagem interna; o resto mora em Participantes/contextual).
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const store = require("./store");
const { handleUpgrade } = require("./ws");
const { AudioRelay } = require("./audio-relay");
const { NearLiveManager } = require("./near-live");
const audit = require("./audit");

// Fonte única da versão: package.json. Toda mudança entregue sobe a
// versão lá (ver "Versionamento" no README) e o layout mostra a atual.
const VERSION = require("../package.json").version;
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "..", "public");
const STALE_MS = 12000; // sem heartbeat/eventos por 12s = saiu da sala

const sessions = new Map(); // token -> userId
const pinAttempts = new Map(); // ip -> { count, until } (anti força-bruta)

function secretOk(given, expected) {
  if (!expected) return false;
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function pinOk(pin) {
  const expected = process.env.ROOM_PIN || "";
  if (!expected) return true; // sem PIN configurado, entrada livre
  return secretOk(pin, expected);
}
function privateTimeoutMs() {
  const n = Number(process.env.PRIVATE_CALL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5 * 60 * 1000; // 5 min sem atividade
}

// ----- modo de comunicação + contrato dirigido pelo servidor -----
// Protocolo 1 = clientes até a v1.7.x (mensagem só central->colaborador
// + voz ao vivo). Protocolo 2 = v1.0.0 (modo mensagem geral/privado,
// receipts, config com features). A evolução é ADITIVA: campos novos
// entram sem remover/renomear os antigos, e cliente antigo que não
// manda versão nenhuma continua funcionando (ver docs/API.md,
// "Compatibilidade aditiva"). É isso que permite mudar o backend sem
// refazer o APK: o cliente lê communicationMode/features do /config
// (ou do snapshot do /join) e liga/desliga o que o servidor mandar.
const PROTOCOL_VERSION = 2;
const MIN_SUPPORTED_PROTOCOL_VERSION = 1;

function communicationMode() {
  const mode = String(process.env.SENTINELA_MODE || "message").trim().toLowerCase();
  // Valor inválido cai no padrão seguro (message): nunca liga o ao
  // vivo por acidente de digitação.
  return ["message", "live", "hybrid"].includes(mode) ? mode : "message";
}
function liveEnabled() {
  return communicationMode() !== "message";
}
// Chamadas em grupo/individual: ligadas por padrão em qualquer modo
// (inclusive message, onde são a única voz ao vivo); só
// SENTINELA_CALLS=0 (ou false/off/no) desliga.
function callsEnabled() {
  const raw = String(process.env.SENTINELA_CALLS ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}
// Chamada privada com toque (v1.6.0): ligada por padrão junto com
// as chamadas; SENTINELA_PRIVATE_CALL_RING=0 (ou false/off/no)
// desliga e toda individual volta a entrar direto, como antes.
function privateCallRingEnabled() {
  if (!callsEnabled()) return false;
  const raw = String(process.env.SENTINELA_PRIVATE_CALL_RING ?? "")
    .trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}
// Tempo tocando antes de virar "sem resposta" (call-timeout).
// Padrão 30 s; teto de 10 min só p/ não estourar o timer.
function privateCallRingTimeoutMs() {
  const n = Number(process.env.PRIVATE_CALL_RING_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 10 * 60 * 1000) : 30000;
}
function privateCallRingConfig() {
  return { enabled: privateCallRingEnabled(),
    timeoutMs: privateCallRingTimeoutMs() };
}
// Ligação privada full-duplex (v1.7.0): individual ativa com
// exatamente duas pessoas tem microfone aberto dos dois lados, como
// telefonema — sem PTT/floor exclusivo. Grupo (e individual em que
// a central entrou, virando 3 pessoas) mantém um falante por vez.
function privateCallFullDuplexEnabled() {
  if (!callsEnabled()) return false;
  const raw = String(process.env.SENTINELA_PRIVATE_CALL_FULL_DUPLEX ?? "")
    .trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}
function missedCallNoticeEnabled() {
  if (!privateCallRingEnabled()) return false;
  const raw = String(process.env.SENTINELA_MISSED_CALL_NOTICE ?? "")
    .trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}
// Áudios perdidos (v1.8.0): por padrão, mensagem normal perdida
// (offline/fora da sala/ocupado) NÃO toca ao voltar. Só o recado
// intencional toca ao entrar/sair da chamada. A variável existe
// para o servidor mandar na regra sem novo cliente; =1 restaura o
// comportamento antigo de fila pending dentro da validade.
function missedMessageAutoplayEnabled() {
  const raw = String(process.env.SENTINELA_MISSED_MESSAGE_AUTOPLAY ?? "")
    .trim().toLowerCase();
  return ["1", "true", "on", "yes", "sim"].includes(raw);
}
function messageAutoplayConfig() {
  const missed = missedMessageAutoplayEnabled();
  return {
    liveMessageAutoplay: true,
    missedMessageAutoplay: missed,
    autoplayMissedMessages: missed,
    recadoAutoplay: true,
    unreadSummary: true,
    expiredSummary: true,
  };
}
// Grupos/canais (v1.10.0): definidos pelo SERVIDOR (SENTINELA_GROUPS
// opcional "id:Rótulo,id2:Rótulo2"; padrão Portaria e Técnica).
// Colaborador pertence a um ou aos dois (escolhe na entrada; a
// central pode ajustar). Central enxerga/ouve todos. Mensagem geral
// e chamada de grupo de um canal só chegam a quem é dele; quem está
// nos dois ouve os dois, com rótulo e bipe diferentes por grupo.
function channelGroupsConfig() {
  const raw = String(process.env.SENTINELA_GROUPS || "").trim();
  const parsed = raw ? raw.split(",").map((part) => {
    const [idRaw, ...labelParts] = part.split(":");
    const id = String(idRaw || "").trim().toLowerCase()
      .replace(/[^a-z0-9_-]/g, "");
    const label = labelParts.join(":").trim() || id;
    return id ? { id, label } : null;
  }).filter(Boolean) : [];
  const groups = parsed.length ? parsed.slice(0, 8) : [
    { id: "portaria", label: "Portaria" },
    { id: "tecnica", label: "Técnica" },
  ];
  const seen = new Set();
  return groups.filter((g) => !seen.has(g.id) && seen.add(g.id))
    .map((g, i) => ({ ...g,
      // Bipe diferente por grupo: Portaria grave 1x, Técnica agudo 2x
      // (o cliente pode usar hz e/ou repetições).
      beep: { hz: i === 0 ? 880 : 1320 + (i - 1) * 220,
        repeats: i === 0 ? 1 : 2, durationMs: 140 } }));
}
function allGroupIds() { return channelGroupsConfig().map((g) => g.id); }
function sanitizeGroups(raw) {
  const all = allGroupIds();
  const list = Array.isArray(raw) ? raw
    : typeof raw === "string" ? raw.split(",") : [];
  const out = [];
  for (const item of list) {
    const id = String(item || "").trim().toLowerCase();
    if (all.includes(id) && !out.includes(id)) out.push(id);
  }
  return out;
}
function groupLabels(ids) {
  const byId = new Map(channelGroupsConfig().map((g) => [g.id, g.label]));
  return (ids || []).map((id) => byId.get(id) || id);
}
function beepForGroups(ids) {
  const groups = channelGroupsConfig();
  const first = groups.find((g) => (ids || []).includes(g.id));
  return first ? { group: first.id, label: first.label, ...first.beep }
    : { group: null, label: null, hz: 880, repeats: 1, durationMs: 140 };
}
function identityGroups(identity) {
  if (!identity) return [];
  if (identity.role === "operator") return allGroupIds();
  const groups = sanitizeGroups(identity.groups);
  // Legado sem grupos declarados: ouve todos (compatibilidade).
  return groups.length ? groups : allGroupIds();
}
// Resolve para qual(is) grupo(s) uma mensagem/chamada geral vai.
// Central: um ou ambos. Colaborador: exatamente um dos seus (quem
// está nos dois escolhe; sem escolha, o primeiro dos seus — cliente
// novo sempre manda a escolha do seletor).
function resolveChannelGroups(identity, requested) {
  const err = (code, message) => ({ error: { code, message } });
  const mine = identityGroups(identity);
  const hasRequest = requested !== undefined && requested !== null &&
    !(typeof requested === "string" && !requested.trim()) &&
    !(Array.isArray(requested) && !requested.length);
  if (!hasRequest)
    return { groups: identity.role === "operator" ? allGroupIds() : [mine[0]] };
  const wanted = sanitizeGroups(requested);
  const rawList = Array.isArray(requested) ? requested
    : String(requested).split(",");
  if (!wanted.length || wanted.length !==
      new Set(rawList.map((x) => String(x).trim().toLowerCase())
        .filter(Boolean)).size)
    return err("invalid_groups",
      `groups deve conter só grupos do servidor: ${allGroupIds().join(", ")}`);
  if (identity.role !== "operator") {
    if (wanted.length !== 1)
      return err("invalid_groups",
        "colaborador fala para um grupo por vez; escolha Portaria ou Técnica");
    if (!mine.includes(wanted[0]))
      return err("group_not_allowed",
        `você não faz parte do grupo ${groupLabels(wanted)[0]}`);
  }
  return { groups: wanted };
}
function groupsIntersect(a, b) {
  return (a || []).some((id) => (b || []).includes(id));
}
// Grupos de um colaborador pelo nome normalizado: presença online
// manda; offline conhecido usa o cadastro; desconhecido/legado sem
// grupos = todos (compatibilidade, como identityGroups).
function collaboratorGroupsByNormalized(normalized) {
  for (const [id, person] of presence) {
    if (person.role === "collaborator" &&
        normalizeName(person.name) === normalized)
      return identityGroups(identityOf(id) ||
        { role: "collaborator", groups: person.groups });
  }
  const known = store.listKnownNames()
    .find((k) => k.normalized === normalized);
  const groups = sanitizeGroups(known?.groups);
  return groups.length ? groups : allGroupIds();
}
// Mensagem individual filtrada pelo grupo selecionado (v1.12.0):
// se o cliente declara o(s) grupo(s) ativo(s), o destinatário tem
// de pertencer a um deles — o servidor garante o isolamento mesmo
// se o cliente tentar enviar para fora do grupo. Central pertence
// a todos. Sem grupos declarados = cliente antigo, como antes.
function validateIndividualGroupSelection(sender, recipientRole,
    recipientNormalized, requested) {
  const hasRequest = requested !== undefined && requested !== null &&
    !(typeof requested === "string" && !requested.trim()) &&
    !(Array.isArray(requested) && !requested.length);
  if (!hasRequest) return { groups: [] };
  const resolved = resolveChannelGroups(sender, requested);
  if (resolved.error) return resolved;
  if (recipientRole === "operator") return { groups: resolved.groups };
  const recipientGroups = collaboratorGroupsByNormalized(recipientNormalized);
  if (!groupsIntersect(resolved.groups, recipientGroups))
    return { error: { code: "recipient_not_in_selected_group",
      message: `a pessoa escolhida não é do grupo ` +
        `${groupLabels(resolved.groups).join(" + ")} selecionado` } };
  return { groups: resolved.groups };
}
function isFullDuplexCall(call) {
  return !!call && privateCallFullDuplexEnabled() &&
    call.type === "individual" && (call.state || "active") === "active" &&
    call.participants.size === 2;
}
function callAudioMode(call) {
  if (!call || call.state === "ringing") return "ringing";
  return isFullDuplexCall(call) ? "full-duplex" : "push-to-talk";
}
// Quase ao vivo (v1.5.0): ligado por padrão; só
// SENTINELA_NEAR_LIVE=0 (ou false/off/no) desliga. O servidor manda
// chunkMs/bufferMs no /config e o cliente obedece.
function nearLiveEnabled() {
  const raw = String(process.env.SENTINELA_NEAR_LIVE ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}
function nearLiveChunkMs() {
  // Teto de 1000 ms: pedaço maior, em base64, passaria do payload
  // máximo do WebSocket (64 KB em src/ws.js).
  const n = Number(process.env.SENTINELA_NEAR_LIVE_CHUNK_MS);
  return Number.isInteger(n) && n >= 100 && n <= 1000 ? n : 500;
}
function nearLiveBufferMs() {
  const n = Number(process.env.SENTINELA_NEAR_LIVE_BUFFER_MS);
  return Number.isInteger(n) && n >= 0 && n <= 10000 ? n : 1500;
}
function nearLiveIdleMs() {
  const n = Number(process.env.SENTINELA_NEAR_LIVE_IDLE_MS);
  return Number.isFinite(n) && n > 0 ? n : 15000; // 15 s sem pedaço = cancela
}
function nearLiveMaxSessionMs() {
  const n = Number(process.env.SENTINELA_NEAR_LIVE_MAX_SESSION_MS);
  return Number.isFinite(n) && n > 0 ? n : 90000; // teto absoluto da sessão
}
function nearLiveConfig() {
  return {
    enabled: nearLiveEnabled(),
    chunkMs: nearLiveChunkMs(),
    bufferMs: nearLiveBufferMs(),
    maxDurationSec: VOICE_MAX_DURATION_SEC,
    format: "pcm_s16le",
    sampleRate: 16000,
    channels: 1,
    scopes: ["general", "private", "group"],
  };
}
// Canal de áudio disponível: voz geral ao vivo (live/hybrid),
// chamadas OU quase ao vivo (ouvir os pedaços no modo message).
// features.liveAudio continua sendo geral/chamada; audio.enabled
// reflete o canal aberto por qualquer um dos três motivos.
function audioChannelEnabled() {
  return liveEnabled() || callsEnabled() || nearLiveEnabled();
}

// Versão de protocolo do cliente: header X-Sentinela-Protocol ou
// ?protocolVersion= (no /join também aceita o campo protocolVersion
// do corpo). Ausente/inválida = cliente antigo (protocolo 1 implícito).
function clientProtocolVersion(req, url, body) {
  const raw = req.headers["x-sentinela-protocol"] ??
    url.searchParams.get("protocolVersion") ??
    (body && body.protocolVersion);
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function negotiationFor(clientProtocol) {
  const updateRecommended =
    clientProtocol === null || clientProtocol < PROTOCOL_VERSION;
  return {
    clientProtocolVersion: clientProtocol,
    // Hoje nenhum cliente conhecido é recusado: a negociação só avisa.
    // updateRequired é a alavanca futura se um dia houver quebra real.
    compatible: true,
    updateRecommended,
    updateRequired: false,
    message: clientProtocol === null
      ? "cliente sem versão de protocolo (tratado como protocolo 1): " +
        "funciona, mas pode não conhecer o modo mensagem; leia GET /config"
      : updateRecommended
        ? "cliente em protocolo antigo: funciona por compatibilidade " +
          "aditiva, mas atualizar libera o modo mensagem completo"
        : "cliente no protocolo atual do servidor",
  };
}

// Snapshot único de configuração: GET /config e a resposta do /join
// devolvem exatamente isto (o /join evita uma chamada extra e garante
// que o cliente entra já sabendo o modo). Só campos aditivos sobre o
// /config antigo: version/audio/recordingEnabled/pinRequired/
// operatorAvailable/privateCallTimeoutMs/voiceMessage continuam.
function configSnapshot(clientProtocol = null) {
  const mode = communicationMode();
  const live = mode !== "message";
  const calls = callsEnabled();
  const nearLive = nearLiveConfig();
  const privateCallRing = privateCallRingConfig();
  const messageAutoplay = messageAutoplayConfig();
  return {
    version: VERSION,
    protocolVersion: PROTOCOL_VERSION,
    minSupportedProtocolVersion: MIN_SUPPORTED_PROTOCOL_VERSION,
    communicationMode: mode,
    features: {
      voiceMessages: true,
      generalMessages: true,
      privateMessages: true,
      // v1.9.0: mensagem individual central<->colaborador a partir
      // do contato (ligar só se necessário); recado continua à parte.
      individualMessage: true,
      individualMessageSelect: true,
      // v1.12.0: seletor individual só mostra quem é do grupo
      // selecionado (Ambos = todos, sem duplicar).
      individualMessageSelectByGroup: true,
      privateMessageFromCalls: true,
      // v1.10.0: canais Portaria/Técnica com isolamento total.
      channelGroups: true,
      groups: true,
      messageReceipts: true,
      messageReplay: true,
      offlineQueue: true,
      // liveAudio = canal de áudio disponível (geral ao vivo OU
      // chamada); no modo message com chamadas ligadas é true mesmo
      // com o floor geral desligado — quem decide o uso é o modo +
      // groupCall/privateCall abaixo.
      liveAudio: live || calls,
      groupCall: calls,
      privateCall: calls,
      individualCall: calls, // alias de privateCall
      privateCalls: calls,   // campo legado (plural), mesmo valor
      audit: true,
      // v1.2.0: recado ao entrar (central -> colaborador, toca ao
      // entrar mesmo dias depois) + resumo de mensagens normais que
      // expiraram p/ autoplay sem serem ouvidas.
      recadoAoEntrar: true,
      expiredSummary: true,
      // v1.8.0: perdido não toca sozinho; ao vivo e recado tocam.
      missedMessageAutoplay: messageAutoplay.missedMessageAutoplay,
      liveMessageAutoplay: true,
      recadoAutoplay: true,
      unreadSummary: true,
      // v1.3.0: grupo com participantes escolhidos, status ocupado,
      // call-waiting discreto, interrupção pela central (join/pull)
      // e recado ao ocupado. Ligados junto com as chamadas.
      selectableGroupCall: calls,
      busyStatus: calls,
      callWaiting: calls,
      operatorInterrupt: calls,
      busyRecado: calls,
      // v1.5.0: quase ao vivo (pedaços de PCM pelo WS de áudio no
      // modo message; vira mensagem normal no histórico ao encerrar)
      // + mensagem p/ grupo de selecionados (scope "group").
      nearLive: nearLive.enabled,
      groupMessages: nearLive.enabled,
      // v1.6.0: privada como telefonema (ringing) p/ quem declara
      // capabilities.privateCallRing; legado sem capacidade entra
      // direto. privateCallRinging é alias aditivo do mesmo valor.
      privateCallRing: privateCallRing.enabled,
      privateCallRinging: privateCallRing.enabled,
      // v1.7.0: individual ativa de 2 pessoas = telefonema
      // full-duplex (microfone aberto dos dois lados, sem PTT);
      // grupo continua um falante por vez. Recusa/sem resposta
      // gera aviso persistente de não atendimento.
      privateCallFullDuplex: privateCallFullDuplexEnabled(),
      fullDuplexPrivateCall: privateCallFullDuplexEnabled(),
      missedCallNotice: missedCallNoticeEnabled(),
    },
    // v1.10.0 (aditivo): grupos definidos pelo servidor.
    groups: channelGroupsConfig(),
    channelGroups: channelGroupsConfig(),
    capabilities: {
      groups: channelGroupsConfig(),
      voiceMessageMaxBytes: voiceMaxBytes(),
      voiceMessageTtlMs: voiceTtlMs(),
      voiceMessageAutoplayTtlMs: voiceAutoplayTtlMs(),
      voiceMessageRetentionMs: voiceRetentionMs(),
      voiceMessageMaxDurationSec: VOICE_MAX_DURATION_SEC,
      voiceMessageMimeTypes: Object.keys(VOICE_FORMATS),
      privateCallTimeoutMs: privateTimeoutMs(),
      callTimeoutMs: privateTimeoutMs(),
      // v1.5.0 (aditivo): parâmetros do quase ao vivo que o
      // servidor manda e o cliente obedece.
      nearLive,
      // v1.6.0 (aditivo): toque da chamada privada.
      privateCallRing,
      // v1.7.0 (aditivo): modo de áudio por tipo de chamada.
      privateCallFullDuplex: privateCallFullDuplexEnabled(),
      missedCallNotice: missedCallNoticeEnabled(),
      messageAutoplay,
    },
    // Orientações para o cliente montar a tela sem regra fixa no APK.
    clientGuidance: {
      primaryAction: mode === "message" ? "record-message" : "push-to-talk",
      recordToggle: true, // um toque grava, outro para e envia
      // Só mensagem nova ao vivo (e recado) toca sozinha; perdida não.
      autoplayMessages: true,
      beepBeforeMessage: true,
      maxDurationSec: VOICE_MAX_DURATION_SEC,
      destinations: {
        collaborator: ["general", "operator"],
        operator: ["general", "collaborator"],
      },
      // v1.10.0: escolha na entrada (um ou os dois), seletor
      // discreto na tela principal; colaborador fala p/ um grupo
      // por vez, central p/ um ou ambos. Bipe/rótulo por grupo.
      groups: {
        list: channelGroupsConfig(),
        chooseOnJoin: true,
        collaboratorCanJoinBoth: true,
        collaboratorSpeaksToOneGroup: true,
        operatorSpeaksToOneOrAll: true,
        operatorCanAdjustMembership: true,
        isolation: true,
        beepPerGroup: true,
      },
      // Mensagens atrasadas/recado: o cliente NÃO toca fila velha
      // (o servidor já filtra pendingMessages), mostra o resumo de
      // expiradas e destaca o recado da central ao entrar.
      messages: {
        autoplayTtlMs: voiceAutoplayTtlMs(),
        expiredSummary: true,
        recadoAoEntrar: true,
        recadoAutoplay: true,
        liveMessageAutoplay: true,
        missedMessageAutoplay: messageAutoplay.missedMessageAutoplay,
        autoplayMissedMessages: messageAutoplay.missedMessageAutoplay,
        unreadSummary: true,
        individualMessage: true,
        individualMessageSelect: true,
        individualMessageSelectByGroup: true,
        privateMessageFromCalls: true,
        individualMessageScope: "operator-collaborator",
        channelGroups: channelGroupsConfig().map((g) => g.id),
      },
      // Chamadas: entrar ouvindo automaticamente ao receber
      // call-started (abrir o WS de áudio e confirmar prontidão) e
      // falar por toque alternado dentro da chamada.
      calls: {
        group: calls,
        individual: calls,
        autoJoinListen: calls,
        toggleTalk: calls,
        // v1.3.0 (mesmos valores das features): seleção de
        // participantes do grupo, selo Ocupado, aviso discreto de
        // chamada em espera, interrupção da central e recado ao
        // ocupado represado até sair da chamada.
        selectableParticipants: calls,
        busyStatus: calls,
        callWaiting: calls,
        operatorInterrupt: calls,
        busyRecado: calls,
        // v1.6.0: privada toca antes de entrar (só p/ quem declara
        // a capacidade); grupo e interrupção explícita da central
        // continuam diretos. Áudio/floor só após o aceite.
        privateCallRing: privateCallRing.enabled,
        privateCallRingTimeoutMs: privateCallRing.timeoutMs,
        declarePrivateCallRingCapability: true,
        ringAcceptReject: privateCallRing.enabled,
        offerRecadoOnRejectOrTimeout: privateCallRing.enabled,
        // v1.7.0: depois do aceite, individual de 2 pessoas abre
        // o microfone dos dois lados (sem apertar botão). Se a
        // central entrar e virar 3 pessoas, volta a um por vez.
        privateCallFullDuplex: privateCallFullDuplexEnabled(),
        individualAudioMode: privateCallFullDuplexEnabled()
          ? "full-duplex" : "push-to-talk",
        groupAudioMode: "push-to-talk",
        groupPushToTalk: true,
        openMicOnIndividualAccept: privateCallFullDuplexEnabled(),
        missedCallNotice: missedCallNoticeEnabled(),
        missedCallNoticeKind: "missed-call",
      },
      // v1.6.0 (mesmo objeto): declare capabilities.privateCallRing
      // no /join, no heartbeat ou no auth do WS p/ receber o toque;
      // sem declarar, a privada entra direto (legado).
      privateCallRing: {
        ...privateCallRing,
        declareCapability: true,
        groupAutoJoin: true,
        operatorInterruptDirect: true,
        audioOnlyAfterAccept: true,
        fullDuplexAfterAccept: privateCallFullDuplexEnabled(),
        missedCallNoticeOnRejectOrTimeout: missedCallNoticeEnabled(),
      },
      // Quase ao vivo: no modo message, sem recado e com
      // enabled=true, o botão falar envia pedaços numerados de PCM
      // pelo WS (declarando capabilities.nearLive no auth), mantém
      // cópia p/ reenviar faltantes e encerra com totalChunks;
      // quem ouve toca com bufferMs, pede faltantes, confirma
      // played ao terminar e suprime o autoplay duplicado pelo
      // messageId/nearLiveTxId. Recado e fallback (desligado/sem
      // WS) continuam pelo caminho gravado de sempre.
      nearLive: {
        ...nearLive,
        declareCapability: true,
        destinations: ["general", "private", "group"],
        recadoUsesNearLive: false,
        suppressAutoplayByMessageId: true,
      },
    },
    negotiation: negotiationFor(clientProtocol),
    // Voz ao vivo pelo servidor (WebSocket + PCM), sem WebRTC/TURN.
    // enabled=true quando há canal: geral ao vivo (live/hybrid) ou
    // chamadas (qualquer modo). No modo message, abrir o canal só
    // para chamada — frame fora de chamada é rejeitado no servidor.
    audio: {
      enabled: live || calls || nearLive.enabled,
      forGeneralLive: live,
      forCalls: calls,
      forNearLive: nearLive.enabled,
      nearLive,
      transport: "websocket",
      path: "/api/v1/audio",
      format: "pcm_s16le",
      sampleRate: 16000,
      channels: 1,
      frameMs: 20,
      frameBytes: 640,
    },
    // Transparência: clientes podem avisar a equipe se a gravação
    // de transmissões estiver ligada no servidor.
    recordingEnabled: audit.recordingEnabled(),
    pinRequired: !!process.env.ROOM_PIN,
    // false = OPERATOR_PASSWORD não definida no servidor: papel central
    // indisponível (sem senha padrão, por segurança).
    operatorAvailable: !!process.env.OPERATOR_PASSWORD,
    privateCallTimeoutMs: privateTimeoutMs(),
    callsEnabled: calls,
    // v1.6.0 (aditivo, mesmo objeto de capabilities/clientGuidance).
    privateCallRing,
    // v1.7.0 (aditivo).
    privateCallFullDuplex: privateCallFullDuplexEnabled(),
    missedCallNotice: missedCallNoticeEnabled(),
    messageAutoplay,
    voiceMessage: {
      maxBytes: voiceMaxBytes(),
      ttlMs: voiceTtlMs(),
      autoplayTtlMs: voiceAutoplayTtlMs(),
      retentionMs: voiceRetentionMs(),
      maxDurationSec: VOICE_MAX_DURATION_SEC,
      mimeTypes: Object.keys(VOICE_FORMATS),
      // "group" (v1.5.0) só nasce do quase ao vivo p/ selecionados;
      // cliente antigo só vê a mensagem se for destinatário.
      scopes: ["general", "private", "group"],
      receipts: true,
      replay: true,
      liveAutoplay: true,
      missedAutoplay: messageAutoplay.missedMessageAutoplay,
      recadoAutoplay: true,
      unreadSummary: true,
    },
    // v1.5.0 (aditivo, mesmo objeto de capabilities/audio).
    nearLive,
  };
}

// ----- mensagens de voz gravadas (geral + privado central<->colaborador) -----
function voiceMaxBytes() {
  const n = Number(process.env.VOICE_MESSAGE_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 2 * 1024 * 1024; // 2 MB
}
function voiceTtlMs() {
  const n = Number(process.env.VOICE_MESSAGE_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 24 * 60 * 60 * 1000; // 24 h
}
// Validade de AUTOPLAY da mensagem normal: passou disso sem ouvir,
// ela não toca mais sozinha p/ aquele destinatário (sai da fila
// pending, entra no resumo de expiradas), mas o áudio continua
// ouvível manualmente até o TTL acima. Recado não tem essa validade.
function voiceAutoplayTtlMs() {
  const n = Number(process.env.VOICE_MESSAGE_AUTOPLAY_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 2 * 60 * 60 * 1000; // 2 h
}
function voiceRetentionMs() {
  const n = Number(process.env.VOICE_MESSAGE_RETENTION_MS);
  return Number.isFinite(n) && n > 0 ? n : 7 * 24 * 60 * 60 * 1000; // 7 dias de metadados
}
const VOICE_MAX_DURATION_SEC = 60; // alvo no cliente (servidor limita bytes)

// Identidade do colaborador é o nome normalizado (sem acento/caixa/
// espaços extras) + PIN compartilhado da sala. Não é conta individual:
// quem entrar com o mesmo nome e o PIN recebe as mensagens daquele nome.
function normalizeName(name) {
  return String(name || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .trim().replace(/\s+/g, " ").toLowerCase().slice(0, 30);
}

// Formatos aceitos: mime -> extensão gerada pelo servidor (nunca usa
// nome de arquivo enviado pelo cliente) + assinatura inicial do arquivo.
const VOICE_FORMATS = {
  "audio/webm": { ext: "webm", magic: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  "audio/ogg": { ext: "ogg", magic: (b) => b.subarray(0, 4).toString("latin1") === "OggS" },
  "audio/mp4": { ext: "m4a", magic: (b) => b.length > 8 && b.subarray(4, 8).toString("latin1") === "ftyp" },
  "audio/mpeg": { ext: "mp3", magic: (b) => b.subarray(0, 3).toString("latin1") === "ID3" || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) },
  "audio/wav": { ext: "wav", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE" },
  "audio/x-wav": { ext: "wav", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE" },
};

// Identidade para mensagens: papel + nome normalizado. Duas sessões
// com o mesmo nome/papel são a mesma pessoa para receipts/fila (mesmo
// modelo de identidade de antes: nome + PIN, sem conta individual).
function identityKey(role, normalized) { return `${role}:${normalized}`; }
function identityOf(userId) {
  const p = presence.get(userId);
  if (!p) return null;
  const normalized = normalizeName(p.name);
  return { id: userId, name: p.name, role: p.role, normalized,
    groups: p.role === "operator" ? allGroupIds()
      : (sanitizeGroups(p.groups).length ? sanitizeGroups(p.groups)
        : allGroupIds()),
    key: identityKey(p.role, normalized) };
}

// Normaliza uma mensagem gravada para o formato v1.0.0 sem quebrar as
// antigas: mensagem pré-1.8 (sem scope/receipts) é privada
// central->colaborador, e o receipt dela é sintetizado dos campos
// deliveredAt/playedAt que já existiam. A migração é preguiçosa: só
// persiste quando a mensagem é atualizada (receipt/cancel/expiração).
function normalizeMessage(m) {
  if (!m) return null;
  const sender = {
    id: m.sender?.id || null,
    name: m.sender?.name || "Central",
    role: m.sender?.role || "operator",
    normalized: m.sender?.normalized || normalizeName(m.sender?.name || "Central"),
    groups: sanitizeGroups(m.sender?.groups),
  };
  // kind: "message" (normal, com validade de autoplay), "recado"
  // (recado ao entrar da central: privado p/ colaborador nomeado,
  // sem validade de autoplay) ou "missed-call" (v1.7.0: aviso de
  // texto do sistema, sem áudio, quando a privada é recusada ou
  // ninguém atende). Mensagem antiga sem kind = normal.
  const kind = m.kind === "missed-call" ? "missed-call"
    : (m.kind === "recado" || m.recado === true) ? "recado" : "message";
  // scope "group" (v1.5.0, quase ao vivo p/ selecionados): só os
  // recipientKeys ouvem — isolamento igual ao privado, p/ vários.
  // Cliente antigo só vê a mensagem se for um dos destinatários.
  const scope = (kind === "recado" || kind === "missed-call") ? "private"
    : (m.scope === "general" || m.scope === "group" ? m.scope : "private");
  const recipientKeys = scope === "group" && Array.isArray(m.recipientKeys)
    ? m.recipientKeys.filter((k) => typeof k === "string") : null;
  const recipients = scope === "group" && Array.isArray(m.recipients)
    ? m.recipients.filter((r) => r && typeof r === "object")
        .map((r) => ({ name: r.name || "?", role: r.role || "collaborator",
          normalized: r.normalized || normalizeName(r.name || ""),
          key: r.key || identityKey(r.role || "collaborator",
            r.normalized || normalizeName(r.name || "")) }))
    : [];
  // Recado antigo é central -> colaborador; recado ao ocupado
  // (v1.3.0) pode ter destinatário colaborador OU central nomeada,
  // então o recipientRole gravado é respeitado quando existe.
  const recipientRole = scope !== "private" ? null
    : (m.recipientRole === "operator" || m.recipientRole === "collaborator")
      ? m.recipientRole
      : kind === "recado" ? "collaborator" : "collaborator";
  let receipts = (m.receipts && typeof m.receipts === "object") ? { ...m.receipts } : {};
  if (!Object.keys(receipts).length && scope === "private" &&
      recipientRole === "collaborator" && m.recipientNormalized &&
      (m.deliveredAt || m.playedAt)) {
    receipts[identityKey("collaborator", m.recipientNormalized)] = {
      name: m.recipient || m.recipientNormalized, role: "collaborator",
      deliveredAt: m.deliveredAt || null, playedAt: m.playedAt || null,
    };
  }
  const normalized = {
    ...m, kind, recado: kind === "recado", scope, sender, recipientRole,
    recipient: scope !== "private" ? null : (m.recipient ?? null),
    recipientNormalized: scope !== "private" ? null : (m.recipientNormalized ?? null),
    // v1.5.0 (aditivo): grupo de selecionados + marca do quase ao
    // vivo. nearLiveTxId deixa o cliente suprimir o autoplay
    // duplicado de quem já ouviu os pedaços.
    recipientKeys, recipients,
    // v1.10.0: canal(is) da mensagem geral. Legada sem campo =
    // todos os grupos (como era antes dos canais).
    channelGroups: scope === "general"
      ? (sanitizeGroups(m.channelGroups).length
        ? sanitizeGroups(m.channelGroups) : allGroupIds()) : [],
    channelGroupLabels: scope === "general"
      ? groupLabels(sanitizeGroups(m.channelGroups).length
        ? sanitizeGroups(m.channelGroups) : allGroupIds()) : [],
    beep: scope === "general" ? beepForGroups(
      sanitizeGroups(m.channelGroups).length
        ? sanitizeGroups(m.channelGroups) : allGroupIds()) : null,
    // v1.7.0: aviso de não atendimento é texto do sistema, sem
    // arquivo de áudio; clientes novos mostram o texto e clientes
    // antigos só veem audioAvailable=false (nunca autoplay).
    system: kind === "missed-call" || m.system === true,
    text: typeof m.text === "string" ? m.text : null,
    missedCall: kind === "missed-call" && m.missedCall &&
        typeof m.missedCall === "object" ? { ...m.missedCall } : null,
    nearLive: m.nearLive === true,
    nearLiveTxId: typeof m.nearLiveTxId === "string" ? m.nearLiveTxId : null,
    durationSec: typeof m.durationSec === "number" ? m.durationSec : null,
    receipts,
  };
  normalized.status = aggregateStatus(normalized);
  return normalized;
}
// Status agregado (compatível com o campo único de antes):
// pending = ninguém recebeu; delivered = alguém baixou, ninguém ouviu;
// played = pelo menos um destinatário ouviu (receipts trazem o detalhe
// por pessoa). cancelled/expired são terminais e vencem o agregado.
function aggregateStatus(m) {
  if (m.status === "cancelled" || m.status === "expired") return m.status;
  const receipts = Object.values(m.receipts || {});
  if (receipts.some((r) => r.playedAt)) return "played";
  if (receipts.some((r) => r.deliveredAt)) return "delivered";
  if (m.status === "played" || m.status === "delivered") return m.status;
  return "pending";
}
function senderKeyOf(m) { return identityKey(m.sender.role, m.sender.normalized); }
function isSender(m, identity) {
  return !!identity && senderKeyOf(m) === identity.key;
}
// Quem deve ouvir: geral = todos menos o remetente; privado = o par
// (colaborador pelo nome, ou qualquer sessão da central quando o
// destino é a central).
function isRecipientParty(m, identity) {
  if (!identity || isSender(m, identity)) return false;
  if (m.scope === "general") {
    if (identity.role === "operator") return true; // central ouve todos
    const channels = sanitizeGroups(m.channelGroups).length
      ? sanitizeGroups(m.channelGroups) : allGroupIds();
    return groupsIntersect(channels, identityGroups(identity));
  }
  if (m.scope === "group")
    return Array.isArray(m.recipientKeys) &&
      m.recipientKeys.includes(identity.key);
  if (m.recipientRole === "operator") {
    // Privado p/ central sem nome: qualquer sessão da central.
    // Recado ao ocupado p/ central NOMEADA: só aquela identidade.
    if (!m.recipientNormalized) return identity.role === "operator";
    return identity.role === "operator" &&
      identity.normalized === m.recipientNormalized;
  }
  return identity.role === "collaborator" &&
    identity.normalized === m.recipientNormalized;
}
// Quem pode ver/baixar o áudio: destinatário(s) e remetente (replay
// do que enviou). A central acessa os privados porque é parte deles
// (remetente ou destinatária); outra sessão de central não baixa
// áudio de privado alheio — ela só vê metadados/receipts na lista de
// auditoria (GET /messages). Terceiro em privado alheio: nada.
function canAccessMessage(m, identity) {
  return !!identity && (isRecipientParty(m, identity) || isSender(m, identity));
}
// Confirmar entregue/ouvida: só quem é destinatário de verdade (a
// central não confirma pelo colaborador, como antes).
function canConfirmMessage(m, identity) {
  return isRecipientParty(m, identity);
}
function receiptOf(m, identity) {
  return identity ? (m.receipts[identity.key] || null) : null;
}
function audioAvailable(m) {
  return m.kind !== "missed-call" && !!m.file &&
    m.status !== "cancelled" && m.status !== "expired";
}
// ----- validade de autoplay / expirada por destinatário / recado -----
// Recado nunca expira p/ autoplay (autoplayExpiresAt = null): entra
// na fila ao entrar até ser ouvido. Normal: criada + autoplay TTL.
function autoplayExpiresAtMs(m) {
  if (m.kind === "recado" || m.kind === "missed-call") return null;
  const created = Date.parse(m.createdAt);
  return Number.isNaN(created) ? null : created + voiceAutoplayTtlMs();
}
function autoplayPassed(m, now = Date.now()) {
  const at = autoplayExpiresAtMs(m);
  return at !== null && now >= at;
}
// Expirada PARA ESTE destinatário: normal não ouvida que passou da
// validade de autoplay (ou áudio já expirado pelo TTL), sem ter sido
// cancelada. Quem ouviu (mesmo manualmente depois) não está expirado.
function expiredForIdentity(m, identity, now = Date.now()) {
  if (m.kind === "missed-call") return false;
  if (!isRecipientParty(m, identity)) return false;
  if (m.status === "cancelled" || receiptOf(m, identity)?.playedAt) return false;
  return autoplayPassed(m, now) || m.status === "expired";
}
// Identidade ocupada: há sessão online dela e TODAS as sessões
// online estão em chamada (com uma sessão livre, ela pode ouvir).
function identityBusy(identity) {
  if (!identity) return false;
  const ids = onlineIdsForKey(identity.key);
  return ids.length > 0 && ids.every((id) => userCall.has(id));
}
// Recado represado: destinatário ocupado agora — não toca durante a
// chamada; o servidor entrega ao sair dela (voice-messages-pending)
// ou na próxima entrada, até ser ouvido.
function recadoHeldFor(m, identity) {
  return m.kind === "recado" && isRecipientParty(m, identity) &&
    !receiptOf(m, identity)?.playedAt && identityBusy(identity);
}
// Pode tocar sozinha a partir de fila/lista (join, pending, voltar):
// só RECADO intencional. Mensagem normal perdida nunca entra aqui,
// mesmo recente; ela só toca pelo evento ao vivo quando a pessoa já
// estava online e livre (ver messageSummaryForDelivery). Se o
// servidor religar SENTINELA_MISSED_MESSAGE_AUTOPLAY=1, volta a
// valer a validade antiga para a normal. Recado p/ ocupado fica
// represado (autoplayEligible=false enquanto busy).
function autoplayEligibleFor(m, identity, now = Date.now()) {
  if (m.kind === "missed-call") return false; // aviso de texto, sem autoplay
  if (!audioAvailable(m) || !isRecipientParty(m, identity) ||
      receiptOf(m, identity)?.playedAt || recadoHeldFor(m, identity))
    return false;
  if (m.kind === "recado") return true;
  return missedMessageAutoplayEnabled() && !autoplayPassed(m, now);
}
// Status do ponto de vista de quem pediu (aditivo ao status agregado).
function myStatusFor(m, identity, now = Date.now()) {
  if (m.status === "cancelled") return "cancelada";
  if (isSender(m, identity)) return "enviada";
  if (isRecipientParty(m, identity)) {
    if (receiptOf(m, identity)?.playedAt) return "ouvida";
    if (expiredForIdentity(m, identity, now)) return "expirada";
    return "nova";
  }
  // Observador (ex.: outra central na lista de auditoria): deriva do
  // agregado, sem inventar receipt p/ quem não é parte.
  if (m.status === "expired") return "expirada";
  if (Object.values(m.receipts || {}).some((r) => r.playedAt)) return "ouvida";
  return "nova";
}
// Auditoria de eventos de mensagem (expiração por destinatário,
// recado criado/ouvido) no mesmo audit.jsonl, com `type` próprio.
// listAudit (transmissões) filtra esses tipos — ver src/audit.js.
// Falha de auditoria nunca derruba o fluxo da mensagem.
function appendMessageAudit(entry) {
  try {
    audit.appendAudit({ id: crypto.randomUUID(), ...entry });
  } catch (err) {
    console.log(`[mensagens] falha ao gravar auditoria: ${err.message}`);
  }
}
// Expiração preguiçosa POR DESTINATÁRIO: quando ele entra/consulta e
// há normal não ouvida passada da validade de autoplay, grava
// receipt.expiredAt (uma vez só) + auditoria "message-expired".
// Não apaga áudio nem muda o status agregado: continua ouvível
// manualmente enquanto o áudio existir.
function markExpiredForIdentity(identity, now = Date.now()) {
  if (!identity) return 0;
  let marked = 0;
  for (const raw of store.listMessages()) {
    const m = normalizeMessage(raw);
    if (m.kind === "recado" || m.kind === "missed-call" ||
        m.status === "cancelled") continue;
    if (!isRecipientParty(m, identity) || !autoplayPassed(m, now)) continue;
    const receipt = receiptOf(m, identity);
    if (receipt?.playedAt || receipt?.expiredAt) continue;
    const expiredAt = new Date(now).toISOString();
    const receipts = { ...m.receipts, [identity.key]: {
      name: identity.name, role: identity.role,
      deliveredAt: receipt?.deliveredAt || null, playedAt: null,
      expiredAt,
    } };
    store.updateMessage(m.id, {
      kind: m.kind, recado: m.recado, scope: m.scope, sender: m.sender,
      recipientRole: m.recipientRole, receipts,
      status: aggregateStatus({ ...m, receipts }),
    });
    appendMessageAudit({
      type: "message-expired", startedAt: expiredAt,
      messageId: m.id, kind: m.kind, scope: m.scope,
      sender: { name: m.sender.name, role: m.sender.role },
      recipient: { name: identity.name, role: identity.role },
      createdAt: m.createdAt,
      autoplayExpiresAt: new Date(autoplayExpiresAtMs(m)).toISOString(),
    });
    marked++;
  }
  return marked;
}
// Resumo discreto ao entrar: quantas normais destinadas a ele
// expiraram p/ autoplay sem ouvir (não canceladas, dentro da
// retenção de metadados), de quem e em que período (createdAt).
// Recado nunca entra aqui. from/to = null quando count = 0.
function expiredSummaryForIdentity(identity, now = Date.now()) {
  const empty = { count: 0, senders: [], from: null, to: null };
  if (!identity) return empty;
  sweepMessages();
  markExpiredForIdentity(identity, now);
  const cutoff = now - voiceRetentionMs();
  const expired = store.listMessages().map(normalizeMessage)
    .filter((m) => m.kind !== "recado" && m.kind !== "missed-call" &&
      m.status !== "cancelled" &&
      isRecipientParty(m, identity) &&
      !receiptOf(m, identity)?.playedAt && autoplayPassed(m, now) &&
      Date.parse(m.createdAt) >= cutoff)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!expired.length) return empty;
  const bySender = new Map();
  for (const m of expired) {
    const key = senderKeyOf(m);
    const entry = bySender.get(key) ||
      { name: m.sender.name, role: m.sender.role, count: 0 };
    entry.count++;
    bySender.set(key, entry);
  }
  return {
    count: expired.length,
    senders: [...bySender.values()].sort((a, b) =>
      b.count - a.count || a.name.localeCompare(b.name)),
    from: expired[0].createdAt,
    to: expired[expired.length - 1].createdAt,
  };
}

// Resumo discreto de não ouvidas ao entrar/voltar: TODAS as normais
// destinadas à pessoa e ainda não ouvidas (recentes e antigas), sem
// tocar nada. Recado não entra (ele toca de propósito) e aviso de
// não atendimento também não. É o aviso que substitui o autoplay
// da fila perdida: a pessoa ouve manualmente na lista, se quiser.
function unreadSummaryForIdentity(identity, now = Date.now()) {
  const empty = { count: 0, senders: [], from: null, to: null,
    recentCount: 0, expiredCount: 0 };
  if (!identity) return empty;
  sweepMessages();
  markExpiredForIdentity(identity, now);
  const cutoff = now - voiceRetentionMs();
  const unread = store.listMessages().map(normalizeMessage)
    .filter((m) => m.kind !== "recado" && m.kind !== "missed-call" &&
      m.status !== "cancelled" && audioAvailable(m) &&
      isRecipientParty(m, identity) &&
      !receiptOf(m, identity)?.playedAt &&
      Date.parse(m.createdAt) >= cutoff)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!unread.length) return empty;
  const bySender = new Map();
  let expiredCount = 0;
  for (const m of unread) {
    if (autoplayPassed(m, now)) expiredCount++;
    const key = senderKeyOf(m);
    const entry = bySender.get(key) ||
      { name: m.sender.name, role: m.sender.role, count: 0 };
    entry.count++;
    bySender.set(key, entry);
  }
  return {
    count: unread.length,
    senders: [...bySender.values()].sort((a, b) =>
      b.count - a.count || a.name.localeCompare(b.name)),
    from: unread[0].createdAt,
    to: unread[unread.length - 1].createdAt,
    recentCount: unread.length - expiredCount,
    expiredCount,
  };
}
function messageSummary(m) {
  if (!m) return null;
  const n = normalizeMessage(m);
  const { file, receipts, ...rest } = n; // caminho interno nunca vai p/ cliente
  const receiptList = Object.values(receipts)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const autoplayAt = autoplayExpiresAtMs(n);
  return {
    ...rest,
    kind: n.kind, recado: n.recado,
    // null no recado (não expira p/ autoplay).
    autoplayExpiresAt: autoplayAt === null ? null : new Date(autoplayAt).toISOString(),
    audioAvailable: audioAvailable(n),
    receipts: receiptList,
    receiptsSummary: {
      delivered: receiptList.filter((r) => r.deliveredAt).length,
      played: receiptList.filter((r) => r.playedAt).length,
    },
  };
}
// Resumo com o ponto de vista de quem pediu (aditivo): direção e se
// EU já ouvi — é o que o cliente usa para montar a lista/fila.
function messageSummaryFor(m, identity) {
  const summary = messageSummary(m);
  const n = normalizeMessage(m);
  const mine = isSender(n, identity);
  const receipt = receiptOf(n, identity);
  return {
    ...summary,
    direction: mine ? "sent" : "received",
    mine,
    deliveredByMe: !!receipt?.deliveredAt,
    playedByMe: !!receipt?.playedAt,
    // v1.2.0 (aditivo): kind/recado/autoplayExpiresAt vêm do resumo
    // base; estes três são do ponto de vista de quem pediu.
    autoplayEligible: autoplayEligibleFor(n, identity),
    expiredForMe: expiredForIdentity(n, identity),
    myStatus: myStatusFor(n, identity),
    // v1.3.0: recado represado porque o destinatário está ocupado.
    recadoHeld: recadoHeldFor(n, identity),
  };
}
// Resumo no evento de entrega. "live" = a pessoa já estava online e
// livre quando a mensagem nasceu: toca na hora. "missed"/"notice" =
// estava ocupada/fora: só avisa e fica na lista, sem autoplay.
// Recado mantém autoplay próprio (exceto represado no ocupado).
function messageSummaryForDelivery(m, identity, delivery) {
  const n = normalizeMessage(m);
  const summary = messageSummaryFor(n, identity);
  const live = delivery === "live";
  const autoplay = n.kind === "recado"
    ? summary.autoplayEligible
    : live && audioAvailable(n) && isRecipientParty(n, identity) &&
      !receiptOf(n, identity)?.playedAt;
  return {
    ...summary,
    autoplayEligible: autoplay,
    delivery: live ? "live" : "missed",
    liveDelivery: live,
    missed: !live && n.kind !== "recado",
    // Janela curta p/ defesa do cliente contra replay tardio do
    // evento ao vivo depois de reconectar: passou disso, é perdida.
    autoplayUntil: autoplay && n.kind !== "recado"
      ? new Date(Date.now() + 2 * 60 * 1000).toISOString() : null,
  };
}
function messageFilePath(m) {
  return m.file ? path.join(store.MESSAGES_DIR, path.basename(m.file)) : null;
}
function deleteMessageAudio(m) {
  const full = messageFilePath(m);
  if (full) try { fs.unlinkSync(full); } catch {}
}
function operatorIds() {
  return [...presence].filter(([, p]) => p.role === "operator").map(([id]) => id);
}
// Sessões online de uma identidade (mesmo nome+papel pode ter 2+).
function onlineIdsForKey(key) {
  return [...presence.keys()].filter((id) => identityOf(id)?.key === key);
}
function onlineRecipientIds(m) {
  const n = normalizeMessage(m);
  return [...presence.keys()].filter((id) => isRecipientParty(n, identityOf(id)));
}
// Status vai para a central e para o remetente (colaborador que mandou
// para a central/geral acompanha os receipts sem ser operador).
function pushMessageStatus(m) {
  const n = normalizeMessage(m);
  const ids = [...new Set([...operatorIds(), ...onlineIdsForKey(senderKeyOf(n))])];
  if (ids.length) pushEvent("voice-message-status", { message: messageSummary(n) }, { to: ids });
}
// Aviso automático de não atendimento (v1.7.0): recusa ou timeout
// da privada gera mensagem de TEXTO persistente (kind
// "missed-call", sem áudio/autoplay) p/ quem chamou. Se quem chamou
// é colaborador, a central também recebe uma cópia (qualquer sessão
// da central, inclusive ao entrar depois). Não substitui o recado:
// quem chamou continua podendo deixar recado de voz.
function createMissedCallNotice(call, outcome) {
  if (!missedCallNoticeEnabled() ||
      !["rejected", "timeout"].includes(outcome)) return null;
  const now = new Date();
  const callerName = call.callerName || "quem chamou";
  const recipientName = call.recipientName || "A pessoa";
  const textForCaller = outcome === "rejected"
    ? `${recipientName} não pôde atender sua chamada.`
    : `${recipientName} não atendeu sua chamada.`;
  const textForCentral = outcome === "rejected"
    ? `${recipientName} não pôde atender a chamada de ${callerName}.`
    : `${recipientName} não atendeu a chamada de ${callerName}.`;
  const base = {
    kind: "missed-call", recado: false, system: true, scope: "private",
    sender: { id: call.recipientId, name: recipientName,
      role: call.recipientRole || "collaborator",
      normalized: normalizeName(recipientName) },
    missedCall: {
      callId: call.id, sessionId: call.id, outcome,
      caller: { id: call.callerId, name: callerName, role: call.callerRole },
      recipient: { id: call.recipientId, name: recipientName,
        role: call.recipientRole },
      priority: !!call.priority,
    },
    durationSec: null, receipts: {},
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + voiceRetentionMs()).toISOString(),
    mime: "text/plain", status: "pending",
    deliveredAt: null, playedAt: null, cancelledAt: null, expiredAt: null,
    file: null,
  };
  const message = store.addMessage({
    ...base, id: crypto.randomUUID(), text: textForCaller,
    recipient: callerName, recipientNormalized: normalizeName(callerName),
    recipientRole: call.callerRole || "collaborator",
    sizeBytes: Buffer.byteLength(textForCaller),
  });
  let centralMessage = null;
  if (call.callerRole !== "operator") {
    centralMessage = store.addMessage({
      ...base, id: crypto.randomUUID(), text: textForCentral,
      recipient: "Central", recipientNormalized: null,
      recipientRole: "operator",
      sizeBytes: Buffer.byteLength(textForCentral),
    });
  }
  appendMessageAudit({
    type: "missed-call-notice", startedAt: now.toISOString(),
    messageId: message.id,
    centralMessageId: centralMessage?.id || null,
    callId: call.id, outcome,
    caller: { name: callerName, role: call.callerRole },
    recipient: { name: recipientName, role: call.recipientRole },
  });
  const callerIdentity = {
    id: call.callerId, name: callerName, role: call.callerRole,
    normalized: normalizeName(callerName),
    key: identityKey(call.callerRole, normalizeName(callerName)),
  };
  return { message, centralMessage, text: textForCaller,
    summary: messageSummaryFor(message, callerIdentity) };
}
function pushMissedCallNotice(call, notice) {
  if (!notice) return;
  const targets = [...new Set([
    ...(presence.has(call.callerId) ? [call.callerId] : []),
    ...(call.callerRole !== "operator" ? operatorIds() : []),
  ])];
  if (!targets.length) return;
  pushEvent("missed-call-notice", {
    message: notice.summary,
    centralMessageId: notice.centralMessage?.id || null,
    text: notice.text, callId: call.id, sessionId: call.id,
    outcome: notice.message.missedCall?.outcome || null,
  }, { to: targets });
}

// Registra entregue/ouvida DESTA pessoa sem apagar o áudio (geral tem
// vários ouvintes e todo mundo pode ouvir de novo até expirar).
// deliveredAt/playedAt do topo = primeira vez de qualquer um (compat).
function recordReceipt(m, identity, kind) {
  const n = normalizeMessage(m);
  const now = new Date().toISOString();
  const receipt = { ...(n.receipts[identity.key] || {
    name: identity.name, role: identity.role, deliveredAt: null, playedAt: null,
  }) };
  receipt.name = identity.name;
  let changed = false;
  if (!receipt.deliveredAt) { receipt.deliveredAt = now; changed = true; }
  const newlyPlayed = kind === "played" && !receipt.playedAt;
  if (newlyPlayed) { receipt.playedAt = now; changed = true; }
  if (!changed) return { message: n, changed: false };
  const receipts = { ...n.receipts, [identity.key]: receipt };
  const updated = store.updateMessage(n.id, {
    kind: n.kind, recado: n.recado,
    scope: n.scope, sender: n.sender, recipientRole: n.recipientRole,
    durationSec: n.durationSec, receipts,
    deliveredAt: n.deliveredAt || receipt.deliveredAt,
    playedAt: n.playedAt || receipt.playedAt,
    status: aggregateStatus({ ...n, receipts }),
  });
  // Recado ouvido sai da fila p/ sempre (played) e fica auditado.
  if (newlyPlayed && n.kind === "recado")
    appendMessageAudit({
      type: "recado-played", startedAt: now,
      messageId: n.id, kind: n.kind, scope: n.scope,
      sender: { name: n.sender.name, role: n.sender.role },
      recipient: { name: identity.name, role: identity.role },
      createdAt: n.createdAt,
    });
  return { message: normalizeMessage(updated || n), changed: true };
}
// Expiração: vencido o TTL, o áudio é apagado (fim do replay). Se
// ninguém ouviu, status vira "expired" (como antes); se alguém ouviu,
// o status continua "played" e os receipts guardam quem/quando — só o
// áudio some. Metadado fica pela retenção e depois é purgado.
// Recado: expiresAt = createdAt + retenção, então o sweep NÃO apaga
// recado não ouvido antes disso (ele precisa tocar ao entrar).
function sweepMessages() {
  const now = Date.now();
  for (const raw of store.listMessages()) {
    const m = normalizeMessage(raw);
    if (m.status === "cancelled" || !m.file) continue;
    if (Date.parse(m.expiresAt) > now) continue;
    deleteMessageAudio(m);
    const nobodyPlayed = !Object.values(m.receipts).some((r) => r.playedAt);
    const updated = store.updateMessage(m.id, {
      kind: m.kind, recado: m.recado,
      scope: m.scope, sender: m.sender, recipientRole: m.recipientRole,
      receipts: m.receipts, file: null,
      expiredAt: m.expiredAt || new Date().toISOString(),
      status: nobodyPlayed ? "expired" : m.status,
    });
    if (updated) pushMessageStatus(updated);
  }
  store.purgeMessages(now - voiceRetentionMs());
}
// Fila de autoplay ao entrar/voltar: SÓ recados intencionais ainda
// não ouvidos, mais antigos primeiro. Mensagem normal perdida não
// entra nunca (mesmo recente): fica no histórico/lista p/ ouvir
// manualmente e aparece no unreadSummary. A única exceção é o
// servidor religar SENTINELA_MISSED_MESSAGE_AUTOPLAY=1.
function pendingMessagesForIdentity(identity) {
  if (!identity) return [];
  sweepMessages();
  markExpiredForIdentity(identity);
  return store.listMessages().map(normalizeMessage)
    .filter((m) => autoplayEligibleFor(m, identity))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((m) => messageSummaryFor(m, identity));
}
// durationSec vem do cliente (quem gravou sabe a duração): aceita
// número, limita ao teto configurado; inválido/ausente = null.
function clampDurationSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(Math.min(n, VOICE_MAX_DURATION_SEC) * 10) / 10;
}

const presence = new Map(); // userId -> { name, role, lastSeen, sse:Set<res>, audioReady }
let speaker = null;         // userId transmitindo no canal GERAL
let speakerGroups = [];     // grupo(s) do floor geral atual
const calls = new Map();    // callId -> sessão de chamada ativa (grupo/individual)
const userCall = new Map(); // userId -> callId (no máximo uma chamada por pessoa)
// Recado após recusa/timeout do toque (v1.6.0): quem chamou ganha
// uma janela curta p/ deixar recado p/ aquela pessoa pelo caminho
// existente (?to=<nome>&recado=1), mesmo colaborador->colaborador
// livre — fora dessa janela, a regra antiga continua valendo.
const ringRecadoGrants = new Map(); // "callerKey->recipientKey" -> expira em ms
const RING_RECADO_GRANT_MS = 10 * 60 * 1000;
// ---------- quase ao vivo (v1.5.0) ----------
// O destino é declarado pelo remetente, mas quem resolve e isola é
// o servidor, com as mesmas regras da mensagem gravada:
// - general: todos os outros (quem está em chamada não ouve os
//   pedaços; recebe só a mensagem final, como pendente normal);
// - private: central<->colaborador (colaborador só p/ a central,
//   central p/ colaborador pelo nome, online ou offline);
// - group: selecionados ONLINE pelo nome (isolamento total: só os
//   recipientKeys veem a mensagem final; selecionado ocupado não
//   ouve os pedaços, mas continua destinatário da mensagem).
function resolveNearLiveDestination(sender, destination) {
  const err = (code, message) => ({ error: { code, message } });
  if (userCall.has(sender.id))
    return err("sender_busy",
      "você está em uma chamada; quase ao vivo é do modo mensagem, fora de chamada");
  const freeOnlineIds = (ids) => ids.filter((id) =>
    id !== sender.id && presence.has(id) && !userCall.has(id));
  if (destination.scope === "general") {
    const resolvedGroups = resolveChannelGroups(sender,
      destination.groups ?? destination.channelGroups ??
      destination.group ?? destination.channelGroup);
    if (resolvedGroups.error) return resolvedGroups;
    const channels = resolvedGroups.groups;
    const memberIds = [...presence.entries()]
      .filter(([id, p]) => p.role === "operator" ||
        groupsIntersect(channels, identityGroups(identityOf(id))))
      .map(([id]) => id);
    return { scope: "general", recipient: null, recipientNormalized: null,
      recipientRole: null, recipientKeys: null, recipients: [],
      channelGroups: channels, channelGroupLabels: groupLabels(channels),
      beep: beepForGroups(channels),
      recipientIds: freeOnlineIds(memberIds) };
  }
  if (destination.scope === "private") {
    const toRaw = String(destination.to || "").trim()
      .replace(/\s+/g, " ").slice(0, 30);
    const toNormalized = normalizeName(toRaw);
    if (sender.role === "collaborator") {
      if (toNormalized && !["operator", "central"].includes(toNormalized))
        return err("private_recipient_not_allowed",
          "mensagem privada é só central<->colaborador: use scope general, " +
          "group com selecionados ou to=operator para falar com a central");
      const groupCheck = validateIndividualGroupSelection(sender,
        "operator", null,
        destination.groups ?? destination.channelGroups ??
        destination.group ?? destination.channelGroup);
      if (groupCheck.error) return groupCheck;
      const operatorIds = [...presence.entries()]
        .filter(([id, p]) => p.role === "operator").map(([id]) => id);
      return { scope: "private", recipient: "Central",
        recipientNormalized: null, recipientRole: "operator",
        recipientKeys: null, recipients: [],
        recipientIds: freeOnlineIds(operatorIds) };
    }
    // Central -> colaborador pelo nome (online ou offline, como a
    // mensagem privada gravada; offline recebe a final na fila).
    if (!toNormalized)
      return err("invalid_recipient",
        "informe destination.to com o nome do colaborador");
    if (["operator", "central", "general", "geral", "all"].includes(toNormalized) ||
        toNormalized === sender.normalized)
      return err("invalid_recipient",
        "a central não envia mensagem privada para si mesma nem para o geral");
    const groupCheck = validateIndividualGroupSelection(sender,
      "collaborator", toNormalized,
      destination.groups ?? destination.channelGroups ??
      destination.group ?? destination.channelGroup);
    if (groupCheck.error) return groupCheck;
    const ids = [...presence.entries()]
      .filter(([, p]) => p.role === "collaborator" &&
        normalizeName(p.name) === toNormalized)
      .map(([id]) => id);
    return { scope: "private", recipient: toRaw,
      recipientNormalized: toNormalized, recipientRole: "collaborator",
      recipientKeys: null, recipients: [],
      recipientIds: freeOnlineIds(ids) };
  }
  // group: participantes selecionados online, pelo nome.
  const participants = destination.participants;
  if (!Array.isArray(participants) || !participants.length ||
      participants.length > 50 ||
      participants.some((n) => typeof n !== "string" || !n.trim()))
    return err("invalid_participants",
      "destination.participants deve ser uma lista de nomes de pessoas online");
  const byKey = new Map(); // identityKey -> { name, role, normalized, key, ids }
  for (const rawName of participants) {
    const wanted = normalizeName(rawName);
    const matches = new Map();
    for (const [id, p] of presence) {
      const normalized = normalizeName(p.name);
      const hit = (wanted === "operator" || wanted === "central")
        ? p.role === "operator" : normalized === wanted;
      if (!hit) continue;
      const key = identityKey(p.role, normalized);
      if (key === sender.key) continue; // remetente não é destinatário
      const entry = matches.get(key) ||
        { name: p.name, role: p.role, normalized, key, ids: [] };
      entry.ids.push(id);
      matches.set(key, entry);
    }
    if (!matches.size)
      return err("participant_offline",
        `"${String(rawName).trim().slice(0, 30)}" não está online; ` +
        "grupo do quase ao vivo é de selecionados online");
    if (matches.size > 1)
      return err("ambiguous_participant",
        `mais de uma identidade online com o nome "${String(rawName).trim().slice(0, 30)}"`);
    const [entry] = matches.values();
    if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
  }
  if (!byKey.size)
    return err("invalid_participants",
      "selecione pelo menos uma pessoa online (além de você)");
  const recipients = [...byKey.values()].map(({ ids, ...rest }) => rest);
  return { scope: "group", recipient: null, recipientNormalized: null,
    recipientRole: null,
    recipientKeys: recipients.map((r) => r.key), recipients,
    recipientIds: freeOnlineIds(
      [...byKey.values()].flatMap((entry) => entry.ids)) };
}

// Fim do quase ao vivo: monta o WAV dos pedaços e cria a mensagem
// NORMAL no histórico — mesmas regras da gravada (validade de
// autoplay de 2 h, TTL do áudio, fila offline, receipts por
// destinatário, replay, cancelamento enquanto ninguém ouviu).
// Quem ouviu os pedaços já entra com receipt delivered; confirma
// played pela API existente ao terminar de tocar, e o cliente
// suprime o autoplay duplicado pelo messageId/nearLiveTxId.
function createNearLiveMessage(session, pcm) {
  const id = crypto.randomUUID();
  const file = `${id}.wav`; // nome gerado pelo servidor
  const wav = Buffer.concat([audit.wavHeader(pcm.length), pcm]);
  fs.mkdirSync(store.MESSAGES_DIR, { recursive: true });
  fs.writeFileSync(path.join(store.MESSAGES_DIR, file), wav);
  const now = new Date();
  const receipts = {};
  for (const [key, who] of session.heardKeys)
    receipts[key] = { name: who.name, role: who.role,
      deliveredAt: now.toISOString(), playedAt: null };
  const durationSec = Math.round((pcm.length / 32000) * 10) / 10;
  const message = store.addMessage({
    id,
    kind: "message",
    recado: false,
    scope: session.scope,
    sender: { id: session.sender.id, name: session.sender.name,
      role: session.sender.role, normalized: session.sender.normalized,
      groups: session.sender.groups || [] },
    channelGroups: session.channelGroups || [],
    recipient: session.recipient,
    recipientNormalized: session.recipientNormalized,
    recipientRole: session.recipientRole,
    recipientKeys: session.recipientKeys,
    recipients: session.recipients,
    nearLive: true,
    nearLiveTxId: session.txId,
    durationSec,
    receipts,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + voiceTtlMs()).toISOString(),
    sizeBytes: wav.length,
    mime: "audio/wav",
    status: aggregateStatus({ receipts }),
    deliveredAt: Object.keys(receipts).length ? now.toISOString() : null,
    playedAt: null, cancelledAt: null, expiredAt: null,
    file,
  });
  if (session.recipientRole === "collaborator" && session.recipientNormalized)
    store.upsertKnownName(session.recipient, session.recipientNormalized, null);
  appendMessageAudit({
    type: "near-live-message", startedAt: now.toISOString(),
    messageId: id, kind: "message", scope: session.scope,
    sender: { name: session.sender.name, role: session.sender.role },
    recipient: session.scope === "group"
      ? { names: session.recipients.map((r) => r.name) }
      : { name: session.recipient, role: session.recipientRole },
    heardNearLive: [...session.heardKeys.values()].map((w) => w.name),
    durationSec, createdAt: now.toISOString(),
  });
  // Evento da mensagem final p/ destinatários online. Quem estava
  // online e livre ouve na hora (se já ouviu os pedaços, o cliente
  // suprime o duplicado pelo messageId/nearLiveTxId). Quem estava
  // ocupado em chamada NÃO ouve depois: é áudio perdido, só aviso
  // e lista manual. Offline nem recebe evento; ao entrar, só resumo.
  for (const targetId of onlineRecipientIds(message)) {
    const identity = identityOf(targetId);
    // Livre recebe "live" mesmo se ouviu pedaços: cliente suprime
    // se completou; se o quase ao vivo falhou no meio, a final toca.
    const delivery = !userCall.has(targetId) ? "live" : "missed";
    pushEvent("voice-message-pending",
      { message: messageSummaryForDelivery(message, identity, delivery) },
      { to: targetId });
  }
  pushMessageStatus(message);
  const senderIdentity = identityOf(session.sender.id) || {
    id: session.sender.id, name: session.sender.name,
    role: session.sender.role, normalized: session.sender.normalized,
    key: session.sender.key,
  };
  return { ...message, summary: messageSummaryFor(message, senderIdentity) };
}

const nearLive = new NearLiveManager({
  enabled: nearLiveEnabled,
  chunkMs: nearLiveChunkMs,
  bufferMs: nearLiveBufferMs,
  idleMs: nearLiveIdleMs,
  maxSessionMs: nearLiveMaxSessionMs,
  resolveDestination: resolveNearLiveDestination,
  sendCapable: (userId, obj) =>
    relay.sendJsonToUser(userId, obj, { nearLiveOnly: true }),
  sendUser: (userId, obj) => relay.sendJsonToUser(userId, obj),
  identityOf,
  finalize: createNearLiveMessage,
});

// Relay de voz: o estado de floor/chamada daqui decide quem ouve;
// o cliente nunca informa escopo (ver src/audio-relay.js).
const relay = new AudioRelay({
  userForToken(token) {
    const userId = sessions.get(token);
    // Identidade completa (nome normalizado + chave): o quase ao
    // vivo usa p/ receipts/isolamento; o relay só usa id/name/role.
    return userId && presence.has(userId) ? identityOf(userId) : null;
  },
  nearLiveConfig,
  privateCallRingConfig,
  // Capacidade declarada no auth do WS (v1.6.0): privateCallRing
  // fica na presença da sessão e decide se a próxima privada toca
  // ou entra direto. nearLive continua só na conexão (relay).
  onCapabilities(userId, capabilities) {
    const p = presence.get(userId);
    if (!p || !capabilities) return;
    p.capabilities = { ...(p.capabilities || {}),
      privateCallRing: capabilities.privateCallRing === true };
  },
  onNearLiveMessage(user, msg, reply) {
    nearLive.handle(user, msg, reply);
  },
  onAudioDisconnect(userId) {
    nearLive.userGone(userId);
  },
  publicUser,
  floorOf(userId) {
    const call = currentCallOf(userId);
    if (call) {
      // Tocando (ringing) ninguém transmite: áudio só após o aceite.
      if (call.state === "ringing") return null;
      // Dentro de chamada o áudio só sai com o floor da sessão e
      // com as chamadas ligadas — vale também no modo message.
      if (!callsEnabled()) return null;
      const fullDuplex = isFullDuplexCall(call);
      // Full-duplex: os dois participantes transmitem ao mesmo
      // tempo, sem floor exclusivo. Grupo/3 pessoas: só o speaker.
      if (!fullDuplex && call.speaker !== userId) return null;
      if (fullDuplex && !call.participants.has(userId)) return null;
      touchCall(call); // falar conta como atividade (timeout)
      const peerId = call.type === "individual"
        ? [...call.participants.keys()].find((id) => id !== userId) || null
        : null;
      return {
        scope: call.legacyPrivate ? "private" : call.type,
        callId: call.id,
        audioMode: callAudioMode(call),
        fullDuplex,
        peerId,
        participants: [...call.participants.values()]
          .map((u) => ({ id: u.id, name: u.name, role: u.role })),
      };
    }
    // Fora de chamada: só o floor geral dos modos live/hybrid.
    // No modo message nenhum frame é repassado (defesa em
    // profundidade; o ptt/start geral também não concede).
    if (!liveEnabled()) return null;
    return speaker === userId
      ? { scope: "general", channelGroups: speakerGroups,
          channelGroupLabels: groupLabels(speakerGroups),
          beep: beepForGroups(speakerGroups) } : null;
  },
  // Motivo da rejeição p/ log do relay (frame fora de chamada no
  // modo message é o caso novo: canal aberto, mas sem sessão).
  floorRejectionReason(userId) {
    const call = currentCallOf(userId);
    if (call && call.state === "ringing")
      return "chamada privada tocando (áudio só após o aceite)";
    if (call) return callsEnabled()
      ? "sem floor na chamada" : "chamadas desligadas (SENTINELA_CALLS=0)";
    return liveEnabled()
      ? "sem floor"
      : "fora de chamada no modo mensagem (frame rejeitado)";
  },
  recipientsOf(userId, floor) {
    // Destinatários decididos pelo servidor a partir da sessão:
    // grupo = outros participantes; individual/privado = só o par.
    if (floor.callId) {
      const call = calls.get(floor.callId);
      if (!call || call.state === "ringing" ||
          !call.participants.has(userId)) return [];
      return [...call.participants.keys()].filter((id) => id !== userId);
    }
    // Geral: só membros do(s) grupo(s) do floor (+ central), fora
    // de chamada. Isolamento igual ao da mensagem geral.
    return [...presence.entries()]
      .filter(([id, person]) => id !== userId && !userCall.has(id) &&
        (person.role === "operator" ||
          groupsIntersect(floor.channelGroups || speakerGroups,
            identityGroups(identityOf(id)))))
      .map(([id]) => id);
  },
  touchPresence(userId) {
    const p = presence.get(userId);
    if (p) p.lastSeen = Date.now();
  },
  // Handshake/prontidão: WS autenticado = audioReady; última conexão
  // fechada = sem canal pronto. Se estiver em chamada, os
  // participantes recebem call-updated com o novo audioReady.
  onAudioReady(userId, ready) {
    const p = presence.get(userId);
    if (!p || p.audioReady === ready) return;
    p.audioReady = ready;
    const call = currentCallOf(userId);
    if (call) {
      logCallReadiness(call, ready
        ? `${p.name} confirmou áudio pronto`
        : `${p.name} ficou sem canal de áudio pronto`);
      pushCallEvent("call-updated", call);
    }
  },
  callSummaryFor(userId) {
    return callSummary(currentCallOf(userId));
  },
});
let seq = 0;                // sequência dos eventos
const eventLog = [];        // últimos eventos (para long-polling)
const waiters = new Set();  // requisições de poll aguardando

// ---------- eventos ----------
// `to` pode ser um userId ou lista de userIds (evento privado: só o par).
function pushEvent(type, data = {}, { to = null, except = null } = {}) {
  const recipients = to == null ? null : (Array.isArray(to) ? to : [to]);
  // _to/_except internos: o payload pode ter campo próprio `to`
  // (ex.: destinatário do toque, v1.6.0) sem quebrar o roteamento.
  const event = { seq: ++seq, ts: new Date().toISOString(), type,
    ...data, _to: recipients, _except: except };
  eventLog.push(event);
  if (eventLog.length > 500) eventLog.splice(0, eventLog.length - 500);
  // id: = seq, para o EventSource mandar Last-Event-ID ao reconectar
  // e o servidor reentregar o que se perdeu na queda (ver GET /events).
  const payload = `id: ${event.seq}\ndata: ${JSON.stringify(publicEvent(event))}\n\n`;
  for (const [id, p] of presence) {
    if (recipients && !recipients.includes(id)) continue;
    if (except && id === except) continue;
    for (const res of p.sse) res.write(payload);
  }
  for (const w of [...waiters]) w();
  return event;
}
function publicEvent({ _to, _except, ...rest }) { return rest; }
function eventsFor(userId, cursor) {
  return eventLog
    .filter((e) => e.seq > cursor &&
      (!e._to || e._to.includes(userId)) && e._except !== userId)
    .map(publicEvent);
}

// ---------- presença / status ----------
function statusOf(userId) {
  const call = currentCallOf(userId);
  // Individual mantém o status público legado "private" (ocupado, sem
  // revelar com quem); grupo tem status próprio "group".
  if (call) return call.type === "group" ? "group" : "private";
  if (speaker === userId) return "speaking";
  return "online";
}
function publicUser(id) {
  const p = presence.get(id);
  // busy (v1.3.0): em qualquer chamada. Não revela com quem nem os
  // participantes de chamada alheia — só o selo Ocupado.
  const groups = p.role === "operator" ? allGroupIds()
    : (sanitizeGroups(p.groups).length ? sanitizeGroups(p.groups)
      : allGroupIds());
  return p ? { id, name: p.name, role: p.role, status: statusOf(id),
    groups, groupLabels: groupLabels(groups),
    busy: userCall.has(id), audioReady: !!p.audioReady,
    // v1.6.0 (aditivo): capacidade declarada da sessão. Não revela
    // com quem a pessoa está (tocando ou em chamada): só o busy.
    capabilities: { privateCallRing: !!p.capabilities?.privateCallRing } } : null;
}
function usersOnline() {
  // Defesa: nunca listar a mesma identidade (papel + nome
  // normalizado) duas vezes; vale a sessão vista mais recentemente.
  const byIdentity = new Map();
  for (const [id, p] of presence) {
    const key = identityKey(p.role, normalizeName(p.name));
    const prev = byIdentity.get(key);
    if (!prev || p.lastSeen >= presence.get(prev).lastSeen)
      byIdentity.set(key, id);
  }
  return [...byIdentity.values()].map(publicUser);
}
function pushStatus(userId) {
  const u = publicUser(userId);
  if (u) pushEvent("user-status", { user: u });
}

// ---------- chamadas em grupo e individual ----------
// Uma sessão por pessoa, mas VÁRIOS grupos simultâneos (subconjuntos
// diferentes, v1.3.0). Grupo sem lista: todos os presentes livres.
// Grupo com participantIds: só escolhidos (+ quem iniciou). Quem
// entra na sala NÃO entra em grupo existente. Individual: só o par
// recebe eventos/áudio; terceiro só vê busy/status ocupado, sem
// participantes alheios. Colaborador nunca interrompe ocupado
// (call-waiting discreto + recado); a central interrompe qualquer
// chamada (join/pull). A privada antiga é individual legada:
// mesmo isolamento, eventos private-* e campos operator/target.
function participantSnapshot(userId) {
  const p = presence.get(userId);
  if (!p) return null;
  const groups = p.role === "operator" ? allGroupIds()
    : (sanitizeGroups(p.groups).length ? sanitizeGroups(p.groups)
      : allGroupIds());
  return { id: userId, name: p.name, role: p.role, groups,
    groupLabels: groupLabels(groups) };
}
function callSummary(call, extra = {}) {
  if (!call) return null;
  const participants = [...call.participants.values()].map((u) => {
    const current = participantSnapshot(u.id) || u;
    return { id: current.id, name: current.name, role: current.role,
      audioReady: !!presence.get(u.id)?.audioReady };
  });
  const summary = {
    id: call.id,
    type: call.type, // "group" | "individual"
    startedBy: { ...call.startedBy },
    startedAt: call.startedAt,
    participants,
    // No full-duplex não há speaker exclusivo: speaker fica null
    // p/ cliente antigo não achar que o outro tomou o canal.
    speaker: isFullDuplexCall(call) ? null : call.speaker,
    // v1.7.0 (aditivo): cliente novo abre o microfone sozinho na
    // individual de 2 pessoas; grupo continua apertando p/ falar.
    audioMode: callAudioMode(call),
    fullDuplex: isFullDuplexCall(call),
    requiresPtt: !isFullDuplexCall(call) && call.state !== "ringing",
    openMicParticipantIds: isFullDuplexCall(call)
      ? [...call.participants.keys()] : [],
    // v1.3.0: quem foi selecionado na criação (grupo com lista =
    // escolhidos + starter; sem lista = presentes livres; individual
    // = o par). Participantes atuais podem mudar depois.
    selectedParticipantIds: [...(call.selectedParticipantIds || [])],
    channelGroups: call.channelGroups || [],
    channelGroupLabels: groupLabels(call.channelGroups || []),
    beep: call.channelGroups?.length ? beepForGroups(call.channelGroups) : null,
    ...extra,
  };
  // v1.6.0 (aditivo): estado da sessão. Grupo e individual legada
  // direta nascem "active"; privada p/ quem declarou a capacidade
  // nasce "ringing" e só vira "active" no aceite.
  summary.state = call.state || "active";
  summary.ringing = summary.state === "ringing";
  if (call.type === "individual") {
    summary.caller = participantSnapshot(call.callerId) ||
      (call.callerId ? { id: call.callerId, name: call.callerName,
        role: call.callerRole } : { ...call.startedBy });
    summary.recipient = participantSnapshot(call.recipientId) ||
      (call.recipientId ? { id: call.recipientId, name: call.recipientName,
        role: call.recipientRole } : null);
    summary.callerId = call.callerId || call.startedBy.id;
    summary.recipientId = call.recipientId || null;
    summary.priority = !!call.priority;
    summary.priorityLevel = call.priority ? "high" : "normal";
    if (summary.ringing || call.ringStartedAt) {
      summary.ringStartedAt = call.ringStartedAt || call.startedAt;
      summary.ringTimeoutMs = call.ringTimeoutMs || null;
      summary.timeoutMs = call.ringTimeoutMs || null;
      summary.ringExpiresAt = call.ringExpiresAt || null;
      summary.expiresAt = call.ringExpiresAt || null;
    }
    if (call.acceptedAt) summary.acceptedAt = call.acceptedAt;
    if (call.ringOutcome) summary.ringOutcome = call.ringOutcome;
  }
  if (call.legacyPrivate) {
    // Campos legados da chamada privada central->colaborador.
    summary.operator = publicUser(call.operatorId) ||
      { id: call.operatorId, name: call.operatorName, role: "operator" };
    summary.target = publicUser(call.targetId) ||
      { id: call.targetId, name: call.targetName, role: "collaborator" };
    summary.deliveredAt = call.deliveredAt;
  } else if (call.deliveredAt) {
    summary.deliveredAt = call.deliveredAt;
  }
  return summary;
}
// Resumo no campo legado privateCall: só a chamada privada antiga
// aparece nele; sessões novas vão no campo `call`.
function legacyPrivateSummary(call) {
  return call && call.legacyPrivate ? callSummary(call) : null;
}
function currentCallOf(userId) {
  const id = userCall.get(userId);
  return id ? calls.get(id) || null : null;
}
function activeGroupCalls() {
  return [...calls.values()].filter((call) => call.type === "group");
}
function activeGroupCall() {
  return activeGroupCalls()[0] || null;
}
function touchCall(call) { call.lastActivityAt = Date.now(); }
function callParticipantIds(call) { return [...call.participants.keys()]; }

// Log do servidor (sem segredos): quem está sem canal pronto numa
// chamada é a causa clássica de "não ouvi nada".
function logCallReadiness(call, note) {
  const notReady = [...call.participants.values()]
    .filter((u) => !presence.get(u.id)?.audioReady)
    .map((u) => u.name);
  console.log(`[chamada] ${call.type} ${call.id.slice(0, 8)}: ${note}; ` +
    (notReady.length
      ? `sem áudio pronto: ${notReady.join(", ")}`
      : "todos com áudio pronto"));
}

// Evento da sessão: grupo vai para todos os participantes;
// individual, só para o par. `to` explícito sobrescreve (ex.: quem
// acabou de sair recebe o próprio call-ended).
function pushCallEvent(type, call, extra = {}, to = null) {
  return pushEvent(type, { call: callSummary(call), ...extra },
    { to: to || callParticipantIds(call) });
}
function pushLegacyFloor(call) {
  if (!call.legacyPrivate) return;
  pushEvent("private-floor", { callId: call.id, speaker: call.speaker },
    { to: [call.operatorId, call.targetId] });
}

function persistCallLog(call, patch = {}) {
  store.updateCallLog(call.id, {
    type: call.type,
    startedBy: { ...call.startedBy },
    // Participantes = todos que participaram em algum momento;
    // finalParticipants = quem estava ao encerrar (patch no fim).
    participants: [...call.everParticipants.values()]
      .map((u) => ({ id: u.id, name: u.name, role: u.role })),
    // v1.3.0 (auditoria, só operador): seleção inicial, mudanças de
    // participantes e interrupções da central.
    selectedParticipantIds: [...(call.selectedParticipantIds || [])],
    participantChanges: [...(call.participantChanges || [])],
    interruptions: [...(call.interruptions || [])],
    // v1.6.0 (auditoria do toque): estado, prioridade e desfecho
    // ringing/accepted/rejected/timeout/cancelled/interrupted.
    state: call.state || "active",
    priority: !!call.priority,
    caller: call.callerId ? { id: call.callerId, name: call.callerName,
      role: call.callerRole } : null,
    recipient: call.recipientId ? { id: call.recipientId,
      name: call.recipientName, role: call.recipientRole } : null,
    ringStartedAt: call.ringStartedAt || null,
    ringTimeoutMs: call.ringTimeoutMs || null,
    ringExpiresAt: call.ringExpiresAt || null,
    acceptedAt: call.acceptedAt || null,
    ringOutcome: call.ringOutcome || null,
    ringEvents: [...(call.ringEvents || [])],
    ...patch,
  });
}

function recordParticipantChange(call, action, userId, byId, reason = null) {
  const user = participantSnapshot(userId) ||
    call.everParticipants.get(userId) || { id: userId, name: "?", role: "collaborator" };
  const by = byId ? (participantSnapshot(byId) ||
    call.everParticipants.get(byId) || { id: byId, name: "?", role: "collaborator" }) : null;
  call.participantChanges.push({
    at: new Date().toISOString(), action,
    user: { id: user.id, name: user.name, role: user.role },
    by: by ? { id: by.id, name: by.name, role: by.role } : null,
    ...(reason ? { reason } : {}),
  });
}

function addCallParticipant(call, userId, { byId = null, reason = null,
    recordChange = true } = {}) {
  const snapshot = participantSnapshot(userId);
  if (!snapshot) return false;
  const wasFullDuplex = isFullDuplexCall(call);
  clearGeneralFloorFor([userId]);
  call.participants.set(userId, snapshot);
  if (wasFullDuplex && !isFullDuplexCall(call)) {
    // Central entrou na ligação de 2 pessoas: vira conversa de 3,
    // microfones abertos fecham e volta um falante por vez.
    call.speaker = null;
    for (const id of callParticipantIds(call))
      relay.endTransmission(id, "audio-mode-changed");
  }
  call.everParticipants.set(userId, snapshot);
  userCall.set(userId, call.id);
  touchCall(call);
  if (recordChange) recordParticipantChange(call, "added", userId, byId, reason);
  persistCallLog(call);
  return true;
}

// Aviso discreto ao ocupado: NÃO interrompe áudio nem floor; só
// informa quem está chamando (e o grupo, quando houver).
function pushCallWaiting(fromId, targetId, kind, callId = null) {
  const from = publicUser(fromId);
  if (!from || !presence.has(targetId)) return;
  pushEvent("call-waiting", {
    from, kind,
    ...(callId ? { callId } : {}),
    message: `${from.name} está chamando`,
  }, { to: targetId });
}

// Interrupção da central: aviso claro aos envolvidos. mode "join" =
// central entrou na chamada do alvo; "pull" = alvo puxado p/ outra
// chamada (grupo/individual). callId = chamada de destino.
function pushCallInterrupted({ byId, targetId, fromCallId = null,
    toCallId, mode, recipients }) {
  const by = publicUser(byId) || participantSnapshot(byId);
  const target = publicUser(targetId) || participantSnapshot(targetId);
  const ids = [...new Set((recipients || []).filter((id) => presence.has(id)))];
  if (!ids.length) return;
  pushEvent("call-interrupted", {
    mode, by, target,
    callId: toCallId, fromCallId, toCallId,
    message: mode === "join"
      ? `${by?.name || "Central"} entrou na chamada`
      : `${by?.name || "Central"} interrompeu a chamada de ${target?.name || "você"}`,
  }, { to: ids });
}

function recordInterruption(callsToLog, entry) {
  for (const call of callsToLog) {
    if (!call) continue;
    if (!call.interruptions.some((i) => i.at === entry.at &&
        i.by?.id === entry.by?.id && i.target?.id === entry.target?.id &&
        i.fromCallId === entry.fromCallId && i.toCallId === entry.toCallId &&
        i.mode === entry.mode))
      call.interruptions.push(entry);
    persistCallLog(call);
  }
}
function interruptionEntry(byId, targetId, fromCallId, toCallId, mode) {
  const by = participantSnapshot(byId) || { id: byId, name: "Central", role: "operator" };
  const target = participantSnapshot(targetId) ||
    { id: targetId, name: "?", role: "collaborator" };
  return {
    at: new Date().toISOString(),
    by: { id: by.id, name: by.name, role: by.role },
    target: { id: target.id, name: target.name, role: target.role },
    fromCallId: fromCallId || null, toCallId, mode,
  };
}

// Ao sair/encerrar chamada: recado represado toca (foi deixado de
// propósito); mensagem normal que chegou durante a chamada é áudio
// perdido e NÃO toca — só o resumo discreto de não ouvidas.
function deliverPendingAfterCall(userIds) {
  for (const userId of [...new Set(userIds || [])]) {
    if (!presence.has(userId) || userCall.has(userId)) continue;
    const identity = identityOf(userId);
    const pending = pendingMessagesForIdentity(identity);
    const unreadSummary = unreadSummaryForIdentity(identity);
    if (pending.length || unreadSummary.count)
      pushEvent("voice-messages-pending",
        { messages: pending,
          expiredSummary: expiredSummaryForIdentity(identity),
          unreadSummary },
        { to: userId });
  }
}

// Libera o floor geral de quem entra em chamada (prioridade da
// chamada sobre o canal geral, como no privado antigo).
function clearGeneralFloorFor(userIds) {
  if (speaker && userIds.includes(speaker)) {
    const previous = speaker;
    speaker = null;
    speakerGroups = [];
    relay.endTransmission(previous, "preempted");
    pushEvent("floor", { speaker: null });
    pushStatus(previous);
  }
}


// ---------- chamada privada com toque / ringing (v1.6.0) ----------
// A sessão individual nasce "ringing" só quando o destinatário
// declarou capabilities.privateCallRing (join/heartbeat/auth WS) e
// o recurso está ligado. Quem chamou e quem recebe ficam ocupados
// (userCall) durante o toque — terceiro vê só busy/Ocupado e recebe
// target_busy, sem evento de toque nem áudio. Floor/áudio só após
// o aceite. Sem capacidade (legado) ou com interrupção explícita
// da central, a sessão nasce "active" e entra direto, como antes.
function hasPrivateCallRing(userId) {
  return privateCallRingEnabled() &&
    !!presence.get(userId)?.capabilities?.privateCallRing;
}
function ringPayload(call, extra = {}) {
  const caller = participantSnapshot(call.callerId) ||
    { id: call.callerId, name: call.callerName, role: call.callerRole };
  const recipient = participantSnapshot(call.recipientId) ||
    { id: call.recipientId, name: call.recipientName, role: call.recipientRole };
  return {
    call: callSummary(call),
    // sessionId é o id da sessão de chamada (mesmo de call.id);
    // callId repetido p/ cliente que já usa esse nome.
    sessionId: call.id, callId: call.id,
    state: call.state || "active",
    ringing: call.state === "ringing",
    from: caller, caller,
    to: recipient, target: recipient, recipient,
    priority: !!call.priority,
    priorityLevel: call.priority ? "high" : "normal",
    timeoutMs: call.ringTimeoutMs || null,
    ringTimeoutMs: call.ringTimeoutMs || null,
    expiresAt: call.ringExpiresAt || null,
    ringExpiresAt: call.ringExpiresAt || null,
    ...extra,
  };
}
// Auditoria do toque: ringEvents no callLog (histórico do operador)
// + linha própria no audit.jsonl (filtrada fora das transmissões,
// como os eventos de mensagem). Sem token/segredo.
function recordRingEvent(call, outcome, byId = null, reason = null) {
  const at = new Date().toISOString();
  const by = byId ? (participantSnapshot(byId) ||
    call.everParticipants.get(byId) || { id: byId, name: "?", role: "collaborator" }) : null;
  call.ringEvents = call.ringEvents || [];
  call.ringEvents.push({ at, outcome,
    by: by ? { id: by.id, name: by.name, role: by.role } : null,
    ...(reason ? { reason } : {}) });
  appendMessageAudit({
    type: `private-call-${outcome}`, startedAt: at,
    callId: call.id, sessionId: call.id,
    caller: { id: call.callerId, name: call.callerName, role: call.callerRole },
    recipient: { id: call.recipientId, name: call.recipientName,
      role: call.recipientRole },
    priority: !!call.priority, outcome,
    ...(reason ? { reason } : {}),
  });
}
function clearRingTimer(call) {
  if (call.ringTimer) { clearTimeout(call.ringTimer); call.ringTimer = null; }
}
function scheduleRingTimeout(call) {
  clearRingTimer(call);
  const remaining = Math.max(0,
    Date.parse(call.ringExpiresAt) - Date.now());
  call.ringTimer = setTimeout(() => {
    terminateRingingCall(call, "timeout", { reason: "ring-timeout" });
  }, remaining);
  call.ringTimer.unref();
}
// Aceite (ou ativação por interrupção explícita da central):
// libera floor/áudio e entra no fluxo de sempre (call-started p/
// o par abrir o canal e ouvir; eventos legados se privada antiga).
function activateRingingCall(call, { byId = null, reason = "accepted" } = {}) {
  if (!calls.has(call.id) || call.state !== "ringing") return false;
  clearRingTimer(call);
  call.state = "active";
  call.acceptedAt = new Date().toISOString();
  call.ringOutcome = reason === "accepted" ? "accepted" : "interrupted";
  if (!call.deliveredAt) call.deliveredAt = call.acceptedAt;
  touchCall(call);
  recordRingEvent(call, "accepted", byId, reason);
  persistCallLog(call);
  console.log(`[chamada] individual ${call.id.slice(0, 8)} aceita ` +
    `(${call.callerName} -> ${call.recipientName}` +
    `${call.priority ? ", prioridade da central" : ""})`);
  const ids = callParticipantIds(call);
  pushEvent("call-accepted",
    ringPayload(call, { reason, canLeaveRecado: false }), { to: ids });
  pushCallEvent("call-started", call);
  if (call.legacyPrivate) {
    pushEvent("private-call-incoming", { call: callSummary(call) },
      { to: call.targetId });
    pushEvent("private-call-started", { call: callSummary(call) },
      { to: call.operatorId });
  }
  for (const id of ids) pushStatus(id);
  return true;
}
// Recusa/timeout/cancelamento/interrupção do toque: encerra a
// sessão sem nunca ter liberado áudio, avisa só o par e deixa
// claro p/ quem chamou que dá p/ oferecer recado. Recusa/timeout
// também criam o aviso persistente de não atendimento (v1.7.0).
function terminateRingingCall(call, outcome,
    { byId = null, reason = null, deliverPending = true,
      deliverPendingTo = null } = {}) {
  if (!calls.has(call.id) || call.state !== "ringing") return false;
  clearRingTimer(call);
  const participantIds = callParticipantIds(call);
  const endedAt = new Date().toISOString();
  const durationMs = Date.now() - call.startedAtMs;
  call.state = outcome; // rejected | timeout | cancelled
  call.ringOutcome = outcome;
  call.speaker = null;
  recordRingEvent(call, outcome, byId, reason || outcome);
  calls.delete(call.id);
  for (const id of participantIds)
    if (userCall.get(id) === call.id) userCall.delete(id);
  persistCallLog(call, {
    endedAt, endReason: reason || outcome, durationMs,
    finalParticipants: participantIds.map((id) => {
      const u = call.participants.get(id);
      return { id: u.id, name: u.name, role: u.role };
    }),
  });
  console.log(`[chamada] individual ${call.id.slice(0, 8)} ${outcome} ` +
    `(${call.callerName} -> ${call.recipientName}` +
    `${reason ? `, ${reason}` : ""})`);
  const offerRecado = outcome === "rejected" || outcome === "timeout" ||
    (outcome === "cancelled" && byId !== call.callerId);
  if (offerRecado) {
    const callerKey = identityKey(call.callerRole, normalizeName(call.callerName));
    const recipientKey = identityKey(call.recipientRole,
      normalizeName(call.recipientName));
    ringRecadoGrants.set(`${callerKey}->${recipientKey}`,
      Date.now() + RING_RECADO_GRANT_MS);
  }
  const missedNotice = createMissedCallNotice(call, outcome);
  const eventType = outcome === "rejected" ? "call-rejected"
    : outcome === "timeout" ? "call-timeout" : "call-cancelled";
  pushEvent(eventType, ringPayload(call, {
    reason: reason || outcome, outcome,
    canLeaveRecado: offerRecado, offerRecado,
    recadoFor: offerRecado
      ? { id: call.recipientId, name: call.recipientName,
          role: call.recipientRole } : null,
    missedCallNotice: missedNotice ? missedNotice.summary : null,
    missedCallNoticeText: missedNotice?.text || null,
  }), { to: participantIds });
  pushMissedCallNotice(call, missedNotice);
  if (call.legacyPrivate)
    pushEvent("private-call-ended",
      { call: callSummary(call), reason: reason || outcome },
      { to: participantIds });
  for (const id of participantIds) pushStatus(id);
  if (deliverPending)
    deliverPendingAfterCall(deliverPendingTo || participantIds);
  return true;
}
// Cria a individual decidindo toque x direto num lugar só:
// toca se o destinatário declarou a capacidade; forceDirect é a
// interrupção explícita da central (urgente/pull/join), que nunca
// espera aceite. Prioridade indicada = quem chama é a central.
function createIndividualCall({ starterId, targetId,
    legacyPrivate = false, forceDirect = false }) {
  const ringing = !forceDirect && hasPrivateCallRing(targetId);
  return createCall({ type: "individual", starterId,
    participantIds: [starterId, targetId], legacyPrivate,
    operatorId: legacyPrivate ? starterId : null,
    targetId: legacyPrivate ? targetId : null,
    selectedParticipantIds: [starterId, targetId],
    state: ringing ? "ringing" : "active",
    callerId: starterId, recipientId: targetId,
    priority: presence.get(starterId)?.role === "operator" });
}

function createCall({ type, starterId, participantIds, legacyPrivate = false,
    operatorId = null, targetId = null, selectedParticipantIds = null,
    state = "active", callerId = null, recipientId = null,
    priority = false, channelGroups = [] }) {
  clearGeneralFloorFor(participantIds);
  const starter = participantSnapshot(starterId);
  const ringing = type === "individual" && state === "ringing";
  const ringTimeoutMs = ringing ? privateCallRingTimeoutMs() : null;
  const resolvedCallerId = type === "individual"
    ? (callerId || starterId) : null;
  const resolvedRecipientId = type === "individual"
    ? (recipientId || participantIds.find((id) => id !== resolvedCallerId) || null)
    : null;
  const call = {
    id: crypto.randomUUID(),
    type,
    legacyPrivate,
    operatorId, operatorName: operatorId ? presence.get(operatorId)?.name : null,
    targetId, targetName: targetId ? presence.get(targetId)?.name : null,
    startedBy: starter,
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    deliveredAt: null,
    speaker: null,
    participants: new Map(),
    everParticipants: new Map(),
    selectedParticipantIds: selectedParticipantIds
      ? [...new Set(selectedParticipantIds)] : [...new Set(participantIds)],
    channelGroups: sanitizeGroups(channelGroups),
    participantChanges: [],
    interruptions: [],
    lastActivityAt: Date.now(),
    // v1.6.0: estado do toque (grupo nasce sempre "active").
    state: ringing ? "ringing" : "active",
    callerId: resolvedCallerId,
    callerName: resolvedCallerId ? presence.get(resolvedCallerId)?.name : null,
    callerRole: resolvedCallerId ? presence.get(resolvedCallerId)?.role : null,
    recipientId: resolvedRecipientId,
    recipientName: resolvedRecipientId
      ? presence.get(resolvedRecipientId)?.name : null,
    recipientRole: resolvedRecipientId
      ? presence.get(resolvedRecipientId)?.role : null,
    priority: type === "individual" ? !!priority : false,
    ringStartedAt: ringing ? new Date().toISOString() : null,
    ringTimeoutMs,
    ringExpiresAt: ringing
      ? new Date(Date.now() + ringTimeoutMs).toISOString() : null,
    ringTimer: null,
    acceptedAt: null,
    ringOutcome: null,
    ringEvents: [],
  };
  calls.set(call.id, call);
  for (const id of participantIds) {
    const snapshot = participantSnapshot(id);
    if (!snapshot) continue;
    call.participants.set(id, snapshot);
    call.everParticipants.set(id, snapshot);
    userCall.set(id, call.id);
  }
  const logEntry = {
    id: call.id,
    type,
    startedBy: { ...starter },
    participants: [...call.everParticipants.values()]
      .map((u) => ({ id: u.id, name: u.name, role: u.role })),
    selectedParticipantIds: [...call.selectedParticipantIds],
    participantChanges: [], interruptions: [],
    state: call.state, priority: call.priority,
    caller: call.callerId ? { id: call.callerId, name: call.callerName,
      role: call.callerRole } : null,
    recipient: call.recipientId ? { id: call.recipientId,
      name: call.recipientName, role: call.recipientRole } : null,
    ringStartedAt: call.ringStartedAt, ringTimeoutMs: call.ringTimeoutMs,
    ringExpiresAt: call.ringExpiresAt, acceptedAt: null,
    ringOutcome: null, ringEvents: [],
    startedAt: call.startedAt, deliveredAt: null,
    endedAt: null, endReason: null, durationMs: null,
  };
  if (legacyPrivate) {
    logEntry.operator = { id: operatorId, name: call.operatorName };
    logEntry.target = { id: targetId, name: call.targetName };
  }
  store.appendCallLog(logEntry);
  logCallReadiness(call,
    `iniciada por ${starter.name} com ${call.participants.size} participante(s)`);
  if (ringing) {
    // Tocando: destinatário recebe o toque (aceitar/recusar), quem
    // chamou vê "chamando". NENHUM call-started/private-incoming
    // antes do aceite — ninguém entra ouvindo muda.
    recordRingEvent(call, "ringing", starterId, "ringing");
    persistCallLog(call);
    scheduleRingTimeout(call);
    console.log(`[chamada] individual ${call.id.slice(0, 8)} tocando ` +
      `(${call.callerName} -> ${call.recipientName}` +
      `${call.priority ? ", prioridade da central" : ""}, ` +
      `timeout ${ringTimeoutMs} ms)`);
    pushEvent("call-ringing", ringPayload(call), { to: call.recipientId });
    pushEvent("call-ringing-state", ringPayload(call), { to: call.callerId });
  } else {
    // Todos os participantes entram ouvindo automaticamente
    // (cliente abre o WS de áudio ao receber call-started).
    pushCallEvent("call-started", call);
    if (legacyPrivate) {
      pushEvent("private-call-incoming", { call: callSummary(call) }, { to: targetId });
      pushEvent("private-call-started", { call: callSummary(call) }, { to: operatorId });
    }
  }
  for (const id of callParticipantIds(call)) pushStatus(id);
  return call;
}

function endCall(call, reason = "ended", { deliverPendingTo = null } = {}) {
  if (!calls.has(call.id)) return;
  // Tocando não "encerra" como chamada ativa: vira o desfecho do
  // toque (timeout/cancelled), sem call-ended e sem áudio liberado.
  if (call.state === "ringing") {
    terminateRingingCall(call,
      reason === "timeout" ? "timeout" : "cancelled",
      { reason, deliverPendingTo });
    return;
  }
  clearRingTimer(call);
  // Full-duplex pode ter duas transmissões abertas: encerra todas.
  for (const id of callParticipantIds(call))
    relay.endTransmission(id, "call-ended");
  call.speaker = null;
  const participantIds = callParticipantIds(call);
  const endedAt = new Date().toISOString();
  const durationMs = Date.now() - call.startedAtMs;
  const summary = callSummary(call, { endedAt, reason, durationMs });
  calls.delete(call.id);
  for (const id of participantIds)
    if (userCall.get(id) === call.id) userCall.delete(id);
  persistCallLog(call, {
    endedAt, endReason: reason, durationMs,
    finalParticipants: participantIds.map((id) => {
      const u = call.participants.get(id);
      return { id: u.id, name: u.name, role: u.role };
    }),
  });
  console.log(`[chamada] ${call.type} ${call.id.slice(0, 8)} encerrada ` +
    `(${reason}) após ${Math.round(durationMs / 100) / 10}s; ` +
    `iniciada por ${call.startedBy.name}, ` +
    `${call.everParticipants.size} participante(s) no total`);
  // Grupo: todos os participantes; individual: só o par.
  pushEvent("call-ended", { call: summary, reason }, { to: participantIds });
  if (call.legacyPrivate)
    pushEvent("private-call-ended", { call: summary, reason },
      { to: [call.operatorId, call.targetId] });
  for (const id of participantIds) pushStatus(id);
  // Recados represados/pendentes tocam ao ficar livre. Quem está
  // sendo puxado p/ outra chamada é excluído por quem chama.
  deliverPendingAfterCall(deliverPendingTo || participantIds);
}

// Sair da sessão sem encerrar para os outros (grupo). Na individual,
// sair encerra (o par fica sozinho). Retorna { ended }.
// Opções (v1.3.0): byId registra a mudança na auditoria; deliverPending
// =false quando a pessoa está sendo puxada p/ outra chamada (recado
// continua represado) ou saindo da sala.
function leaveCall(call, userId, reason = "left",
    { byId = null, deliverPending = true } = {}) {
  if (!call.participants.has(userId)) return { ended: false };
  // Sair enquanto toca: destinatário saindo = recusou; quem chamou
  // saindo = cancelou; puxado pela central = cancelado/interrompido.
  if (call.state === "ringing") {
    const outcome = reason === "interrupted" ? "cancelled"
      : userId === call.recipientId ? "rejected" : "cancelled";
    terminateRingingCall(call, outcome,
      { byId: byId || userId, reason,
        // Quem está saindo/sendo puxado não recebe recado agora;
        // o outro lado, que ficou livre, recebe.
        deliverPendingTo: deliverPending
          ? callParticipantIds(call)
          : callParticipantIds(call).filter((id) => id !== userId) });
    return { ended: true };
  }
  if (call.type === "individual") {
    recordParticipantChange(call, "removed", userId, byId || userId, reason);
    const others = callParticipantIds(call).filter((id) => id !== userId);
    endCall(call, reason,
      { deliverPendingTo: deliverPending ? callParticipantIds(call) : others });
    return { ended: true };
  }
  const summaryBeforeLeave = callSummary(call);
  const wasSpeaker = call.speaker === userId;
  if (wasSpeaker) {
    call.speaker = null;
    relay.endTransmission(userId, "floor-released");
  }
  call.participants.delete(userId);
  if (userCall.get(userId) === call.id) userCall.delete(userId);
  touchCall(call);
  recordParticipantChange(call,
    reason === "removed" || reason === "interrupted" ? "removed" : "left",
    userId, byId || userId, reason);
  persistCallLog(call);
  const remaining = callParticipantIds(call);
  console.log(`[chamada] group ${call.id.slice(0, 8)}: ` +
    `${presence.get(userId)?.name || userId} saiu (${reason}); restam ${remaining.length}`);
  if (!remaining.length) {
    // Grupo vazio encerra; quem saiu recebe o próprio call-ended.
    const endedAt = new Date().toISOString();
    const durationMs = Date.now() - call.startedAtMs;
    const summary = { ...summaryBeforeLeave, speaker: null,
      endedAt, reason: "empty", durationMs };
    calls.delete(call.id);
    persistCallLog(call, { endedAt, endReason: "empty", durationMs,
      finalParticipants: [] });
    pushEvent("call-ended", { call: summary, reason: "empty" }, { to: userId });
    pushStatus(userId);
    if (deliverPending) deliverPendingAfterCall([userId]);
    return { ended: true };
  }
  if (wasSpeaker)
    pushEvent("call-floor",
      { callId: call.id, speaker: null, call: callSummary(call) },
      { to: remaining });
  pushCallEvent("call-updated", call, {}, remaining);
  // Para quem saiu, a sessão dele acabou (o grupo continua p/ outros).
  pushEvent("call-ended",
    { call: callSummary(call), reason, groupContinues: true },
    { to: userId });
  pushStatus(userId);
  if (deliverPending) deliverPendingAfterCall([userId]);
  return { ended: false };
}

// Tira a pessoa da chamada atual (se houver) sem entregar recado
// represado: ela vai entrar em outra chamada em seguida (pull/join
// da central, ou central saindo da própria chamada). Devolve os
// envolvidos da chamada anterior p/ o aviso call-interrupted.
function detachFromCurrentCall(userId, { byId = null, reason = "interrupted" } = {}) {
  const call = currentCallOf(userId);
  if (!call) return { call: null, involvedIds: [] };
  const involvedIds = callParticipantIds(call);
  if (call.type === "group")
    leaveCall(call, userId, reason, { byId: byId || userId, deliverPending: false });
  else
    leaveCall(call, userId, reason, { byId: byId || userId, deliverPending: false });
  return { call, involvedIds };
}

// Puxa o alvo ocupado p/ uma chamada de destino já criada (grupo ou
// individual da central): sai da anterior (individual encerra, grupo
// continua sem ele), entra ouvindo na nova, todos os envolvidos
// recebem call-interrupted {mode:"pull"} e fica na auditoria.
function pullIntoCall(operatorId, targetId, destCall) {
  const fromCall = currentCallOf(targetId);
  if (!fromCall || fromCall.id === destCall.id) return null;
  const fromCallId = fromCall.id;
  const entry = interruptionEntry(operatorId, targetId, fromCallId, destCall.id, "pull");
  recordInterruption([fromCall, destCall], entry);
  const { involvedIds } = detachFromCurrentCall(targetId,
    { byId: operatorId, reason: "interrupted" });
  addCallParticipant(destCall, targetId, { byId: operatorId, reason: "interrupted" });
  // Quem já estava no destino vê a entrada; o puxado entra ouvindo.
  pushCallEvent("call-started", destCall, {}, [targetId]);
  pushCallEvent("call-updated", destCall, {},
    callParticipantIds(destCall).filter((id) => id !== targetId));
  pushStatus(targetId);
  pushCallInterrupted({
    byId: operatorId, targetId, fromCallId, toCallId: destCall.id, mode: "pull",
    recipients: [...involvedIds, ...callParticipantIds(destCall)],
  });
  console.log(`[chamada] central interrompeu (pull) ${presence.get(targetId)?.name} ` +
    `p/ ${destCall.type} ${destCall.id.slice(0, 8)}`);
  return entry;
}

// Central ENTRA na chamada atual do alvo (join): sai da própria
// chamada se estiver em outra, entra ouvindo com floor prioritário
// (grantCallFloor já preempta p/ operador) e avisa os envolvidos.
function operatorJoinCall(operatorId, targetId, destCall) {
  const own = currentCallOf(operatorId);
  const fromCallId = own && own.id !== destCall.id ? own.id : null;
  let ownInvolved = [];
  if (fromCallId) {
    const detached = detachFromCurrentCall(operatorId,
      { byId: operatorId, reason: "interrupted" });
    ownInvolved = detached.involvedIds;
  }
  const entry = interruptionEntry(operatorId, targetId, fromCallId, destCall.id, "join");
  recordInterruption([own && fromCallId ? own : null, destCall], entry);
  // Interrupção explícita da central continua direta: se o destino
  // ainda estava tocando, ativa na hora (sem esperar aceite) e só
  // então a central entra. O par recebe call-accepted + o aviso
  // call-interrupted abaixo — nunca entra muda.
  if (destCall.state === "ringing" && !destCall.participants.has(operatorId))
    activateRingingCall(destCall, { byId: operatorId, reason: "operator-join" });
  addCallParticipant(destCall, operatorId, { byId: operatorId, reason: "operator-join" });
  pushCallEvent("call-started", destCall, {}, [operatorId]);
  pushCallEvent("call-updated", destCall, {},
    callParticipantIds(destCall).filter((id) => id !== operatorId));
  pushStatus(operatorId);
  pushCallInterrupted({
    byId: operatorId, targetId, fromCallId, toCallId: destCall.id, mode: "join",
    recipients: [...ownInvolved, ...callParticipantIds(destCall)],
  });
  console.log(`[chamada] central entrou (join) na chamada ${destCall.type} ` +
    `${destCall.id.slice(0, 8)} de ${presence.get(targetId)?.name}`);
  return entry;
}


// Central puxa alvo ocupado p/ NOVA individual (urgente ou privada
// legada): sai da própria chamada se houver, tira o alvo da dele
// (individual anterior encerra, grupo continua sem ele), cria o par
// (call-started + eventos legados se legacyPrivate) e avisa todos
// os envolvidos com call-interrupted {mode:"pull"}.
function pullToNewIndividual(operatorId, targetId, { legacyPrivate = false } = {}) {
  let ownInvolved = [];
  const own = currentCallOf(operatorId);
  if (own) ownInvolved = detachFromCurrentCall(operatorId,
    { byId: operatorId, reason: "interrupted" }).involvedIds;
  const fromCall = currentCallOf(targetId);
  const fromCallId = fromCall ? fromCall.id : null;
  let involvedIds = [];
  if (fromCall)
    involvedIds = detachFromCurrentCall(targetId,
      { byId: operatorId, reason: "interrupted" }).involvedIds;
  // Puxar é interrupção explícita: direto, sem tocar (mesmo se o
  // alvo declarou privateCallRing).
  const call = createIndividualCall({ starterId: operatorId, targetId,
    legacyPrivate, forceDirect: true });
  if (fromCall) {
    const entry = interruptionEntry(operatorId, targetId, fromCallId, call.id, "pull");
    recordInterruption([fromCall, call], entry);
    pushCallInterrupted({
      byId: operatorId, targetId, fromCallId, toCallId: call.id, mode: "pull",
      recipients: [...ownInvolved, ...involvedIds, operatorId, targetId],
    });
    console.log(`[chamada] central interrompeu (pull urgente) ` +
      `${presence.get(targetId)?.name} p/ individual ${call.id.slice(0, 8)}`);
  }
  return call;
}

// Floor da sessão. Grupo (ou individual com 3 pessoas): um por
// vez; operador preempta. Individual ativa de 2 pessoas
// (full-duplex, v1.7.0): não há floor exclusivo — ptt/start de
// cliente antigo é concedido p/ os dois ao mesmo tempo, sem
// evento call-floor que feche o microfone do outro, e ptt/stop
// não derruba a ligação (quem encerra é /end ou /leave).
function grantCallFloor(call, userId) {
  if (call.state === "ringing") return false; // áudio só após aceite
  touchCall(call);
  if (isFullDuplexCall(call)) {
    call.speaker = null;
    return call.participants.has(userId);
  }
  const isOperator = presence.get(userId)?.role === "operator";
  if (call.speaker && call.speaker !== userId && !isOperator) return false;
  if (call.speaker && call.speaker !== userId)
    relay.endTransmission(call.speaker, "preempted");
  call.speaker = userId;
  pushEvent("call-floor",
    { callId: call.id, speaker: userId, call: callSummary(call) },
    { to: callParticipantIds(call) });
  pushLegacyFloor(call);
  return true;
}
function releaseCallFloor(call, userId) {
  touchCall(call);
  if (isFullDuplexCall(call)) {
    call.speaker = null;
    return; // microfone aberto dos dois lados até encerrar a ligação
  }
  if (call.speaker === userId) {
    call.speaker = null;
    relay.endTransmission(userId, "floor-released");
    pushEvent("call-floor",
      { callId: call.id, speaker: null, call: callSummary(call) },
      { to: callParticipantIds(call) });
    pushLegacyFloor(call);
  }
}
// Nomes legados mantidos para o caminho privado antigo.
const grantPrivateFloor = grantCallFloor;
const releasePrivateFloor = releaseCallFloor;

// Reconexão/reentrada com a mesma identidade (papel + nome
// normalizado): a sessão nova SUBSTITUI a antiga na presença, nas
// chamadas e no floor, sem duplicar na lista. Central e colaborador
// com o mesmo nome são identidades diferentes (papel faz parte da
// chave) e coexistem. O token antigo é invalidado e os canais
// antigos (SSE/áudio) são fechados. Mensagens já são por identidade,
// então a fila/recados seguem para a sessão nova automaticamente.
function replaceSameIdentitySessions(newId) {
  const me = presence.get(newId);
  if (!me) return [];
  const key = identityKey(me.role, normalizeName(me.name));
  const replaced = [];
  for (const [oldId, p] of [...presence]) {
    if (oldId === newId) continue;
    if (identityKey(p.role, normalizeName(p.name)) !== key) continue;
    const call = currentCallOf(oldId);
    if (call) {
      // Migra a participação para a sessão nova (mesma pessoa).
      const snapshot = participantSnapshot(newId);
      const participants = new Map();
      for (const [pid, u] of call.participants)
        participants.set(pid === oldId ? newId : pid,
          pid === oldId ? snapshot : u);
      call.participants = participants;
      call.everParticipants.set(newId, snapshot);
      call.selectedParticipantIds = (call.selectedParticipantIds || [])
        .map((id) => id === oldId ? newId : id);
      if (call.startedBy?.id === oldId) call.startedBy = snapshot;
      if (call.operatorId === oldId) call.operatorId = newId;
      if (call.targetId === oldId) call.targetId = newId;
      if (call.callerId === oldId) call.callerId = newId;
      if (call.recipientId === oldId) call.recipientId = newId;
      if (call.speaker === oldId) call.speaker = null; // floor não migra
      userCall.delete(oldId);
      userCall.set(newId, call.id);
      recordParticipantChange(call, "added", newId, newId, "session-replaced");
      persistCallLog(call);
    }
    // Capacidade declarada sobrevive à reconexão da mesma
    // identidade (a sessão nova pode ainda não ter declarado).
    if (p.capabilities?.privateCallRing)
      me.capabilities = { ...(me.capabilities || {}), privateCallRing: true };
    if (speaker === oldId) { speaker = null; speakerGroups = []; }
    relay.userGone(oldId);
    for (const res of p.sse) { try { res.end(); } catch {} }
    presence.delete(oldId);
    for (const [token, id] of sessions) if (id === oldId) sessions.delete(token);
    replaced.push(oldId);
    console.log(`[presença] ${me.name} (${me.role}) reconectou: ` +
      `sessão antiga substituída, sem duplicar na sala`);
  }
  // Reconectou tocando: reenvia o toque/estado p/ a sessão nova
  // (o timer continua o mesmo; não reinicia o timeout).
  const ringingCall = currentCallOf(newId);
  if (replaced.length && ringingCall?.state === "ringing") {
    if (ringingCall.recipientId === newId)
      pushEvent("call-ringing", ringPayload(ringingCall), { to: newId });
    else if (ringingCall.callerId === newId)
      pushEvent("call-ringing-state", ringPayload(ringingCall), { to: newId });
  }
  return replaced;
}

function removeUser(userId, reason = "left") {
  const p = presence.get(userId);
  if (!p) return;
  const call = currentCallOf(userId);
  // Chamada primeiro (encerra transmissão/floor com a presença ainda
  // válida p/ os resumos), depois fecha o canal de áudio. Tocando:
  // destinatário que some = recusada; quem chamou some = cancelada.
  if (call) leaveCall(call, userId, "peer-left", { deliverPending: false });
  relay.userGone(userId); // encerra transmissão e fecha o canal de áudio
  nearLive.userGone(userId); // cancela quase ao vivo dele, se houver
  presence.delete(userId);
  for (const [token, id] of sessions) if (id === userId) sessions.delete(token);
  if (speaker === userId) { speaker = null; speakerGroups = [];
    pushEvent("floor", { speaker: null, channelGroups: [] }); }
  pushEvent("user-left", { userId, reason });
}

// Presença expirada + timeout de inatividade das chamadas.
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of [...presence]) {
    if (p.sse.size || relay.hasConnection(id)) p.lastSeen = now; // SSE/áudio aberto = presente
    else if (now - p.lastSeen > STALE_MS) removeUser(id, "timeout");
  }
  for (const call of [...calls.values()]) {
    if (call.state === "ringing") {
      // O timer próprio manda; isto é só rede de segurança.
      if (Date.parse(call.ringExpiresAt) <= now)
        terminateRingingCall(call, "timeout", { reason: "ring-timeout" });
      continue;
    }
    if (now - call.lastActivityAt > privateTimeoutMs()) endCall(call, "timeout");
  }
  sweepMessages(); // expira mensagens de voz vencidas (apaga o áudio)
  audit.sweepRecordings(); // retenção das gravações (no máx. 1x/hora)
}, 1000).unref();

// ---------- HTTP helpers ----------
function send(res, status, body, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": type,
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Recipient-Name, X-Duration-Sec, X-Sentinela-Protocol",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}
function fail(res, status, code, message, extra = {}) {
  send(res, status, { error: { code, message, ...extra } });
}
// Recusa padrão do ao vivo no modo message (código próprio para o
// cliente saber que não é erro dele: é configuração do servidor).
function failLiveDisabled(res, what) {
  return fail(res, 403, "live_disabled",
    `${what} desativado: o servidor está no modo mensagem de voz ` +
    `(SENTINELA_MODE=message). Grave e envie uma mensagem de voz` +
    (callsEnabled() ? " ou inicie uma chamada em grupo/individual." : "."),
    { communicationMode: communicationMode() });
}
// Chamadas desligadas por SENTINELA_CALLS=0 (código próprio).
function failCallsDisabled(res) {
  return fail(res, 403, "calls_disabled",
    "chamadas em grupo/individual desativadas neste servidor " +
    "(SENTINELA_CALLS=0); use mensagem de voz gravada.",
    { communicationMode: communicationMode() });
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
  });
}
// Corpo binário (áudio) com limite rígido: passou do máximo, descarta
// o restante e sinaliza tooLarge sem guardar nada em memória além do teto.
function readBinary(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, tooLarge = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { tooLarge = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on("end", () => resolve({ buffer: Buffer.concat(chunks), size, tooLarge }));
    req.on("error", () => resolve({ buffer: Buffer.alloc(0), size, tooLarge }));
  });
}
function auth(req, url) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token");
  const userId = token && sessions.get(token);
  return userId && presence.has(userId) ? userId : null;
}

const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = `${req.method} ${url.pathname}`;

  if (req.method === "OPTIONS") return send(res, 204, "");

  // Cliente web de referência (usa as mesmas APIs)
  if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const full = path.join(PUBLIC, file);
    if (!full.startsWith(PUBLIC) || !fs.existsSync(full)) return fail(res, 404, "not_found", "arquivo não encontrado");
    return send(res, 200, fs.readFileSync(full), MIME[path.extname(full)] || "text/plain");
  }

  // ----- APIs públicas -----
  if (route === "GET /api/v1/health")
    return send(res, 200, { ok: true, version: VERSION,
      protocolVersion: PROTOCOL_VERSION, communicationMode: communicationMode(),
      callsEnabled: callsEnabled(), nearLiveEnabled: nearLiveEnabled(),
      privateCallRingEnabled: privateCallRingEnabled() });

  // Configuração para qualquer cliente: modo de comunicação, features,
  // limites e orientações (contrato dirigido pelo servidor). O cliente
  // pode mandar sua versão de protocolo no header X-Sentinela-Protocol
  // ou em ?protocolVersion= e recebe a negociação em `negotiation`.
  if (route === "GET /api/v1/config")
    return send(res, 200, configSnapshot(clientProtocolVersion(req, url)));

  if (route === "GET /api/v1/room") {
    const state = store.load();
    return send(res, 200, { room: state.room, online: usersOnline(), speaker,
      communicationMode: communicationMode() });
  }

  // Entrar na sala: colaborador (nome + PIN da sala) ou central
  // (role:"operator" + senha do operador; não usa o PIN da sala).
  if (route === "POST /api/v1/join") {
    const body = await readBody(req);
    const { name, pin, role, password } = body;
    const clean = String(name || "").trim().replace(/\s+/g, " ").slice(0, 30);
    if (!clean) return fail(res, 400, "invalid_name", "informe um nome");
    const asOperator = role === "operator";
    if (role !== undefined && !["collaborator", "operator"].includes(role))
      return fail(res, 400, "invalid_role", "role deve ser collaborator ou operator");
    if (asOperator && !process.env.OPERATOR_PASSWORD)
      return fail(res, 403, "operator_unavailable",
        "papel de operador indisponível: defina OPERATOR_PASSWORD no servidor");
    const ip = req.socket.remoteAddress || "?";
    const attKey = ip + (asOperator ? ":operator" : ":pin");
    const att = pinAttempts.get(attKey);
    if (att && att.until > Date.now())
      return fail(res, 429, "too_many_attempts", "muitas tentativas; aguarde um minuto");
    const credentialOk = asOperator
      ? secretOk(password, process.env.OPERATOR_PASSWORD)
      : pinOk(pin);
    if (!credentialOk) {
      const count = (att?.count || 0) + 1;
      pinAttempts.set(attKey, { count, until: count >= 5 ? Date.now() + 60000 : 0 });
      return asOperator
        ? fail(res, 401, "invalid_operator_password", "senha do operador incorreta")
        : fail(res, 401, "invalid_pin", "PIN da sala incorreto");
    }
    pinAttempts.delete(attKey);
    // Grupos (v1.10.0): colaborador escolhe um ou os dois na
    // entrada. Sem escolha: vale o ajuste guardado pela central;
    // sem ajuste, legado ouve os dois. Central sempre todos.
    let joinGroups = allGroupIds();
    if (!asOperator) {
      const requested = body.groups ?? body.channelGroups ?? body.group;
      if (requested !== undefined) {
        joinGroups = sanitizeGroups(requested);
        const rawList = Array.isArray(requested) ? requested
          : String(requested).split(",");
        if (!joinGroups.length || joinGroups.length !==
            new Set(rawList.map((x) => String(x).trim().toLowerCase())
              .filter(Boolean)).size)
          return fail(res, 400, "invalid_groups",
            `groups deve conter um ou mais de: ${allGroupIds().join(", ")}`);
      } else {
        const known = store.listKnownNames()
          .find((k) => k.normalized === normalizeName(clean));
        if (sanitizeGroups(known?.groups).length)
          joinGroups = sanitizeGroups(known.groups);
      }
    }
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString("hex");
    const userRole = asOperator ? "operator" : "collaborator";
    const state = store.upsertUser({ id, name: clean, role: userRole, lastSeen: new Date().toISOString() });
    sessions.set(token, id);
    presence.set(id, { name: clean, role: userRole, lastSeen: Date.now(),
      groups: joinGroups,
      sse: new Set(), audioReady: false,
      // v1.6.0: capacidade declarada na entrada (também vale no
      // heartbeat e no auth do WS). Sem declarar = legado direto.
      capabilities: { privateCallRing:
        body.capabilities?.privateCallRing === true ||
        body.privateCallRing === true } });
    // Mesma identidade já na sala (reconexão, app reaberto, outra
    // aba): a sessão nova substitui a antiga — sem duplicar.
    const replacedIds = replaceSameIdentitySessions(id);
    // v1.3.0: quem entra na sala NÃO entra automaticamente em grupo
    // existente (grupo é de participantes selecionados; vários
    // grupos podem coexistir). O campo `call` do join vem null e a
    // pessoa segue livre p/ mensagens até ser chamada/adicionada.
    const user = publicUser(id);
    // Cadastro leve: colaborador que já entrou pode receber mensagem
    // de voz pelo nome mesmo offline depois.
    if (!asOperator)
      store.upsertKnownName(clean, normalizeName(clean),
        new Date().toISOString(), joinGroups);
    for (const oldId of replacedIds)
      pushEvent("user-left", { userId: oldId, reason: "replaced" }, { except: id });
    pushEvent("user-joined", { user }, { except: id });
    const myCallAfterReplace = currentCallOf(id);
    if (replacedIds.length && myCallAfterReplace)
      pushCallEvent("call-updated", myCallAfterReplace);
    // Ao entrar: só recado intencional toca sozinho. Áudio normal
    // perdido enquanto estava fora NÃO toca, mesmo recente: fica na
    // lista p/ ouvir manualmente, com unreadSummary discreto.
    const myIdentity = identityOf(id);
    const pendingMessages = pendingMessagesForIdentity(myIdentity);
    const expiredSummary = expiredSummaryForIdentity(myIdentity);
    const unreadSummary = unreadSummaryForIdentity(myIdentity);
    if (pendingMessages.length || expiredSummary.count || unreadSummary.count)
      pushEvent("voice-messages-pending",
        { messages: pendingMessages, expiredSummary, unreadSummary },
        { to: id });
    return send(res, 200, {
      user,
      token,
      room: state.room,
      peers: usersOnline().filter((u) => u.id !== id),
      speaker,
      privateCall: legacyPrivateSummary(currentCallOf(id)),
      call: callSummary(currentCallOf(id)),
      ringingCall: currentCallOf(id)?.state === "ringing"
        ? ringPayload(currentCallOf(id)) : null,
      pendingMessages,
      expiredSummary,
      unreadSummary,
      cursor: seq,
      // Snapshot do contrato (mesmo conteúdo do GET /config, com a
      // negociação da versão de protocolo que o cliente mandou).
      config: configSnapshot(clientProtocolVersion(req, url, body)),
    });
  }

  // ----- APIs autenticadas (Authorization: Bearer <token>) -----
  const me = auth(req, url);
  if (url.pathname.startsWith("/api/v1/") && !me)
    return fail(res, 401, "unauthorized", "token inválido ou sessão expirada; entre novamente");
  if (me) presence.get(me).lastSeen = Date.now();
  const myRole = me ? presence.get(me).role : null;

  if (route === "POST /api/v1/leave") { removeUser(me); return send(res, 200, { ok: true }); }
  if (route === "POST /api/v1/heartbeat") {
    // Presença também declara capacidade (v1.6.0): cliente que só
    // descobre o recurso depois do join pode ligar o toque aqui.
    const body = await readBody(req).catch(() => ({}));
    if (body && (body.capabilities?.privateCallRing !== undefined ||
        body.privateCallRing !== undefined)) {
      const p = presence.get(me);
      p.capabilities = { ...(p.capabilities || {}),
        privateCallRing: body.capabilities?.privateCallRing === true ||
          body.privateCallRing === true };
    }
    return send(res, 200, { ok: true, speaker, status: statusOf(me),
      privateCall: legacyPrivateSummary(currentCallOf(me)),
      call: callSummary(currentCallOf(me)),
      ringingCall: currentCallOf(me)?.state === "ringing"
        ? ringPayload(currentCallOf(me)) : null,
      communicationMode: communicationMode() });
  }
  if (route === "GET /api/v1/presence")
    return send(res, 200, { online: usersOnline(), speaker, me: publicUser(me),
      privateCall: legacyPrivateSummary(currentCallOf(me)),
      call: callSummary(currentCallOf(me)),
      ringingCall: currentCallOf(me)?.state === "ringing"
        ? ringPayload(currentCallOf(me)) : null,
      communicationMode: communicationMode() });
  // Central ajusta a participação de um colaborador nos grupos
  // (online ou conhecido offline). Vale na hora p/ quem está online
  // e fica guardado p/ a próxima entrada dele.
  if (route === "POST /api/v1/groups/membership") {
    const body = await readBody(req);
    if (myRole !== "operator")
      return fail(res, 403, "operator_only",
        "só a central ajusta os grupos de um colaborador");
    const groups = sanitizeGroups(body.groups ?? body.channelGroups);
    const rawList = Array.isArray(body.groups) ? body.groups
      : String(body.groups || "").split(",");
    if (!groups.length || groups.length !==
        new Set(rawList.map((x) => String(x).trim().toLowerCase())
          .filter(Boolean)).size)
      return fail(res, 400, "invalid_groups",
        `groups deve conter um ou mais de: ${allGroupIds().join(", ")}`);
    let targetId = body.userId || body.id || null;
    let targetName = String(body.name || "").trim().replace(/\s+/g, " ");
    if (targetId && presence.has(targetId))
      targetName = presence.get(targetId).name;
    if (!targetName)
      return fail(res, 400, "invalid_target",
        "informe userId (online) ou name do colaborador");
    const normalized = normalizeName(targetName);
    const onlineIds = [...presence.entries()]
      .filter(([, person]) => person.role === "collaborator" &&
        normalizeName(person.name) === normalized)
      .map(([id]) => id);
    if (targetId && !onlineIds.includes(targetId))
      return fail(res, 404, "peer_offline",
        "colaborador não está online; ajuste pelo nome");
    for (const id of onlineIds) presence.get(id).groups = groups;
    store.setKnownNameGroups(targetName, normalized, groups);
    for (const id of onlineIds) {
      pushStatus(id);
      pushEvent("groups-updated",
        { user: publicUser(id), groups, groupLabels: groupLabels(groups) },
        { to: id });
    }
    return send(res, 200, { ok: true, name: targetName, groups,
      groupLabels: groupLabels(groups),
      user: onlineIds.length ? publicUser(onlineIds[0]) : null,
      online: onlineIds.length > 0 });
  }
  if (route === "GET /api/v1/ptt") {
    const call = currentCallOf(me);
    return send(res, 200, { speaker,
      privateSpeaker: call && call.legacyPrivate ? call.speaker : null,
      callSpeaker: call ? call.speaker : null,
      privateCall: legacyPrivateSummary(call),
      call: callSummary(call), communicationMode: communicationMode(),
      liveEnabled: liveEnabled(), callsEnabled: callsEnabled() });
  }

  // Eventos via SSE (web e plataformas com suporte).
  // Replay: o cliente passa ?cursor=<cursor do join> na primeira conexão
  // e o EventSource manda Last-Event-ID nas reconexões, para não perder
  // presença/floor/chamada privada que aconteceram durante uma queda.
  if (route === "GET /api/v1/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache",
      Connection: "keep-alive", "Access-Control-Allow-Origin": "*",
    });
    const cursorParam = url.searchParams.has("cursor")
      ? Number(url.searchParams.get("cursor")) : NaN;
    const lastEventId = Number(req.headers["last-event-id"]);
    const cursor = Number.isFinite(lastEventId) && lastEventId >= 0
      ? lastEventId
      : (Number.isFinite(cursorParam) && cursorParam >= 0 ? cursorParam : null);
    // Registra antes do replay: este trecho é síncrono, então nenhum
    // evento novo entra no meio — replay e ao vivo não se duplicam.
    presence.get(me).sse.add(res);
    if (cursor !== null)
      for (const ev of eventsFor(me, cursor))
        res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    res.write(`id: ${seq}\ndata: ${JSON.stringify({ seq, type: "connected", speaker,
      privateCall: legacyPrivateSummary(currentCallOf(me)),
      call: callSummary(currentCallOf(me)),
      ringingCall: currentCallOf(me)?.state === "ringing"
        ? ringPayload(currentCallOf(me)) : null,
      communicationMode: communicationMode(),
      config: configSnapshot(clientProtocolVersion(req, url)),
      pendingMessages: pendingMessagesForIdentity(identityOf(me)),
      expiredSummary: expiredSummaryForIdentity(identityOf(me)),
      unreadSummary: unreadSummaryForIdentity(identityOf(me)) })}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 25000);
    req.on("close", () => { clearInterval(ping); presence.get(me)?.sse.delete(res); });
    return;
  }

  // Eventos via long-polling (qualquer plataforma, só HTTP)
  if (route === "GET /api/v1/events/poll") {
    const cursor = Number(url.searchParams.get("cursor") || 0);
    const timeout = Math.min(Number(url.searchParams.get("timeout") || 20), 25) * 1000;
    const ready = eventsFor(me, cursor);
    if (ready.length) return send(res, 200, { events: ready, cursor: ready[ready.length - 1].seq });
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer); waiters.delete(done);
        const evs = eventsFor(me, cursor);
        send(res, 200, { events: evs, cursor: evs.length ? evs[evs.length - 1].seq : cursor });
        resolve();
      };
      const timer = setTimeout(done, timeout);
      waiters.add(done);
      req.on("close", () => { clearTimeout(timer); waiters.delete(done); resolve(); });
    });
  }

  // ----- Chamadas em grupo e individual (v1.3.0) -----
  // Capacidade aditiva em qualquer modo (inclusive message, sem
  // central): qualquer autenticado inicia. SENTINELA_CALLS=0 desliga.
  // Grupo selecionável + vários grupos; ocupado com call-waiting e
  // recado; central interrompe qualquer chamada (join/pull).
  const validIdList = (value) => Array.isArray(value) &&
    value.every((id) => typeof id === "string" && id.length > 0);
  const groupResponse = (call, busyParticipants = [],
      unavailableParticipantIds = [], extra = {}) => ({
    call: callSummary(call), busyParticipants, unavailableParticipantIds,
    canLeaveRecado: busyParticipants.length > 0, ...extra,
  });
  // Resposta da individual: tocando vem com state/sessionId/timeout
  // claros p/ quem chamou mostrar "Chamando..."; direta é a de antes.
  const individualResponse = (call, extra = {}) => call.state === "ringing"
    ? { ...ringPayload(call), ringing: true, canLeaveRecado: false, ...extra }
    : { call: callSummary(call), state: "active", ringing: false,
        sessionId: call.id, callId: call.id, ...extra };

  if (route === "POST /api/v1/calls/group") {
    const body = await readBody(req);
    if (!callsEnabled()) return failCallsDisabled(res);
    if (body.participantIds !== undefined && !validIdList(body.participantIds))
      return fail(res, 400, "invalid_participants",
        "participantIds deve ser uma lista de ids de usuários online");
    const isOperator = myRole === "operator";
    const mine = currentCallOf(me);
    // Canal da chamada: sem lista, é a chamada DO GRUPO escolhido
    // (só membros dele entram; central pode ambos). Com lista
    // explícita, pode ser mista dos dois lados.
    const requestedChannel = body.groups ?? body.channelGroups ??
      body.groupId ?? body.channelGroup ?? body.group;
    let channelGroups = [];
    if (body.participantIds === undefined || requestedChannel !== undefined) {
      const resolved = resolveChannelGroups(identityOf(me), requestedChannel);
      if (resolved.error)
        return fail(res, 400, resolved.error.code, resolved.error.message);
      channelGroups = resolved.groups;
    }

    if (body.participantIds === undefined) {
      // Compatibilidade: sem lista = todos os presentes livres.
      if (mine && mine.type === "group")
        return send(res, 200, groupResponse(mine));
      if (mine && mine.type === "individual" && !isOperator)
        return fail(res, 409, "caller_busy",
          "você já está em uma chamada individual; encerre-a antes de chamar em grupo",
          { call: callSummary(mine) });
      const groups = activeGroupCalls().filter((call) =>
        !call.channelGroups?.length ||
        groupsIntersect(call.channelGroups, channelGroups));
      if (groups.length) {
        if (isOperator) {
          // Central entra/interrompe o grupo existente (o mais
          // antigo, se houver vários; p/ outro grupo, use lista).
          const dest = groups[0];
          const anchor = dest.participants.has(dest.startedBy.id)
            ? dest.startedBy.id : callParticipantIds(dest)[0];
          operatorJoinCall(me, anchor, dest);
          return send(res, 200, groupResponse(dest, [], [],
            { interrupted: true, mode: "join" }));
        }
        // Colaborador não convidado não entra à força em grupo
        // alheio: 409 claro (sem call-waiting: ele não chamou uma
        // pessoa). Pode criar o próprio grupo com participantIds.
        return send(res, 409, {
          busy: true, canLeaveRecado: true, groupCount: groups.length,
          error: { code: "group_in_progress",
            message: "já há chamada em grupo em andamento e você não é " +
              "participante; crie um grupo com participantIds ou deixe recado",
            busy: true, canLeaveRecado: true, groupCount: groups.length },
        });
      }
      if (mine) detachFromCurrentCall(me, { byId: me, reason: "left" });
      const memberIds = [...presence.entries()]
        .filter(([id, person]) => id === me || person.role === "operator" ||
          groupsIntersect(channelGroups, identityGroups(identityOf(id))))
        .map(([id]) => id);
      const freeIds = memberIds.filter((id) => !userCall.has(id));
      const busyParticipants = memberIds
        .filter((id) => userCall.has(id)).map(publicUser);
      const call = createCall({ type: "group", starterId: me,
        participantIds: freeIds, selectedParticipantIds: freeIds,
        channelGroups });
      return send(res, 201, groupResponse(call, busyParticipants));
    }

    // Com lista: starter sempre entra; só escolhidos online entram;
    // não escolhidos não recebem call-started/áudio e seguem livres
    // p/ mensagem. Vários grupos simultâneos são permitidos.
    const selected = [me, ...new Set(body.participantIds.filter((id) => id !== me))];
    if (mine && !isOperator)
      return fail(res, 409, "caller_busy",
        "você já está em uma chamada; saia dela antes de iniciar outro grupo",
        { call: callSummary(mine) });
    if (mine) detachFromCurrentCall(me, { byId: me, reason: "interrupted" });
    const unavailableParticipantIds = selected.slice(1)
      .filter((id) => !presence.has(id));
    const onlineSelected = selected.slice(1).filter((id) => presence.has(id));
    const busySelected = onlineSelected.filter((id) => userCall.has(id));
    const freeSelected = onlineSelected.filter((id) => !userCall.has(id));
    const call = createCall({ type: "group", starterId: me,
      participantIds: [me, ...freeSelected], selectedParticipantIds: selected,
      channelGroups });
    let busyParticipants = [];
    let interruptedParticipants = [];
    if (isOperator) {
      // Central selecionou ocupado: puxa/interrompe p/ o grupo.
      for (const id of busySelected) pullIntoCall(me, id, call);
      interruptedParticipants = busySelected.map(publicUser).filter(Boolean);
    } else {
      // Colaborador: ocupado NÃO entra; recebe call-waiting discreto.
      busyParticipants = busySelected.map(publicUser).filter(Boolean);
      for (const id of busySelected) pushCallWaiting(me, id, "group", call.id);
    }
    return send(res, 201, groupResponse(call, busyParticipants,
      unavailableParticipantIds, { interruptedParticipants }));
  }

  if (route === "POST /api/v1/calls/individual") {
    const body = await readBody(req);
    if (!callsEnabled()) return failCallsDisabled(res);
    const urgent = body.urgent === true || body.interrupt === true;
    const isOperator = myRole === "operator";
    // Destino por id (toId; targetId aceito) ou por nome (to).
    let targetId = body.toId || body.targetId || null;
    if (!targetId && body.to) {
      const wanted = normalizeName(body.to);
      let matches = [...presence.entries()]
        .filter(([id, p]) => id !== me && normalizeName(p.name) === wanted)
        .map(([id]) => id);
      if (!matches.length && (wanted === "operator" || wanted === "central"))
        matches = [...presence.entries()]
          .filter(([id, p]) => id !== me && p.role === "operator")
          .map(([id]) => id);
      if (matches.length > 1)
        return fail(res, 409, "ambiguous_target",
          "mais de uma sessão com esse nome; chame pelo toId");
      targetId = matches[0] || null;
      if (!targetId)
        return fail(res, 404, "peer_offline", "pessoa não está na sala");
    }
    if (!targetId)
      return fail(res, 400, "invalid_target", "informe toId ou to (nome)");
    if (targetId === me)
      return fail(res, 400, "invalid_target", "não dá para chamar a si mesmo");
    if (!presence.has(targetId))
      return fail(res, 404, "peer_offline", "pessoa não está na sala");
    const mine = currentCallOf(me);
    const targetCall = currentCallOf(targetId);

    // Já estão na mesma chamada.
    if (mine && targetCall && mine.id === targetCall.id) {
      if (isOperator && urgent && mine.type === "group") {
        const call = pullToNewIndividual(me, targetId);
        return send(res, 201, individualResponse(call,
          { interrupted: true, mode: "pull" }));
      }
      return send(res, 200, individualResponse(mine,
        { interrupted: false, mode: "already" }));
    }

    if (targetCall) {
      if (!isOperator) {
        // Colaborador nunca interrompe, mesmo com urgent/interrupt.
        if (mine)
          return fail(res, 409, "caller_busy",
            "você já está em uma chamada", { call: callSummary(mine) });
        pushCallWaiting(me, targetId, "individual");
        const target = publicUser(targetId);
        return send(res, 409, {
          busy: true, target, canLeaveRecado: true,
          error: { code: "target_busy",
            message: "a pessoa já está em uma chamada (ocupada); " +
              "deixe um recado que toca quando ela sair",
            busy: true, target, canLeaveRecado: true },
        });
      }
      if (urgent) {
        const call = pullToNewIndividual(me, targetId);
        return send(res, 201, individualResponse(call,
          { interrupted: true, mode: "pull" }));
      }
      // Central sem urgência: ENTRA na chamada atual do alvo.
      operatorJoinCall(me, targetId, targetCall);
      return send(res, 200, individualResponse(targetCall,
        { interrupted: true, mode: "join" }));
    }

    // Alvo livre.
    if (mine) {
      if (isOperator && urgent) {
        detachFromCurrentCall(me, { byId: me, reason: "interrupted" });
        const call = createIndividualCall({ starterId: me, targetId,
          forceDirect: true });
        return send(res, 201, individualResponse(call,
          { interrupted: true, mode: "urgent" }));
      }
      return fail(res, 409, "caller_busy",
        mine.type === "individual"
          ? "você já está em uma chamada individual"
          : "você já está em uma chamada em grupo; saia dela antes de chamar individual",
        { call: callSummary(mine) });
    }
    // Livre: toca se o destinatário declarou privateCallRing
    // (central com prioridade indicada); legado entra direto.
    const call = createIndividualCall({ starterId: me, targetId });
    return send(res, 201, individualResponse(call));
  }

  // Aceitar / recusar / cancelar a privada que está tocando
  // (v1.6.0). Só o destinatário aceita/recusa; só quem chamou
  // cancela. Terceiro não resolve toque alheio.
  const ringMatch = url.pathname.match(
    /^\/api\/v1\/calls\/([^/]+)\/(?:ringing\/)?(accept|reject|cancel)$/);
  if (req.method === "POST" && ringMatch) {
    await readBody(req);
    const call = calls.get(ringMatch[1]);
    if (!call) return fail(res, 404, "call_not_found",
      "chamada não encontrada ou já resolvida/encerrada");
    if (call.state !== "ringing")
      return fail(res, 409, "call_not_ringing",
        "esta chamada não está tocando", { call: callSummary(call) });
    const action = ringMatch[2];
    if (action === "accept") {
      if (me !== call.recipientId)
        return fail(res, 403, "recipient_only",
          "só quem recebeu a chamada pode aceitar");
      activateRingingCall(call, { byId: me, reason: "accepted" });
      return send(res, 200, { ok: true, ...individualResponse(call) });
    }
    if (action === "reject") {
      if (me !== call.recipientId)
        return fail(res, 403, "recipient_only",
          "só quem recebeu a chamada pode recusar");
      terminateRingingCall(call, "rejected", { byId: me, reason: "rejected" });
      return send(res, 200, { ok: true, ...ringPayload(call),
        canLeaveRecado: false, offerRecado: false });
    }
    if (me !== call.callerId)
      return fail(res, 403, "caller_only",
        "só quem chamou pode cancelar enquanto toca");
    terminateRingingCall(call, "cancelled", { byId: me, reason: "cancelled" });
    return send(res, 200, { ok: true, ...ringPayload(call),
      canLeaveRecado: false, offerRecado: false });
  }

  // Gerenciar participantes do grupo: só quem iniciou ou a central
  // (central pode gerenciar qualquer grupo, mesmo sem participar).
  const participantsMatch = url.pathname.match(
    /^\/api\/v1\/calls\/([^/]+)\/participants$/);
  if (req.method === "POST" && participantsMatch) {
    const body = await readBody(req);
    if (!callsEnabled()) return failCallsDisabled(res);
    const call = calls.get(participantsMatch[1]);
    if (!call) return fail(res, 404, "call_not_found",
      "chamada não encontrada ou já encerrada");
    if (call.type !== "group")
      return fail(res, 400, "invalid_call_type",
        "participantes só são gerenciados em chamada em grupo");
    const isOperator = myRole === "operator";
    if (!isOperator && call.startedBy.id !== me)
      return fail(res, 403, "participants_not_allowed",
        "só quem iniciou o grupo (ou a central) gerencia participantes");
    const addIds = body.addIds === undefined ? [] : body.addIds;
    const removeIds = body.removeIds === undefined ? [] : body.removeIds;
    if (!validIdList(addIds) || !validIdList(removeIds))
      return fail(res, 400, "invalid_participants",
        "addIds/removeIds devem ser listas de ids de usuários");
    if (removeIds.includes(me))
      return fail(res, 400, "cannot_remove_self",
        "não remova a si mesmo por esta rota; use /leave para sair");
    const conflict = addIds.filter((id) => removeIds.includes(id));
    if (conflict.length)
      return fail(res, 400, "conflicting_participants",
        "a mesma pessoa não pode estar em addIds e removeIds");

    const unavailableParticipantIds = [];
    const busyParticipants = [];
    const interruptedParticipants = [];
    // Adições primeiro (grupo não esvazia no meio da operação).
    for (const id of [...new Set(addIds)]) {
      if (call.participants.has(id)) continue; // já está: no-op
      if (!presence.has(id)) { unavailableParticipantIds.push(id); continue; }
      if (id === me && isOperator && userCall.has(me))
        detachFromCurrentCall(me, { byId: me, reason: "interrupted" });
      if (userCall.has(id)) {
        if (isOperator) {
          pullIntoCall(me, id, call);
          interruptedParticipants.push(publicUser(id));
        } else {
          busyParticipants.push(publicUser(id));
          pushCallWaiting(me, id, "group", call.id);
        }
        continue;
      }
      addCallParticipant(call, id, { byId: me, reason: "added" });
      pushCallEvent("call-started", call, {}, [id]);
      pushCallEvent("call-updated", call, {},
        callParticipantIds(call).filter((pid) => pid !== id));
      pushStatus(id);
    }
    for (const id of [...new Set(removeIds)]) {
      if (!call.participants.has(id)) {
        unavailableParticipantIds.push(id);
        continue;
      }
      leaveCall(call, id, "removed", { byId: me });
    }
    return send(res, 200, groupResponse(call,
      busyParticipants.filter(Boolean), unavailableParticipantIds,
      { interruptedParticipants: interruptedParticipants.filter(Boolean) }));
  }

  // Chamada privada antiga central -> colaborador (alias interno:
  // sessão individual legada, com eventos private-* e campos
  // operator/target). Alvo ocupado: a central PUXA (urgente
  // implícito), mantendo os eventos legados + call-interrupted.
  if (route === "POST /api/v1/calls/private") {
    const { targetId } = await readBody(req);
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "somente o operador da central inicia chamada privada");
    if (!callsEnabled()) return failCallsDisabled(res);
    const target = presence.get(targetId);
    if (!target) return fail(res, 404, "peer_offline", "colaborador não está na sala");
    if (targetId === me || target.role !== "collaborator")
      return fail(res, 400, "invalid_target", "o destino deve ser um colaborador");
    const mine = currentCallOf(me);
    const targetCall = currentCallOf(targetId);
    if (mine && targetCall && mine.id === targetCall.id &&
        mine.type === "individual" && mine.legacyPrivate)
      return send(res, 200, individualResponse(mine,
        { interrupted: false, mode: "already" }));
    if (targetCall) {
      const call = pullToNewIndividual(me, targetId, { legacyPrivate: true });
      return send(res, 201, individualResponse(call,
        { interrupted: true, mode: "pull" }));
    }
    if (userCall.has(me)) return fail(res, 409, "operator_busy", "você já está em uma chamada");
    // Alvo livre: toca com prioridade se declarou a capacidade;
    // legado entra direto. Ocupado (acima) continua puxando direto.
    const call = createIndividualCall({ starterId: me, targetId,
      legacyPrivate: true });
    return send(res, 201, individualResponse(call));
  }

  if (route === "GET /api/v1/calls/current")
    return send(res, 200, { call: callSummary(currentCallOf(me)),
      ringingCall: currentCallOf(me)?.state === "ringing"
        ? ringPayload(currentCallOf(me)) : null });

  // Histórico de chamadas (quem iniciou, tipo, participantes,
  // início/fim/duração; sem áudio). Somente operador, como antes.
  if (route === "GET /api/v1/calls/history") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "histórico somente para o operador da central");
    return send(res, 200, { calls: store.load().callLog || [] });
  }

  const callMatch = url.pathname.match(
    /^\/api\/v1\/calls\/([^/]+)\/(end|leave|delivered|ptt\/start|ptt\/stop)$/);
  if (req.method === "POST" && callMatch) {
    await readBody(req);
    const call = calls.get(callMatch[1]);
    if (!call) return fail(res, 404, "call_not_found", "chamada não encontrada ou já encerrada");
    const action = callMatch[2];
    const isParticipant = call.participants.has(me);
    // Encerrar: iniciador, operador (participante ou não) ou qualquer
    // participante da individual. As demais ações são só do
    // participante (terceiro não fala, não confirma, não sai).
    if (action === "end") {
      const canEnd = myRole === "operator" ||
        (isParticipant && (call.type === "individual" || call.startedBy.id === me));
      if (!canEnd)
        return fail(res, 403, isParticipant ? "end_not_allowed" : "not_participant",
          isParticipant
            ? "só quem iniciou a chamada em grupo (ou a central) encerra para todos; use /leave para sair"
            : "você não participa desta chamada");
      if (call.state === "ringing") {
        // Encerrar tocando = recusar (destinatário), cancelar
        // (quem chamou) ou interromper (central terceira).
        const outcome = me === call.recipientId ? "rejected" : "cancelled";
        terminateRingingCall(call, outcome, { byId: me,
          reason: me === call.recipientId ? "rejected"
            : me === call.callerId ? "cancelled" : "ended-by-operator" });
        return send(res, 200, { ok: true, state: outcome,
          sessionId: call.id, callId: call.id });
      }
      const reason = call.legacyPrivate
        ? (me === call.operatorId ? "operator-ended" : "target-ended")
        : myRole === "operator" && call.startedBy.id !== me
          ? "ended-by-operator"
          : call.startedBy.id === me ? "ended-by-starter" : "ended-by-participant";
      endCall(call, reason);
      return send(res, 200, { ok: true });
    }
    if (!isParticipant)
      return fail(res, 403, "not_participant", "você não participa desta chamada");

    if (action === "leave") {
      const wasRinging = call.state === "ringing";
      const { ended } = leaveCall(call, me, "left");
      return send(res, 200, { ok: true, ended,
        ...(wasRinging ? { state: call.state, sessionId: call.id } : {}),
        call: ended ? null : callSummary(call) });
    }
    if (action === "delivered") {
      // Confirmação de entrega: quem recebeu a chamada (não quem
      // iniciou; no legado, só o colaborador-alvo, como antes).
      if (call.legacyPrivate ? me !== call.targetId : me === call.startedBy.id)
        return fail(res, 403, "target_only", "só quem recebeu a chamada confirma a entrega");
      if (!call.deliveredAt) {
        call.deliveredAt = new Date().toISOString();
        store.updateCallLog(call.id, { deliveredAt: call.deliveredAt });
        if (call.state === "ringing") {
          // Tocando: entregue != aceita. Só avisa quem chamou que
          // o toque chegou; áudio continua bloqueado até aceitar.
          pushEvent("call-ringing-state",
            ringPayload(call, { deliveredAt: call.deliveredAt }),
            { to: call.callerId });
        } else {
          if (call.legacyPrivate)
            pushEvent("private-call-delivered", { call: callSummary(call) },
              { to: call.operatorId });
          pushCallEvent("call-updated", call);
        }
      }
      touchCall(call);
      return send(res, 200, { ok: true, call: callSummary(call) });
    }
    // Floor da sessão: um por vez, operador preempta. scope = tipo
    // da sessão (group|individual); na legada, "private" (contrato
    // antigo preservado).
    const scope = call.legacyPrivate ? "private" : call.type;
    if (action === "ptt/start") {
      if (!callsEnabled())
        return send(res, 200, { granted: false, scope, callId: call.id,
          speaker: call.speaker, code: "calls_disabled",
          communicationMode: communicationMode() });
      if (call.state === "ringing")
        return send(res, 200, { granted: false, scope, callId: call.id,
          speaker: null, code: "call_ringing", state: "ringing",
          sessionId: call.id });
      const granted = grantCallFloor(call, me);
      return send(res, 200, { granted, scope, callId: call.id,
        speaker: isFullDuplexCall(call) ? null : call.speaker,
        audioMode: callAudioMode(call), fullDuplex: isFullDuplexCall(call),
        requiresPtt: !isFullDuplexCall(call) });
    }
    if (action === "ptt/stop") {
      releaseCallFloor(call, me);
      return send(res, 200, { granted: false, scope, callId: call.id,
        speaker: isFullDuplexCall(call) ? null : call.speaker,
        audioMode: callAudioMode(call), fullDuplex: isFullDuplexCall(call),
        requiresPtt: !isFullDuplexCall(call) });
    }
  }

  // ----- Mensagem de voz gravada (geral + privado, online/offline) -----
  // Enviar: POST /api/v1/messages com o áudio binário no corpo e
  // Content-Type do formato (audio/webm, audio/ogg, audio/mp4,
  // audio/mpeg, audio/wav). Sem multipart, sem dependências: qualquer
  // plataforma (Android incluso) manda os bytes direto.
  // Destino (query; durationSec opcional, com clamp no servidor):
  // - ?scope=general (ou ?to=general): GERAL — qualquer autenticado
  //   envia; todos os outros recebem, inclusive quem entrar depois
  //   dentro da validade.
  // - ?to=<nome>: PRIVADO da central para o colaborador (compatível
  //   com o uso antigo; header X-Recipient-Name também vale).
  // - ?to=operator (ou ?scope=private sem to, sendo colaborador):
  //   PRIVADO do colaborador para a central.
  // - ?to=<nome>&recado=1: RECADO — central p/ colaborador nomeado
  //   (online/offline; toca ao entrar) ou qualquer autenticado p/
  //   pessoa online ocupada nomeada (represado até sair da chamada).
  //   Não expira p/ autoplay, toca até ser ouvido.
  // Privado comum é só central<->colaborador: colaborador para outro
  // colaborador livre/offline pelo nome é recusado (use o geral).
  if (route === "POST /api/v1/messages") {
    const meIdentity = identityOf(me);
    const scopeParam = String(url.searchParams.get("scope") || "").trim().toLowerCase();
    const toRaw = String(
      url.searchParams.get("to") || req.headers["x-recipient-name"] || ""
    ).trim().replace(/\s+/g, " ").slice(0, 30);
    const toNormalized = normalizeName(toRaw);
    const wantsGeneral = scopeParam === "general" ||
      ["general", "geral", "all", "*"].includes(toNormalized);
    // recado=1 (também true/sim/yes); 0/false/nao/no = mensagem normal.
    const recadoRaw = String(url.searchParams.get("recado") || "")
      .trim().toLowerCase();
    const wantsRecado = ["1", "true", "sim", "yes"].includes(recadoRaw);
    let scope = null, recipientName = null, recipientNormalized = null,
      recipientRole = null, channelGroups = [];
    const rejectRecipient = (status, code, message) => {
      req.resume();
      return fail(res, status, code, message);
    };
    if (scopeParam && !["general", "private"].includes(scopeParam))
      return rejectRecipient(400, "invalid_scope", "scope deve ser general ou private");
    if (recadoRaw && !wantsRecado &&
        !["0", "false", "nao", "não", "no"].includes(recadoRaw))
      return rejectRecipient(400, "invalid_recado",
        "recado deve ser 1 (recado ao entrar) ou ausente/0 (mensagem normal)");
    // Recado (v1.3.0): central -> colaborador nomeado como antes
    // (ao entrar, online/offline) E qualquer autenticado -> pessoa
    // online OCUPADA nomeada (colaborador ou central), represado
    // até sair da chamada. Fora disso, privado colaborador->
    // colaborador continua recusado como antes.
    let recadoResolved = false;
    let ringGrantKey = null;
    if (wantsRecado) {
      const invalidRecado = () => myRole !== "operator"
        ? rejectRecipient(403, "recado_operator_only",
          "recado só é permitido da central para um colaborador nomeado, " +
          "para uma pessoa online ocupada nomeada (toca ao sair da chamada) " +
          "ou logo após uma chamada recusada/sem resposta p/ aquela pessoa")
        : rejectRecipient(400, "invalid_recado_recipient",
          "recado é para uma pessoa nomeada: ?to=<nome>&recado=1 " +
          "(colaborador, ou pessoa online ocupada); não pode ser geral");
      if (wantsGeneral || !toNormalized) return invalidRecado();
      // Identidades online com esse nome (sessões agrupadas).
      const byIdentity = new Map();
      for (const [id, p] of presence) {
        if (id === me) continue;
        const normalized = normalizeName(p.name);
        const wanted = (toNormalized === "operator" || toNormalized === "central")
          ? p.role === "operator" : normalized === toNormalized;
        if (!wanted) continue;
        const key = identityKey(p.role, normalized);
        const entry = byIdentity.get(key) ||
          { name: p.name, role: p.role, normalized, key, ids: [] };
        entry.ids.push(id);
        byIdentity.set(key, entry);
      }
      const identities = [...byIdentity.values()].map((entry) => ({
        ...entry, busy: entry.ids.every((id) => userCall.has(id)),
      }));
      const busyIdentities = identities.filter((entry) =>
        entry.busy && entry.key !== meIdentity.key);
      let recipient = null;
      // Janela pós-recusa/timeout do toque: só quem chamou, só p/
      // aquela pessoa, por 10 min (consumida ao enviar o recado).
      const grantKeyFor = (role, normalized) =>
        `${meIdentity.key}->${identityKey(role, normalized)}`;
      const grantValid = (role, normalized) => {
        const key = grantKeyFor(role, normalized);
        const until = ringRecadoGrants.get(key);
        if (!until) return false;
        if (until <= Date.now()) { ringRecadoGrants.delete(key); return false; }
        return true;
      };
      if (identities.length === 1 &&
          grantValid(identities[0].role, identities[0].normalized)) {
        recipient = identities[0];
        ringGrantKey = grantKeyFor(recipient.role, recipient.normalized);
      } else if (!identities.length &&
          (grantValid("collaborator", toNormalized) ||
           grantValid("operator", toNormalized))) {
        const role = grantValid("operator", toNormalized)
          ? "operator" : "collaborator";
        recipient = { name: toRaw, role, normalized: toNormalized };
        ringGrantKey = grantKeyFor(role, toNormalized);
      } else if (busyIdentities.length === 1 &&
          (identities.length === 1 ||
            toNormalized === "operator" || toNormalized === "central"))
        recipient = busyIdentities[0]; // recado ao ocupado nomeado
      else if (myRole === "operator" &&
          toNormalized !== "operator" && toNormalized !== "central" &&
          identities.length <= 1 &&
          identities.every((entry) => entry.role === "collaborator") &&
          toNormalized !== meIdentity.normalized)
        recipient = { name: toRaw, role: "collaborator", normalized: toNormalized };
      if (!recipient || identityKey(recipient.role, recipient.normalized) === meIdentity.key)
        return invalidRecado();
      scope = "private";
      recipientRole = recipient.role;
      recipientName = recipient.name;
      recipientNormalized = recipient.normalized;
      recadoResolved = true;
    }
    if (recadoResolved) {
      // destino do recado já resolvido acima
    } else if (wantsGeneral) {

      if (scopeParam === "private")
        return rejectRecipient(400, "invalid_recipient",
          "scope=private não combina com destino geral");
      if (toNormalized && !["general", "geral", "all", "*"].includes(toNormalized))
        return rejectRecipient(400, "invalid_recipient",
          "scope=general não leva destinatário nomeado; tire o ?to= ou use scope=private");
      scope = "general";
      const resolved = resolveChannelGroups(meIdentity,
        url.searchParams.get("groups") ?? url.searchParams.get("group") ??
        req.headers["x-channel-groups"]);
      if (resolved.error)
        return rejectRecipient(400, resolved.error.code, resolved.error.message);
      channelGroups = resolved.groups;
    } else if (toNormalized === "operator" || toNormalized === "central" ||
        (scopeParam === "private" && !toNormalized && myRole === "collaborator")) {
      if (myRole === "operator")
        return rejectRecipient(400, "invalid_recipient",
          "a central não envia mensagem privada para si mesma");
      scope = "private"; recipientRole = "operator"; recipientName = "Central";
    } else if (toNormalized) {
      if (myRole !== "operator")
        return rejectRecipient(403, "private_recipient_not_allowed",
          "mensagem privada é só central<->colaborador: use ?scope=general " +
          "para todos ou ?to=operator para falar com a central");
      if (toNormalized === meIdentity.normalized)
        return rejectRecipient(400, "invalid_recipient",
          "a central não envia mensagem para si mesma");
      scope = "private"; recipientRole = "collaborator";
      recipientName = toRaw; recipientNormalized = toNormalized;
    } else {
      return rejectRecipient(400, "invalid_recipient",
        "informe o destino: ?scope=general, ?to=<nome> (central) ou ?to=operator");
    }
    if (scope === "private") {
      const groupCheck = validateIndividualGroupSelection(meIdentity,
        recipientRole, recipientNormalized,
        url.searchParams.get("groups") ?? url.searchParams.get("group") ??
        req.headers["x-channel-groups"]);
      if (groupCheck.error)
        return rejectRecipient(
          groupCheck.error.code === "recipient_not_in_selected_group"
            ? 403 : 400,
          groupCheck.error.code, groupCheck.error.message);
      channelGroups = groupCheck.groups;
    }
    const durationSec = clampDurationSec(
      url.searchParams.get("durationSec") ?? req.headers["x-duration-sec"]);
    const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const format = VOICE_FORMATS[mime];
    if (!format) {
      req.resume();
      return fail(res, 415, "unsupported_audio",
        `Content-Type deve ser um de: ${Object.keys(VOICE_FORMATS).join(", ")}`);
    }
    const { buffer, size, tooLarge } = await readBinary(req, voiceMaxBytes());
    if (tooLarge)
      return fail(res, 413, "message_too_large",
        `áudio acima do limite de ${voiceMaxBytes()} bytes`);
    if (!size)
      return fail(res, 400, "empty_audio", "corpo vazio: envie os bytes do áudio");
    if (!format.magic(buffer))
      return fail(res, 415, "unsupported_audio",
        "o conteúdo não corresponde ao formato de áudio declarado");

    const id = crypto.randomUUID();
    const file = `${id}.${format.ext}`; // nome gerado pelo servidor
    fs.mkdirSync(store.MESSAGES_DIR, { recursive: true });
    fs.writeFileSync(path.join(store.MESSAGES_DIR, file), buffer);
    const now = new Date();
    const message = store.addMessage({
      id,
      kind: wantsRecado ? "recado" : "message",
      recado: wantsRecado,
      scope,
      sender: { id: me, name: meIdentity.name, role: meIdentity.role,
        normalized: meIdentity.normalized, groups: meIdentity.groups },
      channelGroups,
      recipient: recipientName,
      recipientNormalized,
      recipientRole,
      durationSec,
      receipts: {}, // entregue/ouvida por destinatário (identityKey)
      createdAt: now.toISOString(),
      // Normal: áudio expira no TTL (24 h). Recado: áudio retido até
      // a retenção de metadados — o sweep não apaga antes disso, p/
      // ele tocar ao entrar mesmo dias depois, até ser ouvido.
      expiresAt: new Date(now.getTime() +
        (wantsRecado ? voiceRetentionMs() : voiceTtlMs())).toISOString(),
      sizeBytes: size,
      mime,
      status: "pending", // agregado: pending -> delivered -> played | cancelled | expired
      deliveredAt: null, playedAt: null, cancelledAt: null, expiredAt: null,
      file,
    });
    // Nome passa a ser conhecido: dá para enviar de novo com ele offline.
    if (recipientRole === "collaborator")
      store.upsertKnownName(recipientName, recipientNormalized, null);
    if (ringGrantKey) ringRecadoGrants.delete(ringGrantKey);
    if (wantsRecado)
      appendMessageAudit({
        type: "recado-created", startedAt: now.toISOString(),
        messageId: id, kind: "recado", scope,
        sender: { name: meIdentity.name, role: meIdentity.role },
        recipient: { name: recipientName, role: recipientRole },
        createdAt: now.toISOString(), expiresAt: message.expiresAt,
      });
    const summary = messageSummaryFor(message, meIdentity);
    // Destinatário online e livre ouve na hora (entrega "live").
    // Online ocupado recebe só aviso sem autoplay: ao sair da
    // chamada é áudio perdido, ouve manualmente na lista. Offline
    // não recebe evento e, ao entrar, só vê o resumo de não ouvidas.
    // Recado p/ ocupado continua represado e toca ao sair/entrar.
    const onlineTargets = onlineRecipientIds(message)
      .filter((id) => !wantsRecado || !userCall.has(id));
    if (wantsRecado && recipientNormalized)
      summary.recadoHeld = identityBusy({
        role: recipientRole, normalized: recipientNormalized,
        key: identityKey(recipientRole, recipientNormalized),
      });
    for (const targetId of onlineTargets) {
      const delivery = wantsRecado || !userCall.has(targetId)
        ? "live" : "missed";
      pushEvent("voice-message-pending",
        { message: messageSummaryForDelivery(
            message, identityOf(targetId), delivery) },
        { to: targetId });
    }
    pushMessageStatus(message);
    return send(res, 201, { message: summary });
  }

  // Nomes conhecidos (para a central escolher destinatário offline).
  if (route === "GET /api/v1/known-names") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "nomes conhecidos somente para o operador da central");
    const onlineNormalized = new Set([...presence.values()]
      .filter((p) => p.role === "collaborator").map((p) => normalizeName(p.name)));
    return send(res, 200, { names: store.listKnownNames().map((k) => {
      const groups = sanitizeGroups(k.groups).length
        ? sanitizeGroups(k.groups) : allGroupIds();
      return { name: k.name, lastSeen: k.lastSeen,
        online: onlineNormalized.has(k.normalized),
        groups, groupLabels: groupLabels(groups) };
    }) });
  }

  // Pendentes do próprio usuário: fila de autoplay só com recados
  // intencionais; normais perdidas não tocam e vêm só nos resumos
  // discreto de não ouvidas/expiradas p/ ouvir manualmente na lista.
  if (route === "GET /api/v1/messages/pending")
    return send(res, 200, {
      messages: pendingMessagesForIdentity(identityOf(me)),
      expiredSummary: expiredSummaryForIdentity(identityOf(me)),
      unreadSummary: unreadSummaryForIdentity(identityOf(me)),
    });

  // Mensagens recentes / histórico-auditoria.
  // - Central sem filtro: TODAS (uso atual preservado), com receipts
  //   de quem ouviu; ?format=csv exporta (quem, escopo, pra quem,
  //   quando, duração, status, quem ouviu).
  // - Colaborador (ou central com ?mine=1): só as dele — enviadas,
  //   gerais e privadas para ele; privado alheio nunca aparece.
  // Filtros: scope, status, direction=sent|received, person (central),
  // limit (padrão 100, máx. 500). Mais recentes primeiro.
  if (route === "GET /api/v1/messages") {
    sweepMessages();
    const identity = identityOf(me);
    // Consultar a lista conta p/ expiração preguiçosa por destinatário.
    markExpiredForIdentity(identity);
    const format = url.searchParams.get("format") || "json";
    if (!["json", "csv"].includes(format))
      return fail(res, 400, "invalid_format", "format deve ser json ou csv");
    if (format === "csv" && myRole !== "operator")
      return fail(res, 403, "operator_only", "exportação de auditoria somente para o operador da central");
    const status = url.searchParams.get("status");
    const scopeFilter = url.searchParams.get("scope");
    const kindFilter = url.searchParams.get("kind"); // message|recado
    const direction = url.searchParams.get("direction");
    const person = normalizeName(url.searchParams.get("person") || "");
    const mineOnly = myRole !== "operator" ||
      ["1", "true"].includes(url.searchParams.get("mine") || "");
    const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 100), 500));
    const all = store.listMessages().map(normalizeMessage)
      .filter((m) => !mineOnly || isSender(m, identity) || isRecipientParty(m, identity))
      .filter((m) => !status || m.status === status)
      .filter((m) => !scopeFilter || m.scope === scopeFilter)
      .filter((m) => !kindFilter || m.kind === kindFilter)
      .filter((m) => !direction ||
        (direction === "sent" ? isSender(m, identity)
          : direction === "received" ? isRecipientParty(m, identity) : true))
      .filter((m) => !person ||
        m.sender.normalized.includes(person) ||
        (m.recipientNormalized || "").includes(person) ||
        Object.values(m.receipts).some((r) => normalizeName(r.name).includes(person)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const page = all.slice(0, limit);
    if (format === "csv") {
      const cell = (v) => {
        const t = v == null ? "" : String(v);
        return /[",\n;]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
      };
      const lines = [[
        "id", "criada_em", "remetente", "papel_remetente", "escopo",
        "destinatario", "duracao_seg", "tamanho_bytes", "status",
        "entregue_para", "ouvida_por", "expira_em",
        "tipo", "recado", "autoplay_expira_em", "autoplay_expirada_para",
      ].join(";")];
      for (const m of page) {
        const receipts = Object.values(m.receipts);
        const autoplayAt = autoplayExpiresAtMs(m);
        lines.push([
          m.id, m.createdAt, m.sender.name, m.sender.role, m.scope,
          m.scope === "general" ? "(geral)"
            : m.scope === "group"
              ? (m.recipients || []).map((r) => r.name).join(", ")
            : m.recipientRole === "operator" ? (m.recipient || "(central)")
            : m.recipient,
          m.durationSec ?? "", m.sizeBytes, m.status,
          receipts.filter((r) => r.deliveredAt).map((r) => r.name).join(", "),
          receipts.filter((r) => r.playedAt).map((r) => r.name).join(", "),
          m.expiresAt,
          m.kind, m.recado ? "sim" : "nao",
          autoplayAt === null ? "" : new Date(autoplayAt).toISOString(),
          receipts.filter((r) => r.expiredAt).map((r) => r.name).join(", "),
        ].map(cell).join(";"));
      }
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="sentinela-mensagens.csv"',
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end("\uFEFF" + lines.join("\n") + "\n"); // BOM p/ Excel
    }
    return send(res, 200, {
      messages: page.map((m) => messageSummaryFor(m, identity)),
      total: all.length,
      expiredSummary: expiredSummaryForIdentity(identity),
      unreadSummary: unreadSummaryForIdentity(identity),
    });
  }

  const msgMatch = url.pathname.match(
    /^\/api\/v1\/messages\/([^/]+)(?:\/(audio|delivered|played|cancel))?$/);
  if (msgMatch && (req.method === "GET" || req.method === "POST")) {
    sweepMessages();
    const raw = store.getMessage(msgMatch[1]);
    if (!raw) return fail(res, 404, "message_not_found", "mensagem não encontrada");
    let message = normalizeMessage(raw);
    const action = msgMatch[2] || null;
    const identity = identityOf(me);

    // Status de uma mensagem: quem pode acessar (destinatário,
    // remetente ou central). Privado alheio: 403, sem vazar conteúdo.
    if (!action && req.method === "GET") {
      if (!canAccessMessage(message, identity))
        return fail(res, 403, "not_recipient", "mensagem privada de outra pessoa");
      markExpiredForIdentity(identity);
      const current = normalizeMessage(store.getMessage(message.id) || message);
      return send(res, 200, { message: messageSummaryFor(current, identity) });
    }

    // Baixar/ouvir o áudio (replay liberado até expirar/cancelar).
    // Baixar sendo destinatário marca o receipt delivered DESTA pessoa;
    // remetente/central ouvindo de novo não gera receipt.
    if (action === "audio" && req.method === "GET") {
      if (!canAccessMessage(message, identity))
        return fail(res, 403, "not_recipient", "só o destinatário ou o remetente baixam o áudio");
      if (message.status === "expired" || message.expiredAt)
        return fail(res, 410, "message_expired", "mensagem expirada; áudio não está mais disponível");
      if (message.status === "cancelled" || !message.file)
        return fail(res, 410, "message_unavailable", "áudio não está mais disponível");
      const full = messageFilePath(message);
      if (!full || !fs.existsSync(full))
        return fail(res, 410, "message_unavailable", "áudio não está mais disponível");
      // Ouvir manualmente depois da validade de autoplay continua
      // liberado; a expiração p/ este destinatário fica registrada.
      if (canConfirmMessage(message, identity)) {
        markExpiredForIdentity(identity);
        message = normalizeMessage(store.getMessage(message.id) || message);
      }
      if (canConfirmMessage(message, identity)) {
        const { message: current, changed } = recordReceipt(message, identity, "delivered");
        if (changed) pushMessageStatus(current);
      }
      const audio = fs.readFileSync(full);
      // Range simples (players nativos pedem trechos ao buscar/repetir).
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      if (range && (range[1] || range[2])) {
        let start = range[1] ? Number(range[1]) : 0;
        let end = range[2] ? Number(range[2]) : audio.length - 1;
        if (!range[1]) { start = Math.max(0, audio.length - Number(range[2])); end = audio.length - 1; }
        if (start > end || start >= audio.length) {
          res.writeHead(416, { "Content-Range": `bytes */${audio.length}`,
            "Access-Control-Allow-Origin": "*" });
          return res.end();
        }
        end = Math.min(end, audio.length - 1);
        res.writeHead(206, {
          "Content-Type": message.mime,
          "Content-Length": end - start + 1,
          "Content-Range": `bytes ${start}-${end}/${audio.length}`,
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
        });
        return res.end(audio.subarray(start, end + 1));
      }
      res.writeHead(200, {
        "Content-Type": message.mime,
        "Content-Length": audio.length,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end(audio);
    }

    // Confirmações do destinatário: delivered (baixou/começou) e
    // played (terminou de ouvir). Receipt é por pessoa e o áudio
    // continua no servidor para os outros e para replay.
    if ((action === "delivered" || action === "played") && req.method === "POST") {
      if (!canConfirmMessage(message, identity))
        return fail(res, 403, "not_recipient", "só o destinatário confirma a mensagem");
      if (message.status === "expired" || message.expiredAt)
        return fail(res, 410, "message_expired", "mensagem expirada antes de ser ouvida");
      if (message.status === "cancelled")
        return fail(res, 410, "message_unavailable", "mensagem cancelada");
      // Confirmar depois da validade de autoplay (ouviu manualmente):
      // registra a expiração p/ ele antes do receipt de ouvida.
      markExpiredForIdentity(identity);
      message = normalizeMessage(store.getMessage(message.id) || message);
      const { message: current, changed } = recordReceipt(message, identity, action);
      if (changed) pushMessageStatus(current);
      return send(res, 200, { ok: true, message: messageSummaryFor(current, identity) });
    }

    // Cancelar: remetente ou central, enquanto NINGUÉM ouviu ainda
    // (entregue/baixada mas não ouvida ainda cancela). Apaga o áudio
    // e avisa destinatários online para tirar da fila/lista.
    if (action === "cancel" && req.method === "POST") {
      if (message.kind === "missed-call")
        return fail(res, 409, "system_message",
          "aviso de não atendimento do sistema não pode ser cancelado");
      if (!isSender(message, identity) && myRole !== "operator")
        return fail(res, 403, "cancel_not_allowed",
          "só o remetente ou a central cancelam a mensagem");
      if (message.status === "cancelled")
        return fail(res, 409, "already_cancelled", "mensagem já cancelada");
      if (message.status === "expired" || message.expiredAt)
        return fail(res, 409, "message_expired", "mensagem já expirada");
      if (Object.values(message.receipts).some((r) => r.playedAt))
        return fail(res, 409, "already_played",
          "não dá para cancelar: pelo menos um destinatário já ouviu");
      deleteMessageAudio(message);
      const current = store.updateMessage(message.id, {
        kind: message.kind, recado: message.recado,
        scope: message.scope, sender: message.sender,
        recipientRole: message.recipientRole, receipts: message.receipts,
        status: "cancelled", cancelledAt: new Date().toISOString(), file: null,
      }) || message;
      pushMessageStatus(current);
      const targets = [...new Set([
        ...onlineRecipientIds(message), ...operatorIds(),
        ...onlineIdsForKey(senderKeyOf(message)),
      ])];
      if (targets.length)
        pushEvent("voice-message-cancelled",
          { message: messageSummary(current) }, { to: targets });
      return send(res, 200, { ok: true, message: messageSummaryFor(current, identity) });
    }
    return fail(res, 404, "not_found", "rota não encontrada");
  }

  // ----- Auditoria de transmissões (somente operador) -----
  // GET /api/v1/audit?from=<ISO>&to=<ISO>&person=<nome|id>&limit=N
  //   &format=json|csv — quem falou, quando, escopo/par, duração,
  //   ouvintes e resultado. Sem áudio (gravação é outro endpoint).
  if (route === "GET /api/v1/audit") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "auditoria somente para o operador da central");
    const format = url.searchParams.get("format") || "json";
    if (!["json", "csv"].includes(format))
      return fail(res, 400, "invalid_format", "format deve ser json ou csv");
    const { total, transmissions } = audit.listAudit({
      from: url.searchParams.get("from"),
      to: url.searchParams.get("to"),
      person: url.searchParams.get("person"),
      limit: url.searchParams.get("limit"),
    });
    if (format === "csv") {
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="sentinela-auditoria.csv"',
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      return res.end("\uFEFF" + audit.auditToCsv(transmissions)); // BOM p/ Excel
    }
    // callLog: sessões de chamada (grupo/individual/privada legada)
    // com quem iniciou, tipo, participantes e duração — sem áudio,
    // sem segredos. Transmissões dentro da chamada têm scope
    // group/individual (legada: private) e callId.
    const callLog = (store.load().callLog || []).slice(-100).reverse();
    return send(res, 200, { total, recordingEnabled: audit.recordingEnabled(),
      transmissions, callLog });
  }

  // Download da gravação de uma transmissão (só operador, só se
  // RECORD_AUDIO=1 estava ligado e a retenção não apagou o arquivo).
  const auditAudioMatch = url.pathname.match(/^\/api\/v1\/audit\/([^/]+)\/audio$/);
  if (req.method === "GET" && auditAudioMatch) {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "gravação somente para o operador da central");
    const entry = audit.getAudit(auditAudioMatch[1]);
    if (!entry) return fail(res, 404, "audit_not_found", "transmissão não encontrada na auditoria");
    if (!entry.recording)
      return fail(res, 404, "recording_unavailable",
        "esta transmissão não foi gravada (RECORD_AUDIO desligado na época)");
    const full = audit.recordingPath(entry.id);
    if (!fs.existsSync(full))
      return fail(res, 404, "recording_unavailable",
        "gravação apagada pela retenção ou indisponível");
    const audio = fs.readFileSync(full);
    res.writeHead(200, {
      "Content-Type": "audio/wav",
      "Content-Length": audio.length,
      "Content-Disposition": `attachment; filename="transmissao-${entry.id}.wav"`,
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    });
    return res.end(audio);
  }

  // Apertar / soltar o botão de falar. Se estiver em chamada (grupo,
  // individual ou privada legada), o mesmo botão fala dentro da
  // sessão (floor da chamada — vale no modo message); senão, é o
  // floor do canal geral, como antes.
  if (route === "POST /api/v1/ptt/start" || route === "POST /api/v1/ptt/stop") {
    const pttBody = await readBody(req).catch(() => ({}));
    const call = currentCallOf(me);
    if (call) {
      const scope = call.legacyPrivate ? "private" : call.type;
      if (route === "POST /api/v1/ptt/start") {
        if (!callsEnabled())
          return send(res, 200, { granted: false, scope, callId: call.id,
            speaker: call.speaker, code: "calls_disabled",
            communicationMode: communicationMode() });
        if (call.state === "ringing")
          return send(res, 200, { granted: false, scope, callId: call.id,
            speaker: null, code: "call_ringing", state: "ringing",
            sessionId: call.id });
        const granted = grantCallFloor(call, me);
        return send(res, 200, { granted, scope, callId: call.id,
          speaker: isFullDuplexCall(call) ? null : call.speaker,
          audioMode: callAudioMode(call), fullDuplex: isFullDuplexCall(call),
          requiresPtt: !isFullDuplexCall(call) });
      }
      releaseCallFloor(call, me);
      return send(res, 200, { granted: false, scope, callId: call.id,
        speaker: isFullDuplexCall(call) ? null : call.speaker,
        audioMode: callAudioMode(call), fullDuplex: isFullDuplexCall(call),
        requiresPtt: !isFullDuplexCall(call) });
    }
    if (route === "POST /api/v1/ptt/start") {
      // Modo message: floor geral nunca é concedido (granted:false mantém o
      // contrato que clientes antigos já entendem; code explica).
      if (!liveEnabled())
        return send(res, 200, { granted: false, scope: "general", speaker,
          code: "live_disabled", communicationMode: communicationMode() });
      if (speaker && speaker !== me)
        return send(res, 200, { granted: false, scope: "general", speaker });
      const resolved = resolveChannelGroups(identityOf(me),
        pttBody.groups ?? pttBody.channelGroups ?? pttBody.group);
      if (resolved.error)
        return send(res, 200, { granted: false, scope: "general", speaker,
          code: resolved.error.code, message: resolved.error.message });
      speaker = me;
      speakerGroups = resolved.groups;
      pushEvent("floor", { speaker, channelGroups: speakerGroups,
        channelGroupLabels: groupLabels(speakerGroups),
        beep: beepForGroups(speakerGroups) });
      pushStatus(me);
      return send(res, 200, { granted: true, scope: "general", speaker,
        channelGroups: speakerGroups,
        channelGroupLabels: groupLabels(speakerGroups) });
    }
    if (speaker === me) {
      speaker = null;
      speakerGroups = [];
      relay.endTransmission(me, "floor-released");
      pushEvent("floor", { speaker: null, channelGroups: [] });
      pushStatus(me);
    }
    return send(res, 200, { granted: false, scope: "general", speaker });
  }

  return fail(res, 404, "not_found", "rota não encontrada");
});

// Canal de áudio: upgrade WebSocket em GET /api/v1/audio (WSS quando
// atrás de HTTPS, ex.: Render). Autenticação é a primeira mensagem
// do canal — token em URL é recusado de propósito. O upgrade é
// permitido quando há canal: voz geral ao vivo (live/hybrid) OU
// chamadas ligadas (qualquer modo, inclusive message — o relay só
// entrega dentro de sessão ativa). Sem canal, 403 + JSON claro.
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/api/v1/audio" || url.searchParams.has("token")) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!audioChannelEnabled()) {
    const body = JSON.stringify({ error: { code: "live_disabled",
      message: "canal de áudio desativado: modo mensagem sem chamadas " +
        "e sem quase ao vivo (SENTINELA_MODE=message, SENTINELA_CALLS=0 " +
        "e SENTINELA_NEAR_LIVE=0); leia GET /api/v1/config",
      communicationMode: communicationMode() } });
    socket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    socket.destroy();
    console.log("[audio] upgrade recusado: sem canal de áudio (live_disabled)");
    return;
  }
  const accepted = relay.accept();
  const conn = handleUpgrade(req, socket, head, accepted.callbacks);
  if (conn) accepted.attach(conn);
});

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Sentinela PTT v${VERSION} (API v1, protocolo ${PROTOCOL_VERSION}) rodando na porta ${PORT}`);
    console.log(`Modo de comunicação: ${communicationMode()} ` +
      (liveEnabled() ? "(voz geral ao vivo ligada)" : "(mensagens de voz; geral ao vivo desativado)") +
      `; chamadas em grupo/individual ${callsEnabled() ? "ligadas" : "desligadas (SENTINELA_CALLS=0)"}` +
      " — troque com SENTINELA_MODE=message|live|hybrid");
    console.log(`Neste computador: http://localhost:${PORT}`);
    for (const nets of Object.values(os.networkInterfaces()))
      for (const net of nets || [])
        if (net.family === "IPv4" && !net.internal) console.log(`Na rede local:    http://${net.address}:${PORT}`);
    if (!process.env.OPERATOR_PASSWORD)
      console.log("Aviso: OPERATOR_PASSWORD não definida — papel de operador (central) indisponível.");
    if (audit.recordingEnabled())
      console.log("Aviso: RECORD_AUDIO=1 — transmissões estão sendo GRAVADAS em data/recordings/ " +
        `(retenção de ${audit.recordingRetentionDays()} dias). Veja o aviso legal no README.`);
  });
}
module.exports = server;
