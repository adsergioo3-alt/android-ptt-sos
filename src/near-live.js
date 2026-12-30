// Transmissão "quase ao vivo" (v1.5.0, preparada localmente):
// a mensagem de voz é enviada em pedaços numerados de PCM enquanto
// a pessoa ainda fala; quem declarou a capacidade no auth do WS
// (/api/v1/audio, capabilities.nearLive) ouve com ~bufferMs de
// atraso, e ao encerrar o servidor monta o WAV e cria a mensagem
// normal no histórico (mesmas regras de expiração/receipts/fila
// offline). Quem não declarou (app antigo) não recebe pedaço
// nenhum — só a mensagem final, como sempre. Recado NÃO usa este
// caminho (continua gravado e enviado de uma vez).
//
// Este módulo é só o protocolo/sessão: quem decide destino,
// isolamento e a criação da mensagem é o server.js (deps), e quem
// transporta é o relay (src/audio-relay.js). Contrato completo em
// docs/API.md ("Quase ao vivo").
const crypto = require("crypto");

const SAMPLE_RATE = 16000;
const BYTES_PER_SEC = SAMPLE_RATE * 2; // PCM16 mono = 32000 B/s
const MAX_DURATION_SEC = 60;
const MAX_TOTAL_BYTES = MAX_DURATION_SEC * BYTES_PER_SEC;
// Taxa por sessão (balde de fichas em bytes de PCM): PCM em tempo
// real = 32 KB/s; capacidade de 4 s e reposição de 2x absorvem
// rajada/reenvio de faltantes sem deixar inundar os ouvintes.
const BUCKET_CAPACITY_BYTES = 128 * 1024;
const BUCKET_REFILL_BYTES_PER_SEC = 64 * 1024;
const MAX_REQUEST_SEQS = 240;      // teto de seqs por near-live-request
const MAX_REQUESTS_PER_USER = 120; // teto de pedidos por destinatário/sessão
const TOMBSTONE_MS = 60 * 1000;    // end duplicado recebe o mesmo messageId

function isInt(n) { return Number.isInteger(n); }

// deps injetadas pelo server.js:
// - enabled() / chunkMs() / bufferMs() / idleMs() / maxSessionMs()
// - resolveDestination(sender, destination)
//     -> { scope, recipient, recipientNormalized, recipientRole,
//          recipientKeys, recipients, recipientIds }
//        | { error: { code, message } }
//   recipientIds = sessões online que podem ouvir os pedaços agora
//   (sem o remetente, sem quem está em chamada — ocupado recebe só
//   a mensagem final). O isolamento é decidido aqui, nunca pelo
//   cliente além de declarar o destino.
// - sendCapable(userId, obj) -> nº de conexões capazes que receberam
// - sendUser(userId, obj) -> nº de conexões (qualquer) que receberam
// - identityOf(userId) -> { name, role, normalized, key } | null
// - finalize(session, pcmBuffer) -> mensagem criada (com .id)
class NearLiveManager {
  constructor(deps) {
    this.deps = deps;
    this.sessions = new Map();   // txId -> sessão ativa
    this.bySender = new Map();   // senderId -> txId (um por remetente)
    this.completed = new Map();  // txId -> { messageId, senderId, at }
  }

  config() {
    return {
      enabled: this.deps.enabled(),
      chunkMs: this.deps.chunkMs(),
      bufferMs: this.deps.bufferMs(),
      maxDurationSec: MAX_DURATION_SEC,
      format: "pcm_s16le",
      sampleRate: SAMPLE_RATE,
      channels: 1,
    };
  }

  maxChunks(chunkMs) {
    return Math.max(1, Math.ceil((MAX_DURATION_SEC * 1000) / chunkMs));
  }
  // Pedaço esperado = chunkMs de PCM; tolerância de 25% p/ o cliente
  // agrupar frames de 20 ms com pequena variação. O último pedaço
  // pode ser menor (flush do resto).
  maxChunkBytes(chunkMs) {
    const expected = Math.round((chunkMs / 1000) * BYTES_PER_SEC);
    return Math.ceil((expected * 1.25) / 2) * 2;
  }

