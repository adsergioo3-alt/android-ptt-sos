// Relay de voz pelo servidor (v1.6.0): substitui o WebRTC mesh.
// O cliente abre um WebSocket em GET /api/v1/audio, autentica com o
// token de sessão na primeira mensagem e envia PCM cru enquanto tem
// o floor. O servidor decide quem ouve a partir do estado de
// floor/chamada privada — nunca confia em escopo vindo do cliente —
// e repassa tx-start + frames binários + tx-end aos destinatários.
//
// Contrato completo em docs/API.md ("Canal de áudio").
// - PCM 16-bit little-endian, 16000 Hz, mono, frames de 20 ms
//   (320 amostras = 640 bytes); aceita 320–1280 bytes, múltiplo de 2.
// - Sem floor = frame descartado. Taxa limitada por balde de fichas.
// - Geral (live/hybrid): todos os outros na sala (quem está em
//   chamada NÃO recebe o geral). Grupo: outros participantes da
//   sessão. Individual/privado legado: só o par. Nunca devolve ao
//   transmissor. No modo message o canal abre para chamada, mas
//   frame fora de sessão ativa é rejeitado e registrado.
// - Cada transmissão vira um registro de auditoria (src/audit.js);
//   gravação WAV só com RECORD_AUDIO=1.
// - Diagnóstico (v1.0.0): log no servidor por transmissão (início/fim,
//   frames recebidos/repassados/sem ouvinte/rejeitados, destinatários)
//   e por queda de WebSocket (código + motivo + duração). O transmissor
//   recebe {type:"tx-status", listeners:N} quando o nº de ouvintes com
//   canal aberto muda — sem isso, falar "para ninguém" era silencioso
//   (causa provável do intermitente; ver docs/API.md).
// - Quase ao vivo (v1.5.0): o auth pode declarar
//   capabilities:{nearLive:true}; só conexão que declarou recebe
//   pedaços (app antigo ignora e recebe a mensagem final). As
//   mensagens de texto near-live-* são entregues ao NearLiveManager
//   via deps.onNearLiveMessage; o relay só transporta.
// - Toque da privada (v1.6.0): o auth também pode declarar
//   capabilities:{privateCallRing:true}; o relay só repassa a
//   declaração ao servidor (deps.onCapabilities), que guarda na
//   presença e decide ringing x direto. Frame de quem está
//   tocando é rejeitado pelo floorOf do servidor (sem aceite,
//   sem áudio).
const crypto = require("crypto");
const audit = require("./audit");

const FRAME_MIN_BYTES = 320;   // 10 ms de PCM 16 kHz
const FRAME_MAX_BYTES = 1280;  // 40 ms
const SILENCE_END_MS = 350;    // sem frame aceito por >300 ms = fim
const AUTH_TIMEOUT_DEFAULT_MS = 5000;
// Balde de fichas por transmissor: PCM normal = 32 KB/s. Capacidade
// de 2 s e reposição de 1,5x a taxa normal absorve rajadas de rede
// sem deixar um cliente inundar os ouvintes.
const BUCKET_CAPACITY_BYTES = 64 * 1024;
const BUCKET_REFILL_BYTES_PER_SEC = 48 * 1024;
const SLOW_LISTENER_DROP_BYTES = 256 * 1024; // acima disso, descarta p/ esse ouvinte
const SLOW_LISTENER_CLOSE_BYTES = 1024 * 1024;

