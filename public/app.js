// Cliente web Sentinela XP v1.3.2, com a cara do app Android
// (login enxuto, sala PTT, mensagens/participantes): modo dirigido pelo
// servidor (GET /config + snapshot do /join). No modo "message"
// (padrão) o botão principal grava mensagem de voz por toque
// alternado (geral ou privado central<->colaborador), as mensagens
// chegam e tocam sozinhas em sequência com bipe, e dá para ouvir de
// novo na lista de recentes. Nos modos "live"/"hybrid" volta a voz
// ao vivo PELO SERVIDOR descrita abaixo (hybrid mantém o painel de
// mensagens com botão próprio de gravar).
// Sem WebRTC/TURN: um WebSocket em /api/v1/audio leva e traz PCM
// 16 kHz (16-bit, mono, frames de 20 ms). O servidor valida o floor
// e decide quem ouve (geral ou par do privado) — o cliente só envia
// áudio enquanto transmite e toca o que recebe, automaticamente.
//
// Mensagem atrasada x recado: normal velha não toca sozinha (o
// servidor filtra a fila; aqui o resumo discreto de expiradas e a
// marca na lista, ouvível manualmente). Recado ao entrar (central)
// e recado ao ocupado (qualquer um p/ pessoa ocupada nomeada,
// represado até sair da chamada) vão com recado=1 no próximo envio.
//
// Grupo selecionável/ocupado/interrupção (v1.3.0): botão Grupo abre
// seleção (todos marcados, selo Ocupado; central é avisada de que
// interrompe ocupados selecionados); starter/central gerencia
// participantes durante o grupo; ocupado mostra Ocupado; colaborador
// chamando ocupado vê a opção de recado; central escolhe Entrar na
// chamada / Puxar urgente / Recado; call-waiting é discreto e
// call-interrupted é claro. Mãos livres (VOX) web: monitora o nível
// do microfone e fala sozinho dentro de chamada/ao vivo.
//
// Chamadas em grupo e individual (v1.1.0, qualquer modo, inclusive
// message sem central) + chamada privada antiga da central:
// - quem recebe NÃO interage para ouvir: bipe curto + canal de áudio
//   abre automaticamente e confirma prontidão (audioReady),
//   microfone mudo por padrão;
// - o botão Falar/Parar (e o botão principal) alterna a cada toque;
// - o isolamento é do servidor: individual só o par ouve, grupo só
//   os participantes, e o geral não chega a quem está em chamada.
// - Mãos livres/VOX é foco do Android; no web o falar é por toque
//   manual de propósito (mic só captura transmitindo).
//
// Microfone NÃO fica capturado fora da transmissão: ele só é aberto
// com o floor concedido e parado (track.stop()) ao desligar — assim a
// página não monopoliza o dispositivo e outros apps conseguem usar
// o microfone.
const $ = (id) => document.getElementById(id);
const themeButton = $("themeBtn");
function applyTheme(theme) {
  const nextTheme = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = nextTheme;
  const dark = nextTheme === "dark";
  themeButton.textContent = dark ? "☀️" : "🌙";
  themeButton.title = dark ? "Mudar para tema claro" : "Mudar para tema escuro";
  themeButton.setAttribute("aria-label", themeButton.title);
  themeButton.setAttribute("aria-pressed", String(dark));
  try { localStorage.setItem("sentinela-theme", nextTheme); } catch {}
}
applyTheme(document.documentElement.dataset.theme);
themeButton.addEventListener("click", () =>
  applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
let me = null;            // { userId, name, role, token }
let joinParams = null;    // só em memória, para reentrar se a sessão cair
let micStream = null;     // microfone REAL: só existe transmitindo
let audioCtx = null;

const users = new Map();  // userId -> { id, name, role, status }
// Defesa anti-duplicado: mesma identidade (papel + nome normalizado)
// aparece uma vez só na lista; a sessão mais nova substitui a antiga.
function identityKeyOf(u) {
  const n = String(u?.name || "").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").trim().replace(/\s+/g, " ").toLowerCase();
  return `${u?.role || "collaborator"}:${n}`;
}
function setUser(u) {
  if (!u?.id) return;
  const key = identityKeyOf(u);
  for (const [id, other] of [...users])
    if (id !== u.id && identityKeyOf(other) === key) users.delete(id);
  users.set(u.id, u);
}
let speaker = null;       // quem transmite no canal geral
let currentCall = null;   // chamada atual grupo/individual (resumo do servidor)
let callSpeaker = null;   // quem transmite na chamada
let privateCall = null;   // alias legado: = currentCall quando individual legada
let privateSpeaker = null;
let config = {};
let messageRecording = false; // gravando mensagem (botão principal no modo message)
let recadoTarget = null;      // { name } — próximo envio da central é recado ao entrar
let lastSeq = 0;          // último evento SSE aplicado (dedupe do replay)
let eventsSource = null;

// ----- logs de diagnóstico (modal 📋 Logs) -----
// Buffer circular em memória (últimas 300 entradas) para acompanhar a
// sessão e diagnosticar falhas (ex.: áudio não sai). NUNCA registra
// PIN, senha da central, token de sessão ou conteúdo de mensagens;
// IPs e identificadores longos são mascarados antes de entrar.
const LOG_MAX = 300;
const logEntries = [];
function sanitizeLog(value) {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/([?&](?:token|pin|password|senha)=)[^&\s]+/gi, "$1***")
    .replace(/\b(pin|password|senha|token)\b\s*[:=]\s*[^\s&]+/gi, "$1=***")
    .replace(/\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, "$1.*.*")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, (m) => m.slice(0, 8) + "…")
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, (m) => m.slice(0, 6) + "…");
}
function logMsg(level, message) {
  const now = new Date();
  const time = now.toLocaleTimeString("pt-BR", { hour12: false }) +
    "." + String(now.getMilliseconds()).padStart(3, "0");
  logEntries.push(`[${time}] [${level}] ${sanitizeLog(message)}`);
  while (logEntries.length > LOG_MAX) logEntries.shift();
  if (!$("logsOverlay").hidden) renderLogs();
}
const logInfo = (m) => logMsg("info", m);
const logWarn = (m) => logMsg("aviso", m);
const logError = (m) => logMsg("erro", m);
function shortId(id) { return String(id || "?").slice(0, 6); }
function userLabel(id) {
  // Nome + id curto da sessão: duas sessões podem ter o mesmo nome
  // (ex.: central no PTTZap e web aberta) e o log precisa diferenciar.
  const u = users.get(id);
  return u ? `${u.name} [${shortId(id)}]` : `usuário [${shortId(id)}]`;
}
function renderLogs() {
  const view = $("logsView");
  view.textContent = logEntries.length ? logEntries.join("\n") : "(sem logs ainda)";
  if ($("logsAutoScroll").checked) view.scrollTop = view.scrollHeight;
}
function openLogs() { $("logsOverlay").hidden = false; renderLogs(); $("logsCloseBtn").focus(); }
function closeLogs() { $("logsOverlay").hidden = true; }
$("logsBtn").onclick = openLogs;
$("logsCloseBtn").onclick = closeLogs;
$("logsOverlay").addEventListener("pointerdown", (e) => {
  if (e.target === $("logsOverlay")) closeLogs(); // clique fora fecha
});
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("logsOverlay").hidden) closeLogs();
  if (!$("auditOverlay").hidden) closeAudit();
});
$("logsClearBtn").onclick = () => { logEntries.length = 0; logInfo("Logs limpos pelo usuário."); renderLogs(); };
$("logsCopyBtn").onclick = async () => {
  const text = logEntries.join("\n");
  try {
    await navigator.clipboard.writeText(text);
    $("logsCopyBtn").textContent = "✅ Copiado";
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); $("logsCopyBtn").textContent = "✅ Copiado"; }
    catch { $("logsCopyBtn").textContent = "❌ Não copiou"; }
    ta.remove();
  }
  setTimeout(() => { $("logsCopyBtn").textContent = "📋 Copiar"; }, 2000);
};
$("logsDownloadBtn").onclick = () => {
  const blob = new Blob([logEntries.join("\n") + "\n"], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `sentinela-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
addEventListener("error", (e) => logError(`Erro na página: ${e.message || "desconhecido"}`));
addEventListener("unhandledrejection", (e) =>
  logError(`Erro não tratado: ${e.reason?.message || e.reason || "desconhecido"}`));
logInfo("Página do Sentinela PTT carregada. Aguardando entrada na sala.");

async function apiCall(method, path, options = {}) {
  let r;
  try {
    r = await fetch(path, { method, ...options });
  } catch (err) {
    logError(`API ${method} ${path.split("?")[0]} falhou (rede): ${err.message}`);
    throw err;
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error)
    logWarn(`API ${method} ${path.split("?")[0]} -> HTTP ${r.status}` +
      (data.error?.code ? ` (${data.error.code})` : ""));
  return data;
}
// Modo/features vêm do servidor: o cliente não decide sozinho se o
// ao vivo existe. Servidor antigo sem communicationMode = live.
function communicationMode() {
  return config.communicationMode || (config.version ? "live" : "message");
}
// Voz GERAL ao vivo (floor geral): só live/hybrid. No modo message
// features.liveAudio pode ser true por causa das chamadas — quem
// manda no geral é o modo, não a feature.
function liveEnabled() {
  return communicationMode() !== "message";
}
// Chamadas em grupo/individual: feature do servidor (padrão ligadas
// em qualquer modo; SENTINELA_CALLS=0 desliga e esconde os botões).
function callsEnabled() {
  if (config.features)
    return !!(config.features.groupCall || config.features.privateCall);
  return !!config.clientGuidance?.calls?.group;
}
// Canal de áudio disponível: geral ao vivo OU chamadas.
function audioChannelEnabled() {
  return config.features ? !!config.features.liveAudio
    : liveEnabled() || callsEnabled();
}
function messageMode() { return communicationMode() === "message"; }

async function post(path, body = {}) {
  const headers = { "Content-Type": "application/json", "X-Sentinela-Protocol": "2" };
  if (me?.token) headers.Authorization = "Bearer " + me.token;
  return apiCall("POST", path, { headers, body: JSON.stringify(body) });
}
async function get(path) {
  return apiCall("GET", path, {
    headers: { "X-Sentinela-Protocol": "2",
      ...(me?.token ? { Authorization: "Bearer " + me.token } : {}) },
  });
}

const STATUS_LABEL = { online: "Disponível", speaking: "Falando",
  private: "Ocupado", group: "Em chamada" };

function updateSpeakerBanner() {
  const banner = $("speakerBanner");
  if (!banner || !me) return;
  if (currentCall) {
    const label = currentCall.type === "group" ? "chamada em grupo" : "chamada individual";
    banner.classList.toggle("active", Boolean(callSpeaker));
    banner.classList.toggle("mine", callSpeaker === me.userId);
    if (!callSpeaker)
      banner.textContent = `📞 Em ${label} — ouvindo; toque p/ falar.`;
    else if (callSpeaker === me.userId)
      banner.textContent = "🟢 Você está falando na chamada — toque p/ parar.";
    else {
      const name = currentCall.participants.find((u) => u.id === callSpeaker)?.name ||
        users.get(callSpeaker)?.name || "Alguém";
      banner.textContent = `🔊 ${name} está falando na ${label}.`;
    }
    return;
  }
  if (messageMode()) {
    banner.classList.toggle("active", messageRecording);
    banner.classList.toggle("mine", messageRecording);
    banner.textContent = messageRecording
      ? "🔴 Gravando mensagem — toque no botão p/ parar e enviar."
      : "🟢 Canal livre — pronto. Mensagens que chegarem tocam sozinhas.";
    return;
  }
  const activeId = speaker;
  banner.classList.toggle("active", Boolean(activeId));
  banner.classList.toggle("mine", activeId === me.userId);
  if (!activeId) {
    banner.textContent = "🟢 Canal livre — pronto.";
  } else if (activeId === me.userId) {
    banner.textContent = "🟢 Você está transmitindo — toque p/ parar.";
  } else {
    const name = users.get(activeId)?.name || "Alguém";
    banner.textContent = `🔊 ${name} está falando.`;
  }
}

function avatarEl(user) {
  const el = document.createElement("span");
  el.className = "avatar" + (user.role === "operator" ? " operator" : "");
  el.textContent = (user.name || "?").trim().charAt(0).toUpperCase() || "?";
  el.setAttribute("aria-hidden", "true");
  return el;
}
function isBusyUser(u) {
  return !!(u.busy || u.status === "private" || u.status === "group");
}

function renderUsers() {
  updateSpeakerBanner();
  if (me) renderCallPanel();
  const ul = $("users");
  ul.innerHTML = "";
  for (const u of users.values()) {
    const li = document.createElement("li");
    const inMyCall = currentCall?.participants.some((x) => x.id === u.id);
    const busy = isBusyUser(u);
    const speaking = (currentCall && inMyCall && u.id === callSpeaker) ||
      (u.id === speaker && !busy);
    if (speaking) li.className = "speaking";
    else if (busy && !inMyCall) li.className = "busy";
    li.appendChild(avatarEl(u));
    const main = document.createElement("span");
    main.className = "userMain";
    const nameRow = document.createElement("span");
    nameRow.className = "userName";
    nameRow.textContent = u.id === me.userId ? u.name + " (você)" : u.name;
    if (u.role === "operator") {
      const seal = document.createElement("span");
      seal.className = "centralSeal";
      seal.textContent = "CENTRAL";
      nameRow.appendChild(seal);
    }
    const statusEl = document.createElement("span");
    statusEl.className = "userStatus";
    const statusText = speaking ? "🎙️ Falando"
      : inMyCall ? "📞 Em chamada"
      : busy ? "🔴 Ocupado"
      : "🟢 Disponível";
    statusEl.textContent = statusText +
      (u.audioReady ? " · áudio pronto" : "");
    main.append(nameRow, document.createElement("br"), statusEl);
    li.appendChild(main);
    const actions = document.createElement("span");
    actions.className = "userActions";
    // Chamada individual (Privado): qualquer par. Ocupado continua
    // chamável: colaborador recebe ocupado+recado; central escolhe
    // entrar/puxar/recado. Central em chamada também pode interromper.
    if (callsEnabled() && u.id !== me.userId &&
        (!currentCall || (me.role === "operator" && busy))) {
      const btn = document.createElement("button");
      btn.className = "callBtn" + (busy && !inMyCall ? " busyCall" : "");
      btn.textContent = "📞 Privado";
      btn.title = busy && !inMyCall
        ? u.name + " está ocupado(a)"
        : "Chamada individual com " + u.name;
      btn.onclick = () => startIndividualCall(u.id);
      actions.appendChild(btn);
    }
    // Central: mensagem de voz gravada para qualquer colaborador.
    if (me.role === "operator" && u.role === "collaborator" && !currentCall) {
      const voiceBtn = document.createElement("button");
      voiceBtn.className = "voiceBtn";
      voiceBtn.textContent = "🎙️ Msg";
      voiceBtn.title = "Mensagem de voz para " + u.name;
      voiceBtn.onclick = () => {
        clearRecadoMode();
        $("voiceTo").value = u.name;
        $("messageTo").value = u.name;
        selectMessageDestination("private");
        setRoomView("messages");
        toggleRecording();
      };
      actions.appendChild(voiceBtn);
    }
    // Recado: central p/ colaborador (ao entrar) e qualquer um p/
    // pessoa ocupada (represado até sair da chamada).
    if (!currentCall && u.id !== me.userId &&
        ((me.role === "operator" && u.role === "collaborator") || busy)) {
      const recadoBtn = document.createElement("button");
      recadoBtn.className = "recadoBtn";
      recadoBtn.textContent = "📌 Recado";
      recadoBtn.title = busy
        ? "Deixar recado p/ " + u.name + " (toca ao sair da chamada)"
        : "Deixar recado que toca quando " + u.name + " entrar";
      recadoBtn.onclick = () => armRecado(u.name);
      actions.appendChild(recadoBtn);
    }
    if (actions.children.length) li.appendChild(actions);
    ul.appendChild(li);
  }
  if (!ul.children.length)
    ul.innerHTML = "<li>Ninguém na sala ainda.</li>";
}

function ensureAudioCtx() {
  if (!audioCtx)
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
  return audioCtx;
}

// ----- canal de áudio (WebSocket + PCM pelo servidor) -----
let audioWs = null;
let audioReady = false;       // autenticado no canal de áudio
let audioAuthFailed = false;  // servidor recusou o token (sessão caiu)
let wsBackoffMs = 1000;
let wsReconnectTimer = null;
let rejoinAttempts = 0;
let audioWanted = false; // canal deve ficar aberto (geral ao vivo ou em chamada)

function connectAudio(force = false) {
  if (!me) return;
  if (!audioChannelEnabled()) {
    logInfo("Canal de áudio não aberto: servidor sem voz ao vivo nem chamadas.");
    return;
  }
  // No modo message o canal só abre para chamada (fora dela, frame é
  // rejeitado no servidor); no live/hybrid fica aberto p/ o geral.
  if (!liveEnabled() && !currentCall && !force) {
    logInfo("Modo mensagem: canal de áudio abre ao entrar numa chamada.");
    return;
  }
  audioWanted = true;
  if (audioWs && audioWs.readyState <= WebSocket.OPEN) return; // já aberto/conectando
  clearTimeout(wsReconnectTimer);
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/api/v1/audio`);
  ws.binaryType = "arraybuffer";
  audioWs = ws;
  audioReady = false;
  ws.onopen = () => {
    logInfo("Áudio WS conectado; autenticando…");
    // Token só dentro do canal (WSS em HTTPS), nunca na URL.
    ws.send(JSON.stringify({ type: "auth", token: me.token }));
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") return playPcmFrame(e.data);
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "ready") {
      audioReady = true;
      wsBackoffMs = 1000;
      rejoinAttempts = 0;
      logInfo("Áudio WS pronto (PCM 16 kHz pelo servidor, sem TURN)." +
        (msg.recordingEnabled ? " ⚠️ Gravação de transmissões LIGADA no servidor." : ""));
    } else if (msg.type === "error") {
      logWarn(`Áudio WS: servidor respondeu erro (${msg.code || "erro"}).`);
      if (msg.code === "unauthorized" || msg.code === "auth_timeout")
        audioAuthFailed = true;
    } else if (msg.type === "tx-status") {
      const ready = msg.readyRecipients?.map((r) => r.name) || msg.listenerNames || [];
      const absent = msg.absentRecipients?.map((r) => r.name) || [];
      logInfo(`Áudio: ${msg.listeners} ouvinte(s) com canal aberto` +
        (ready.length ? ` (prontos: ${ready.join(", ")})` : "") +
        (absent.length ? `; sem áudio pronto: ${absent.join(", ")}` : "") + ".");
      if (!msg.listeners)
        logWarn("Áudio: ninguém com canal aberto para ouvir esta transmissão.");
    } else if (msg.type === "tx-start") {
      handleTxStart(msg);
    } else if (msg.type === "tx-end") {
      handleTxEnd(msg);
    }
  };
  ws.onerror = () => logWarn("Áudio WS: erro de conexão.");
  ws.onclose = (e) => {
    if (audioWs === ws) audioWs = null;
    const wasReady = audioReady;
    audioReady = false;
    if (!me) return;
    if (pttOn || transmitting) {
      logWarn("PTT: conexão de áudio caiu; encerrando transmissão e liberando o microfone.");
      stopTalk("conexão de áudio caiu");
    }
    if (audioAuthFailed) {
      // Sessão expirou/servidor reiniciou: reentra na sala com os
      // mesmos dados (em memória) e reconecta SSE + áudio.
      audioAuthFailed = false;
      logWarn("Áudio WS: sessão recusada; reentrando na sala…");
      scheduleRejoin();
      return;
    }
    if (!audioWanted || !audioChannelEnabled()) return; // encerrado de propósito
    if (!liveEnabled() && !currentCall) return; // chamada acabou: volta à mensagem
    logWarn(`Áudio WS caiu (código ${e.code}${wasReady ? "" : ", antes de autenticar"}); ` +
      `reconectando em ${Math.round(wsBackoffMs / 1000)}s…`);
    wsReconnectTimer = setTimeout(connectAudio, wsBackoffMs);
    wsBackoffMs = Math.min(wsBackoffMs * 2, 15000);
  };
}