  // Entrada única: mensagem de texto near-live-* já autenticada.
  // reply(obj) responde só na conexão que mandou.
  handle(user, msg, reply) {
    switch (msg.type) {
      case "near-live-start": return this._start(user, msg, reply);
      case "near-live-chunk": return this._chunk(user, msg, reply);
      case "near-live-request": return this._request(user, msg, reply);
      case "near-live-end": return this._end(user, msg, reply);
      case "near-live-cancel": return this._cancel(user, msg, reply);
      default: return undefined;
    }
  }

  _error(reply, code, message, extra = {}) {
    reply({ type: "near-live-error", code, message, ...extra });
  }

  _start(user, msg, reply) {
    if (!this.deps.enabled())
      return this._error(reply, "near_live_disabled",
        "quase ao vivo desativado neste servidor " +
        "(SENTINELA_NEAR_LIVE=0); grave e envie a mensagem normalmente");
    if (this.bySender.has(user.id))
      return this._error(reply, "near_live_busy",
        "você já tem uma transmissão quase ao vivo em andamento; " +
        "encerre ou cancele antes de começar outra",
        { txId: this.bySender.get(user.id) });
    const destination = msg.destination;
    if (!destination || typeof destination !== "object" ||
        !["general", "private", "group"].includes(destination.scope))
      return this._error(reply, "invalid_destination",
        "destination.scope deve ser general, private ou group");
    if (destination.recado)
      return this._error(reply, "recado_not_supported",
        "recado não usa quase ao vivo; envie pelo caminho gravado " +
        "(POST /messages?to=<nome>&recado=1)");
    const resolved = this.deps.resolveDestination(user, destination);
    if (!resolved || resolved.error)
      return this._error(reply,
        resolved?.error?.code || "invalid_destination",
        resolved?.error?.message || "destino inválido");

    const chunkMs = this.deps.chunkMs();
    const bufferMs = this.deps.bufferMs();
    const session = {
      txId: crypto.randomUUID(),
      sender: { id: user.id, name: user.name, role: user.role,
        normalized: user.normalized, key: user.key },
      scope: resolved.scope,
      recipient: resolved.recipient ?? null,
      recipientNormalized: resolved.recipientNormalized ?? null,
      recipientRole: resolved.recipientRole ?? null,
      recipientKeys: resolved.recipientKeys ?? null,
      channelGroups: resolved.channelGroups || [],
      channelGroupLabels: resolved.channelGroupLabels || [],
      beep: resolved.beep || null,
      recipients: resolved.recipients || [],
      recipientIds: new Set(resolved.recipientIds || []),
      notifiedIds: new Set(), // quem recebeu o near-live-start
      heardKeys: new Map(),   // identityKey -> { name, role } (recebeu pedaço)
      chunks: new Map(),      // seq -> Buffer PCM
      totalBytes: 0,
      chunkMs, bufferMs,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      bucket: BUCKET_CAPACITY_BYTES,
      bucketAt: Date.now(),
      requestsByUser: new Map(),
      idleTimer: null,
      absoluteTimer: null,
      done: false,
    };
    this.sessions.set(session.txId, session);
    this.bySender.set(user.id, session.txId);
    this._armTimers(session);

    // Destinatários capazes ouvem desde já; quem não declarou a
    // capacidade (ou está sem canal) não recebe nada agora e pega
    // a mensagem final no histórico/fila, como um app antigo.
    for (const recipientId of session.recipientIds) {
      const sent = this.deps.sendCapable(recipientId, {
        type: "near-live-start",
        txId: session.txId,
        from: session.sender.name,
        fromId: session.sender.id,
        scope: session.scope,
        channelGroups: session.channelGroups,
        channelGroupLabels: session.channelGroupLabels,
        beep: session.beep,
        chunkMs, bufferMs,
      });
      if (sent > 0) session.notifiedIds.add(recipientId);
    }
    console.log(`[quase-ao-vivo] ${session.txId.slice(0, 8)}: ` +
      `${session.sender.name} (${session.sender.role}) -> ${session.scope}` +
      (session.recipient ? ` (${session.recipient})` : "") +
      `; ${session.notifiedIds.size}/${session.recipientIds.size} ` +
      "destinatário(s) online ouvindo os pedaços");
    reply({ type: "near-live-started", txId: session.txId, chunkMs, bufferMs });
    return undefined;
  }