function authTimeoutMs() {
  const n = Number(process.env.AUDIO_AUTH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : AUTH_TIMEOUT_DEFAULT_MS;
}

// Dependências injetadas pelo server.js (estado de presença/floor):
// - userForToken(token) -> { id, name, role } | null
// - publicUser(id) -> { id, name, role, status } | null
// - floorOf(userId) -> { scope:"general" } |
//                      { scope:"group"|"individual"|"private",
//                        callId, peerId, participants } | null
// - floorRejectionReason(userId) -> motivo p/ log quando sem floor
// - recipientsOf(userId, floor) -> [userId] quem deve ouvir agora
// - touchPresence(userId) — conexão de áudio conta como presença
// - onAudioReady(userId, ready) — handshake/prontidão do canal
// - callSummaryFor(userId) -> resumo da chamada atual (p/ o ready)
// - nearLiveConfig() -> { enabled, chunkMs, bufferMs, ... } (p/ o ready)
// - privateCallRingConfig() -> { enabled, timeoutMs } (p/ o ready)
// - onCapabilities(userId, capabilities) — declaração no auth
// - onNearLiveMessage(user, msg, reply) — protocolo quase ao vivo
// - onAudioDisconnect(userId) — última conexão do usuário caiu
class AudioRelay {
  constructor(deps) {
    this.deps = deps;
    this.connections = new Map(); // userId -> Set<conn>
    this.transmissions = new Map(); // userId -> transmissão ativa
  }

  hasConnection(userId) {
    const set = this.connections.get(userId);
    return !!set && set.size > 0;
  }

  // Conexão capaz de quase ao vivo = declarou capabilities.nearLive
  // no auth. Sem declaração, nenhum pedaço é enviado (app antigo só
  // recebe a mensagem final pelo caminho normal).
  hasNearLiveConnection(userId) {
    const set = this.connections.get(userId);
    if (!set) return false;
    for (const conn of set)
      if (conn._audioState?.capabilities?.nearLive) return true;
    return false;
  }

  // Envia JSON às conexões do usuário e devolve quantas receberam.
  // nearLiveOnly: só conexões que declararam a capacidade; ouvinte
  // lento demais (>512 KB pendentes) é pulado neste pedaço — ele
  // pede o faltante com near-live-request em vez de atrasar todos.
  sendJsonToUser(userId, obj, { nearLiveOnly = false } = {}) {
    const set = this.connections.get(userId);
    if (!set) return 0;
    let sent = 0;
    for (const conn of set) {
      if (nearLiveOnly && !conn._audioState?.capabilities?.nearLive) continue;
      if (nearLiveOnly && conn.bufferedAmount > 512 * 1024) continue;
      conn.sendJson(obj);
      sent++;
    }
    return sent;
  }

  // Registra uma conexão WS recém-aceita (ainda sem autenticação).
  // Retorna os callbacks para o handleUpgrade de src/ws.js.
  accept() {
    const state = {
      user: null,           // preenchido na autenticação
      capabilities: { nearLive: false, privateCallRing: false },
      conn: null,
      bucket: BUCKET_CAPACITY_BYTES,
      bucketAt: Date.now(),
      rejected: 0,          // frames descartados nesta conexão
      rejectedLoggedAt: 0,
      lastActivityAt: Date.now(),
      connectedAt: Date.now(),
      authTimer: null,
      pingTimer: null,
    };
    state.authTimer = setTimeout(() => {
      if (!state.user && state.conn) {
        state.conn.sendJson({ type: "error", code: "auth_timeout",
          message: "autentique em até 5s com {\"type\":\"auth\",\"token\":\"...\"}" });
        state.conn.close(1008, "auth timeout");
      }
    }, authTimeoutMs());
    state.authTimer.unref();

    const callbacks = {
      onText: (text) => this._onText(state, text),
      onBinary: (buffer) => this._onBinary(state, buffer),
      onPong: () => { state.lastActivityAt = Date.now(); },
      onClose: (code, reason) => this._onClose(state, code, reason),
    };
    return {
      callbacks,
      attach: (conn) => {
        state.conn = conn;
        // Ping periódico + queda de conexão morta (sem pong/atividade).
        state.pingTimer = setInterval(() => {
          if (Date.now() - state.lastActivityAt > 60000) {
            conn.close(1001, "sem atividade");
            return;
          }
          conn.ping();
          if (state.user) this.deps.touchPresence(state.user.id);
        }, 25000);
        state.pingTimer.unref();
      },
    };
  }

  _onText(state, text) {
    state.lastActivityAt = Date.now();
    let msg;
    try { msg = JSON.parse(text); } catch { msg = null; }
    if (!state.user) {
      // Primeira mensagem tem que ser a autenticação. O token nunca
      // vai em URL nem em log — só aqui, dentro do canal (WSS em HTTPS).
      const user = msg && msg.type === "auth" && typeof msg.token === "string"
        ? this.deps.userForToken(msg.token)
        : null;
      if (!user) {
        console.log("[audio] autenticação recusada no canal de áudio " +
          "(token inválido/sessão expirada); fechando conexão");
        state.conn.sendJson({ type: "error", code: "unauthorized",
          message: "token inválido ou sessão expirada; entre novamente" });
        state.conn.close(1008, "unauthorized");
        return;
      }
      clearTimeout(state.authTimer);
      state.user = user;
      // Capacidade declarada pelo cliente: só quem declarou
      // nearLive recebe pedaços do quase ao vivo.
      state.capabilities = {
        nearLive: msg.capabilities?.nearLive === true,
        privateCallRing: msg.capabilities?.privateCallRing === true,
      };
      if (this.deps.onCapabilities)
        this.deps.onCapabilities(user.id, state.capabilities);
      console.log(`[audio] canal aberto e autenticado: ${user.name} (${user.role})` +
        (state.capabilities.nearLive ? " [quase ao vivo]" : "") +
        (state.capabilities.privateCallRing ? " [toque privada]" : ""));
      if (!this.connections.has(user.id)) this.connections.set(user.id, new Set());
      this.connections.get(user.id).add(state.conn);
      state.conn._audioState = state;
      this.deps.touchPresence(user.id);
      // Prontidão: marca audioReady no servidor (emite call-updated
      // aos participantes se estiver em chamada) e confirma no ready.
      if (this.deps.onAudioReady) this.deps.onAudioReady(user.id, true);
      state.conn.sendJson({
        type: "ready",
        user: this.deps.publicUser(user.id) || user,
        audioReady: true,
        call: this.deps.callSummaryFor ? this.deps.callSummaryFor(user.id) : null,
        audio: { format: "pcm_s16le", sampleRate: 16000, channels: 1, frameMs: 20, frameBytes: 640 },
        // Quase ao vivo (aditivo): o servidor manda enabled/chunkMs/
        // bufferMs; o cliente obedece. Cliente antigo ignora.
        nearLive: this.deps.nearLiveConfig ? this.deps.nearLiveConfig() : null,
        // Toque da privada (aditivo): enabled/timeoutMs do servidor.
        privateCallRing: this.deps.privateCallRingConfig
          ? this.deps.privateCallRingConfig() : null,
        recordingEnabled: audit.recordingEnabled(),
      });
      // Se alguém já está transmitindo no escopo dele, ele entra
      // ouvindo no meio: recebe tx-start antes dos próximos frames
      // (o relay confere destinatários a cada frame).
      return;
    }
    // Já autenticado: quase ao vivo (v1.5.0) é o único protocolo de
    // texto do cliente neste canal — e mesmo nele o servidor decide
    // destino/isolamento a partir da sessão (ver src/near-live.js).
    // Qualquer outra mensagem de texto é ignorada (o controle é
    // pelas APIs REST; escopo de chamada nunca vem do cliente).
    if (msg && typeof msg.type === "string" &&
        msg.type.startsWith("near-live-") && this.deps.onNearLiveMessage) {
      this.deps.touchPresence(state.user.id);
      this.deps.onNearLiveMessage(state.user, msg,
        (obj) => state.conn.sendJson(obj));
    }
  }

  _onBinary(state, buffer) {
    state.lastActivityAt = Date.now();
    if (!state.user) {
      state.conn.sendJson({ type: "error", code: "unauthorized",
        message: "autentique antes de enviar áudio" });
      state.conn.close(1008, "unauthorized");
      return;
    }
    const userId = state.user.id;
    this.deps.touchPresence(userId);

    if (buffer.length < FRAME_MIN_BYTES || buffer.length > FRAME_MAX_BYTES ||
        buffer.length % 2 !== 0) {
      this._reject(state, "tamanho de frame inválido");
      return;
    }
    // Taxa: balde de fichas em bytes.
    const now = Date.now();
    state.bucket = Math.min(BUCKET_CAPACITY_BYTES,
      state.bucket + ((now - state.bucketAt) / 1000) * BUCKET_REFILL_BYTES_PER_SEC);
    state.bucketAt = now;
    if (buffer.length > state.bucket) {
      this._reject(state, "taxa acima do limite");
      return;
    }
    // Floor: decidido pelo servidor, no escopo atual do transmissor.
    const floor = this.deps.floorOf(userId);
    if (!floor) {
      this._reject(state, this.deps.floorRejectionReason
        ? this.deps.floorRejectionReason(userId) : "sem floor");
      return;
    }
    state.bucket -= buffer.length;

    let tx = this.transmissions.get(userId);
    if (tx && (tx.scope !== floor.scope || tx.callId !== (floor.callId || null))) {
      // Escopo trocou no meio (ex.: entrou em privado): encerra a
      // transmissão antiga antes de começar a nova.
      this._endTransmission(tx, "interrupted");
      tx = null;
    }
    if (!tx) tx = this._startTransmission(state, floor);
    tx.frames++;
    tx.bytes += buffer.length;
    tx.lastFrameAt = now;
    if (tx.recorder) {
      try { tx.recorder.write(buffer); } catch { tx.recorder = null; }
    }
    clearTimeout(tx.silenceTimer);
    tx.silenceTimer = setTimeout(
      () => this._endTransmission(tx, "silence"), SILENCE_END_MS);
    tx.silenceTimer.unref();

    this._relayFrame(tx, floor, buffer);
  }

  _reject(state, reason) {
    state.rejected++;
    const tx = state.user && this.transmissions.get(state.user.id);
    if (tx) tx.rejectedFrames++;
    // Log no servidor, no máximo 1x/min por conexão, sem segredos.
    const now = Date.now();
    if (now - state.rejectedLoggedAt > 60000) {
      state.rejectedLoggedAt = now;
      console.log(`[audio] frame descartado (${reason}) de ` +
        `${state.user ? state.user.name : "?"}; total na conexão: ${state.rejected}`);
    }
  }

  _startTransmission(state, floor) {
    const id = crypto.randomUUID();
    const peer = floor.peerId ? this.deps.publicUser(floor.peerId) : null;
    const tx = {
      id,
      userId: state.user.id,
      speaker: { id: state.user.id, name: state.user.name, role: state.user.role },
      scope: floor.scope,
      callId: floor.callId || null,
      peer: peer ? { id: peer.id, name: peer.name } : null,
      participants: floor.participants || null, // sessão (grupo/individual)
      txStatusSignature: null,
      startedAt: new Date(),
      frames: 0,
      bytes: 0,
      rejectedFrames: 0,
      listeners: new Set(),       // userIds que receberam tx-start
      listenerNames: new Map(),   // userId -> nome (auditoria)
      relayedFrames: 0,           // frames entregues a >= 1 ouvinte
      framesWithoutListeners: 0,  // frames sem nenhum ouvinte com canal
      warnedNoListeners: false,
      warnedSlowListener: false,
      droppedFrames: 0,           // descartes por ouvinte lento
      recorder: null,
      silenceTimer: null,
      ended: false,
    };
    if (audit.recordingEnabled()) {
      try { tx.recorder = audit.startRecording(id); }
      catch (err) { console.log(`[audio] gravação indisponível: ${err.message}`); }
    }
    this.transmissions.set(tx.userId, tx);
    const scopeLabel = { general: "geral", group: "grupo",
      individual: "individual", private: "privado" }[tx.scope] || tx.scope;
    console.log(`[audio] transmissão iniciada ${id.slice(0, 8)}: ` +
      `${tx.speaker.name} (${tx.speaker.role}) no ${scopeLabel}` +
      (tx.peer ? ` com ${tx.peer.name}` : "") +
      (tx.participants
        ? ` (${tx.participants.length} participante(s) na chamada)` : ""));
    return tx;
  }

  _relayFrame(tx, floor, buffer) {
    const recipients = new Set(this.deps.recipientsOf(tx.userId, floor));
    recipients.delete(tx.userId); // nunca devolve ao transmissor
    let delivered = false;
    // Quem deixou de ser destinatário (entrou em privado, saiu):
    // recebe tx-end e para de ouvir na hora.
    for (const listenerId of [...tx.listeners]) {
      if (!recipients.has(listenerId)) {
        this._sendToUser(listenerId, (conn) =>
          conn.sendJson({ type: "tx-end", fromId: tx.userId }));
        tx.listeners.delete(listenerId);
      }
    }
    for (const recipientId of recipients) {
      const conns = this.connections.get(recipientId);
      if (!conns || !conns.size) continue; // sem canal de áudio aberto
      if (!tx.listeners.has(recipientId)) {
        tx.listeners.add(recipientId);
        const u = this.deps.publicUser(recipientId);
        tx.listenerNames.set(recipientId, u ? u.name : recipientId);
        this._sendToUser(recipientId, (conn) => conn.sendJson({
          type: "tx-start",
          from: tx.speaker.name,
          fromId: tx.userId,
          scope: tx.scope,
          callId: tx.callId,
        }));
      }
      for (const conn of conns) {
        if (conn.bufferedAmount > SLOW_LISTENER_CLOSE_BYTES) {
          if (!tx.warnedSlowListener) {
            tx.warnedSlowListener = true;
            console.log(`[audio] transmissão ${tx.id.slice(0, 8)}: ouvinte ` +
              `${tx.listenerNames.get(recipientId) || recipientId} lento demais ` +
              `(>${SLOW_LISTENER_CLOSE_BYTES} bytes pendentes); fechando o canal dele`);
          }
          conn.close(1008, "ouvinte lento demais");
          continue;
        }
        if (conn.bufferedAmount > SLOW_LISTENER_DROP_BYTES) {
          tx.droppedFrames++; // protege os demais ouvintes do atraso
          if (!tx.warnedSlowListener) {
            tx.warnedSlowListener = true;
            console.log(`[audio] transmissão ${tx.id.slice(0, 8)}: descartando ` +
              `frames para ouvinte lento (${tx.listenerNames.get(recipientId) || recipientId})`);
          }
          continue;
        }
        conn.sendBinary(buffer);
        delivered = true;
      }
    }
    if (delivered) tx.relayedFrames++;
    else {
      // Frame aceito mas ninguém com canal de áudio aberto para ouvir:
      // é o sintoma "falei e ninguém ouviu" — loga uma vez por
      // transmissão, com quantos destinatários existiam na sala.
      tx.framesWithoutListeners++;
      if (!tx.warnedNoListeners) {
        tx.warnedNoListeners = true;
        console.log(`[audio] transmissão ${tx.id.slice(0, 8)} de ${tx.speaker.name}: ` +
          `frame sem ouvinte com canal de áudio aberto ` +
          `(${recipients.size} destinatário(s) na sala, 0 ouvindo agora)`);
      }
    }
    // tx-status indica destinatários prontos (canal aberto) e
    // ausentes (na sessão/sala, sem canal pronto) — inclusive o
    // caso "ninguém pronto", que antes era silencioso. Só reenvia
    // quando o conjunto muda.
    const recipientList = [...recipients].map((id) => {
      const u = this.deps.publicUser(id);
      return { id, name: u ? u.name : id,
        audioReady: this.hasConnection(id) };
    });
    const signature = recipientList
      .map((r) => `${r.id}:${r.audioReady ? 1 : 0}`).sort().join(",");
    if (signature !== tx.txStatusSignature) {
      tx.txStatusSignature = signature;
      const readyRecipients = recipientList.filter((r) => r.audioReady);
      const absentRecipients = recipientList.filter((r) => !r.audioReady);
      this._sendToUser(tx.userId, (conn) => conn.sendJson({
        type: "tx-status", transmissionId: tx.id,
        scope: tx.scope, callId: tx.callId,
        listeners: tx.listeners.size,
        listenerNames: [...tx.listeners].map((id) => tx.listenerNames.get(id) || id),
        recipients: recipientList,
        readyRecipients, absentRecipients,
      }));
      if (absentRecipients.length)
        console.log(`[audio] transmissão ${tx.id.slice(0, 8)} de ${tx.speaker.name}: ` +
          `destinatário(s) sem canal pronto: ` +
          absentRecipients.map((r) => r.name).join(", "));
    }
  }

  _sendToUser(userId, send) {
    const conns = this.connections.get(userId);
    if (!conns) return;
    for (const conn of conns) send(conn);
  }

  // Encerra a transmissão de um usuário (floor liberado, chamada
  // encerrada, prioridade da central, saída...). reason interno:
  // "floor-released" | "silence" = fim normal; demais = interrompida.
  endTransmission(userId, reason = "floor-released") {
    const tx = this.transmissions.get(userId);
    if (tx) this._endTransmission(tx, reason);
  }

  _endTransmission(tx, reason) {
    if (tx.ended) return;
    tx.ended = true;
    clearTimeout(tx.silenceTimer);
    if (this.transmissions.get(tx.userId) === tx)
      this.transmissions.delete(tx.userId);
    for (const listenerId of tx.listeners)
      this._sendToUser(listenerId, (conn) =>
        conn.sendJson({ type: "tx-end", fromId: tx.userId }));
    let recording = null;
    if (tx.recorder) {
      tx.recorder.close();
      recording = tx.recorder.file;
    }
    const endedAt = new Date();
    const normal = reason === "floor-released" || reason === "silence";
    const result = !normal
      ? "interrupted"
      : tx.listenerNames.size ? "delivered" : "no-listeners";
    try {
      audit.appendAudit({
        id: tx.id,
        startedAt: tx.startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        durationMs: endedAt - tx.startedAt,
        speaker: tx.speaker,
        scope: tx.scope, // general | group | individual | private (legado)
        peer: tx.peer,
        participants: tx.participants,
        callId: tx.callId,
        frames: tx.frames,
        relayedFrames: tx.relayedFrames,
        framesWithoutListeners: tx.framesWithoutListeners,
        bytes: tx.bytes,
        rejectedFrames: tx.rejectedFrames,
        droppedFrames: tx.droppedFrames,
        listeners: tx.listenerNames.size,
        listenerNames: [...tx.listenerNames.values()],
        result,
        endReason: reason,
        recording,
      });
    } catch (err) {
      console.log(`[audio] falha ao gravar auditoria: ${err.message}`);
    }
    console.log(`[audio] transmissão encerrada ${tx.id.slice(0, 8)}: ` +
      `${tx.speaker.name} ${tx.scope}, ` +
      `${Math.round((endedAt - tx.startedAt) / 100) / 10}s, ` +
      `frames recebidos ${tx.frames}, repassados ${tx.relayedFrames}, ` +
      `sem ouvinte ${tx.framesWithoutListeners}, rejeitados ${tx.rejectedFrames}, ` +
      `descartados p/ lento ${tx.droppedFrames}, ` +
      `ouvintes ${tx.listenerNames.size}` +
      (tx.listenerNames.size ? ` (${[...tx.listenerNames.values()].join(", ")})` : "") +
      `, resultado ${result} (${reason})`);
  }

  _onClose(state, code = 1006, reason = "") {
    clearTimeout(state.authTimer);
    clearInterval(state.pingTimer);
    const seconds = Math.round((Date.now() - state.connectedAt) / 100) / 10;
    if (!state.user) {
      console.log(`[audio] conexão fechada antes de autenticar ` +
        `(código ${code}${reason ? `, ${reason}` : ""}, ${seconds}s)`);
      return;
    }
    console.log(`[audio] canal fechado: ${state.user.name} (${state.user.role}), ` +
      `código ${code}${reason ? `, motivo: ${reason}` : ""}, durou ${seconds}s, ` +
      `frames rejeitados na conexão: ${state.rejected}` +
      (this.transmissions.has(state.user.id) ? ", transmitindo na queda" : ""));
    const set = this.connections.get(state.user.id);
    if (set) {
      set.delete(state.conn);
      if (!set.size) this.connections.delete(state.user.id);
    }
    // Última conexão caiu: sem canal pronto (call-updated se em
    // chamada) e transmissão interrompida se estava falando.
    if (!this.hasConnection(state.user.id)) {
      if (this.deps.onAudioReady) this.deps.onAudioReady(state.user.id, false);
      this.endTransmission(state.user.id, "disconnected");
      // Quase ao vivo: remetente sem canal = sessão cancelada.
      if (this.deps.onAudioDisconnect)
        this.deps.onAudioDisconnect(state.user.id);
    }
  }

  // Usuário saiu da sala (leave/timeout): encerra transmissão e fecha
  // os canais de áudio dele.
  userGone(userId) {
    this.endTransmission(userId, "disconnected");
    const set = this.connections.get(userId);
    if (set) for (const conn of [...set]) conn.close(1001, "sessao encerrada");
    this.connections.delete(userId);
  }
}

module.exports = { AudioRelay, FRAME_MIN_BYTES, FRAME_MAX_BYTES };