// Fecha o canal de propósito (fim da chamada no modo mensagem:
// volta ao modo mensagem, sem reconectar sozinho).
function disconnectAudio() {
  audioWanted = false;
  clearTimeout(wsReconnectTimer);
  if (audioWs) {
    const ws = audioWs;
    audioWs = null;
    audioReady = false;
    try { ws.close(); } catch {}
    logInfo("Áudio WS fechado (fora de chamada no modo mensagem).");
  }
}

function scheduleRejoin() {
  if (!joinParams || rejoinAttempts >= 10) {
    $("status").textContent = "⚠️ Sessão caiu. Recarregue a página e entre de novo.";
    logError("Reentrada automática desistiu; recarregue a página.");
    return;
  }
  rejoinAttempts++;
  const delay = Math.min(1000 * 2 ** (rejoinAttempts - 1), 15000);
  wsReconnectTimer = setTimeout(rejoin, delay);
}

async function rejoin() {
  try {
    // Sai da sessão antiga se ela ainda existir (ex.: encerra chamada
    // privada órfã); se o token já morreu, o erro é ignorado.
    await post("/api/v1/leave").catch(() => {});
    const joined = await post("/api/v1/join", joinParams);
    if (joined.error) throw new Error(joined.error.code || "join recusado");
    logInfo("Reentrou na sala; reconectando eventos e áudio.");
    setupSession(joined);
  } catch (err) {
    logWarn(`Reentrada falhou (${err.message}); tentando de novo…`);
    scheduleRejoin();
  }
}

// ----- recepção: jitter buffer simples, reprodução automática -----
// Acumula ~90 ms antes de começar e agenda AudioBufferSources em
// sequência contínua (sem picotar). Se um frame atrasa (underrun),
// reancora com 30 ms; se o atraso acumulado passa de 450 ms, pula
// para perto do tempo real (rádio ao vivo não pode atrasar).
const RX_JITTER_SEC = 0.09;
const RX_MAX_AHEAD_SEC = 0.45;
let rx = null; // transmissão sendo ouvida agora

function stopRxSources(state) {
  for (const src of state.sources) {
    try { src.stop(); } catch {}
  }
  state.sources.clear();
}

function handleTxStart({ from, fromId, scope }) {
  if (rx && rx.fromId !== fromId) {
    logInfo(`Áudio: troca de falante (${rx.from || "?"} -> ${from}).`);
    stopRxSources(rx);
  }
  rx = {
    from, fromId, scope,
    nextTime: null, frames: 0, underruns: 0, skips: 0,
    sources: new Set(), ended: false,
  };
  const scopeLabel = { general: "geral", group: "grupo",
    individual: "individual", private: "privado" }[scope] || scope || "geral";
  logInfo(`🔊 Ouvindo ${from} [${shortId(fromId)}] (${scopeLabel})…`);
}

function handleTxEnd({ fromId }) {
  if (!rx || rx.fromId !== fromId) return;
  rx.ended = true;
  logInfo(`🔇 Fim da transmissão de ${rx.from}: ${rx.frames} frames recebidos, ` +
    `${rx.underruns} pausa(s) por atraso (jitter), ${rx.skips} salto(s).`);
  const state = rx;
  const waitMs = state.nextTime
    ? Math.max(0, (state.nextTime - ensureAudioCtx().currentTime) * 1000) + 200
    : 0;
  setTimeout(() => { if (rx === state) rx = null; }, waitMs);
}

function playPcmFrame(buffer) {
  const ctx = ensureAudioCtx();
  if (!rx) {
    // Frame sem tx-start (ex.: entrou no meio): toca mesmo assim.
    rx = { from: "?", fromId: null, scope: "general", nextTime: null,
      frames: 0, underruns: 0, skips: 0, sources: new Set(), ended: false };
    logWarn("Áudio: frame recebido sem tx-start; tocando mesmo assim.");
  }
  const state = rx;
  const pcm = new Int16Array(buffer);
  if (!pcm.length) return;
  const audioBuffer = ctx.createBuffer(1, pcm.length, 16000);
  const channel = audioBuffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(ctx.destination);
  const now = ctx.currentTime;
  if (state.nextTime == null || state.nextTime < now + 0.01) {
    if (state.frames > 0) state.underruns++; // chegou tarde: pausa audível
    state.nextTime = now + (state.frames > 0 ? 0.03 : RX_JITTER_SEC);
  }
  if (state.nextTime - now > RX_MAX_AHEAD_SEC) {
    state.skips++;
    state.nextTime = now + RX_JITTER_SEC;
  }
  source.start(state.nextTime);
  state.nextTime += audioBuffer.duration;
  state.frames++;
  state.sources.add(source);
  source.onended = () => state.sources.delete(source);
}

// ----- transmissão: captura só com o floor, PCM 16 kHz / 20 ms -----
let transmitting = false;
let micCaptureSeq = 0; // invalida captura que resolve após desligar
let capture = null;    // { source, node, mute } nós de captura ativos
let txFrames = 0, txBytes = 0, txDropped = 0;

function sendPcmFrame(buffer) {
  if (!transmitting) return;
  if (audioWs && audioReady && audioWs.readyState === WebSocket.OPEN) {
    audioWs.send(buffer);
    txFrames++;
    txBytes += buffer.byteLength;
  } else {
    txDropped++;
  }
}

// AudioWorklet inline (Blob): reamostra do sampleRate do microfone
// para 16 kHz e entrega frames de 320 amostras PCM16 (640 bytes).
const WORKLET_CODE = `
class PttCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ratio = sampleRate / options.processorOptions.targetRate;
    this.buf = [];
    this.pos = 0;
    this.out = new Int16Array(320);
    this.outLen = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) this.buf.push(ch[i]);
    while (this.pos + 1 < this.buf.length) {
      const i = Math.floor(this.pos), frac = this.pos - i;
      const v = this.buf[i] * (1 - frac) + this.buf[i + 1] * frac;
      const c = Math.max(-1, Math.min(1, v));
      this.out[this.outLen++] = c < 0 ? c * 32768 : c * 32767;
      this.pos += this.ratio;
      if (this.outLen === 320) {
        const copy = this.out.slice();
        this.port.postMessage(copy.buffer, [copy.buffer]);
        this.outLen = 0;
      }
    }
    const consumed = Math.floor(this.pos);
    if (consumed > 0) { this.buf.splice(0, consumed); this.pos -= consumed; }
    return true;
  }
}
registerProcessor("ptt-capture", PttCapture);`;
let workletReady = null;
function ensureWorklet(ctx) {
  if (!workletReady) {
    const url = URL.createObjectURL(
      new Blob([WORKLET_CODE], { type: "application/javascript" }));
    workletReady = ctx.audioWorklet.addModule(url)
      .finally(() => URL.revokeObjectURL(url));
  }
  return workletReady;
}

