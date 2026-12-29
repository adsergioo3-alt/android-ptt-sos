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
// - Chamada privada central -> colaborador: só os dois recebem
//   sinalização/áudio; o colaborador ouve automaticamente (cliente),
//   microfone mudo, botão PTT só para responder
// - MODO DE COMUNICAÇÃO dirigido pelo servidor (v1.0.0, SENTINELA_MODE):
//   "message" (padrão) = mensagens de voz gravadas como modo principal
//   e voz ao vivo DESATIVADA por configuração; "live" = só ao vivo;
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
const STALE_MS = 20000; // sem heartbeat/eventos por 20s = saiu da sala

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
      liveAudio: live,
      privateCalls: live,
      audit: true,
    },
    capabilities: {
      voiceMessageMaxBytes: voiceMaxBytes(),
      voiceMessageTtlMs: voiceTtlMs(),
      voiceMessageRetentionMs: voiceRetentionMs(),
      voiceMessageMaxDurationSec: VOICE_MAX_DURATION_SEC,
      voiceMessageMimeTypes: Object.keys(VOICE_FORMATS),
      privateCallTimeoutMs: privateTimeoutMs(),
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
    },
    negotiation: negotiationFor(clientProtocol),
    // Voz ao vivo pelo servidor (WebSocket + PCM), sem WebRTC/TURN.
    // enabled=false no modo message: nem tente abrir o canal.
    audio: {
      enabled: live,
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
    voiceMessage: {
      maxBytes: voiceMaxBytes(),
      ttlMs: voiceTtlMs(),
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
  const scope = m.scope === "general" ? "general" : "private";
  const recipientRole = scope === "general" ? null
    : (m.recipientRole === "operator" ? "operator" : "collaborator");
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
    ...m, scope, sender, recipientRole,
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
  if (m.recipientRole === "operator") return identity.role === "operator";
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

function messageSummary(m) {
  if (!m) return null;
  const n = normalizeMessage(m);
  const { file, receipts, ...rest } = n; // caminho interno nunca vai p/ cliente
  const receiptList = Object.values(receipts)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    ...rest,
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
  if (kind === "played" && !receipt.playedAt) { receipt.playedAt = now; changed = true; }
  if (!changed) return { message: n, changed: false };
  const receipts = { ...n.receipts, [identity.key]: receipt };
  const updated = store.updateMessage(n.id, {
    scope: n.scope, sender: n.sender, recipientRole: n.recipientRole,
    durationSec: n.durationSec, receipts,
    deliveredAt: n.deliveredAt || receipt.deliveredAt,
    playedAt: n.playedAt || receipt.playedAt,
    status: aggregateStatus({ ...n, receipts }),
  });
  return { message: normalizeMessage(updated || n), changed: true };
}
// Expiração: vencido o TTL, o áudio é apagado (fim do replay). Se
// ninguém ouviu, status vira "expired" (como antes); se alguém ouviu,
// o status continua "played" e os receipts guardam quem/quando — só o
// áudio some. Metadado fica pela retenção e depois é purgado.
function sweepMessages() {
  const now = Date.now();
  for (const raw of store.listMessages()) {
    const m = normalizeMessage(raw);
    if (m.status === "cancelled" || !m.file) continue;
    if (Date.parse(m.expiresAt) > now) continue;
    deleteMessageAudio(m);
    const nobodyPlayed = !Object.values(m.receipts).some((r) => r.playedAt);
    const updated = store.updateMessage(m.id, {
      scope: m.scope, sender: m.sender, recipientRole: m.recipientRole,
      receipts: m.receipts, file: null,
      expiredAt: m.expiredAt || new Date().toISOString(),
      status: nobodyPlayed ? "expired" : m.status,
    });
    if (updated) pushMessageStatus(updated);
  }
  store.purgeMessages(now - voiceRetentionMs());
}
// Fila offline de um usuário: geral que ele ainda não ouviu + privadas
// para ele ainda não ouvidas, dentro da validade, mais antigas primeiro.
function pendingMessagesForIdentity(identity) {
  if (!identity) return [];
  sweepMessages();
  return store.listMessages().map(normalizeMessage)
    .filter((m) => audioAvailable(m) && isRecipientParty(m, identity) &&
      !receiptOf(m, identity)?.playedAt)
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

const presence = new Map(); // userId -> { name, role, lastSeen, sse:Set<res> }
let speaker = null;         // userId transmitindo no canal GERAL
const calls = new Map();    // callId -> chamada privada ativa
const userCall = new Map(); // userId -> callId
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
    // Modo message: nenhum frame ao vivo é repassado, mesmo se um
    // cliente antigo abrir o canal e mandar PCM (defesa em profundidade;
    // o upgrade já é recusado e o ptt/start não concede).
    if (!liveEnabled()) return null;
    const call = currentCallOf(userId);
    if (call) {
      if (call.speaker !== userId) return null;
      return { scope: "private", callId: call.id,
        peerId: call.operatorId === userId ? call.targetId : call.operatorId };
    }
    return speaker === userId ? { scope: "general" } : null;
  },
  recipientsOf(userId, floor) {
    if (floor.scope === "private") return [floor.peerId];
    // Geral: todos os outros que não estão em chamada privada.
    return [...presence.keys()].filter((id) => id !== userId && !userCall.has(id));
  },
  touchPresence(userId) {
    const p = presence.get(userId);
    if (p) p.lastSeen = Date.now();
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
  if (userCall.has(userId)) return "private"; // em chamada privada (ocupado)
  if (speaker === userId) return "speaking";
  return "online";
}
function publicUser(id) {
  const p = presence.get(id);
  return p ? { id, name: p.name, role: p.role, status: statusOf(id) } : null;
}
function usersOnline() {
  return [...presence.keys()].map(publicUser);
}
function pushStatus(userId) {
  const u = publicUser(userId);
  if (u) pushEvent("user-status", { user: u });
}

// ---------- chamada privada ----------
function callSummary(call) {
  if (!call) return null;
  return {
    id: call.id,
    operator: publicUser(call.operatorId) || { id: call.operatorId, name: call.operatorName, role: "operator" },
    target: publicUser(call.targetId) || { id: call.targetId, name: call.targetName, role: "collaborator" },
    startedAt: call.startedAt,
    deliveredAt: call.deliveredAt,
    speaker: call.speaker, // quem transmite dentro do privado (ou null)
  };
}
function currentCallOf(userId) {
  const id = userCall.get(userId);
  return id ? calls.get(id) || null : null;
}
function touchCall(call) { call.lastActivityAt = Date.now(); }

function endCall(call, reason = "ended") {
  if (!calls.has(call.id)) return;
  if (call.speaker) relay.endTransmission(call.speaker, "call-ended");
  calls.delete(call.id);
  userCall.delete(call.operatorId);
  userCall.delete(call.targetId);
  const endedAt = new Date().toISOString();
  store.updateCallLog(call.id, { endedAt, endReason: reason });
  const summary = { ...callSummary(call), endedAt, reason };
  // Só o par recebe o fim da chamada; o resto só vê o status voltar.
  pushEvent("private-call-ended", { call: summary, reason },
    { to: [call.operatorId, call.targetId] });
  pushStatus(call.operatorId);
  pushStatus(call.targetId);
}

// Floor privado: a central tem prioridade (toma o floor do
// colaborador, encerrando a transmissão dele); o colaborador só fala
// com o floor livre. Retorna true se concedeu.
function grantPrivateFloor(call, userId) {
  touchCall(call);
  if (call.speaker && call.speaker !== userId && userId !== call.operatorId)
    return false;
  if (call.speaker && call.speaker !== userId)
    relay.endTransmission(call.speaker, "preempted");
  call.speaker = userId;
  pushEvent("private-floor", { callId: call.id, speaker: userId },
    { to: [call.operatorId, call.targetId] });
  return true;
}
function releasePrivateFloor(call, userId) {
  touchCall(call);
  if (call.speaker === userId) {
    call.speaker = null;
    relay.endTransmission(userId, "floor-released");
    pushEvent("private-floor", { callId: call.id, speaker: null },
      { to: [call.operatorId, call.targetId] });
  }
}

function removeUser(userId, reason = "left") {
  const p = presence.get(userId);
  if (!p) return;
  const call = currentCallOf(userId);
  relay.userGone(userId); // encerra transmissão e fecha o canal de áudio
  presence.delete(userId);
  for (const [token, id] of sessions) if (id === userId) sessions.delete(token);
  if (speaker === userId) { speaker = null; pushEvent("floor", { speaker: null }); }
  if (call) endCall(call, "peer-left");
  pushEvent("user-left", { userId, reason });
}

// Presença expirada + timeout de inatividade da chamada privada.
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
    `(SENTINELA_MODE=message). Grave e envie uma mensagem de voz.`,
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
      protocolVersion: PROTOCOL_VERSION, communicationMode: communicationMode() });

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
    presence.set(id, { name: clean, role: userRole, lastSeen: Date.now(), sse: new Set() });
    const user = publicUser(id);
    // Cadastro leve: colaborador que já entrou pode receber mensagem
    // de voz pelo nome mesmo offline depois.
    if (!asOperator)
      store.upsertKnownName(clean, normalizeName(clean), new Date().toISOString());
    pushEvent("user-joined", { user }, { except: id });
    // Mensagens aguardando este usuário (geral não ouvida + privadas
    // para ele; vale também para a central): o cliente toca em
    // sequência automaticamente, sem interação (ver docs/API.md).
    const pendingMessages = pendingMessagesForIdentity(identityOf(id));
    if (pendingMessages.length)
      pushEvent("voice-messages-pending", { messages: pendingMessages }, { to: id });
    return send(res, 200, {
      user,
      token,
      room: state.room,
      peers: usersOnline().filter((u) => u.id !== id),
      speaker,
      privateCall: null,
      pendingMessages,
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
      privateCall: callSummary(currentCallOf(me)),
      communicationMode: communicationMode() });
  if (route === "GET /api/v1/presence")
    return send(res, 200, { online: usersOnline(), speaker, me: publicUser(me),
      privateCall: callSummary(currentCallOf(me)),
      communicationMode: communicationMode() });
  if (route === "GET /api/v1/ptt") {
    const call = currentCallOf(me);
    return send(res, 200, { speaker, privateSpeaker: call ? call.speaker : null,
      privateCall: callSummary(call), communicationMode: communicationMode(),
      liveEnabled: liveEnabled() });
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
      privateCall: callSummary(currentCallOf(me)),
      communicationMode: communicationMode(),
      config: configSnapshot(clientProtocolVersion(req, url)),
      pendingMessages: pendingMessagesForIdentity(identityOf(me)) })}\n\n`);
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

  // ----- Chamada privada central -> colaborador -----
  // Iniciar (somente operador). Prioridade: libera o floor geral do alvo
  // (e do operador) mesmo se estiverem falando no canal geral.
  if (route === "POST /api/v1/calls/private") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "somente o operador da central inicia chamada privada");
    // Modo message: chamada privada ao vivo recusada com código próprio
    // (o privado gravado central<->colaborador continua em /messages).
    if (!liveEnabled()) { req.resume(); return failLiveDisabled(res, "chamada privada ao vivo"); }
    const { targetId } = await readBody(req);
    const target = presence.get(targetId);
    if (!target) return fail(res, 404, "peer_offline", "colaborador não está na sala");
    if (targetId === me || target.role !== "collaborator")
      return fail(res, 400, "invalid_target", "o destino deve ser um colaborador");
    if (userCall.has(me)) return fail(res, 409, "operator_busy", "você já está em uma chamada privada");
    if (userCall.has(targetId)) return fail(res, 409, "target_busy", "colaborador já está em chamada privada");

    if (speaker === targetId || speaker === me) {
      const previous = speaker;
      speaker = null;
      relay.endTransmission(previous, "preempted");
      pushEvent("floor", { speaker: null });
    }
    const call = {
      id: crypto.randomUUID(),
      operatorId: me, operatorName: presence.get(me).name,
      targetId, targetName: target.name,
      startedAt: new Date().toISOString(),
      deliveredAt: null,
      speaker: null,
      lastActivityAt: Date.now(),
    };
    calls.set(call.id, call);
    userCall.set(me, call.id);
    userCall.set(targetId, call.id);
    store.appendCallLog({
      id: call.id,
      operator: { id: me, name: call.operatorName },
      target: { id: targetId, name: call.targetName },
      startedAt: call.startedAt, deliveredAt: null, endedAt: null, endReason: null,
    });
    const summary = callSummary(call);
    // Alvo: tocar bipe e abrir o áudio automaticamente (sem interação).
    pushEvent("private-call-incoming", { call: summary }, { to: targetId });
    pushEvent("private-call-started", { call: summary }, { to: me });
    // Demais: só o status público muda, sem conteúdo nem destino revelado
    // além de "em privado".
    pushStatus(me);
    pushStatus(targetId);
    return send(res, 201, { call: summary });
  }

  if (route === "GET /api/v1/calls/current")
    return send(res, 200, { call: callSummary(currentCallOf(me)) });

  // Histórico de chamadas (quem chamou quem, início/fim/entrega; sem áudio).
  if (route === "GET /api/v1/calls/history") {
    if (myRole !== "operator")
      return fail(res, 403, "operator_only", "histórico somente para o operador da central");
    return send(res, 200, { calls: store.load().callLog || [] });
  }

  const callMatch = url.pathname.match(/^\/api\/v1\/calls\/([^/]+)\/(end|delivered|ptt\/start|ptt\/stop)$/);
  if (req.method === "POST" && callMatch) {
    const call = calls.get(callMatch[1]);
    if (!call) return fail(res, 404, "call_not_found", "chamada não encontrada ou já encerrada");
    if (me !== call.operatorId && me !== call.targetId)
      return fail(res, 403, "not_participant", "você não participa desta chamada");
    const action = callMatch[2];

    if (action === "delivered") {
      if (me !== call.targetId)
        return fail(res, 403, "target_only", "só o colaborador confirma a entrega");
      if (!call.deliveredAt) {
        call.deliveredAt = new Date().toISOString();
        store.updateCallLog(call.id, { deliveredAt: call.deliveredAt });
        pushEvent("private-call-delivered", { call: callSummary(call) }, { to: call.operatorId });
      }
      touchCall(call);
      return send(res, 200, { ok: true, call: callSummary(call) });
    }
    if (action === "end") {
      endCall(call, me === call.operatorId ? "operator-ended" : "target-ended");
      return send(res, 200, { ok: true });
    }
    // PTT dentro do privado: floor próprio da chamada. A central tem
    // prioridade: se o colaborador estiver respondendo, o operador toma
    // o floor ao apertar; o colaborador só fala com o floor livre.
    if (action === "ptt/start") {
      if (!liveEnabled())
        return send(res, 200, { granted: false, scope: "private", callId: call.id,
          speaker: call.speaker, code: "live_disabled",
          communicationMode: communicationMode() });
      const granted = grantPrivateFloor(call, me);
      return send(res, 200, { granted, scope: "private", callId: call.id, speaker: call.speaker });
    }
    if (action === "ptt/stop") {
      releasePrivateFloor(call, me);
      return send(res, 200, { granted: false, scope: "private", callId: call.id, speaker: call.speaker });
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
  // Privado é só central<->colaborador: colaborador para outro
  // colaborador pelo nome é recusado (use o geral).
  if (route === "POST /api/v1/messages") {
    const meIdentity = identityOf(me);
    const scopeParam = String(url.searchParams.get("scope") || "").trim().toLowerCase();
    const toRaw = String(
      url.searchParams.get("to") || req.headers["x-recipient-name"] || ""
    ).trim().replace(/\s+/g, " ").slice(0, 30);
    const toNormalized = normalizeName(toRaw);
    const wantsGeneral = scopeParam === "general" ||
      ["general", "geral", "all", "*"].includes(toNormalized);
    let scope = null, recipientName = null, recipientNormalized = null,
      recipientRole = null;
    const rejectRecipient = (status, code, message) => {
      req.resume();
      return fail(res, status, code, message);
    };
    if (scopeParam && !["general", "private"].includes(scopeParam))
      return rejectRecipient(400, "invalid_scope", "scope deve ser general ou private");
    if (wantsGeneral) {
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
      scope,
      sender: { id: me, name: meIdentity.name, role: meIdentity.role,
        normalized: meIdentity.normalized },
      recipient: recipientName,
      recipientNormalized,
      recipientRole,
      durationSec,
      receipts: {}, // entregue/ouvida por destinatário (identityKey)
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + voiceTtlMs()).toISOString(),
      sizeBytes: size,
      mime,
      status: "pending", // agregado: pending -> delivered -> played | cancelled | expired
      deliveredAt: null, playedAt: null, cancelledAt: null, expiredAt: null,
      file,
    });
    // Nome passa a ser conhecido: dá para enviar de novo com ele offline.
    if (recipientRole === "collaborator")
      store.upsertKnownName(recipientName, recipientNormalized, null);
    const summary = messageSummaryFor(message, meIdentity);
    // Destinatários online avisados na hora para tocar sozinho; quem
    // está offline (ou entrar depois, no geral) pega na fila do join.
    const onlineTargets = onlineRecipientIds(message);
    if (onlineTargets.length)
      pushEvent("voice-message-pending", { message: messageSummary(message) },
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

  // Pendentes do próprio usuário: geral ainda não ouvida + privadas
  // para ele ainda não ouvidas, mais antigas primeiro (fila offline).
  if (route === "GET /api/v1/messages/pending")
    return send(res, 200, {
      messages: pendingMessagesForIdentity(identityOf(me)),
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
    const format = url.searchParams.get("format") || "json";
    if (!["json", "csv"].includes(format))
      return fail(res, 400, "invalid_format", "format deve ser json ou csv");
    if (format === "csv" && myRole !== "operator")
      return fail(res, 403, "operator_only", "exportação de auditoria somente para o operador da central");
    const status = url.searchParams.get("status");
    const scopeFilter = url.searchParams.get("scope");
    const direction = url.searchParams.get("direction");
    const person = normalizeName(url.searchParams.get("person") || "");
    const mineOnly = myRole !== "operator" ||
      ["1", "true"].includes(url.searchParams.get("mine") || "");
    const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 100), 500));
    const all = store.listMessages().map(normalizeMessage)
      .filter((m) => !mineOnly || isSender(m, identity) || isRecipientParty(m, identity))
      .filter((m) => !status || m.status === status)
      .filter((m) => !scopeFilter || m.scope === scopeFilter)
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
      ].join(";")];
      for (const m of page) {
        const receipts = Object.values(m.receipts);
        lines.push([
          m.id, m.createdAt, m.sender.name, m.sender.role, m.scope,
          m.scope === "general" ? "(geral)"
            : m.recipientRole === "operator" ? "(central)" : m.recipient,
          m.durationSec ?? "", m.sizeBytes, m.status,
          receipts.filter((r) => r.deliveredAt).map((r) => r.name).join(", "),
          receipts.filter((r) => r.playedAt).map((r) => r.name).join(", "),
          m.expiresAt,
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
    });
  }

  const msgMatch = url.pathname.match(
    /^\/api\/v1\/messages\/([^/]+)(?:\/(audio|delivered|played|cancel))?$/);
  if (msgMatch && (req.method === "GET" || req.method === "POST")) {
    sweepMessages();
    const raw = store.getMessage(msgMatch[1]);
    if (!raw) return fail(res, 404, "message_not_found", "mensagem não encontrada");
    const message = normalizeMessage(raw);
    const action = msgMatch[2] || null;
    const identity = identityOf(me);

    // Status de uma mensagem: quem pode acessar (destinatário,
    // remetente ou central). Privado alheio: 403, sem vazar conteúdo.
    if (!action && req.method === "GET") {
      if (!canAccessMessage(message, identity))
        return fail(res, 403, "not_recipient", "mensagem privada de outra pessoa");
      return send(res, 200, { message: messageSummaryFor(message, identity) });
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
    return send(res, 200, { total, recordingEnabled: audit.recordingEnabled(), transmissions });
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

  // Apertar / soltar o botão de falar. Se estiver em chamada privada,
  // o mesmo botão responde dentro do privado (floor da chamada);
  // senão, é o floor do canal geral, como antes.
  if (route === "POST /api/v1/ptt/start" || route === "POST /api/v1/ptt/stop") {
    const call = currentCallOf(me);
    if (call) {
      if (route === "POST /api/v1/ptt/start") {
        if (!liveEnabled())
          return send(res, 200, { granted: false, scope: "private", callId: call.id,
            speaker: call.speaker, code: "live_disabled",
            communicationMode: communicationMode() });
        const granted = grantPrivateFloor(call, me);
        return send(res, 200, { granted, scope: "private", callId: call.id, speaker: call.speaker });
      }
      releasePrivateFloor(call, me);
      return send(res, 200, { granted: false, scope: "private", callId: call.id, speaker: call.speaker });
    }
    if (route === "POST /api/v1/ptt/start") {
      // Modo message: floor nunca é concedido (granted:false mantém o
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
// do canal — token em URL é recusado de propósito. No modo message o
// upgrade é recusado com 403 + JSON claro (live_disabled): o cliente
// deve ler o /config e nem tentar abrir o canal.
server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/api/v1/audio" || url.searchParams.has("token")) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!liveEnabled()) {
    const body = JSON.stringify({ error: { code: "live_disabled",
      message: "voz ao vivo desativada: servidor no modo mensagem de voz " +
        "(SENTINELA_MODE=message); leia GET /api/v1/config",
      communicationMode: communicationMode() } });
    socket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    socket.destroy();
    console.log("[audio] upgrade recusado: modo message (live_disabled)");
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
      (liveEnabled() ? "(voz ao vivo ligada)" : "(mensagens de voz; ao vivo desativado)") +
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