  _sessionForSender(user, msg, reply) {
    const session = typeof msg.txId === "string"
      ? this.sessions.get(msg.txId) : null;
    if (!session) {
      // End repetido depois de finalizar: devolve o mesmo messageId
      // (o cliente pode não ter visto a confirmação).
      const done = typeof msg.txId === "string"
        ? this.completed.get(msg.txId) : null;
      if (done && done.senderId === user.id && msg.type === "near-live-end")
        reply({ type: "near-live-ended", txId: msg.txId,
          messageId: done.messageId });
      else
        this._error(reply, "unknown_tx",
          "transmissão quase ao vivo não encontrada (expirou, foi " +
          "cancelada ou já encerrou)", { txId: msg.txId || null });
      return null;
    }
    if (session.sender.id !== user.id) {
      this._error(reply, "not_sender",
        "só o remetente envia pedaços/encerra esta transmissão",
        { txId: session.txId });
      return null;
    }
    return session;
  }

  _touch(session) {
    session.lastActivityAt = Date.now();
    this._armIdle(session);
  }
  _armTimers(session) {
    this._armIdle(session);
    const maxMs = this.deps.maxSessionMs();
    if (maxMs > 0) {
      session.absoluteTimer = setTimeout(
        () => this._expire(session, "session_timeout",
          "transmissão quase ao vivo passou do tempo máximo de sessão"),
        maxMs);
      session.absoluteTimer.unref();
    }
  }
  _armIdle(session) {
    clearTimeout(session.idleTimer);
    const idleMs = this.deps.idleMs();
    if (idleMs > 0) {
      session.idleTimer = setTimeout(
        () => this._expire(session, "session_timeout",
          "transmissão quase ao vivo ociosa por tempo demais; cancelada"),
        idleMs);
      session.idleTimer.unref();
    }
  }
  _clearTimers(session) {
    clearTimeout(session.idleTimer);
    clearTimeout(session.absoluteTimer);
  }

  _chunk(user, msg, reply) {
    const session = this._sessionForSender(user, msg, reply);
    if (!session) return;
    const seq = msg.seq;
    const fail = (code, message) =>
      this._error(reply, code, message, { txId: session.txId, seq: seq ?? null });
    if (!isInt(seq) || seq < 0 || seq >= this.maxChunks(session.chunkMs))
      return fail("invalid_chunk",
        `seq deve ser inteiro entre 0 e ${this.maxChunks(session.chunkMs) - 1}`);
    if (typeof msg.pcm !== "string" || !msg.pcm.length ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(msg.pcm))
      return fail("invalid_chunk", "pcm deve ser base64 de PCM16 16 kHz mono");
    const pcm = Buffer.from(msg.pcm, "base64");
    if (!pcm.length || pcm.length % 2 !== 0 ||
        pcm.length > this.maxChunkBytes(session.chunkMs))
      return fail("invalid_chunk",
        `pedaço deve ter até ${this.maxChunkBytes(session.chunkMs)} bytes ` +
        `(${session.chunkMs} ms de PCM), tamanho par e não vazio`);

    const existing = session.chunks.get(seq);
    if (existing) {
      // Reenvio do mesmo pedaço (ex.: ack se perdeu): confirma de
      // novo sem repassar duplicado. Conteúdo diferente no mesmo
      // seq é conflito — vale o primeiro.
      if (existing.equals(pcm)) {
        this._touch(session);
        reply({ type: "near-live-ack", txId: session.txId, seq });
      } else {
        fail("chunk_conflict",
          "já existe um pedaço diferente com este seq; vale o primeiro");
      }
      return;
    }
    if (session.totalBytes + pcm.length > MAX_TOTAL_BYTES)
      return fail("too_long",
        `mensagem quase ao vivo passa de ${MAX_DURATION_SEC}s; encerre ou cancele`);
    // Taxa: balde de fichas por sessão.
    const now = Date.now();
    session.bucket = Math.min(BUCKET_CAPACITY_BYTES,
      session.bucket +
        ((now - session.bucketAt) / 1000) * BUCKET_REFILL_BYTES_PER_SEC);
    session.bucketAt = now;
    if (pcm.length > session.bucket)
      return fail("rate_limited",
        "pedaços rápido demais; guarde a cópia e reenvie os faltantes");
    session.bucket -= pcm.length;

    session.chunks.set(seq, pcm);
    session.totalBytes += pcm.length;
    this._touch(session);
    // Repassa só para quem foi avisado no início e declarou a
    // capacidade; o base64 original vai como veio (sem recodificar).
    for (const recipientId of session.notifiedIds) {
      const sent = this.deps.sendCapable(recipientId, {
        type: "near-live-chunk", txId: session.txId, seq, pcm: msg.pcm,
      });
      if (sent > 0) this._markHeard(session, recipientId);
    }
    reply({ type: "near-live-ack", txId: session.txId, seq });
    return undefined;
  }