// Mesma reamostragem no thread principal, para o fallback
// ScriptProcessor (navegador sem AudioWorklet; API legada, mas ainda
// funciona e é melhor que não transmitir).
function makeResampler(inputRate, onFrame) {
  const ratio = inputRate / 16000;
  let buf = [], pos = 0;
  const out = new Int16Array(320);
  let outLen = 0;
  return (channel) => {
    for (let i = 0; i < channel.length; i++) buf.push(channel[i]);
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos), frac = pos - i;
      const v = buf[i] * (1 - frac) + buf[i + 1] * frac;
      const c = Math.max(-1, Math.min(1, v));
      out[outLen++] = c < 0 ? c * 32768 : c * 32767;
      pos += ratio;
      if (outLen === 320) { onFrame(out.slice().buffer); outLen = 0; }
    }
    const consumed = Math.floor(pos);
    if (consumed > 0) { buf.splice(0, consumed); pos -= consumed; }
  };
}

async function startCapture(stream) {
  const ctx = ensureAudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  let node;
  try {
    await ensureWorklet(ctx);
    node = new AudioWorkletNode(ctx, "ptt-capture",
      { processorOptions: { targetRate: 16000 } });
    node.port.onmessage = (e) => sendPcmFrame(e.data);
  } catch (err) {
    logWarn(`AudioWorklet indisponível (${err.message}); usando ScriptProcessor.`);
    node = ctx.createScriptProcessor(2048, 1, 1);
    const resample = makeResampler(ctx.sampleRate, sendPcmFrame);
    node.onaudioprocess = (e) => resample(e.inputBuffer.getChannelData(0));
  }
  // Ganho zero até a saída: mantém o grafo puxando amostras sem
  // devolver a própria voz no alto-falante (sem eco/feedback).
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute);
  mute.connect(ctx.destination);
  capture = { source, node, mute };
}

function stopCapture() {
  if (!capture) return;
  const { source, node, mute } = capture;
  capture = null;
  try { source.disconnect(); } catch {}
  try { node.disconnect(); } catch {}
  try { mute.disconnect(); } catch {}
  if (node.port) node.port.onmessage = null;
  if ("onaudioprocess" in node) node.onaudioprocess = null;
}

// Ambiente embutido (WebView2 no Conecta Hub, Electron, WebView
// Android): quem decide a permissão do microfone é o programa
// hospedeiro, não a página. Detecta para orientar certo no aviso.
function isEmbeddedWebView() {
  const ua = navigator.userAgent || "";
  return !!(window.chrome && window.chrome.webview) ||
    /Electron|WebView|; wv\)/i.test(ua);
}

function micFailureGuidance(err) {
  if (!window.isSecureContext)
    return "a página não está em HTTPS/localhost, então o navegador bloqueia o microfone.";
  if (isEmbeddedWebView())
    return "você está num navegador embutido (WebView2/Conecta Hub): o programa " +
      "hospedeiro precisa liberar o microfone para esta página " +
      "(CoreWebView2.PermissionRequested concedendo Microphone). " +
      "Enquanto isso, você continua ouvindo mensagens e chamadas normalmente.";
  if (err && err.name === "NotFoundError")
    return "nenhum microfone foi encontrado neste aparelho. Você continua ouvindo normalmente.";
  return "permite o microfone nas permissões do navegador para poder falar. " +
    "Enquanto isso, você continua ouvindo mensagens e chamadas normalmente.";
}

// Aviso de microfone NÃO bloqueante: sem alert() do navegador e sem
// impedir entrada/escuta. Só falar/gravar precisa do microfone.
function showMicNotice(reason, err) {
  const box = $("micNoticeBox");
  if (!box) return;
  $("micNoticeText").textContent =
    `🎙️ Microfone indisponível para ${reason}: ${micFailureGuidance(err)}`;
  box.hidden = false;
  logWarn(`Aviso de microfone exibido (${reason}; ambiente ` +
    `${isEmbeddedWebView() ? "embutido/WebView" : "navegador"}).`);
}
function hideMicNotice() {
  const box = $("micNoticeBox");
  if (box) box.hidden = true;
}

async function requestMicStream(reason) {
  logInfo(`Microfone: capturando (${reason})…`);
  try {
    if (!navigator.mediaDevices || !("getUserMedia" in navigator.mediaDevices))
      throw Object.assign(new Error("getUserMedia indisponível"),
        { name: "NotSupportedError" });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const track = stream.getAudioTracks()[0];
    hideMicNotice();
    logInfo(`Microfone capturado (${reason}; track ${track?.readyState}, muted=${track?.muted}).`);
    return stream;
  } catch (err) {
    logError(`getUserMedia falhou — microfone negado (${reason}; ${err.name}): ` +
      micFailureGuidance(err));
    showMicNotice(reason, err);
    return null;
  }
}

function stopMicStream(stream, reason) {
  if (!stream) return;
  stream.getTracks().forEach((t) => t.stop());
  logInfo(`Microfone liberado (${reason}).`);
}

function destinationLabel() {
  const dest = selectedMessageDestination();
  if (dest.recado) return `recado p/ ${dest.label}`;
  return dest.scope === "general" ? "Geral" : dest.label;
}
// Botão principal no modo message: gravar por toque alternado.
function updateMessageButton() {
  const btn = $("pttBtn");
  btn.classList.toggle("recording", messageRecording);
  btn.classList.remove("transmitting", "pending");
  btn.setAttribute("aria-pressed", messageRecording ? "true" : "false");
  btn.setAttribute("aria-label", messageRecording
    ? "Gravando mensagem. Toque para parar e enviar"
    : "Toque para gravar mensagem de voz");
  const sec = messageRecording
    ? Math.floor((Date.now() - recordStartedAt) / 1000) : 0;
  $("pttLabel").textContent = messageRecording
    ? `GRAVANDO ${sec}s` : "TOQUE P/ FALAR";
  $("pttSub").textContent = messageRecording
    ? "toque p/ parar e enviar"
    : `mensagem p/ ${destinationLabel()}`;
  $("cancelMessageBtn").hidden = !messageRecording;
  updateSpeakerBanner();
}

function updatePttUi(on, pending = false) {
  if (currentCall) { updateCallTalkUi(on, pending); return; }
  if (messageMode() && me) { updateMessageButton(); return; }
  const btn = $("pttBtn");
  btn.classList.toggle("transmitting", on);
  btn.classList.remove("recording");
  btn.classList.toggle("pending", pending);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on
    ? "Transmitindo. Toque para parar de transmitir"
    : "Toque para falar");
  $("pttLabel").textContent = pending
    ? "CONECTANDO…"
    : on ? "FALANDO" : "TOQUE P/ FALAR";
  $("pttSub").textContent = pending
    ? "pedindo o canal"
    : on ? "toque p/ parar" : "canal geral · um toque liga, outro desliga";
  document.body.classList.toggle("transmitting", on);
  updateSpeakerBanner();
}

async function setMic(on) {
  if (on) {
    if (transmitting && micStream) return true;
    transmitting = true;
    txFrames = 0; txBytes = 0; txDropped = 0;
    updatePttUi(true);
    const seq = ++micCaptureSeq;
    const stream = await requestMicStream("transmissão PTT");
    // Desligou no toque seguinte (ou perdeu o floor) enquanto
    // capturava: para a track recém-capturada e não transmite nada.
    if (seq !== micCaptureSeq || !transmitting) {
      stopMicStream(stream, "transmissão desligada durante a captura");
      return false;
    }
    if (!stream) {
      transmitting = false;
      updatePttUi(false);
      $("status").textContent =
        "⚠️ Microfone indisponível para falar — você continua ouvindo. Veja o aviso acima.";
      return false;
    }
    micStream = stream;
    await startCapture(stream); // frames PCM vão pelo WebSocket
    if (seq !== micCaptureSeq || !transmitting) {
      stopCapture();
      if (micStream === stream) { micStream = null; stopMicStream(stream, "transmissão desligada"); }
      return false;
    }
    logInfo("🎙️ Microfone aberto (transmitindo pelo servidor).");
    return true;
  }
  const wasTransmitting = transmitting;
  transmitting = false;
  micCaptureSeq++; // invalida captura em andamento
  updatePttUi(false);
  stopCapture();
  const stream = micStream;
  micStream = null;
  stopMicStream(stream, "fim da transmissão");
  if (wasTransmitting)
    logInfo(`🔇 Microfone mudo e liberado. Enviados ${txFrames} frames ` +
      `(${Math.round(txBytes / 1024)} KB) pelo canal de áudio` +
      (txDropped ? `; ${txDropped} descartados (canal indisponível).` : "."));
  return false;
}

// Bipe curto de alerta (colaborador ouve sem tocar em nada).
function beep(freqs = [880, 1320]) {
  try {
    const ctx = ensureAudioCtx();
    freqs.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0.25, ctx.currentTime + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.18 + 0.16);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.18);
      o.stop(ctx.currentTime + i * 0.18 + 0.17);
    });
  } catch (err) { logWarn(`Bipe de alerta falhou: ${err.message}`); }
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

// ----- chamadas em grupo e individual -----
// Entrar ouvindo é automático: ao receber call-started (ou entrar na
// sala com grupo ativo), bipe + abre o WS de áudio e confirma
// prontidão; microfone mudo até tocar em Falar.
let announcedCallId = null; // bipe uma vez por chamada

function syncLegacyPrivateAlias() {
  privateCall = currentCall && currentCall.operator ? currentCall : null;
  privateSpeaker = privateCall ? callSpeaker : null;
}

let groupSelectOpen = false;
const groupChecked = new Set();  // ids marcados na seleção do grupo
const manageChecked = new Set(); // ids marcados p/ adicionar ao grupo

function canManageCurrentCall() {
  return !!currentCall && currentCall.type === "group" &&
    (me.role === "operator" || currentCall.startedBy.id === me.userId);
}

function renderSelectList(ul, candidates, checkedSet, onChange) {
  ul.innerHTML = "";
  for (const u of candidates) {
    const li = document.createElement("li");
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = checkedSet.has(u.id);
    checkbox.onchange = () => {
      if (checkbox.checked) checkedSet.add(u.id);
      else checkedSet.delete(u.id);
      onChange();
    };
    const name = document.createElement("span");
    name.textContent = (u.role === "operator" ? "🎧 " : "") + u.name;
    label.append(checkbox, name);
    const seal = document.createElement("span");
    const busy = isBusyUser(u);
    seal.className = busy ? "busySeal" : "freeSeal";
    seal.textContent = busy ? "🔴 Ocupado" : "🟢 Livre";
    li.append(label, seal);
    ul.appendChild(li);
  }
  if (!candidates.length)
    ul.innerHTML = "<li>Ninguém mais na sala.</li>";
}

function groupSelectHintText(checkedSet) {
  const busyChecked = [...users.values()]
    .filter((u) => checkedSet.has(u.id) && isBusyUser(u));
  if (!busyChecked.length)
    return "Só quem estiver marcado entra no grupo. Você entra sempre.";
  return me.role === "operator"
    ? `⚠️ Central: ${busyChecked.map((u) => u.name).join(", ")} está(ão) ` +
      "ocupado(s) e será(ão) interrompido(s) e puxado(s) para o grupo."
    : `🔴 ${busyChecked.map((u) => u.name).join(", ")} está(ão) ocupado(s): ` +
      "não entra(m) agora e recebe(m) aviso discreto de que você chamou.";
}

