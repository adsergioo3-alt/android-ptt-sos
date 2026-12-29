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
// - Mensagem atrasada x recado (v1.2.0): mensagem NORMAL não ouvida
//   só toca sozinha dentro da validade de autoplay
//   (VOICE_MESSAGE_AUTOPLAY_TTL_MS, padrão 2 h); depois disso sai da
//   fila de autoplay DAQUELE destinatário (status "expirada" p/ ele,
//   resumo expiredSummary ao entrar), mas continua no histórico e
//   ouvível manualmente enquanto o áudio existir (TTL de 24 h).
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
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const store = require("./store");
const { handleUpgrade } = require("./ws");
const { AudioRelay } = require("./audio-relay");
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
// Canal de áudio disponível: voz geral ao vivo (live/hybrid) OU
// chamadas. É isto que features.liveAudio/audio.enabled refletem.
function audioChannelEnabled() {
  return liveEnabled() || callsEnabled();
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
  return {
    version: VERSION,
    protocolVersion: PROTOCOL_VERSION,
    minSupportedProtocolVersion: MIN_SUPPORTED_PROTOCOL_VERSION,
    communicationMode: mode,
    features: {
      voiceMessages: true,
      generalMessages: true,
      privateMessages: true,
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
      // v1.3.0: grupo com participantes escolhidos, status ocupado,
      // call-waiting discreto, interrupção pela central (join/pull)
      // e recado ao ocupado. Ligados junto com as chamadas.
      selectableGroupCall: calls,
      busyStatus: calls,
      callWaiting: calls,
      operatorInterrupt: calls,
      busyRecado: calls,
    },
    capabilities: {
      voiceMessageMaxBytes: voiceMaxBytes(),
      voiceMessageTtlMs: voiceTtlMs(),
      voiceMessageAutoplayTtlMs: voiceAutoplayTtlMs(),
      voiceMessageRetentionMs: voiceRetentionMs(),
      voiceMessageMaxDurationSec: VOICE_MAX_DURATION_SEC,
      voiceMessageMimeTypes: Object.keys(VOICE_FORMATS),
      privateCallTimeoutMs: privateTimeoutMs(),
      callTimeoutMs: privateTimeoutMs(),
    },
    // Orientações para o cliente montar a tela sem regra fixa no APK.
    clientGuidance: {
      primaryAction: mode === "message" ? "record-message" : "push-to-talk",
      recordToggle: true, // um toque grava, outro para e envia
      autoplayMessages: true, // tocar sozinho, em sequência, com bipe
      beepBeforeMessage: true,
      maxDurationSec: VOICE_MAX_DURATION_SEC,
      destinations: {
        collaborator: ["general", "operator"],
        operator: ["general", "collaborator"],
      },
      // Mensagens atrasadas/recado: o cliente NÃO toca fila velha
      // (o servidor já filtra pendingMessages), mostra o resumo de
      // expiradas e destaca o recado da central ao entrar.
      messages: {
        autoplayTtlMs: voiceAutoplayTtlMs(),
        expiredSummary: true,
        recadoAoEntrar: true,
        recadoAutoplay: true,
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
      },
    },
    negotiation: negotiationFor(clientProtocol),
    // Voz ao vivo pelo servidor (WebSocket + PCM), sem WebRTC/TURN.
    // enabled=true quando há canal: geral ao vivo (live/hybrid) ou
    // chamadas (qualquer modo). No modo message, abrir o canal só
    // para chamada — frame fora de chamada é rejeitado no servidor.
    audio: {
      enabled: live || calls,
      forGeneralLive: live,
      forCalls: calls,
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
    voiceMessage: {
      maxBytes: voiceMaxBytes(),
      ttlMs: voiceTtlMs(),
      autoplayTtlMs: voiceAutoplayTtlMs(),
      retentionMs: voiceRetentionMs(),
      maxDurationSec: VOICE_MAX_DURATION_SEC,
      mimeTypes: Object.keys(VOICE_FORMATS),
      scopes: ["general", "private"],
      receipts: true,
      replay: true,
    },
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
  };
  // kind: "message" (normal, com validade de autoplay) ou "recado"
  // (recado ao entrar da central: privado p/ colaborador nomeado,
  // sem validade de autoplay). Mensagem antiga sem kind = normal.
  const kind = (m.kind === "recado" || m.recado === true) ? "recado" : "message";
  const scope = kind === "recado" ? "private"
    : (m.scope === "general" ? "general" : "private");
  // Recado antigo é central -> colaborador; recado ao ocupado
  // (v1.3.0) pode ter destinatário colaborador OU central nomeada,
  // então o recipientRole gravado é respeitado quando existe.
  const recipientRole = scope === "general" ? null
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
    recipient: scope === "general" ? null : (m.recipient ?? null),
    recipientNormalized: scope === "general" ? null : (m.recipientNormalized ?? null),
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
  if (m.scope === "general") return true;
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
  return !!m.file && m.status !== "cancelled" && m.status !== "expired";
}
// ----- validade de autoplay / expirada por destinatário / recado -----
// Recado nunca expira p/ autoplay (autoplayExpiresAt = null): entra
// na fila ao entrar até ser ouvido. Normal: criada + autoplay TTL.
function autoplayExpiresAtMs(m) {
  if (m.kind === "recado") return null;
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
// Pode tocar sozinha p/ quem pediu: destinatário, não ouvida, áudio
// disponível e (recado OU dentro da validade de autoplay). Recado
// p/ ocupado fica represado (autoplayEligible=false enquanto busy).
function autoplayEligibleFor(m, identity, now = Date.now()) {
  return audioAvailable(m) && isRecipientParty(m, identity) &&
    !receiptOf(m, identity)?.playedAt && !autoplayPassed(m, now) &&
    !recadoHeldFor(m, identity);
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
    if (m.kind === "recado" || m.status === "cancelled") continue;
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
    .filter((m) => m.kind !== "recado" && m.status !== "cancelled" &&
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
// Fila de autoplay de um usuário: geral que ele ainda não ouviu +
// privadas para ele ainda não ouvidas, mais antigas primeiro — mas
// normal passada da validade de autoplay NÃO entra (expirada p/ ele;
// fica no histórico p/ ouvir manualmente). Recado entra sempre,
// mesmo antigo, até ser ouvido (ordem de criação).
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
const calls = new Map();    // callId -> sessão de chamada ativa (grupo/individual)
const userCall = new Map(); // userId -> callId (no máximo uma chamada por pessoa)
// Relay de voz: o estado de floor/chamada daqui decide quem ouve;
// o cliente nunca informa escopo (ver src/audio-relay.js).
const relay = new AudioRelay({
  userForToken(token) {
    const userId = sessions.get(token);
    const p = userId && presence.get(userId);
    return p ? { id: userId, name: p.name, role: p.role } : null;
  },
  publicUser,
  floorOf(userId) {
    const call = currentCallOf(userId);
    if (call) {
      // Dentro de chamada o áudio só sai com o floor da sessão e
      // com as chamadas ligadas — vale também no modo message.
      if (!callsEnabled() || call.speaker !== userId) return null;
      touchCall(call); // falar conta como atividade (timeout)
      const peerId = call.type === "individual"
        ? [...call.participants.keys()].find((id) => id !== userId) || null
        : null;
      return {
        scope: call.legacyPrivate ? "private" : call.type,
        callId: call.id,
        peerId,
        participants: [...call.participants.values()]
          .map((u) => ({ id: u.id, name: u.name, role: u.role })),
      };
    }
    // Fora de chamada: só o floor geral dos modos live/hybrid.
    // No modo message nenhum frame é repassado (defesa em
    // profundidade; o ptt/start geral também não concede).
    if (!liveEnabled()) return null;
    return speaker === userId ? { scope: "general" } : null;
  },
  // Motivo da rejeição p/ log do relay (frame fora de chamada no
  // modo message é o caso novo: canal aberto, mas sem sessão).
  floorRejectionReason(userId) {
    const call = currentCallOf(userId);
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
      if (!call || !call.participants.has(userId)) return [];
      return [...call.participants.keys()].filter((id) => id !== userId);
    }
    // Geral: todos os outros que não estão em chamada.
    return [...presence.keys()].filter((id) => id !== userId && !userCall.has(id));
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
  const event = { seq: ++seq, ts: new Date().toISOString(), type, to: recipients, except, ...data };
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
function publicEvent({ to, except, ...rest }) { return rest; }
function eventsFor(userId, cursor) {
  return eventLog
    .filter((e) => e.seq > cursor && (!e.to || e.to.includes(userId)) && e.except !== userId)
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
  return p ? { id, name: p.name, role: p.role, status: statusOf(id),
    busy: userCall.has(id), audioReady: !!p.audioReady } : null;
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
  return p ? { id: userId, name: p.name, role: p.role } : null;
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
    speaker: call.speaker, // quem transmite na sessão (ou null)
    // v1.3.0: quem foi selecionado na criação (grupo com lista =
    // escolhidos + starter; sem lista = presentes livres; individual
    // = o par). Participantes atuais podem mudar depois.
    selectedParticipantIds: [...(call.selectedParticipantIds || [])],
    ...extra,
  };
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
  clearGeneralFloorFor([userId]);
  call.participants.set(userId, snapshot);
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

// Ao sair/encerrar chamada: entrega pendentes/recados represados a
// quem ficou livre (evento voice-messages-pending), se houver.
function deliverPendingAfterCall(userIds) {
  for (const userId of [...new Set(userIds || [])]) {
    if (!presence.has(userId) || userCall.has(userId)) continue;
    const identity = identityOf(userId);
    const pending = pendingMessagesForIdentity(identity);
    if (pending.length)
      pushEvent("voice-messages-pending",
        { messages: pending, expiredSummary: expiredSummaryForIdentity(identity) },
        { to: userId });
  }
}

// Libera o floor geral de quem entra em chamada (prioridade da
// chamada sobre o canal geral, como no privado antigo).
function clearGeneralFloorFor(userIds) {
  if (speaker && userIds.includes(speaker)) {
    const previous = speaker;
    speaker = null;
    relay.endTransmission(previous, "preempted");
    pushEvent("floor", { speaker: null });
    pushStatus(previous);
  }
}

function createCall({ type, starterId, participantIds, legacyPrivate = false,
    operatorId = null, targetId = null, selectedParticipantIds = null }) {
  clearGeneralFloorFor(participantIds);
  const starter = participantSnapshot(starterId);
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
    participantChanges: [],
    interruptions: [],
    lastActivityAt: Date.now(),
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
  // Todos os participantes entram ouvindo automaticamente (cliente
  // abre o WS de áudio ao receber call-started e confirma pronto).
  pushCallEvent("call-started", call);
  if (legacyPrivate) {
    pushEvent("private-call-incoming", { call: callSummary(call) }, { to: targetId });
    pushEvent("private-call-started", { call: callSummary(call) }, { to: operatorId });
  }
  for (const id of callParticipantIds(call)) pushStatus(id);
  return call;
}

function endCall(call, reason = "ended", { deliverPendingTo = null } = {}) {
  if (!calls.has(call.id)) return;
  if (call.speaker) relay.endTransmission(call.speaker, "call-ended");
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
  const call = createCall({ type: "individual", starterId: operatorId,
    participantIds: [operatorId, targetId], legacyPrivate,
    operatorId: legacyPrivate ? operatorId : null,
    targetId: legacyPrivate ? targetId : null,
    selectedParticipantIds: [operatorId, targetId] });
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

// Floor da sessão: um por vez; operador preempta (toma de quem está
// falando, encerrando a transmissão dele); os outros só com o floor
// livre. Retorna true se concedeu.
function grantCallFloor(call, userId) {
  touchCall(call);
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
      if (call.speaker === oldId) call.speaker = null; // floor não migra
      userCall.delete(oldId);
      userCall.set(newId, call.id);
      recordParticipantChange(call, "added", newId, newId, "session-replaced");
      persistCallLog(call);
    }
    if (speaker === oldId) speaker = null;
    relay.userGone(oldId);
    for (const res of p.sse) { try { res.end(); } catch {} }
    presence.delete(oldId);
    for (const [token, id] of sessions) if (id === oldId) sessions.delete(token);
    replaced.push(oldId);
    console.log(`[presença] ${me.name} (${me.role}) reconectou: ` +
      `sessão antiga substituída, sem duplicar na sala`);
  }
  return replaced;
}

function removeUser(userId, reason = "left") {
  const p = presence.get(userId);
  if (!p) return;
  const call = currentCallOf(userId);
  // Chamada primeiro (encerra transmissão/floor com a presença ainda
  // válida p/ os resumos), depois fecha o canal de áudio.
  if (call) {
    if (call.type === "group")
      leaveCall(call, userId, "peer-left", { deliverPending: false });
    else
      endCall(call, "peer-left", {
        deliverPendingTo: callParticipantIds(call).filter((id) => id !== userId),
      });
  }
  relay.userGone(userId); // encerra transmissão e fecha o canal de áudio
  presence.delete(userId);
  for (const [token, id] of sessions) if (id === userId) sessions.delete(token);
  if (speaker === userId) { speaker = null; pushEvent("floor", { speaker: null }); }
  pushEvent("user-left", { userId, reason });
}

// Presença expirada + timeout de inatividade das chamadas.
setInterval(() => {
  const now = Date.now();
  for (const [id, p] of [...presence]) {
    if (p.sse.size || relay.hasConnection(id)) p.lastSeen = now; // SSE/áudio aberto = presente
    else if (now - p.lastSeen > STALE_MS) removeUser(id, "timeout");
  }
  for (const call of [...calls.values()])
    if (now - call.lastActivityAt > privateTimeoutMs()) endCall(call, "timeout");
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
      callsEnabled: callsEnabled() });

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
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString("hex");
    const userRole = asOperator ? "operator" : "collaborator";
    const state = store.upsertUser({ id, name: clean, role: userRole, lastSeen: new Date().toISOString() });
    sessions.set(token, id);
    presence.set(id, { name: clean, role: userRole, lastSeen: Date.now(),
      sse: new Set(), audioReady: false });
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
      store.upsertKnownName(clean, normalizeName(clean), new Date().toISOString());
    for (const oldId of replacedIds)
      pushEvent("user-left", { userId: oldId, reason: "replaced" }, { except: id });
    pushEvent("user-joined", { user }, { except: id });
    const myCallAfterReplace = currentCallOf(id);
    if (replacedIds.length && myCallAfterReplace)
      pushCallEvent("call-updated", myCallAfterReplace);
    // Mensagens aguardando este usuário (geral não ouvida + privadas
    // para ele; vale também para a central): o cliente toca em
    // sequência automaticamente, sem interação (ver docs/API.md).
    // Normal velha não entra na fila: vira expiredSummary (resumo
    // discreto); recado antigo entra na fila normalmente.
    const myIdentity = identityOf(id);
    const pendingMessages = pendingMessagesForIdentity(myIdentity);
    const expiredSummary = expiredSummaryForIdentity(myIdentity);
    if (pendingMessages.length || expiredSummary.count)
      pushEvent("voice-messages-pending",
        { messages: pendingMessages, expiredSummary }, { to: id });
    return send(res, 200, {
      user,
      token,
      room: state.room,
      peers: usersOnline().filter((u) => u.id !== id),
      speaker,
      privateCall: legacyPrivateSummary(currentCallOf(id)),
      call: callSummary(currentCallOf(id)),
      pendingMessages,
      expiredSummary,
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
  if (route === "POST /api/v1/heartbeat")
    return send(res, 200, { ok: true, speaker, status: statusOf(me),
      privateCall: legacyPrivateSummary(currentCallOf(me)),
      call: callSummary(currentCallOf(me)),
      communicationMode: communicationMode() });
  if (route === "GET /api/v1/presence")
    return send(res, 200, { online: usersOnline(), speaker, me: publicUser(me),
      privateCall: legacyPrivateSummary(currentCallOf(me)),
      call: callSummary(currentCallOf(me)),
      communicationMode: communicationMode() });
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
      communicationMode: communicationMode(),
      config: configSnapshot(clientProtocolVersion(req, url)),
      pendingMessages: pendingMessagesForIdentity(identityOf(me)),
      expiredSummary: expiredSummaryForIdentity(identityOf(me)) })}\n\n`);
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

  if (route === "POST /api/v1/calls/group") {
    const body = await readBody(req);
    if (!callsEnabled()) return failCallsDisabled(res);
    if (body.participantIds !== undefined && !validIdList(body.participantIds))
      return fail(res, 400, "invalid_participants",
        "participantIds deve ser uma lista de ids de usuários online");
    const isOperator = myRole === "operator";
    const mine = currentCallOf(me);

    if (body.participantIds === undefined) {
      // Compatibilidade: sem lista = todos os presentes livres.
      if (mine && mine.type === "group")
        return send(res, 200, groupResponse(mine));
      if (mine && mine.type === "individual" && !isOperator)
        return fail(res, 409, "caller_busy",
          "você já está em uma chamada individual; encerre-a antes de chamar em grupo",
          { call: callSummary(mine) });
      const groups = activeGroupCalls();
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
      const freeIds = [...presence.keys()].filter((id) => !userCall.has(id));
      const busyParticipants = [...presence.keys()]
        .filter((id) => userCall.has(id)).map(publicUser);
      const call = createCall({ type: "group", starterId: me,
        participantIds: freeIds, selectedParticipantIds: freeIds });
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
      participantIds: [me, ...freeSelected], selectedParticipantIds: selected });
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
        return send(res, 201, { call: callSummary(call),
          interrupted: true, mode: "pull" });
      }
      return send(res, 200, { call: callSummary(mine),
        interrupted: false, mode: "already" });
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
        return send(res, 201, { call: callSummary(call),
          interrupted: true, mode: "pull" });
      }
      // Central sem urgência: ENTRA na chamada atual do alvo.
      operatorJoinCall(me, targetId, targetCall);
      return send(res, 200, { call: callSummary(targetCall),
        interrupted: true, mode: "join" });
    }

    // Alvo livre.
    if (mine) {
      if (isOperator && urgent) {
        detachFromCurrentCall(me, { byId: me, reason: "interrupted" });
        const call = createCall({ type: "individual", starterId: me,
          participantIds: [me, targetId] });
        return send(res, 201, { call: callSummary(call),
          interrupted: true, mode: "urgent" });
      }
      return fail(res, 409, "caller_busy",
        mine.type === "individual"
          ? "você já está em uma chamada individual"
          : "você já está em uma chamada em grupo; saia dela antes de chamar individual",
        { call: callSummary(mine) });
    }
    const call = createCall({ type: "individual", starterId: me,
      participantIds: [me, targetId] });
    return send(res, 201, { call: callSummary(call) });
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
      return send(res, 200, { call: callSummary(mine),
        interrupted: false, mode: "already" });
    if (targetCall) {
      const call = pullToNewIndividual(me, targetId, { legacyPrivate: true });
      return send(res, 201, { call: callSummary(call),
        interrupted: true, mode: "pull" });
    }
    if (userCall.has(me)) return fail(res, 409, "operator_busy", "você já está em uma chamada");
    const call = createCall({ type: "individual", starterId: me,
      participantIds: [me, targetId], legacyPrivate: true,
      operatorId: me, targetId });
    return send(res, 201, { call: callSummary(call) });
  }

  if (route === "GET /api/v1/calls/current")
    return send(res, 200, { call: callSummary(currentCallOf(me)) });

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
      const { ended } = leaveCall(call, me, "left");
      return send(res, 200, { ok: true, ended,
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
        if (call.legacyPrivate)
          pushEvent("private-call-delivered", { call: callSummary(call) },
            { to: call.operatorId });
        pushCallEvent("call-updated", call);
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
      const granted = grantCallFloor(call, me);
      return send(res, 200, { granted, scope, callId: call.id, speaker: call.speaker });
    }
    if (action === "ptt/stop") {
      releaseCallFloor(call, me);
      return send(res, 200, { granted: false, scope, callId: call.id, speaker: call.speaker });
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
      recipientRole = null;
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
    if (wantsRecado) {
      const invalidRecado = () => myRole !== "operator"
        ? rejectRecipient(403, "recado_operator_only",
          "recado só é permitido da central para um colaborador nomeado " +
          "ou para uma pessoa online ocupada nomeada (toca ao sair da chamada)")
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
      if (busyIdentities.length === 1 &&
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
        normalized: meIdentity.normalized },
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
    if (wantsRecado)
      appendMessageAudit({
        type: "recado-created", startedAt: now.toISOString(),
        messageId: id, kind: "recado", scope,
        sender: { name: meIdentity.name, role: meIdentity.role },
        recipient: { name: recipientName, role: recipientRole },
        createdAt: now.toISOString(), expiresAt: message.expiresAt,
      });
    const summary = messageSummaryFor(message, meIdentity);
    // Destinatários online avisados na hora para tocar sozinho; quem
    // está offline (ou entrar depois, no geral) pega na fila do join.
    // Resumo do ponto de vista do destinatário (kind/recado/myStatus/
    // autoplayEligible); p/ geral recém-criada vale p/ todos.
    const onlineTargets = onlineRecipientIds(message)
      .filter((id) => !wantsRecado || !userCall.has(id));
    if (wantsRecado && recipientNormalized)
      summary.recadoHeld = identityBusy({
        role: recipientRole, normalized: recipientNormalized,
        key: identityKey(recipientRole, recipientNormalized),
      });
    if (onlineTargets.length)
      pushEvent("voice-message-pending",
        { message: messageSummaryFor(message, identityOf(onlineTargets[0])) },
        { to: onlineTargets });
    pushMessageStatus(message);
    return send(res, 201, { message: summary });
  }

  // Nomes conhecidos (para a central escolher destinatário offline).
  if (route === "GET /api/v1/known-names") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "nomes conhecidos somente para o operador da central");
    const onlineNormalized = new Set([...presence.values()]
      .filter((p) => p.role === "collaborator").map((p) => normalizeName(p.name)));
    return send(res, 200, { names: store.listKnownNames().map((k) => ({
      name: k.name, lastSeen: k.lastSeen, online: onlineNormalized.has(k.normalized),
    })) });
  }

  // Pendentes do próprio usuário: fila de autoplay (geral/privadas
  // não ouvidas dentro da validade + recados, mais antigas primeiro)
  // e o resumo das normais expiradas p/ ele sem ouvir.
  if (route === "GET /api/v1/messages/pending")
    return send(res, 200, {
      messages: pendingMessagesForIdentity(identityOf(me)),
      expiredSummary: expiredSummaryForIdentity(identityOf(me)),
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
    const call = currentCallOf(me);
    if (call) {
      const scope = call.legacyPrivate ? "private" : call.type;
      if (route === "POST /api/v1/ptt/start") {
        if (!callsEnabled())
          return send(res, 200, { granted: false, scope, callId: call.id,
            speaker: call.speaker, code: "calls_disabled",
            communicationMode: communicationMode() });
        const granted = grantCallFloor(call, me);
        return send(res, 200, { granted, scope, callId: call.id, speaker: call.speaker });
      }
      releaseCallFloor(call, me);
      return send(res, 200, { granted: false, scope, callId: call.id, speaker: call.speaker });
    }
    if (route === "POST /api/v1/ptt/start") {
      // Modo message: floor geral nunca é concedido (granted:false mantém o
      // contrato que clientes antigos já entendem; code explica).
      if (!liveEnabled())
        return send(res, 200, { granted: false, scope: "general", speaker,
          code: "live_disabled", communicationMode: communicationMode() });
      if (speaker && speaker !== me)
        return send(res, 200, { granted: false, scope: "general", speaker });
      speaker = me;
      pushEvent("floor", { speaker });
      pushStatus(me);
      return send(res, 200, { granted: true, scope: "general", speaker });
    }
    if (speaker === me) {
      speaker = null;
      relay.endTransmission(me, "floor-released");
      pushEvent("floor", { speaker: null });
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
        "(SENTINELA_MODE=message e SENTINELA_CALLS=0); leia GET /api/v1/config",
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