  _markHeard(session, userId) {
    const identity = this.deps.identityOf(userId);
    if (identity && !session.heardKeys.has(identity.key))
      session.heardKeys.set(identity.key,
        { name: identity.name, role: identity.role });
  }

  // Receptor pede os pedaços que faltaram: o servidor reenvia só
  // para ele e só se ele for destinatário avisado desta transmissão.
  // Terceiro (ou tx desconhecida) não recebe nada — nem erro que
  // confirme a existência da transmissão.
  _request(user, msg, reply) {
    const session = typeof msg.txId === "string"
      ? this.sessions.get(msg.txId) : null;
    if (!session || !session.notifiedIds.has(user.id)) return;
    if (!Array.isArray(msg.seqs)) return;
    const count = (session.requestsByUser.get(user.id) || 0) + 1;
    if (count > MAX_REQUESTS_PER_USER) return;
    session.requestsByUser.set(user.id, count);
    const seqs = [...new Set(msg.seqs.filter(isInt))]
      .slice(0, MAX_REQUEST_SEQS);
    let resent = 0;
    for (const seq of seqs) {
      const pcm = session.chunks.get(seq);
      if (!pcm) continue;
      reply({ type: "near-live-chunk", txId: session.txId, seq,
        pcm: pcm.toString("base64") });
      resent++;
    }
    if (resent > 0) {
      this._markHeard(session, user.id);
      this._touch(session);
    }
    return undefined;
  }