function renderCallPanel() {
  const panel = $("callPanel");
  const groupBtn = $("groupCallBtn");
  groupBtn.disabled = !me || !callsEnabled() || !!currentCall;
  panel.hidden = !me || !callsEnabled() || (!currentCall && !groupSelectOpen);
  $("groupSelectBox").hidden = !groupSelectOpen || !!currentCall;
  if (groupSelectOpen && !currentCall) {
    const candidates = [...users.values()].filter((u) => u.id !== me.userId);
    renderSelectList($("groupSelectList"), candidates, groupChecked,
      () => { $("groupSelectHint").textContent = groupSelectHintText(groupChecked); });
    $("groupSelectHint").textContent = groupSelectHintText(groupChecked);
  }
  $("callBox").hidden = !currentCall;
  if (!currentCall) return;
  const group = currentCall.type === "group";
  const others = currentCall.participants.filter((u) => u.id !== me.userId);
  $("callText").textContent = group
    ? `📞 Chamada em grupo (${currentCall.participants.length} na chamada, iniciada por ${currentCall.startedBy.name})`
    : `📞 Chamada individual com ${others[0]?.name || "…"} (iniciada por ${currentCall.startedBy.name})`;
  const canManage = canManageCurrentCall();
  const ul = $("callParticipants");
  ul.innerHTML = "";
  for (const u of currentCall.participants) {
    const li = document.createElement("li");
    if (u.id === callSpeaker) li.className = "speaking";
    li.appendChild(avatarEl(u));
    const left = document.createElement("span");
    left.textContent = (u.id === me.userId ? u.name + " (você)" : u.name) +
      (u.id === currentCall.startedBy.id ? " · iniciou" : "");
    const badge = document.createElement("span");
    badge.className = "badge" + (u.audioReady ? "" : " notReady");
    badge.textContent = u.id === callSpeaker ? "🎙️ falando"
      : u.audioReady ? "✅ áudio pronto" : "⚠️ sem áudio pronto";
    li.append(left, badge);
    if (canManage && u.id !== me.userId) {
      const removeBtn = document.createElement("button");
      removeBtn.textContent = "Remover";
      removeBtn.title = "Remover " + u.name + " do grupo";
      removeBtn.onclick = () => removeParticipant(u.id);
      li.appendChild(removeBtn);
    }
    ul.appendChild(li);
  }
  // Gerenciar: adicionar quem está fora (livre entra ouvindo;
  // ocupado: colaborador recebe aviso, central puxa/interrompe).
  $("manageBox").hidden = !canManage;
  if (canManage) {
    const inCall = new Set(currentCall.participants.map((u) => u.id));
    const candidates = [...users.values()].filter((u) => !inCall.has(u.id));
    for (const id of [...manageChecked])
      if (!candidates.some((u) => u.id === id)) manageChecked.delete(id);
    renderSelectList($("manageList"), candidates, manageChecked,
      () => { $("manageHint").textContent = groupSelectHintText(manageChecked); });
    $("manageHint").textContent = candidates.length
      ? groupSelectHintText(manageChecked)
      : "Todos na sala já estão no grupo.";
    $("manageAddBtn").disabled = !manageChecked.size;
  }
  // Encerrar p/ todos: iniciador ou central; participante comum do
  // grupo só sai. Individual: qualquer um dos dois encerra.
  const canEnd = me.role === "operator" || !group ||
    currentCall.startedBy.id === me.userId;
  $("callEndBtn").hidden = !canEnd;
  $("callLeaveBtn").hidden = !group;
  updateCallTalkUi(pttOn || transmitting);
}

// Aviso de chamada na sala (ocupado/aguardando/interrompida), com
// ações opcionais. Discreto = call-waiting; claro = interrupção.
function showCallNotice(text, actions = [], { discreet = false } = {}) {
  const box = $("callNoticeBox");
  box.hidden = false;
  box.classList.toggle("discreet", discreet);
  $("callNoticeText").textContent = text;
  const row = $("callNoticeActions");
  row.innerHTML = "";
  for (const action of actions) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = action.label;
    if (action.secondary) btn.className = "secondary";
    btn.onclick = () => { if (!action.keepOpen) hideCallNotice(); action.fn(); };
    row.appendChild(btn);
  }
  if (!actions.length) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "secondary";
    btn.textContent = "Fechar";
    btn.onclick = hideCallNotice;
    row.appendChild(btn);
  }
}
function hideCallNotice() { $("callNoticeBox").hidden = true; }

function updateCallTalkUi(on, pending = false) {
  const btn = $("pttBtn");
  btn.classList.toggle("transmitting", on);
  btn.classList.remove("recording");
  btn.classList.toggle("pending", pending);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on
    ? "Falando na chamada. Toque para parar" : "Toque para falar na chamada");
  $("pttLabel").textContent = pending ? "CONECTANDO…" : on ? "FALANDO" : "TOQUE P/ FALAR";
  $("pttSub").textContent = pending ? "pedindo o canal"
    : on ? "toque p/ parar" : "na chamada · um toque liga, outro desliga";
  document.body.classList.toggle("transmitting", on);
  const talkBtn = $("callTalkBtn");
  talkBtn.classList.toggle("transmitting", on);
  talkBtn.setAttribute("aria-pressed", on ? "true" : "false");
  talkBtn.textContent = pending ? "⏳ Conectando…" : on ? "⏹️ Parar" : "🎙️ Falar";
  updateSpeakerBanner();
}

function showCall(call, { incoming = false } = {}) {
  const isNew = !currentCall || currentCall.id !== call.id;
  currentCall = call;
  callSpeaker = call.speaker || null;
  syncLegacyPrivateAlias();
  groupSelectOpen = false;
  if (isNew) {
    if (recorder?.state === "recording") cancelRecording();
    resetPttToggle("chamada iniciada"); // mic mudo por padrão
    const names = call.participants.map((u) => u.name).join(", ");
    logInfo(`Chamada ${call.type === "group" ? "em grupo" : "individual"} ` +
      `${incoming ? "recebida" : "iniciada"} por ${call.startedBy.name}; ` +
      `participantes: ${names}. Entrando ouvindo automaticamente.`);
    document.body.classList.add("in-private");
    $("status").textContent =
      "Você já está ouvindo a chamada. Toque p/ falar só quando for falar.";
    if (announcedCallId !== call.id) {
      announcedCallId = call.id;
      if (incoming) beep();
    }
    // Confirma entrega (individual recebida / privada legada).
    if (call.type === "individual" && call.startedBy.id !== me.userId)
      post(`/api/v1/calls/${call.id}/delivered`).catch(() => {});
  }
  connectAudio(); // abre o canal e confirma prontidão (audioReady)
  renderCallPanel();
  renderUsers();
}

function hideCall(reason) {
  if (!currentCall) return;
  const interrupted = reason === "interrupted";
  logInfo(`Chamada encerrada (${reason || "normal"}). ` +
    (interrupted ? "Entrando em outra chamada (interrupção da central)."
      : messageMode() ? "Voltou ao modo mensagem." : "Voltou ao canal geral."));
  currentCall = null;
  callSpeaker = null;
  announcedCallId = null;
  manageChecked.clear();
  syncLegacyPrivateAlias();
  resetPttToggle("chamada encerrada");
  document.body.classList.remove("in-private");
  $("privateBox").hidden = true;
  $("status").textContent = reason === "timeout"
    ? "Chamada encerrada por inatividade."
    : reason === "removed"
      ? "Você foi removido(a) da chamada em grupo."
      : interrupted
        ? "A central interrompeu esta chamada."
        : messageMode()
          ? "Chamada encerrada. Voltou ao modo mensagem de voz. 🎙️"
          : "Chamada encerrada. Você voltou ao canal geral. 🎧";
  if (messageMode() && !interrupted) disconnectAudio();
  updatePttUi(false);
  if (!interrupted) beep([660]);
  renderCallPanel();
  renderUsers();
  // Recado represado/pendentes tocam ao sair — menos quando está
  // sendo puxado p/ outra chamada (continua ocupado).
  if (!interrupted) { stopHandsFree("chamada encerrada"); playVoiceQueue(); }
}