  _end(user, msg, reply) {
    const session = this._sessionForSender(user, msg, reply);
    if (!session) return;
    const total = msg.totalChunks;
    if (!isInt(total) || total < 1 || total > this.maxChunks(session.chunkMs))
      return this._error(reply, "invalid_total_chunks",
        `totalChunks deve ser inteiro entre 1 e ${this.maxChunks(session.chunkMs)}`,
        { txId: session.txId });
    // Pedaço além do total declarado: o total é a autoridade, então
    // o remetente corrige o totalChunks (incluindo o pedaço) em vez
    // de o servidor truncar áudio que o ouvinte já recebeu.
    for (const seq of session.chunks.keys())
      if (seq >= total)
        return this._error(reply, "invalid_total_chunks",
          `já chegou o pedaço ${seq}; totalChunks deve incluí-lo`,
          { txId: session.txId });
    const missing = [];
    for (let seq = 0; seq < total; seq++)
      if (!session.chunks.has(seq)) missing.push(seq);
    if (missing.length) {
      // Aguarda o remetente reenviar os faltantes (ele mantém cópia)
      // e mandar near-live-end de novo; o timeout de ociosidade
      // continua valendo a partir daqui.
      this._touch(session);
      reply({ type: "near-live-missing", txId: session.txId, seqs: missing });
      return;
    }
    const parts = [];
    let bytes = 0;
    for (let seq = 0; seq < total; seq++) {
      const pcm = session.chunks.get(seq);
      parts.push(pcm);
      bytes += pcm.length;
    }
    if (bytes > MAX_TOTAL_BYTES)
      return this._error(reply, "too_long",
        `mensagem quase ao vivo passa de ${MAX_DURATION_SEC}s`,
        { txId: session.txId });
    const pcm = Buffer.concat(parts, bytes);
    let message;
    try {
      message = this.deps.finalize(session, pcm);
    } catch (err) {
      console.log(`[quase-ao-vivo] falha ao criar a mensagem final: ${err.message}`);
      return this._error(reply, "finalize_failed",
        "não consegui guardar a mensagem final; tente encerrar de novo",
        { txId: session.txId });
    }
    this._remove(session);
    this.completed.set(session.txId,
      { messageId: message.id, senderId: session.sender.id, at: Date.now() });
    const tomb = setTimeout(
      () => this.completed.delete(session.txId), TOMBSTONE_MS);
    tomb.unref();
    // Avisa quem ouviu os pedaços (cliente suprime o autoplay
    // duplicado pelo messageId e confirma played ao terminar) e
    // confirma ao remetente. O evento normal de mensagem pendente
    // é disparado pelo finalize (server.js).
    for (const recipientId of session.notifiedIds)
      this.deps.sendCapable(recipientId, {
        type: "near-live-end", txId: session.txId, messageId: message.id,
      });
    console.log(`[quase-ao-vivo] ${session.txId.slice(0, 8)} encerrada: ` +
      `${total} pedaço(s), ${Math.round((bytes / BYTES_PER_SEC) * 10) / 10}s, ` +
      `virou a mensagem ${message.id.slice(0, 8)} (${session.scope}); ` +
      `${session.heardKeys.size} ouvinte(s) quase ao vivo`);
    reply({ type: "near-live-ended", txId: session.txId,
      messageId: message.id,
      ...(message.summary ? { message: message.summary } : {}) });
    return undefined;
  }

  _cancel(user, msg, reply) {
    const session = this._sessionForSender(user, msg, reply);
    if (!session) return;
    this._drop(session, "cancelled");
    reply({ type: "near-live-cancelled", txId: session.txId });
    return undefined;
  }

  // Remetente caiu/saiu: cancela sem criar mensagem e avisa quem
  // estava ouvindo parar. Destinatário que caiu só deixa de receber
  // pedaços — a mensagem final segue as regras normais (offline).
  userGone(userId) {
    const txId = this.bySender.get(userId);
    if (txId) {
      const session = this.sessions.get(txId);
      if (session) this._drop(session, "sender_disconnected");
    }
    for (const session of this.sessions.values())
      session.notifiedIds.delete(userId);
  }

  _expire(session, code, message) {
    if (session.done) return;
    console.log(`[quase-ao-vivo] ${session.txId.slice(0, 8)} expirada ` +
      `(${code}); cancelada sem criar mensagem`);
    this._drop(session, code);
    // O remetente pode ainda estar conectado: avisa o motivo.
    this.deps.sendUser(session.sender.id, {
      type: "near-live-error", code, message, txId: session.txId,
    });
  }

  _drop(session, reason) {
    if (session.done) return;
    for (const recipientId of session.notifiedIds)
      this.deps.sendCapable(recipientId, {
        type: "near-live-cancel", txId: session.txId, reason,
      });
    this._remove(session);
  }

  _remove(session) {
    session.done = true;
    this._clearTimers(session);
    this.sessions.delete(session.txId);
    if (this.bySender.get(session.sender.id) === session.txId)
      this.bySender.delete(session.sender.id);
    session.chunks.clear();
  }
}

module.exports = { NearLiveManager, MAX_DURATION_SEC, BYTES_PER_SEC };