// Botão Grupo abre a seleção (todos marcados por padrão).
function startGroupCall() {
  if (!me || currentCall) return;
  groupChecked.clear();
  for (const u of users.values())
    if (u.id !== me.userId) groupChecked.add(u.id);
  groupSelectOpen = true;
  hideCallNotice();
  renderCallPanel();
  $("groupSelectBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
  logInfo("Chamada em grupo: seleção de participantes aberta (todos marcados).");
}
async function confirmGroupCall() {
  const participantIds = [...groupChecked];
  logInfo(`Chamada em grupo: chamando ${participantIds.length} selecionado(s)…`);
  connectAudioSoon();
  const r = await post("/api/v1/calls/group", { participantIds });
  if (r.error) {
    logWarn(`Chamada em grupo recusada: ${r.error.code || r.error.message}`);
    if (messageMode() && !currentCall) disconnectAudio();
    return alert(r.error.message);
  }
  groupSelectOpen = false;
  if (!currentCall || currentCall.id !== r.call.id) showCall(r.call);
  else { currentCall = r.call; renderCallPanel(); }
  if (r.busyParticipants?.length)
    showCallNotice(
      `🔴 Ocupado(s), não entrou(aram) no grupo: ` +
      `${r.busyParticipants.map((u) => u.name).join(", ")}. ` +
      "Recebeu(ram) aviso discreto; dá p/ deixar recado depois da chamada.");
  if (r.interruptedParticipants?.length)
    logInfo(`Central puxou ocupado(s) p/ o grupo: ` +
      r.interruptedParticipants.map((u) => u.name).join(", ") + ".");
}

async function startIndividualCall(toId, { urgent = false, choiceMade = false } = {}) {
  const target = users.get(toId);
  // Central chamando ocupado escolhe: entrar, puxar urgente ou recado.
  if (me.role === "operator" && target && isBusyUser(target) &&
      !choiceMade && !currentCall?.participants.some((u) => u.id === toId)) {
    showCallNotice(`🔴 ${target.name} está ocupado(a) em outra chamada. ` +
      "Como central, você pode interromper:", [
      { label: "Entrar na chamada",
        fn: () => startIndividualCall(toId, { choiceMade: true }) },
      { label: "Puxar urgente",
        fn: () => startIndividualCall(toId, { urgent: true, choiceMade: true }) },
      { label: "📌 Recado", secondary: true, fn: () => armRecado(target.name) },
      { label: "Cancelar", secondary: true, fn: () => {} },
    ]);
    return;
  }
  logInfo(`Chamada individual: chamando ${userLabel(toId)}` +
    (urgent ? " (urgente: central puxa o alvo)" : "") + "…");
  connectAudioSoon();
  const r = await post("/api/v1/calls/individual",
    urgent ? { toId, urgent: true } : { toId });
  if (r.error) {
    logWarn(`Chamada individual recusada: ${r.error.code || r.error.message}`);
    if (messageMode() && !currentCall) disconnectAudio();
    if (r.error.code === "target_busy") {
      const name = r.target?.name || r.error.target?.name || target?.name || "A pessoa";
      showCallNotice(`🔴 ${name} está ocupado(a) em outra chamada. ` +
        "Ele(a) recebeu um aviso discreto de que você chamou.", [
        { label: "📌 Deixar recado", fn: () => armRecado(name) },
        { label: "Fechar", secondary: true, fn: () => {} },
      ]);
      return;
    }
    return alert(r.error.message);
  }
  hideCallNotice();
  if (!currentCall || currentCall.id !== r.call.id) showCall(r.call);
  else { currentCall = r.call; renderCallPanel(); renderUsers(); }
  if (r.interrupted)
    logInfo(`Central interrompeu a chamada (${r.mode}).`);
}

async function removeParticipant(userId) {
  if (!currentCall) return;
  logInfo(`Removendo ${userLabel(userId)} do grupo…`);
  const r = await post(`/api/v1/calls/${currentCall.id}/participants`,
    { removeIds: [userId] });
  if (r.error) return alert(r.error.message);
  currentCall = r.call;
  renderCallPanel();
  renderUsers();
}
async function addSelectedParticipants() {
  if (!currentCall || !manageChecked.size) return;
  const addIds = [...manageChecked];
  logInfo(`Adicionando ao grupo: ${addIds.map(userLabel).join(", ")}…`);
  connectAudioSoon();
  const r = await post(`/api/v1/calls/${currentCall.id}/participants`, { addIds });
  if (r.error) return alert(r.error.message);
  manageChecked.clear();
  currentCall = r.call;
  renderCallPanel();
  renderUsers();
  if (r.busyParticipants?.length)
    showCallNotice(`🔴 Ocupado(s), não entrou(aram): ` +
      `${r.busyParticipants.map((u) => u.name).join(", ")}. ` +
      "Recebeu(ram) aviso discreto de chamada em espera.");
  if (r.interruptedParticipants?.length)
    logInfo(`Central puxou ocupado(s) p/ o grupo: ` +
      r.interruptedParticipants.map((u) => u.name).join(", ") + ".");
}
// Abre o canal já no clique (prontidão chega junto com a chamada);
// showCall chama connectAudio de novo, sem duplicar.
function connectAudioSoon() {
  connectAudio(true); // força abrir já no clique de chamar
}

$("groupCallBtn").onclick = startGroupCall;
$("groupConfirmBtn").onclick = confirmGroupCall;
$("groupCancelBtn").onclick = () => {
  groupSelectOpen = false;
  if (messageMode() && !currentCall) disconnectAudio();
  renderCallPanel();
};
$("manageAddBtn").onclick = addSelectedParticipants;
$("callTalkBtn").onclick = () => toggleTalk("botão da chamada");
$("callLeaveBtn").onclick = async () => {
  if (!currentCall) return;
  logInfo("Saindo da chamada em grupo (ela continua para os outros).");
  const r = await post(`/api/v1/calls/${currentCall.id}/leave`);
  if (r.error) return alert(r.error.message);
  hideCall("left");
};
$("callEndBtn").onclick = async () => {
  if (!currentCall) return;
  logInfo("Encerrando a chamada pelo botão.");
  const r = await post(`/api/v1/calls/${currentCall.id}/end`);
  if (r.error) return alert(r.error.message);
  // O evento call-ended confirma e restaura a tela.
};
$("endCallBtn").onclick = async () => {
  if (currentCall) await post(`/api/v1/calls/${currentCall.id}/end`);
};

// ----- mensagens de voz gravadas (geral + privado) -----
// Quem recebe ouve automaticamente em sequência após o bipe, sem
// tocar em nada (vale para colaborador e central). Se o navegador
// bloquear o autoplay, aparece um único botão grande de ouvir (no
// Android isso será automático de verdade). Ouvir de novo: lista de
// recentes (replay liberado até a mensagem expirar).
const voiceQueue = [];   // mensagens aguardando reprodução
const voiceSeen = new Set();
let voicePlaying = false;

function messageScopeLabel(m) {
  if (m.recado || m.kind === "recado")
    return m.sender?.role === "operator"
      ? "📌 recado da central" : `📌 recado de ${m.sender?.name || "?"}`;
  if (m.scope === "general") return "📢 geral";
  return m.recipientRole === "operator" ? "🔒 privado p/ central" : "🔒 privado";
}
// ----- recado (ao entrar / ao ocupado) + resumo de expiradas -----
// Armar: o PRÓXIMO envio p/ essa pessoa vai com recado=1. Central
// arma p/ colaborador (toca ao entrar); qualquer um arma p/ pessoa
// ocupada (represado, toca ao sair da chamada). Indicação visual
// fica até enviar ou cancelar (recadoModeBox, trocar p/ Geral ou
// clicar em Msg de alguém também desarma).
function armRecado(name) {
  if (!me || !name) return;
  recadoTarget = { name };
  $("voiceTo").value = name;
  $("messageTo").value = name;
  selectMessageDestination("private");
  setRoomView("messages");
  updateRecadoUi();
  setRecordStatus(`📌 Recado armado para ${name}: grave e envie; ` +
    "toca sozinho quando a pessoa entrar ou sair da chamada.");
  logInfo(`Recado armado para ${name} (próximo envio).`);
}
function clearRecadoMode() {
  if (!recadoTarget) return;
  recadoTarget = null;
  updateRecadoUi();
}
function updateRecadoUi() {
  $("recadoModeBox").hidden = !recadoTarget;
  if (recadoTarget) $("recadoModeName").textContent = recadoTarget.name;
  if (messageMode() && me) updateMessageButton();
}
$("recadoModeCancelBtn").onclick = () => {
  logInfo("Modo recado cancelado; próximo envio é mensagem normal.");
  clearRecadoMode();
  setRecordStatus("Recado cancelado. Próximo envio é mensagem normal.");
};
// Resumo discreto: normais que expiraram p/ autoplay sem ouvir.
// Não tocam sozinhas; dá p/ ouvir manualmente na lista de recentes.
function showExpiredSummary(summary) {
  const el = $("expiredSummary");
  if (!summary || !summary.count) { el.hidden = true; return; }
  const senders = (summary.senders || [])
    .map((s) => s.count > 1 ? `${s.name} (${s.count})` : s.name).join(", ");
  const fmt = (iso) => iso ? new Date(iso).toLocaleString("pt-BR",
    { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
  const period = summary.from && summary.to && summary.from !== summary.to
    ? `, de ${fmt(summary.from)} a ${fmt(summary.to)}`
    : summary.from ? `, de ${fmt(summary.from)}` : "";
  el.textContent = `⌛ ${summary.count} mensagem(ns) expirada(s) sem ouvir` +
    (senders ? ` (de ${senders}${period})` : "") +
    " — não tocam sozinhas; ouça na lista abaixo se quiser.";
  el.hidden = false;
}
function enqueueVoiceMessages(messages) {
  for (const m of messages || []) {
    if (voiceSeen.has(m.id)) continue;
    voiceSeen.add(m.id);
    // Fila velha já vem filtrada do servidor; defesa extra: normal
    // expirada p/ autoplay nunca toca sozinha (recado sempre toca).
    if (m.autoplayEligible === false) {
      logInfo(`Mensagem ${messageScopeLabel(m)} de ${m.sender?.name || "?"} ` +
        "expirada p/ autoplay; não toca sozinha (ouça na lista).");
      continue;
    }
    voiceQueue.push(m);
    logInfo(`Mensagem de voz ${messageScopeLabel(m)} de ${m.sender?.name || "?"} na fila para ouvir.`);
  }
  if (voiceQueue.length) playVoiceQueue();
}

async function playVoiceQueue() {
  if (voicePlaying || currentCall || !voiceQueue.length) return;
  voicePlaying = true;
  const message = voiceQueue[0];
  $("voiceBox").hidden = false;
  $("playVoiceBtn").hidden = true;
  $("voiceText").textContent = (message.recado || message.kind === "recado")
    ? `📌 Recado de ${message.sender.name} — ouvindo automaticamente…`
    : `🔔 Mensagem ${messageScopeLabel(message)} de ${message.sender.name} — ouvindo automaticamente…`;
  beep();
  try {
    const r = await fetch(`/api/v1/messages/${message.id}/audio`, {
      headers: { Authorization: "Bearer " + me.token },
    });
    if (!r.ok) throw new Error((await r.json()).error?.message || "áudio indisponível");
    await post(`/api/v1/messages/${message.id}/delivered`);
    const url = URL.createObjectURL(await r.blob());
    const audio = new Audio(url);
    await audio.play(); // pode ser bloqueado pelo navegador (autoplay)
    await new Promise((resolve) => { audio.onended = resolve; audio.onerror = resolve; });
    URL.revokeObjectURL(url);
    await post(`/api/v1/messages/${message.id}/played`);
    logInfo("Mensagem de voz ouvida até o fim; confirmação enviada.");
    refreshMessageList();
    voiceQueue.shift();
    voicePlaying = false;
    if (voiceQueue.length) return playVoiceQueue();
    $("voiceText").textContent = "✅ Mensagem ouvida.";
    setTimeout(() => { if (!voiceQueue.length) $("voiceBox").hidden = true; }, 4000);
  } catch (err) {
    voicePlaying = false;
    if (err?.name === "NotAllowedError") {
      logWarn("Mensagem de voz: autoplay bloqueado pelo navegador; aguardando toque.");
      // Autoplay bloqueado: um toque só e a fila toca inteira.
      $("voiceText").textContent =
        `🔔 ${voiceQueue.length} mensagem(ns) de voz aguardando.`;
      $("playVoiceBtn").hidden = false;
    } else {
      logWarn(`Mensagem de voz indisponível: ${err.message}`);
      voiceQueue.shift(); // expirada/cancelada/indisponível: segue a fila
      $("voiceText").textContent = "Mensagem indisponível (expirou ou foi cancelada).";
      refreshMessageList();
      if (voiceQueue.length) playVoiceQueue();
      else setTimeout(() => { $("voiceBox").hidden = true; }, 4000);
    }
  }
}
$("playVoiceBtn").onclick = () => { beep([440]); playVoiceQueue(); };

// Ouvir de novo pela lista (replay): baixa e toca; se eu era
// destinatário e ainda não tinha ouvido, confirma played no fim.
let manualPlaying = false;
async function replayMessage(m) {
  if (manualPlaying || voicePlaying) {
    $("messageRecordStatus").textContent = "Aguarde a mensagem atual terminar.";
    return;
  }
  manualPlaying = true;
  try {
    const r = await fetch(`/api/v1/messages/${m.id}/audio`, {
      headers: { Authorization: "Bearer " + me.token, "X-Sentinela-Protocol": "2" },
    });
    if (!r.ok) throw new Error((await r.json()).error?.message || "áudio indisponível");
    const url = URL.createObjectURL(await r.blob());
    const audio = new Audio(url);
    logInfo(`Ouvindo de novo: mensagem ${messageScopeLabel(m)} de ${m.sender?.name || "?"}.`);
    await audio.play();
    await new Promise((resolve) => { audio.onended = resolve; audio.onerror = resolve; });
    URL.revokeObjectURL(url);
    if (m.direction === "received" && !m.playedByMe)
      await post(`/api/v1/messages/${m.id}/played`);
    refreshMessageList();
  } catch (err) {
    logWarn(`Replay indisponível: ${err.message}`);
    $("messageRecordStatus").textContent = "❌ " + err.message;
    refreshMessageList();
  } finally {
    manualPlaying = false;
  }
}

// Lista de recentes como no app: cartões, mais recente no topo,
// avatar/inicial, nome, horário, duração, destino e selo
// NOVA/expirada/recado; tocar no cartão ouve de novo (replay).
// Central vê todas; colaborador, só as dele (o servidor filtra).
async function refreshMessageList() {
  if (!me || communicationMode() === "live") return;
  const { messages, expiredSummary } = await get("/api/v1/messages?limit=30");
  if (expiredSummary) showExpiredSummary(expiredSummary);
  const ul = $("messageList");
  ul.innerHTML = "";
  for (const m of messages || []) {
    const li = document.createElement("li");
    const isRecado = m.recado || m.kind === "recado";
    const isExpired = m.myStatus === "expirada" || m.expiredForMe ||
      m.status === "expired";
    const isNew = m.direction === "received" && !m.playedByMe &&
      m.status !== "cancelled" && !isExpired;
    if (isRecado) li.classList.add("recado");
    if (isExpired) li.classList.add("expired");
    if (isNew) li.classList.add("unplayed");
    const when = new Date(m.createdAt).toLocaleTimeString("pt-BR",
      { hour: "2-digit", minute: "2-digit" });
    const dest = m.scope === "general" ? "📢 Geral"
      : m.recipientRole === "operator" ? "🔒 Central" : `🔒 ${m.recipient || "?"}`;
    const heard = (m.receipts || []).filter((r) => r.playedAt).map((r) => r.name);
    const status = m.status === "cancelled" || m.myStatus === "cancelada"
      ? "🚫 cancelada"
      : isExpired
        ? (m.audioAvailable ? "⌛ expirada — ouça manualmente" : "⌛ expirada")
      : heard.length ? `✅ ouvida por ${heard.join(", ")}`
      : isRecado ? "📌 aguardando ouvir (toca ao entrar/sair da chamada)"
      : m.receiptsSummary?.delivered ? "📥 entregue, aguardando ouvir"
      : "⏳ aguardando ouvir";
    li.appendChild(avatarEl(m.sender || { name: "?" }));
    const main = document.createElement("span");
    main.className = "msgMain";
    const top = document.createElement("span");
    top.className = "msgTop";
    const name = document.createElement("span");
    name.className = "msgName";
    name.textContent = isRecado && m.direction === "received"
      ? `📌 Recado de ${m.sender?.name || "?"}`
      : (m.sender?.name || "?") + (m.mine ? " (você)" : "");
    const time = document.createElement("span");
    time.className = "msgTime";
    time.textContent = when;
    top.append(name, time);
    const meta = document.createElement("span");
    meta.className = "msgMeta";
    const badge = isRecado ? `<span class="msgBadge recado">RECADO</span> `
      : isExpired ? `<span class="msgBadge expired">EXPIRADA</span> `
      : isNew ? `<span class="msgBadge">NOVA</span> ` : "";
    meta.innerHTML = badge;
    meta.append(document.createTextNode(
      `${dest}` +
      (m.durationSec ? ` · ${Math.round(m.durationSec)}s` : "") +
      ` · ${status}` + (m.playedByMe ? " · você ouviu" : "")));
    main.append(top, document.createElement("br"), meta);
    li.appendChild(main);
    const btns = document.createElement("span");
    btns.className = "msgBtns";
    if (m.audioAvailable) {
      const play = document.createElement("button");
      play.className = "playBtn";
      play.textContent = "▶️ Ouvir";
      play.title = "Ouvir de novo";
      play.onclick = (e) => { e.stopPropagation(); replayMessage(m); };
      btns.appendChild(play);
      li.title = "Toque para ouvir de novo";
      li.onclick = () => replayMessage(m);
    }
    if ((m.mine || me.role === "operator") && !heard.length &&
        m.status !== "cancelled" && m.status !== "expired") {
      const cancel = document.createElement("button");
      cancel.textContent = "Cancelar";
      cancel.onclick = async (e) => {
        e.stopPropagation();
        const r = await post(`/api/v1/messages/${m.id}/cancel`);
        if (r.error) alert(r.error.message);
        refreshMessageList();
      };
      btns.appendChild(cancel);
    }
    if (btns.children.length) li.appendChild(btns);
    ul.appendChild(li);
  }
  if (!ul.children.length)
    ul.innerHTML = "<li>Nenhuma mensagem ainda. Toque no botão azul para gravar a primeira.</li>";
}

// Gravar mensagem (até o limite do /config) e enviar: um toque grava,
// outro para e envia; cancelar descarta antes de enviar. Destino vem
// do seletor (Geral / Central p/ colaborador; Geral / colaborador p/
// central). No modo live, o fluxo antigo da central (nome em voiceTo)
// continua igual.
let recorder = null, recordChunks = [], recordTimer = null, recordStartedAt = 0;
let recordCancelled = false, recordStarting = false, recordStream = null;
let recordDestination = null; // { scope, to, label } da gravação atual

function selectedMessageDestination() {
  if (recadoTarget)
    return { scope: "private", to: recadoTarget.name,
      label: recadoTarget.name, recado: true };
  const value = document.querySelector('input[name="messageDest"]:checked')?.value || "general";
  if (value === "general") return { scope: "general", to: null, label: "Geral" };
  if (me?.role === "operator") {
    const to = ($("messageTo").value || $("voiceTo").value || "").trim();
    return { scope: "private", to, label: to || "colaborador",
      recado: !!recadoTarget };
  }
  return { scope: "private", to: "operator", label: "Central" };
}
function selectMessageDestination(value) {
  const radio = document.querySelector(`input[name="messageDest"][value="${value}"]`);
  if (radio) radio.checked = true;
  updateDestinationUi();
}
function updateDestinationUi() {
  const dest = selectedMessageDestination();
  $("destPrivateLabel").textContent =
    me?.role === "operator" ? "🔒 Colaborador" : "🔒 Central";
  $("messageTo").hidden = !(me?.role === "operator" && dest.scope === "private");
  if (messageMode() && me) updateMessageButton();
}
document.querySelectorAll('input[name="messageDest"]').forEach((r) =>
  r.addEventListener("change", () => {
    // Recado é só privado p/ colaborador: ir p/ Geral desarma o modo.
    if (r.value === "general" && r.checked && recadoTarget) {
      logInfo("Destino geral: modo recado desarmado.");
      clearRecadoMode();
    }
    updateDestinationUi();
    logInfo(`Destino da mensagem: ${destinationLabel()}.`);
  }));
// Editar o nome com o recado armado muda o alvo do recado.
for (const id of ["messageTo", "voiceTo"])
  $(id).addEventListener("input", () => {
    if (!recadoTarget) return;
    recadoTarget = { name: $(id).value.trim() };
    $("messageTo").value = recadoTarget.name;
    $("voiceTo").value = recadoTarget.name;
    updateRecadoUi();
  });

function setRecordStatus(text) {
  $("recordStatus").textContent = text;
  $("messageRecordStatus").textContent = text;
}
function setRecordingUi(on) {
  messageRecording = on;
  for (const id of ["recordBtn", "messageRecordBtn"]) {
    $(id).classList.toggle("recording", on);
    $(id).textContent = on ? "⏹️ Parar e enviar" : "⏺️ Gravar mensagem";
  }
  $("cancelRecordBtn").hidden = !on;
  if (messageMode() && me) updateMessageButton();
  else $("cancelMessageBtn").hidden = !on;
  updateSpeakerBanner();
}

function pickRecorderMime() {
  if (!window.MediaRecorder) return null;
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"])
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  return ""; // deixa o navegador escolher
}

async function toggleRecording() {
  if (recorder?.state === "recording") return recorder.stop(); // para e envia
  if (recordStarting) return; // clique duplo enquanto captura o mic
  const dest = communicationMode() === "live"
    ? { scope: "private", to: $("voiceTo").value.trim(),
        label: $("voiceTo").value.trim(), recado: !!recadoTarget }
    : selectedMessageDestination();
  if (dest.scope === "private" && !dest.to)
    return alert("Informe o nome do colaborador (pode estar offline).");
  if (!window.MediaRecorder) {
    showMicNotice("gravar mensagem", { name: "NotSupportedError" });
    setRecordStatus("Gravação indisponível neste navegador/embutido; você continua ouvindo.");
    return;
  }
  // Microfone real só durante a gravação, em stream próprio: nada é
  // enviado ao canal de áudio, então ninguém na sala ouve a gravação
  // ao vivo. Ao parar/cancelar, libera.
  recordStarting = true;
  recordStream = await requestMicStream("gravação de mensagem de voz");
  recordStarting = false;
  if (!recordStream) {
    setRecordStatus("Microfone indisponível para gravar; você continua ouvindo.");
    return;
  }
  recordDestination = dest;
  const mime = pickRecorderMime();
  recorder = new MediaRecorder(recordStream, mime ? { mimeType: mime } : undefined);
  recordChunks = [];
  recordCancelled = false;
  recorder.ondataavailable = (e) => { if (e.data.size) recordChunks.push(e.data); };
  recorder.onerror = (e) => {
    logError(`Gravação de mensagem de voz falhou: ${e.error?.message || "erro do MediaRecorder"}`);
    if (recorder?.state === "recording") recorder.stop();
  };
  recorder.onstop = async () => {
    clearInterval(recordTimer);
    const durationSec = Math.max(0.1, (Date.now() - recordStartedAt) / 1000);
    stopMicStream(recordStream, "fim da gravação de mensagem de voz");
    recordStream = null;
    setRecordingUi(false);
    if (recordCancelled) {
      logInfo("Gravação de mensagem de voz cancelada.");
      setRecordStatus("Gravação cancelada.");
      return;
    }
    const blob = new Blob(recordChunks, { type: recorder.mimeType || "audio/webm" });
    setRecordStatus(dest.recado
      ? `Enviando recado para ${dest.label}…` : `Enviando para ${dest.label}…`);
    const query = dest.scope === "general"
      ? `scope=general&durationSec=${durationSec.toFixed(1)}`
      : `to=${encodeURIComponent(dest.to)}&durationSec=${durationSec.toFixed(1)}` +
        (dest.recado ? "&recado=1" : "");
    const r = await fetch(`/api/v1/messages?${query}`, {
      method: "POST",
      headers: { "Content-Type": blob.type, Authorization: "Bearer " + me.token,
        "X-Sentinela-Protocol": "2" },
      body: blob,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      logWarn(`Mensagem de voz para ${dest.label}: envio recusado (HTTP ${r.status}` +
        `${data.error?.code ? ", " + data.error.code : ""}).`);
      setRecordStatus("❌ " + (data.error?.message || "falha ao enviar"));
      return;
    }
    logInfo(`${dest.recado ? "Recado enviado" : "Mensagem de voz enviada"} ` +
      `para ${dest.label} (${dest.scope}, ${Math.round(durationSec)}s, ` +
      `${Math.round(blob.size / 1024)} KB).`);
    setRecordStatus(dest.recado
      ? `✅ Recado deixado para ${dest.label}: toca sozinho quando entrar.`
      : `✅ Mensagem enviada para ${dest.label}. Status: aguardando ouvir.`);
    if (dest.recado) clearRecadoMode(); // recado é só o próximo envio
    refreshMessageList();
    refreshSentMessages();
    refreshKnownNames();
  };
  recorder.start();
  recordStartedAt = Date.now();
  setRecordingUi(true);
  logInfo(`Gravando mensagem de voz para ${dest.label} (${dest.scope})…`);
  const maxSec = config.voiceMessage?.maxDurationSec ||
    config.clientGuidance?.maxDurationSec || 60;
  recordTimer = setInterval(() => {
    const sec = Math.floor((Date.now() - recordStartedAt) / 1000);
    setRecordStatus(`🔴 Gravando para ${dest.label}… ${sec}s (máx. ${maxSec}s)`);
    if (messageMode()) updateMessageButton();
    if (sec >= maxSec && recorder?.state === "recording") recorder.stop();
  }, 250);
  setRecordStatus(`🔴 Gravando para ${dest.label}… 0s`);
}
$("recordBtn").onclick = toggleRecording;
$("messageRecordBtn").onclick = toggleRecording;
function cancelRecording() {
  recordCancelled = true;
  if (recorder?.state === "recording") recorder.stop();
}
$("cancelRecordBtn").onclick = cancelRecording;
$("cancelMessageBtn").onclick = cancelRecording;

const MESSAGE_STATUS_LABEL = {
  pending: "⏳ aguardando ouvir", delivered: "📥 entregue",
  played: "✅ ouvida", expired: "⌛ expirada", cancelled: "🚫 cancelada",
};
async function refreshSentMessages() {
  if (me?.role !== "operator") return;
  const { messages } = await get("/api/v1/messages?limit=30");
  const ul = $("sentMessages");
  ul.innerHTML = "";
  for (const m of messages || []) {
    const li = document.createElement("li");
    const when = new Date(m.createdAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    const text = document.createElement("span");
    text.textContent = `${(m.recado || m.kind === "recado") ? "📌 recado p/ " + (m.recipient || "?") : m.scope === "general" ? "geral" : m.recipientRole === "operator" ? "central" : m.recipient} · ${when} · ${MESSAGE_STATUS_LABEL[m.status] || m.status}`;
    li.appendChild(text);
    if (!m.receiptsSummary?.played && m.status !== "cancelled" && m.status !== "expired") {
      const btn = document.createElement("button");
      btn.textContent = "Cancelar";
      btn.onclick = async () => { await post(`/api/v1/messages/${m.id}/cancel`); refreshSentMessages(); refreshMessageList(); };
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
  if (!ul.children.length) ul.innerHTML = "<li>Nenhuma mensagem enviada ainda.</li>";
}
async function refreshKnownNames() {
  if (me?.role !== "operator") return;
  const { names } = await get("/api/v1/known-names");
  $("knownNames").innerHTML = (names || [])
    .map((n) => `<option value="${n.name.replace(/"/g, "&quot;")}">`).join("");
  // Lista de conhecidos com botão Recado por pessoa (vale p/ offline:
  // o recado espera e toca quando a pessoa entrar).
  const ul = $("knownNamesList");
  ul.innerHTML = "";
  for (const n of names || []) {
    const li = document.createElement("li");
    const text = document.createElement("span");
    text.textContent = `${n.online ? "🟢" : "⚪"} ${n.name}` +
      (n.online ? " (na sala)" : " (offline)");
    const btn = document.createElement("button");
    btn.className = "recadoBtn";
    btn.textContent = "📌 Recado";
    btn.title = "Deixar recado que toca quando " + n.name + " entrar";
    btn.onclick = () => armRecado(n.name);
    li.append(text, btn);
    ul.appendChild(li);
  }
  if (!ul.children.length)
    ul.innerHTML = "<li>Nenhum nome conhecido ainda.</li>";
}

// ----- auditoria de transmissões (só central) -----
const AUDIT_RESULT_LABEL = {
  delivered: "✅ entregue", "no-listeners": "🔇 sem ouvintes",
  interrupted: "⚠️ interrompida",
};
function openAudit() { $("auditOverlay").hidden = false; refreshAudit(); $("auditCloseBtn").focus(); }
function closeAudit() { $("auditOverlay").hidden = true; }
$("auditBtn").onclick = openAudit;
$("auditCloseBtn").onclick = closeAudit;
$("auditOverlay").addEventListener("pointerdown", (e) => {
  if (e.target === $("auditOverlay")) closeAudit();
});
$("auditRefreshBtn").onclick = () => refreshAudit();

async function downloadWithAuth(path, filename) {
  const r = await fetch(path, { headers: { Authorization: "Bearer " + me.token } });
  if (!r.ok) {
    const data = await r.json().catch(() => ({}));
    alert(data.error?.message || "Download indisponível.");
    return;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await r.blob());
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$("auditCsvBtn").onclick = () =>
  downloadWithAuth("/api/v1/audit?format=csv&limit=1000", "sentinela-auditoria.csv");

async function refreshAudit() {
  if (me?.role !== "operator") return;
  const data = await get("/api/v1/audit?limit=50");
  const ul = $("auditList");
  ul.innerHTML = "";
  $("auditNote").textContent = data.recordingEnabled
    ? "⚠️ Gravação de transmissões LIGADA no servidor (RECORD_AUDIO=1)."
    : "Gravação de áudio desligada — só o registro de quem falou, quando e para quem.";
  for (const t of data.transmissions || []) {
    const li = document.createElement("li");
    const when = new Date(t.startedAt).toLocaleString("pt-BR",
      { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const scope = t.scope === "group" ? "📞 grupo"
      : t.scope === "individual" ? `📞 individual com ${t.peer?.name || "?"}`
      : t.scope === "private" ? `🔒 privado com ${t.peer?.name || "?"}` : "📢 geral";
    const text = document.createElement("span");
    text.textContent = `${when} · ${t.speaker?.name || "?"} · ${scope} · ` +
      `${(t.durationMs / 1000).toFixed(1)}s · ${t.listeners} ouvinte(s)` +
      (t.framesWithoutListeners ? ` · ${t.framesWithoutListeners} frame(s) sem ouvinte` : "") +
      ` · ` +
      (AUDIT_RESULT_LABEL[t.result] || t.result);
    li.appendChild(text);
    if (t.recording) {
      const btn = document.createElement("button");
      btn.textContent = "⬇️ Áudio";
      btn.title = "Baixar gravação desta transmissão";
      btn.onclick = () => downloadWithAuth(
        `/api/v1/audit/${t.id}/audio`, `transmissao-${t.id}.wav`);
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
  if (!ul.children.length)
    ul.innerHTML = "<li>Nenhuma transmissão registrada ainda.</li>";
}

// ----- entrada -----
function selectedRole() {
  return document.querySelector('input[name="role"]:checked').value;
}
function refreshJoinForm() {
  const role = selectedRole();
  $("operatorPassword").hidden = role !== "operator";
  $("pin").hidden = !(role === "collaborator" && config.pinRequired);
  $("joinBtn").textContent = role === "operator" ? "ENTRAR COMO CENTRAL" : "ENTRAR";
}
document.querySelectorAll('input[name="role"]').forEach((r) => (r.onchange = refreshJoinForm));

function showVersion(v) {
  const label = v ? `v${v}` : "v?";
  $("versionBadge").textContent = label;
  $("roomVersion").textContent = label;
  $("versionFooter").textContent = `Sentinela PTT ${label}`;
  document.title = `Sentinela PTT ${label} — Sala Geral`;
}
// Mensagens x Participantes no mesmo espaço (como o app enxuto);
// no computador o CSS mostra as duas colunas.
let roomView = "messages";
function setRoomView(view) {
  roomView = view === "participants" ? "participants" : "messages";
  const live = communicationMode() === "live";
  $("messagePanel").hidden = live || roomView !== "messages";
  $("participantsPanel").hidden = !live && roomView !== "participants";
  $("tabMessages").setAttribute("aria-selected", String(roomView === "messages" && !live));
  $("tabParticipants").setAttribute("aria-selected", String(roomView === "participants" || live));
  $("participantsBtn").querySelector("span").textContent =
    roomView === "participants" && !live ? "Mensagens" : "Participantes";
}
$("tabMessages").onclick = () => setRoomView("messages");
$("tabParticipants").onclick = () => setRoomView("participants");
$("participantsBtn").onclick = () =>
  setRoomView(roomView === "participants" ? "messages" : "participants");
// A tela segue o servidor: modo message = botão grava + painel de
// mensagens; live = comportamento antigo; hybrid = PTT ao vivo +
// painel com botão próprio de gravar.
function applyModeUi() {
  const mode = communicationMode();
  $("modePillText").textContent =
    mode === "message" ? "Mensagens" : mode === "hybrid" ? "Híbrido" : "Ao vivo";
  setRoomView(mode === "live" ? "participants" : roomView);
  if (me) renderCallPanel();
  else $("callPanel").hidden = !callsEnabled();
  $("messageRecordRow").hidden = mode !== "hybrid";
  $("messageModeNote").textContent = mode === "message"
    ? "um toque grava · outro envia" : "gravar e enviar quando quiser";
  updateDestinationUi();
  if (mode === "message" && !me) {
    $("pttLabel").textContent = "TOQUE P/ FALAR";
    $("pttSub").textContent = "mensagem de voz";
  }
  if (me) { updatePttUi(false); updateSpeakerBanner(); }
}
async function loadConfig() {
  const c = await (await fetch("/api/v1/config",
    { headers: { "X-Sentinela-Protocol": "2" } })).json();
  logInfo(`Config do servidor: versão ${c.version}, modo ${c.communicationMode || "live"}, ` +
    `protocolo ${c.protocolVersion || 1}, PIN ${c.pinRequired ? "exigido" : "não exigido"}, ` +
    `central ${c.operatorAvailable ? "disponível" : "indisponível"}, ` +
    `ao vivo ${c.features?.liveAudio ? "ligado" : "desativado"}, ` +
    `chamadas ${c.features?.groupCall ? "ligadas" : "desligadas"}, ` +
    `gravação ${c.recordingEnabled ? "LIGADA" : "desligada"}.`);
  config = c;
  applyModeUi();
  showVersion(c.version);
  $("serverStatus").classList.remove("offline");
  $("serverStatusText").textContent =
    `Servidor online · v${c.version} · ${c.communicationMode || "live"}`;
  $("joinServerInfo").textContent =
    `${location.host} · modo ${c.communicationMode || "live"} · ` +
    `chamadas ${c.features?.groupCall ? "ligadas" : "desligadas"} · ` +
    `PIN ${c.pinRequired ? "exigido" : "não exigido"}`;
  if (!c.operatorAvailable) {
    document.querySelector('input[name="role"][value="operator"]').disabled = true;
    $("operatorNote").hidden = false;
  }
  refreshJoinForm();
  return c;
}
const configReady = loadConfig().catch((err) => {
  logError(`Falha ao carregar /api/v1/config: ${err.message}`);
  $("serverStatus").classList.add("offline");
  $("serverStatusText").textContent = "Servidor indisponível — verifique a conexão";
  showVersion(null); return null;
});

function connectEvents() {
  if (eventsSource) eventsSource.close();
  // cursor do join: o servidor reentrega o que aconteceu entre o join
  // e a abertura do SSE; nas reconexões o EventSource manda
  // Last-Event-ID sozinho.
  const events = new EventSource(`/api/v1/events?token=${me.token}&cursor=${lastSeq}`);
  eventsSource = events;
  let sseOpenedOnce = false;
  events.onopen = () => {
    logInfo(sseOpenedOnce ? "SSE reconectado (eventos retomados)." : "SSE conectado (eventos ao vivo).");
    sseOpenedOnce = true;
  };
  events.onerror = () =>
    logWarn("SSE caiu ou falhou; o navegador tenta reconectar sozinho.");
  events.onmessage = async (e) => {
    const ev = JSON.parse(e.data);
    if (ev.type !== "connected") {
      if (ev.seq && ev.seq <= lastSeq) return; // replay duplicado
      if (ev.seq) lastSeq = ev.seq;
    }
    if (ev.type === "user-joined") {
      setUser(ev.user);
      logInfo(`Presença: ${ev.user.name} entrou na sala.`);
      renderUsers();
    }
    if (ev.type === "user-status") {
      const before = users.get(ev.user.id)?.status;
      setUser(ev.user);
      if (before !== ev.user.status)
        logInfo(`Presença: ${ev.user.name} agora está ${STATUS_LABEL[ev.user.status] || ev.user.status}.`);
      renderUsers();
    }
    if (ev.type === "user-left") {
      logInfo(`Presença: ${userLabel(ev.userId)} saiu da sala.`);
      users.delete(ev.userId);
      renderUsers();
    }
    if (ev.type === "floor") {
      speaker = ev.speaker;
      logInfo(speaker ? `Floor geral: ${userLabel(speaker)} está falando.` : "Floor geral livre.");
      if (!currentCall && speaker !== me.userId && (pttOn || transmitting))
        resetPttToggle("floor geral perdido ou liberado");
      renderUsers();
    }
    // Chamadas (grupo/individual): entrar ouvindo é automático.
    if (ev.type === "call-started") {
      showCall(ev.call, { incoming: ev.call.startedBy.id !== me.userId });
    }
    if (ev.type === "call-updated") {
      if (currentCall?.id === ev.call.id) {
        const notReady = ev.call.participants.filter((u) => !u.audioReady);
        logInfo(`Chamada atualizada: ${ev.call.participants.length} participante(s)` +
          (notReady.length
            ? `; sem áudio pronto: ${notReady.map((u) => u.name).join(", ")}`
            : "; todos com áudio pronto") + ".");
        currentCall = ev.call;
        callSpeaker = ev.call.speaker || null;
        syncLegacyPrivateAlias();
        renderCallPanel();
        renderUsers();
      } else if (!currentCall &&
          ev.call.participants.some((u) => u.id === me.userId)) {
        showCall(ev.call, { incoming: true });
      }
    }
    if (ev.type === "call-floor") {
      if (currentCall?.id === ev.callId) {
        callSpeaker = ev.speaker;
        if (ev.call) currentCall = ev.call;
        syncLegacyPrivateAlias();
        logInfo(callSpeaker
          ? `Floor da chamada: ${userLabel(callSpeaker)} está falando.`
          : "Floor da chamada livre.");
        if (callSpeaker !== me.userId && (pttOn || transmitting))
          resetPttToggle("floor da chamada perdido ou liberado");
        renderCallPanel();
        renderUsers();
      }
    }
    if (ev.type === "call-ended" && currentCall?.id === ev.call.id)
      hideCall(ev.reason);
    // Chamada em espera: aviso discreto, sem interromper o áudio.
    if (ev.type === "call-waiting") {
      logInfo(`Chamada em espera: ${ev.from?.name || "?"} está chamando ` +
        `(${ev.kind === "group" ? "grupo" : "individual"}).`);
      showCallNotice(`📞 ${ev.message || "Alguém está chamando"} — ` +
        "você está ocupado(a); nada foi interrompido.", [], { discreet: true });
    }
    // Interrupção da central: aviso claro (entrou ou puxou).
    if (ev.type === "call-interrupted") {
      logWarn(`Chamada interrompida pela central (${ev.mode}): ${ev.message || ""}`);
      showCallNotice(ev.mode === "join"
        ? `🎧 ${ev.by?.name || "Central"} entrou nesta chamada.`
        : `⚠️ ${ev.by?.name || "Central"} interrompeu a chamada de ` +
          `${ev.target?.name || "você"} (urgente).`);
      beep([980, 980]);
    }
    // Eventos legados da chamada privada: o servidor emite os dois;
    // com call-* presente, private-* é só confirmação (sem duplicar).
    if (ev.type === "private-call-delivered") {
      logInfo(`Chamada entregue para ${ev.call.target?.name || "o colaborador"}.`);
      $("status").textContent = "✅ Chamada entregue. Toque em Falar para falar.";
    }
    // Mensagem de voz (geral/privado): toca sozinha, sem interação.
    if (ev.type === "voice-message-pending") {
      enqueueVoiceMessages([ev.message]);
      refreshMessageList();
    }
    if (ev.type === "voice-messages-pending") {
      if (ev.expiredSummary) showExpiredSummary(ev.expiredSummary);
      enqueueVoiceMessages(ev.messages);
    }
    if (ev.type === "voice-message-cancelled") {
      logInfo("Mensagem de voz cancelada pelo remetente/central; fora da fila.");
      const i = voiceQueue.findIndex((m) => m.id === ev.message?.id);
      if (i >= 0) voiceQueue.splice(i, 1);
      refreshMessageList();
      refreshSentMessages();
    }
    if (ev.type === "connected") {
      logInfo("Servidor confirmou a conexão de eventos (connected).");
      if (ev.config) { config = ev.config; applyModeUi(); }
      // Ressincroniza a chamada após queda/reconexão do SSE.
      if (ev.call && currentCall?.id !== ev.call.id)
        showCall(ev.call, { incoming: ev.call.startedBy.id !== me.userId });
      else if (ev.call && currentCall?.id === ev.call.id) {
        currentCall = ev.call; // resumo fresco após reconexão
        callSpeaker = ev.call.speaker || null;
        syncLegacyPrivateAlias();
        renderCallPanel();
      } else if (!ev.call && currentCall)
        hideCall("ended");
      if (ev.expiredSummary) showExpiredSummary(ev.expiredSummary);
      enqueueVoiceMessages(ev.pendingMessages);
      refreshMessageList();
    }
    if (ev.type === "voice-message-status") {
      logInfo(`Mensagem de voz: status = ${ev.message?.status || "atualizado"}` +
        (ev.message?.receiptsSummary
          ? ` (ouvida por ${ev.message.receiptsSummary.played})` : "") + ".");
      refreshSentMessages();
      refreshMessageList();
    }
  };
}

// Monta a sessão após join (ou reentrada): presença, SSE e áudio.
function setupSession(joined) {
  if (joined.config) config = joined.config;
  me = { userId: joined.user.id, name: joined.user.name, role: joined.user.role, token: joined.token };
  users.clear();
  setUser(joined.user);
  for (const p of joined.peers) setUser(p);
  speaker = joined.speaker;
  currentCall = null;
  callSpeaker = null;
  announcedCallId = null;
  syncLegacyPrivateAlias();
  resetPttToggle("nova sessão");
  document.body.classList.remove("in-private");
  $("privateBox").hidden = true;
  logInfo(`Sessões na sala: eu [${shortId(me.userId)}]` +
    (joined.peers.length
      ? "; " + joined.peers.map((p) => `${p.name} [${shortId(p.id)}] (${p.role === "operator" ? "central" : "colaborador"})`).join("; ")
      : " (sozinho)") + ".");
  lastSeq = joined.cursor || 0;
  connectEvents();
  connectAudio();
  document.body.classList.toggle("operator", me.role === "operator");
  $("joinBox").hidden = true;
  $("radioBox").hidden = false;
  $("meLabel").textContent =
    `${me.name} · ${me.role === "operator" ? "Central" : "Colaborador"}`;
  hideCallNotice();
  applyModeUi();
  setRoomView(messageMode() ? "messages" : "participants");
  $("status").textContent = messageMode()
    ? (me.role === "operator"
      ? "Você é a central 🎧 — grave para o Geral ou para um colaborador; respostas tocam sozinhas."
      : "Você está na sala. Mensagens chegam e tocam sozinhas; toque no botão para gravar.")
    : me.role === "operator"
      ? "Você é a central 🎧 — Chamar ou Msg em cada pessoa."
      : "Você está na sala. Se chamarem ou mandarem mensagem, você ouve automaticamente. 🎧";
  $("pttBtn").disabled = false;
  updatePttUi(false);
  renderUsers();
  // Quem entra na sala não entra em grupo existente; `call` só vem
  // se já for participante (ex.: reconexão). Aí entra ouvindo.
  if (joined.call) showCall(joined.call, { incoming: true });
  if (me.role === "operator") {
    $("operatorBox").hidden = false;
    refreshSentMessages();
    refreshKnownNames();
  }
  showExpiredSummary(joined.expiredSummary); // resumo discreto, sem tocar fila velha
  enqueueVoiceMessages(joined.pendingMessages); // ouve ao entrar, sem tocar
  refreshMessageList();
}

$("leaveBtn").onclick = async () => {
  if (!me) return;
  logInfo("Saindo da sala pelo botão Sair.");
  stopHandsFree("saiu da sala");
  await post("/api/v1/leave").catch(() => {});
  if (eventsSource) eventsSource.close();
  disconnectAudio();
  resetPttToggle("saiu da sala");
  me = null;
  currentCall = null;
  users.clear();
  $("radioBox").hidden = true;
  $("joinBox").hidden = false;
  $("pttBtn").disabled = true;
  document.body.classList.remove("operator", "in-private");
  refreshJoinForm();
};

$("micNoticeCloseBtn").onclick = hideMicNotice;

$("joinBtn").onclick = async () => {
  const name = $("name").value.trim();
  if (!name) return alert("Digite seu nome.");
  const role = selectedRole();
  if (!(await configReady)) await loadConfig().catch(() => {});
  logInfo(`Entrando na sala como ${name} (${role === "operator" ? "central" : "colaborador"})…`);
  // Fluxo antigo que funcionava no WebView2 do Conecta Hub: sondar a
  // permissão do microfone na entrada (dispara o PermissionRequested
  // do hospedeiro e deixa o primeiro PTT pronto), liberando o
  // dispositivo em seguida. Diferença p/ a antiga: se negar, NÃO
  // bloqueia mais a entrada — ouvir mensagens/chamadas não precisa
  // de microfone; vira aviso não bloqueante dentro da sala.
  // (A regressão era de origem: a permissão estava concedida para
  // sentinella-gazi.onrender.com; sentinela-xp.onrender.com é outra
  // origem e o hospedeiro ainda não liberou.)
  const probe = await requestMicStream("permissão ao entrar na sala");
  if (probe) stopMicStream(probe, "permissão concedida; só captura ao transmitir");
  else logWarn("Entrada sem microfone: segue ouvindo; falar/gravar pede de novo.");
  setMic(false);
  beep([440]); // desbloqueia o áudio do navegador já no clique de entrar

  joinParams = {
    name, role, protocolVersion: 2,
    pin: $("pin").value.trim(),
    password: $("operatorPassword").value,
  };
  const joined = await post("/api/v1/join", joinParams);
  if (joined.error) {
    logWarn(`Entrada recusada pelo servidor (${joined.error.code || "erro"}).`);
    return alert(joined.error.message);
  }
  logInfo(`Entrou na sala ${joined.room.name} como ${joined.user.name} ` +
    `(${joined.user.role === "operator" ? "central" : "colaborador"}); ` +
    `${joined.peers.length} pessoa(s) já na sala.`);
  $("room").textContent = joined.room.name + (joined.user.role === "operator" ? " — central 🎧" : "");
  setupSession(joined);
};

// ----- mãos livres (VOX) no web -----
// Toggle simples e honesto: só funciona dentro de chamada ou no
// canal geral ao vivo (live/hybrid). Monitora o nível do microfone;
// voz acima do limiar pede o floor e transmite, silêncio devolve.
// Fora de chamada no modo mensagem não finge função: avisa e não liga.
let handsFreeOn = false;
let voxStream = null, voxAnalyser = null, voxTimer = null;
let voxVoiceSince = 0, voxSilenceSince = 0;

function updateHandsFreeUi() {
  const btn = $("handsFreeBtn");
  btn.setAttribute("aria-pressed", String(handsFreeOn));
  btn.querySelector("span").textContent =
    handsFreeOn ? "Mãos livres ligado" : "Mãos livres";
}
async function startHandsFree() {
  if (!me || handsFreeOn) return;
  if (!currentCall && !liveEnabled()) {
    showCallNotice("🎧 Mãos livres funciona dentro de uma chamada " +
      "(ou no canal ao vivo). Entre numa chamada e ligue de novo.");
    logInfo("Mãos livres: fora de chamada no modo mensagem; não ligado.");
    return;
  }
  const stream = await requestMicStream("mãos livres (VOX)");
  if (!stream) return; // aviso não bloqueante já exibido
  const ctx = ensureAudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  voxAnalyser = ctx.createAnalyser();
  voxAnalyser.fftSize = 512;
  source.connect(voxAnalyser);
  voxStream = stream;
  handsFreeOn = true;
  voxVoiceSince = 0; voxSilenceSince = 0;
  updateHandsFreeUi();
  logInfo("Mãos livres ligado: fale e ele transmite; silêncio devolve o canal.");
  $("status").textContent = "🎧 Mãos livres ligado — é só falar.";
  const data = new Float32Array(voxAnalyser.fftSize);
  voxTimer = setInterval(() => {
    if (!handsFreeOn || !voxAnalyser) return;
    if (!currentCall && !liveEnabled()) return stopHandsFree("saiu da chamada");
    voxAnalyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += v * v;
    const rms = Math.sqrt(sum / data.length);
    const now = Date.now();
    if (rms > 0.045) {
      voxSilenceSince = 0;
      if (!voxVoiceSince) voxVoiceSince = now;
      if (now - voxVoiceSince > 140 && !pttOn && !transmitting)
        startTalk("mãos livres");
    } else {
      voxVoiceSince = 0;
      if (pttOn || transmitting) {
        if (!voxSilenceSince) voxSilenceSince = now;
        if (now - voxSilenceSince > 900) {
          voxSilenceSince = 0;
          stopTalk("silêncio (mãos livres)");
        }
      }
    }
  }, 90);
}
function stopHandsFree(reason = "desligado") {
  if (!handsFreeOn && !voxStream) return;
  handsFreeOn = false;
  clearInterval(voxTimer);
  voxTimer = null;
  voxAnalyser = null;
  stopMicStream(voxStream, "mãos livres " + reason);
  voxStream = null;
  updateHandsFreeUi();
  logInfo(`Mãos livres desligado (${reason}); microfone de monitoramento liberado.`);
}
$("handsFreeBtn").onclick = () =>
  handsFreeOn ? stopHandsFree("botão") : startHandsFree();

// ----- PTT por toque alternado (geral ou privado: mesmo botão) -----
// Um toque pede o floor e liga a transmissão; o toque seguinte para
// de enviar, libera o microfone e devolve o floor. Não é mais
// segurar apertado. O estado desejado (pttOn) é separado do estado
// físico (transmitting) para cancelar pedidos assíncronos com
// segurança: desligar enquanto o servidor responde ou enquanto o
// microfone abre nunca deixa áudio/mic presos.
const PTT_MAX_MS = 60_000;
let pttOn = false;
let pttSeq = 0;
let pttMaxTimer = null;

function clearPttMaxTimer() {
  if (pttMaxTimer) clearTimeout(pttMaxTimer);
  pttMaxTimer = null;
}

function armPttMaxTimer(seq) {
  clearPttMaxTimer();
  pttMaxTimer = setTimeout(() => {
    if (!pttOn || seq !== pttSeq) return;
    logWarn("PTT: limite de 60s de transmissão contínua atingido; desligando automaticamente.");
    $("status").textContent = "⏱️ Transmissão encerrada no limite de 60 segundos. Toque para falar de novo.";
    beep([520]);
    stopTalk("limite de 60s");
  }, PTT_MAX_MS);
}

// Desliga só o estado local (mic/UI/timer), sem chamar o servidor.
// Usado quando o floor já foi perdido/tomado ou a sessão trocou.
function resetPttToggle(reason) {
  const wasOn = pttOn || transmitting;
  pttOn = false;
  pttSeq++;
  clearPttMaxTimer();
  setMic(false);
  if (wasOn && reason) logInfo(`PTT: transmissão desligada localmente (${reason}); microfone liberado.`);
}

// Floor atual: dentro de chamada é o da sessão; fora, o geral.
function floorStartPath() {
  return currentCall ? `/api/v1/calls/${currentCall.id}/ptt/start` : "/api/v1/ptt/start";
}
function floorStopPath() {
  return currentCall ? `/api/v1/calls/${currentCall.id}/ptt/stop` : "/api/v1/ptt/stop";
}
function iAmSpeaking() {
  return currentCall ? callSpeaker === me.userId : speaker === me.userId;
}
function setMySpeaker(on) {
  if (currentCall) { callSpeaker = on ? me.userId : null; syncLegacyPrivateAlias(); }
  else speaker = on ? me.userId : null;
}

async function startTalk(source = "toque") {
  if (!me || pttOn) return;
  if (iAmSpeaking()) {
    pttOn = true;
    updatePttUi(true);
    return;
  }
  pttOn = true;
  const seq = ++pttSeq;
  updatePttUi(false, true);
  // Microfone real só é capturado DEPOIS do floor concedido: floor
  // negado não captura nada e não monopoliza o dispositivo.
  const scopeLabel = currentCall ? currentCall.type : "geral";
  logInfo(`PTT: toque para falar (${source}); pedindo floor (${scopeLabel})…`);
  let r;
  try {
    r = await post(floorStartPath());
  } catch (err) {
    if (seq === pttSeq) {
      pttOn = false;
      updatePttUi(false);
      $("status").textContent = "⚠️ Não consegui pedir o canal. Verifique a conexão e toque de novo.";
    }
    logWarn(`PTT: pedido de floor falhou (${err.message}); microfone não capturado.`);
    return;
  }
  // Toque seguinte enquanto o servidor respondia: cancela tudo e
  // devolve o floor se ele chegou a ser concedido.
  if (!pttOn || seq !== pttSeq) {
    if (r.granted) await post(floorStopPath()).catch(() => {});
    return;
  }
  if (!r.granted) {
    pttOn = false;
    updatePttUi(false);
    logWarn("PTT: floor negado (canal ocupado); microfone não capturado.");
    $("status").textContent = currentCall
      ? "Alguém está falando na chamada — aguarde sua vez."
      : "Canal ocupado — aguarde sua vez.";
    return;
  }
  logInfo(`PTT: floor concedido (${r.scope || scopeLabel}).`);
  if (!audioReady) {
    logWarn("PTT: canal de áudio ainda não pronto; abrindo/reconectando…");
    connectAudio(true);
  }
  setMySpeaker(true);
  renderUsers();
  const micOk = await setMic(true); // captura o mic e envia PCM pelo WebSocket
  if (!pttOn || seq !== pttSeq) {
    // Desligou durante a captura: setMic já liberou; devolve o floor.
    await post(floorStopPath()).catch(() => {});
    setMySpeaker(false);
    renderUsers();
    return;
  }
  if (!micOk) {
    // Sem microfone não há transmissão: devolve o floor na hora.
    pttOn = false;
    clearPttMaxTimer();
    setMySpeaker(false);
    await post(floorStopPath()).catch(() => {});
    updatePttUi(false);
    renderUsers();
    return;
  }
  armPttMaxTimer(seq);
  logInfo("PTT: transmissão ligada por toque; toque novamente para parar.");
}

async function stopTalk(reason = "toque seguinte") {
  if (!me) { resetPttToggle(reason); return; }
  const wasOn = pttOn || transmitting;
  const talking = iAmSpeaking();
  const stopPath = floorStopPath();
  pttOn = false;
  pttSeq++;
  clearPttMaxTimer();
  await setMic(false); // para a captura e libera o microfone
  if (talking) setMySpeaker(false);
  updatePttUi(false);
  renderUsers();
  if (!wasOn && !talking) return;
  logInfo(`PTT: transmissão desligada (${reason}); liberando o floor.`);
  await post(stopPath).catch((err) =>
    logWarn(`PTT: liberar floor falhou (${err.message}); microfone já liberado.`));
  renderUsers();
}

function toggleTalk(source = "toque") {
  if (!me || $("pttBtn").disabled) return;
  // Em chamada, o botão principal é Falar/Parar (mesmo no modo
  // mensagem); fora dela, modo mensagem grava e live transmite.
  if (!currentCall && messageMode()) {
    logInfo(`Mensagem: toque para ${messageRecording ? "parar e enviar" : "gravar"} (${source}).`);
    toggleRecording();
    return;
  }
  if (pttOn || transmitting || iAmSpeaking()) {
    logInfo(`PTT: toque para parar (${source}).`);
    stopTalk(source === "espaço" ? "tecla espaço" : "toque seguinte");
  } else {
    startTalk(source);
  }
}

const btn = $("pttBtn");
btn.addEventListener("click", () => toggleTalk("toque"));
btn.addEventListener("contextmenu", (e) => e.preventDefault());
addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || !me) return;
  if (!$("logsOverlay").hidden || !$("auditOverlay").hidden) return;
  const t = e.target;
  if (t?.closest?.("input, textarea, select, [contenteditable='true']")) return;
  e.preventDefault();
  toggleTalk("espaço");
});

// Página oculta ou fechando: libera o microfone imediatamente (e
// devolve o floor), para nunca prender o dispositivo em segundo
// plano. Vale para transmissão e para gravação de mensagem.
addEventListener("pagehide", () => {
  resetPttToggle("página fechando");
  if (recorder?.state === "recording") { recordCancelled = true; recorder.stop(); }
  stopMicStream(recordStream, "página fechando");
  recordStream = null;
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "hidden") return;
  if (pttOn || transmitting || micStream) {
    logInfo("Página oculta: desligando transmissão, liberando microfone e floor.");
    stopTalk("página oculta");
  }
  if (recorder?.state === "recording") {
    logInfo("Página oculta: cancelando gravação e liberando microfone.");
    recordCancelled = true;
    recorder.stop();
  }
});
