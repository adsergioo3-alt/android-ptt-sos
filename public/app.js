// Cliente web Sentinela XP v1.12.0: sala simples e tela exclusiva de Chamadas;
// única simples p/ painel estreito — estado em palavra simples
// (Livre/Gravando/Chamando/Ocupado), FALAR retangular no topo, no
// máximo 3 ações secundárias (Chamar grupo, Participantes e, p/ a
// central, Recado); ligar/mensagem/recado/mãos livres/histórico
// moram dentro de Participantes ou no fluxo do momento. Chamada
// privada toca como telefonema: quem chama vê "Chamando… aguardando
// aceitar" com Cancelar; quem recebe ouve alerta e escolhe
// Aceitar/Recusar (áudio só depois de aceitar). Declara
// capabilities.privateCallRing no join e no auth do WS.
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
// Quase ao vivo (v1.5.0, preparado localmente): no modo message,
// sem recado e com features.nearLive ligado no /config, o botão
// falar captura PCM (mesmo worklet), envia pedaços numerados pelo
// WS enquanto fala, mantém cópia p/ reenviar faltantes e encerra;
// quem ouve toca com bufferMs de atraso, pede faltantes, confirma
// played ao terminar e não toca a mensagem final de novo no
// autoplay (supressão pelo messageId/nearLiveTxId). Recado e
// fallback (quase ao vivo desligado/sem WS) continuam pelo
// MediaRecorder de sempre. O canal de áudio abre no modo message
// p/ ouvir os pedaços. Layout igual: botão retangular no topo.
//
// Áudio perdido x recado (v1.8.0): mensagem normal que chegou com a
// pessoa offline/fora/ocupada NUNCA toca ao voltar, mesmo recente;
// fica na lista manual com resumo discreto de não ouvidas. Quem já
// estava online e livre ouve a nova na hora. Recado ao entrar (central)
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
  themeButton.textContent = dark ? "Tema claro" : "Tema escuro";
  themeButton.title = themeButton.textContent;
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
let knownContacts = []; // conhecidos (inclusive offline) p/ lista única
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
let outgoingRing = null;  // privada tocando p/ outra pessoa {callId,name}
let incomingRing = null;  // privada tocando p/ mim {callId,from,priority}
let callSpeaker = null;   // quem transmite na chamada (grupo)
let fullDuplexMicDesired = false; // individual de 2: mic aberto
let privateCall = null;   // alias legado: = currentCall quando individual legada
let privateSpeaker = null;
let config = {};
let speakGroups = []; // grupo(s) p/ onde o FALAR GERAL vai
function channelGroups() {
  return config.groups || config.channelGroups ||
    config.clientGuidance?.groups?.list || [
      { id: "portaria", label: "Portaria", beep: { hz: 880, repeats: 1 } },
      { id: "tecnica", label: "Técnica", beep: { hz: 1320, repeats: 2 } },
    ];
}
function groupLabel(id) {
  return channelGroups().find((g) => g.id === id)?.label || id;
}
function groupLabels(ids) { return (ids || []).map(groupLabel); }
function myGroups() {
  if (me?.role === "operator") return channelGroups().map((g) => g.id);
  return me?.groups?.length ? me.groups : channelGroups().map((g) => g.id);
}
function beepGroup(spec) {
  const hz = spec?.hz || 880;
  const repeats = Math.max(1, spec?.repeat || spec?.repeats || 1);
  beep(Array.from({ length: repeats }, () => hz));
}
function renderJoinGroups() {
  const box = $("joinGroupOptions");
  if (!box) return;
  let saved = [];
  try { saved = JSON.parse(localStorage.getItem("sentinela-groups") || "[]"); }
  catch { saved = []; }
  const checked = new Set([...box.querySelectorAll("input:checked")]
    .map((i) => i.value).concat(saved));
  box.innerHTML = "";
  for (const g of channelGroups()) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox"; input.name = "joinGroup"; input.value = g.id;
    input.checked = !checked.size || checked.has(g.id);
    input.onchange = () => {
      try {
        localStorage.setItem("sentinela-groups",
          JSON.stringify(selectedJoinGroups()));
      } catch {}
    };
    label.append(input, document.createTextNode(" " + g.label));
    box.appendChild(label);
  }
  $("joinGroups").hidden = selectedRole() === "operator";
}
function selectedJoinGroups() {
  return [...document.querySelectorAll('input[name="joinGroup"]:checked')]
    .map((i) => i.value);
}
function renderSpeakGroupSelector() {
  const box = $("speakGroupSelector");
  if (!box) return;
  box.innerHTML = "";
  if (!me) { box.hidden = true; return; }
  const mine = myGroups();
  if (!speakGroups.length || speakGroups.some((g) => !mine.includes(g)))
    speakGroups = me.role === "operator" ? [...mine] : [mine[0]];
  const options = mine.map((id) => ({ id, label: groupLabel(id),
    groups: [id] }));
  if (me.role === "operator" && mine.length > 1)
    options.push({ id: "ambos", label: "Ambos", groups: [...mine] });
  box.hidden = options.length < 2;
  for (const opt of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = opt.label;
    const active = JSON.stringify(speakGroups) === JSON.stringify(opt.groups);
    btn.className = active ? "groupSel active" : "groupSel";
    btn.setAttribute("aria-pressed", String(active));
    btn.onclick = () => {
      speakGroups = [...opt.groups];
      renderSpeakGroupSelector();
      renderIndividualMessageSelect();
      updateDestinationUi();
      logInfo(`Falar para: ${groupLabels(speakGroups).join(" + ")}.`);
    };
    box.appendChild(btn);
  }
  renderChannelCallButtons();
}
function renderChannelCallButtons() {
  const box = $("channelCallBtns");
  if (!box) return;
  box.innerHTML = "";
  if (!me) return;
  for (const id of myGroups()) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "channelCallBtn";
    btn.textContent = "Chamar " + groupLabel(id);
    btn.disabled = !!currentCall || !!outgoingRing || !!incomingRing;
    btn.onclick = () => startChannelGroupCall(id);
    box.appendChild(btn);
  }
}
async function startChannelGroupCall(groupId) {
  if (!me || currentCall) return;
  connectAudioSoon();
  const r = await post("/api/v1/calls/group", { groups: [groupId] });
  if (r.error) return alert(r.error.message);
  setParticipantsOpen(false);
  if (!currentCall || currentCall.id !== r.call.id) showCall(r.call);
  else { currentCall = r.call; renderCallPanel(); renderUsers(); }
}
async function cycleMembership(u) {
  const all = channelGroups().map((g) => g.id);
  const current = (u.groups || []).join(",");
  const options = all.map((id) => [id]);
  if (all.length > 1) options.push(all);
  const idx = options.findIndex((o) => o.join(",") === current);
  const next = options[(idx + 1) % options.length];
  const r = await post("/api/v1/groups/membership",
    { name: u.name, groups: next });
  if (r.error) return alert(r.error.message);
  setStatus(`${u.name} agora é: ${groupLabels(next).join(" + ")}.`);
  refreshKnownNames();
  renderUsers();
}
let messageRecording = false; // gravando mensagem (botão principal no modo message)
let recadoTarget = null;      // { name } — próximo envio da central é recado ao entrar
let roomEnteredAt = 0; // defesa: normal anterior à entrada é perdida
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
    $("logsCopyBtn").textContent = "Copiado";
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand("copy"); $("logsCopyBtn").textContent = "Copiado"; }
    catch { $("logsCopyBtn").textContent = "Não copiou"; }
    ta.remove();
  }
  setTimeout(() => { $("logsCopyBtn").textContent = "Copiar"; }, 2000);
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

// Linha curta de orientação: só aparece quando há algo a dizer.
// O estado principal é a faixa (Livre/Gravando/Chamando/Ocupado).
function setStatus(text) {
  const el = $("status");
  if (!el) return;
  el.textContent = text || "";
  el.hidden = !text;
}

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
// Quase ao vivo: o servidor manda enabled/chunkMs/bufferMs no
// /config (capabilities/clientGuidance/audio) e o cliente obedece.
function isFullDuplexCall(call = currentCall) {
  return !!call && call.type === "individual" &&
    call.state !== "ringing" && call.participants?.length === 2 &&
    (call.fullDuplex === true || call.audioMode === "full-duplex" ||
      config.features?.privateCallFullDuplex === true);
}
function nearLiveServerConfig() {
  return config.capabilities?.nearLive || config.audio?.nearLive ||
    config.clientGuidance?.nearLive || config.nearLive || {};
}
function nearLiveEnabled() {
  if (config.features && "nearLive" in config.features)
    return !!config.features.nearLive;
  return nearLiveServerConfig().enabled === true;
}
function nearLiveChunkMs() {
  const n = Number(nearLiveServerConfig().chunkMs);
  return Number.isInteger(n) && n >= 100 && n <= 1000 ? n : 500;
}
function nearLiveBufferMs() {
  const n = Number(nearLiveServerConfig().bufferMs);
  return Number.isInteger(n) && n >= 0 && n <= 10000 ? n : 1500;
}
// Canal de áudio disponível: geral ao vivo, chamadas OU quase ao
// vivo (ouvir os pedaços no modo message).
function audioChannelEnabled() {
  return config.features
    ? !!(config.features.liveAudio || config.features.nearLive)
    : liveEnabled() || callsEnabled() || nearLiveEnabled();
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
  // Tocando (saindo ou chegando) manda no estado.
  if (outgoingRing || incomingRing) {
    banner.classList.add("active");
    banner.classList.remove("mine");
    banner.textContent = "📞 Chamando";
    return;
  }
  if (currentCall && isFullDuplexCall()) {
    const other = currentCall.participants.find((u) => u.id !== me.userId);
    banner.classList.add("active");
    banner.classList.remove("mine");
    banner.textContent = `📞 Em ligação com ${other?.name || "…"}`;
    return;
  }
  if (currentCall) {
    banner.classList.toggle("active", Boolean(callSpeaker) && callSpeaker !== me.userId);
    banner.classList.toggle("mine", callSpeaker === me.userId);
    if (!callSpeaker) banner.textContent = "🟢 Livre";
    else if (callSpeaker === me.userId) banner.textContent = "🎙️ Falando";
    else {
      const name = currentCall.participants.find((u) => u.id === callSpeaker)?.name ||
        users.get(callSpeaker)?.name || "Alguém";
      banner.textContent = `🔴 Ocupado — ${name} falando`;
    }
    return;
  }
  if (messageRecording) {
    banner.classList.add("active", "mine");
    banner.textContent = nearLiveTx ? "🎙️ Falando" : "🔴 Gravando";
    return;
  }
  banner.classList.toggle("active", Boolean(speaker) && speaker !== me.userId);
  banner.classList.toggle("mine", speaker === me.userId);
  if (!speaker) banner.textContent = "🟢 Livre";
  else if (speaker === me.userId) banner.textContent = "🎙️ Falando";
  else banner.textContent = `🔴 Ocupado — ${users.get(speaker)?.name || "Alguém"} falando`;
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

function canIndividualMessage(u) {
  return !!me && u.id !== me.userId &&
    ((me.role === "operator" && u.role === "collaborator") ||
     (me.role === "collaborator" && u.role === "operator"));
}
function armIndividualMessage(u) {
  if (!canIndividualMessage(u)) return;
  // Pessoa fora do grupo ativo: o grupo ativo passa a ser o dela,
  // p/ o seletor (filtrado por grupo) mostrar a seleção.
  if (!inSelectedGroup(u) && u.groups?.length) {
    speakGroups = [u.groups[0]];
    renderSpeakGroupSelector();
  }
  clearRecadoMode();
  setIndividualMessageSelectValue(u);
  selectMessageDestination("private");
  setParticipantsOpen(false);
  setRecordStatus("");
  setStatus(`Mensagem individual para ${u.name}: toque em FALAR e grave.`);
  logInfo(`Mensagem individual armada para ${u.name}.`);
  updateMessageButton();
}
function armRecadoFromCalls(u) {
  if (me?.role !== "operator" || u.role !== "collaborator") return;
  armRecado(u.name);
}
function contactList() {
  // Lista ÚNICA de contatos: online + conhecidos offline, cada
  // pessoa uma vez só (identidade papel+nome normalizado).
  const onlineKeys = new Set([...users.values()].map(identityKeyOf));
  const offlineContacts = (me?.role === "operator" ? knownContacts : [])
    .filter((n) => n?.name && !onlineKeys.has(identityKeyOf({ name: n.name, role: "collaborator" })))
    .map((n) => ({ id: "offline:" + n.name, name: n.name,
      role: "collaborator", offline: true, groups: n.groups,
      groupLabels: n.groupLabels }));
  const seen = new Set();
  return [...users.values(), ...offlineContacts].filter((u) => {
    const key = identityKeyOf(u);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function individualSelectValue(u) {
  return u ? `${u.role}:${u.name}` : "";
}
function setIndividualMessageSelectValue(u) {
  const select = $("messageToSelect");
  if (select) select.value = individualSelectValue(u);
}
// Seletor individual filtrado pelo grupo selecionado (v1.12.0):
// Portaria só mostra quem é da Portaria, Técnica idem; central em
// Ambos (speakGroups com todos) mostra todos, sem duplicar quem
// está nos dois. Central pertence a todos os grupos.
function inSelectedGroup(u) {
  if (u.role === "operator") return true;
  const groups = u.groups?.length ? u.groups : myGroups();
  const selected = speakGroups.length ? speakGroups : myGroups();
  return groups.some((g) => selected.includes(g));
}
function renderIndividualMessageSelect(contacts = contactList()) {
  const select = $("messageToSelect");
  if (!select || !me) return;
  const previous = select.value;
  const people = contacts.filter((u) =>
    canIndividualMessage(u) && inSelectedGroup(u));
  select.innerHTML = "";
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = people.length
    ? "Escolher pessoa…" : "Ninguém disponível na sala";
  select.appendChild(placeholder);
  for (const u of people) {
    const option = document.createElement("option");
    option.value = individualSelectValue(u);
    const state = u.offline ? "Fora" : isBusyUser(u) ? "Ocupado" : "Livre";
    option.textContent = `${u.name}${u.role === "operator" ? " · Central" : ""} — ${state}`;
    select.appendChild(option);
  }
  if ([...select.options].some((o) => o.value === previous))
    select.value = previous;
  else if (previous) {
    // Trocar de grupo limpou a pessoa escolhida: volta ao geral
    // com aviso discreto, nunca envia p/ fora do grupo.
    select.value = "";
    const dest = document.querySelector(
      'input[name="messageDest"]:checked')?.value;
    if (dest === "private" && !recadoTarget) {
      selectMessageDestination("general");
      setStatus("Pessoa fora do grupo selecionado: " +
        "escolha outra pessoa ou volte ao grupo dela.");
      logInfo("Seleção individual limpa: pessoa fora do grupo " +
        groupLabels(speakGroups).join(" + ") + ".");
    }
  }
}
function renderUsers() {
  updateSpeakerBanner();
  if (me) renderCallPanel();
  const ul = $("users");
  ul.innerHTML = "";
  const contacts = contactList();
  renderIndividualMessageSelect(contacts);
  for (const id of [...groupChecked])
    if (!users.has(id) || id === me.userId || currentCall) groupChecked.delete(id);
  for (const u of contacts) {
    const li = document.createElement("li");
    const inMyCall = currentCall?.participants.some((x) => x.id === u.id);
    const busy = isBusyUser(u);
    const speaking = (currentCall && inMyCall && u.id === callSpeaker) ||
      (u.id === speaker && !busy);
    if (speaking) li.className = "speaking";
    else if (busy && !inMyCall) li.className = "busy";
    // Seleção discreta p/ grupo: caixinha pequena no card.
    if (!u.offline && u.id !== me.userId && !currentCall &&
        !outgoingRing && !incomingRing) {
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "groupCheck";
      check.checked = groupChecked.has(u.id);
      check.title = "Selecionar " + u.name + " para grupo";
      check.setAttribute("aria-label", check.title);
      check.onchange = () => {
        if (check.checked) groupChecked.add(u.id);
        else groupChecked.delete(u.id);
        updateGroupCallBar();
      };
      li.appendChild(check);
    }
    li.appendChild(avatarEl(u));
    const main = document.createElement("span");
    main.className = "userMain";
    const nameRow = document.createElement("span");
    nameRow.className = "userName";
    nameRow.textContent = (u.id === me.userId ? u.name + " (você)" : u.name) +
      (u.role === "operator" ? " · Central" : "");
    const statusEl = document.createElement("span");
    statusEl.className = "userStatus";
    const groupText = u.role === "collaborator" &&
        (u.groupLabels?.length || u.groups?.length)
      ? " · " + (u.groupLabels || groupLabels(u.groups)).join(" + ") : "";
    statusEl.textContent = (u.offline ? "Fora da sala"
      : speaking ? "Falando"
      : inMyCall ? "Na chamada"
      : busy ? "Ocupado"
      : "Livre") + groupText;
    main.append(nameRow, document.createElement("br"), statusEl);
    li.appendChild(main);
    const actions = document.createElement("span");
    actions.className = "userActions";
    // Card pequeno: Ligar + Mensagem discreta (central<->colaborador)
    // e Recado discreto só p/ a central. Sem lista duplicada.
    if (canIndividualMessage(u) && !inMyCall) {
      const msgBtn = document.createElement("button");
      msgBtn.className = "messageBtn";
      msgBtn.textContent = "Mensagem";
      msgBtn.disabled = !!currentCall || !!outgoingRing || !!incomingRing;
      msgBtn.title = "Mensagem individual para " + u.name;
      msgBtn.onclick = () => armIndividualMessage(u);
      actions.appendChild(msgBtn);
      if (me.role === "operator") {
        const recadoBtn = document.createElement("button");
        recadoBtn.className = "recadoBtn";
        recadoBtn.textContent = "Recado";
        recadoBtn.disabled = !!currentCall || !!outgoingRing || !!incomingRing;
        recadoBtn.title = "Recado para quando " + u.name + " entrar";
        recadoBtn.onclick = () => armRecadoFromCalls(u);
        actions.appendChild(recadoBtn);
      }
    }
    if (me.role === "operator" && u.role === "collaborator") {
      const gBtn = document.createElement("button");
      gBtn.className = "groupsBtn";
      gBtn.textContent = "Grupos";
      gBtn.title = "Ajustar grupo de " + u.name +
        " (toque para alternar Portaria/Técnica/Ambos)";
      gBtn.onclick = () => cycleMembership(u);
      actions.appendChild(gBtn);
    }
    if (u.id !== me.userId && !inMyCall) {
      const btn = document.createElement("button");
      btn.className = "callBtn" + (busy ? " busyCall" : "");
      btn.textContent = "Ligar";
      btn.disabled = !!u.offline || !callsEnabled() ||
        !!outgoingRing || !!incomingRing ||
        (!!currentCall && !(me.role === "operator" && busy));
      btn.title = u.offline
        ? u.name + " está fora da sala"
        : busy
          ? u.name + " está ocupado(a)"
          : "Chamada individual com " + u.name;
      btn.onclick = () => startIndividualCall(u.id);
      actions.appendChild(btn);
    }
    if (actions.children.length) li.appendChild(actions);
    ul.appendChild(li);
  }
  if (!ul.children.length)
    ul.innerHTML = "<li>Ninguém na sala ainda.</li>";
  updateGroupCallBar();
}
function updateGroupCallBar() {
  const btn = $("groupCallBtn");
  const hint = $("groupSelectHint");
  if (!btn || !hint) return;
  const count = groupChecked.size;
  btn.disabled = !me || !callsEnabled() || !!currentCall ||
    !!outgoingRing || !!incomingRing || count === 0;
  btn.textContent = count ? `Chamar grupo (${count})` : "Chamar grupo";
  hint.textContent = currentCall
    ? "Você já está numa chamada."
    : count
      ? groupSelectHintText(groupChecked)
      : "Marque para chamar em grupo.";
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
  // No modo message o canal abre para chamada e p/ ouvir o quase
  // ao vivo (frame binário fora de chamada continua rejeitado no
  // servidor); no live/hybrid fica aberto p/ o geral.
  if (!liveEnabled() && !currentCall && !nearLiveEnabled() && !force) {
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
    // Declara a capacidade do quase ao vivo: só quem declara
    // recebe os pedaços (servidor antigo ignora o campo).
    ws.send(JSON.stringify({ type: "auth", token: me.token,
      capabilities: { nearLive: true, privateCallRing: true } }));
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
      if (isFullDuplexCall()) syncFullDuplexMic();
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
    } else if (msg.type.startsWith("near-live-")) {
      handleNearLiveMessage(msg);
    }
  };
  ws.onerror = () => logWarn("Áudio WS: erro de conexão.");
  ws.onclose = (e) => {
    if (audioWs === ws) audioWs = null;
    const wasReady = audioReady;
    audioReady = false;
    // Quase ao vivo não sobrevive à queda do canal: o servidor
    // cancela a sessão do remetente; quem ouvia recebe a mensagem
    // final pelo caminho normal (sem supressão de autoplay).
    if (nearLiveTx) failNearLiveTx("conexão de áudio caiu");
    abandonNearLiveRx("conexão de áudio caiu");
    if (!me) return;
    if ((pttOn || transmitting) && !isFullDuplexCall()) {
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
    if (!liveEnabled() && !currentCall && !nearLiveEnabled())
      return; // chamada acabou e sem quase ao vivo: volta à mensagem
    logWarn(`Áudio WS caiu (código ${e.code}${wasReady ? "" : ", antes de autenticar"}); ` +
      `reconectando em ${Math.round(wsBackoffMs / 1000)}s…`);
    wsReconnectTimer = setTimeout(connectAudio, wsBackoffMs);
    wsBackoffMs = Math.min(wsBackoffMs * 2, 15000);
  };
}

// Fecha o canal de propósito (fim da chamada no modo mensagem:
// volta ao modo mensagem, sem reconectar sozinho). Com o quase ao
// vivo ligado ele fica aberto p/ ouvir os pedaços — só fecha com
// force=true (sair da sala).
function disconnectAudio(force = false) {
  if (!force && me && messageMode() && nearLiveEnabled()) {
    logInfo("Áudio WS mantido aberto p/ ouvir o quase ao vivo.");
    return;
  }
  audioWanted = false;
  clearTimeout(wsReconnectTimer);
  if (audioWs) {
    const ws = audioWs;
    audioWs = null;
    audioReady = false;
    try { ws.close(); } catch {}
    logInfo("Áudio WS fechado.");
  }
}

function scheduleRejoin() {
  if (!joinParams || rejoinAttempts >= 10) {
    setStatus("⚠️ Sessão caiu. Recarregue a página e entre de novo.");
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
  // Quase ao vivo: os frames de 20 ms do worklet viram pedaços
  // numerados de chunkMs (ver seção do quase ao vivo abaixo).
  if (nearLiveTx?.state === "capturing") {
    appendNearLivePcm(buffer);
    return;
  }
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
  if (dest.recado) return `recado para ${dest.label}`;
  return dest.scope === "general"
    ? groupLabels(dest.groups || speakGroups).join(" + ") : dest.label;
}
// Botão principal no modo message: gravar por toque alternado.
function updateMessageButton() {
  if (outgoingRing || incomingRing) { updateRingUi(); return; }
  const btn = $("pttBtn");
  btn.classList.toggle("recording", messageRecording);
  btn.classList.remove("transmitting", "pending");
  btn.setAttribute("aria-pressed", messageRecording ? "true" : "false");
  btn.setAttribute("aria-label", messageRecording
    ? "Gravando mensagem. Toque para parar e enviar"
    : "Toque para gravar mensagem de voz");
  const sec = messageRecording
    ? Math.floor((Date.now() - recordStartedAt) / 1000) : 0;
  const dest = selectedMessageDestination();
  $("pttLabel").textContent = messageRecording
    ? `GRAVANDO ${sec}s`
    : dest.scope === "private" ? "FALAR" : "FALAR GERAL";
  $("pttSub").textContent = messageRecording
    ? "toque para enviar"
    : dest.recado
      ? `recado para ${dest.label} · toque para gravar`
      : dest.scope === "private"
        ? `mensagem individual para ${dest.label} · toque para gravar`
        : `para ${destinationLabel()} · toque para gravar`;
  $("cancelMessageBtn").hidden = !messageRecording;
  updateSpeakerBanner();
}

function updatePttUi(on, pending = false) {
  if (outgoingRing || incomingRing) { updateRingUi(); return; }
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
    ? "AGUARDE…"
    : on ? "FALANDO" : "FALAR GERAL";
  $("pttSub").textContent = pending
    ? "abrindo o canal"
    : on ? "toque para parar" : "para todos · toque para falar";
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
      setStatus("⚠️ Microfone indisponível para falar — você continua ouvindo. Veja o aviso acima.");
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

// Individual de 2 pessoas = telefonema: microfone abre sozinho
// (echoCancellation/noiseSuppression/autoGainControl no
// requestMicStream) e fecha ao encerrar. Grupo continua PTT.
async function syncFullDuplexMic() {
  if (me && isFullDuplexCall()) {
    fullDuplexMicDesired = true;
    if (handsFreeOn) stopHandsFree("ligação individual");
    connectAudio(true);
    pttOn = true;
    clearPttMaxTimer();
    updateCallTalkUi(true);
    const ok = await setMic(true);
    if (!ok && fullDuplexMicDesired && isFullDuplexCall()) {
      pttOn = false;
      setStatus("Microfone indisponível — você continua ouvindo a ligação.");
      updateCallTalkUi(false);
    }
    return;
  }
  if (fullDuplexMicDesired) {
    fullDuplexMicDesired = false;
    pttOn = false;
    clearPttMaxTimer();
    await setMic(false);
  }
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


// ----- chamada privada tocando (telefonema, v1.6.0) -----
// Quem chama vê "Chamando… aguardando aceitar" e pode cancelar.
// Quem recebe ouve o alerta (WebAudio; se o navegador bloquear o
// som sem toque prévio, a tela de Aceitar/Recusar continua lá) e
// só entra na chamada ao aceitar — antes disso, nada de áudio.
let ringToneTimer = null;
let ringToneNodes = [];
function stopRingTone() {
  clearInterval(ringToneTimer);
  ringToneTimer = null;
  for (const n of ringToneNodes) { try { n.stop(); } catch {} }
  ringToneNodes = [];
}
function playRingPattern(incoming) {
  try {
    const ctx = ensureAudioCtx();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const notes = incoming ? [880, 880, 1174] : [440, 440];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      const at = ctx.currentTime + i * 0.22;
      g.gain.setValueAtTime(incoming ? 0.16 : 0.05, at);
      g.gain.exponentialRampToValueAtTime(0.001, at + 0.2);
      o.connect(g).connect(ctx.destination);
      o.start(at); o.stop(at + 0.21);
      ringToneNodes.push(o);
    });
  } catch (err) { logWarn(`Alerta sonoro indisponível: ${err.message}`); }
  if (incoming && navigator.vibrate) navigator.vibrate([250, 120, 250]);
}
function startRingTone(incoming) {
  stopRingTone();
  playRingPattern(incoming);
  ringToneTimer = setInterval(() => playRingPattern(incoming), 3000);
}
function updateRingUi() {
  $("ringingBox").hidden = !outgoingRing;
  if (outgoingRing)
    $("ringingText").textContent =
      `Chamando ${outgoingRing.name}… aguardando aceitar`;
  $("ringOverlay").hidden = !incomingRing;
  if (incomingRing) {
    $("ringTitle").textContent = incomingRing.priority
      ? "Chamada da central" : "Chamada";
    $("ringText").textContent =
      `${incomingRing.from.name} está chamando você.`;
  }
  const btn = $("pttBtn");
  if (outgoingRing || incomingRing) {
    btn.disabled = true;
    btn.classList.add("pending");
    $("pttLabel").textContent = "CHAMANDO";
    $("pttSub").textContent = outgoingRing
      ? "aguardando aceitar" : "aceite ou recuse a chamada";
  } else if (me) {
    btn.disabled = false;
    btn.classList.remove("pending");
  }
  updateSpeakerBanner();
  renderCallPanel();
}
function clearRingState() {
  outgoingRing = null;
  incomingRing = null;
  stopRingTone();
  updateRingUi();
}
function showOutgoingRing(payload) {
  setParticipantsOpen(false);
  const name = payload.recipient?.name || payload.to?.name ||
    payload.call?.recipient?.name || "…";
  outgoingRing = { callId: payload.sessionId || payload.call?.id, name };
  hideCallNotice();
  setStatus("");
  logInfo(`Chamada privada tocando para ${name}; aguardando aceitar.`);
  connectAudio(true); // canal pronto p/ quando aceitar
  startRingTone(false);
  updateRingUi();
}
function showIncomingRing(ev) {
  if (currentCall) return; // já em chamada: servidor não toca p/ ocupado
  const from = ev.from || ev.caller || ev.call?.caller || { name: "Alguém" };
  incomingRing = { callId: ev.sessionId || ev.call?.id, from,
    priority: !!ev.priority };
  if (nearLiveTx) cancelNearLiveRecording("chamada recebida");
  if (recorder?.state === "recording") cancelRecording();
  logInfo(`Chamada privada de ${from.name} tocando` +
    (ev.priority ? " (prioridade da central)" : "") + ".");
  connectAudio(true);
  startRingTone(true);
  updateRingUi();
  $("ringAcceptBtn").focus();
  // Confirma que o toque chegou (não é aceite).
  post(`/api/v1/calls/${incomingRing.callId}/delivered`).catch(() => {});
}
function handleRingTerminal(ev) {
  const wasOutgoing = outgoingRing?.callId === (ev.sessionId || ev.call?.id);
  const wasIncoming = incomingRing?.callId === (ev.sessionId || ev.call?.id);
  if (!wasOutgoing && !wasIncoming) return;
  const name = ev.recipient?.name || ev.to?.name || outgoingRing?.name || "";
  const fromName = ev.from?.name || incomingRing?.from?.name || "";
  clearRingState();
  if (messageMode() && !currentCall) disconnectAudio();
  if (ev.type === "call-rejected" && wasOutgoing) {
    logInfo(`${name} recusou a chamada.`);
    showCallNotice(`${name} recusou a chamada. Aviso registrado nas mensagens.`, [
      { label: "Deixar recado", fn: () => armRecado(name) },
      { label: "Fechar", secondary: true, fn: () => {} },
    ]);
  } else if (ev.type === "call-timeout" && wasOutgoing) {
    logInfo(`${name} não atendeu a chamada.`);
    showCallNotice(`${name} não atendeu. Aviso registrado nas mensagens.`, [
      { label: "Deixar recado", fn: () => armRecado(name) },
      { label: "Fechar", secondary: true, fn: () => {} },
    ]);
  } else if (wasIncoming) {
    setStatus(ev.type === "call-cancelled"
      ? `${fromName} cancelou a chamada.` : "Chamada encerrada.");
  } else {
    setStatus("Chamada cancelada.");
  }
  updatePttUi(false);
  renderUsers();
  playVoiceQueue();
}
$("ringAcceptBtn").onclick = async () => {
  if (!incomingRing) return;
  const callId = incomingRing.callId;
  stopRingTone();
  const r = await post(`/api/v1/calls/${callId}/accept`);
  if (r.error) {
    clearRingState();
    setStatus("A chamada já foi encerrada.");
    updatePttUi(false);
    return;
  }
  clearRingState();
  showCall(r.call, { incoming: true });
};
$("ringRejectBtn").onclick = async () => {
  if (!incomingRing) return;
  const callId = incomingRing.callId;
  stopRingTone();
  await post(`/api/v1/calls/${callId}/reject`).catch(() => {});
  clearRingState();
  setStatus("Chamada recusada.");
  updatePttUi(false);
  renderUsers();
  playVoiceQueue();
};
$("ringCancelBtn").onclick = async () => {
  if (!outgoingRing) return;
  const callId = outgoingRing.callId;
  stopRingTone();
  await post(`/api/v1/calls/${callId}/cancel`).catch(() => {});
  clearRingState();
  setStatus("Chamada cancelada.");
  updatePttUi(false);
  renderUsers();
  playVoiceQueue();
};

// ----- chamadas em grupo e individual -----
// Entrar ouvindo é automático: ao receber call-started (ou entrar na
// sala com grupo ativo), bipe + abre o WS de áudio e confirma
// prontidão; microfone mudo até tocar em Falar.
let announcedCallId = null; // bipe uma vez por chamada

function syncLegacyPrivateAlias() {
  privateCall = currentCall && currentCall.operator ? currentCall : null;
  privateSpeaker = privateCall ? callSpeaker : null;
}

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
    name.textContent = u.name + (u.role === "operator" ? " · Central" : "");
    label.append(checkbox, name);
    const state = document.createElement("span");
    state.className = "stateText";
    state.textContent = isBusyUser(u) ? "Ocupado" : "Livre";
    li.append(label, state);
    ul.appendChild(li);
  }
  if (!candidates.length)
    ul.innerHTML = "<li>Ninguém mais na sala.</li>";
}

function groupSelectHintText(checkedSet) {
  const busyChecked = [...users.values()]
    .filter((u) => checkedSet.has(u.id) && isBusyUser(u));
  if (!busyChecked.length)
    return "Só quem estiver marcado entra. Você entra sempre.";
  return me.role === "operator"
    ? `${busyChecked.map((u) => u.name).join(", ")} está ocupado e será ` +
      "trazido para o grupo."
    : `${busyChecked.map((u) => u.name).join(", ")} está ocupado e não entra agora.`;
}

function renderCallPanel() {
  const panel = $("callPanel");
  panel.hidden = !me || !callsEnabled() || !currentCall;
  $("callBox").hidden = !currentCall;
  updateGroupCallBar();
  if (!currentCall) return;
  const group = currentCall.type === "group";
  const others = currentCall.participants.filter((u) => u.id !== me.userId);
  $("callText").textContent = group
    ? `Chamada em grupo` +
      (currentCall.channelGroupLabels?.length
        ? ` (${currentCall.channelGroupLabels.join(" + ")})` : " (mista)") +
      ` · ${currentCall.participants.length} pessoas · toque em FALAR`
    : isFullDuplexCall()
      ? `Ligação com ${others[0]?.name || "…"} · microfone aberto`
      : `Chamada com ${others[0]?.name || "…"}`;
  // Mãos livres/VOX só faz sentido no grupo (um por vez).
  $("handsFreeBtn").hidden = !group;
  const canManage = canManageCurrentCall();
  const ul = $("callParticipants");
  ul.innerHTML = "";
  for (const u of currentCall.participants) {
    const li = document.createElement("li");
    if (u.id === callSpeaker) li.className = "speaking";
    li.appendChild(avatarEl(u));
    const left = document.createElement("span");
    left.textContent = u.id === me.userId ? u.name + " (você)" : u.name;
    const state = document.createElement("span");
    state.className = "stateText";
    state.textContent = isFullDuplexCall()
      ? (u.audioReady ? "Na ligação" : "Conectando…")
      : u.id === callSpeaker ? "Falando"
      : u.audioReady ? "Ouvindo" : "Conectando…";
    li.append(left, state);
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
      : "Todos já estão no grupo.";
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
  if (isFullDuplexCall()) {
    btn.disabled = false;
    btn.classList.add("transmitting");
    btn.classList.remove("recording", "pending");
    btn.setAttribute("aria-pressed", "true");
    btn.setAttribute("aria-label",
      "Em ligação. Microfone aberto, fale normalmente");
    $("pttLabel").textContent = "EM LIGAÇÃO";
    $("pttSub").textContent = "microfone aberto · fale normalmente";
    document.body.classList.add("transmitting");
    updateSpeakerBanner();
    return;
  }
  btn.classList.toggle("transmitting", on);
  btn.classList.remove("recording");
  btn.classList.toggle("pending", pending);
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on
    ? "Falando na chamada. Toque para parar" : "Toque para falar na chamada");
  $("pttLabel").textContent = pending ? "AGUARDE…" : on ? "FALANDO" : "FALAR GERAL";
  $("pttSub").textContent = pending ? "abrindo o canal"
    : on ? "toque para parar" : "na chamada · toque para falar";
  document.body.classList.toggle("transmitting", on);
  updateSpeakerBanner();
}

function showCall(call, { incoming = false } = {}) {
  if (call.state === "ringing") return; // tocando não é chamada ainda
  if (outgoingRing || incomingRing) clearRingState();
  const isNew = !currentCall || currentCall.id !== call.id;
  currentCall = call;
  callSpeaker = isFullDuplexCall() ? null : call.speaker || null;
  setParticipantsOpen(false);
  syncLegacyPrivateAlias();
  if (isNew) {
    dropQueuedNormalMessages("chamada iniciada");
    if (nearLiveTx) cancelNearLiveRecording("chamada iniciada");
    abandonNearLiveRx("chamada iniciada");
    if (recorder?.state === "recording") cancelRecording();
    if (!isFullDuplexCall()) resetPttToggle("chamada iniciada");
    const names = call.participants.map((u) => u.name).join(", ");
    logInfo(`Chamada ${call.type === "group" ? "em grupo" : "individual"} ` +
      `${incoming ? "recebida" : "iniciada"} por ${call.startedBy.name}; ` +
      `participantes: ${names}. Entrando ouvindo automaticamente.`);
    document.body.classList.add("in-private");
    setStatus(isFullDuplexCall()
      ? "Em ligação — microfone aberto, fale normalmente."
      : "Você está na chamada. Toque em FALAR para falar.");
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
  syncFullDuplexMic();
}

function hideCall(reason) {
  if (!currentCall) return;
  const interrupted = reason === "interrupted";
  logInfo(`Chamada encerrada (${reason || "normal"}). ` +
    (interrupted ? "Entrando em outra chamada (interrupção da central)."
      : messageMode() ? "Voltou ao modo mensagem." : "Voltou ao canal geral."));
  currentCall = null;
  callSpeaker = null;
  syncFullDuplexMic();
  announcedCallId = null;
  manageChecked.clear();
  syncLegacyPrivateAlias();
  resetPttToggle("chamada encerrada");
  document.body.classList.remove("in-private");
  setStatus(reason === "timeout"
    ? "Chamada encerrada por inatividade."
    : reason === "removed"
      ? "Você foi removido(a) da chamada em grupo."
      : interrupted
        ? "A central interrompeu esta chamada."
        : messageMode()
          ? "Chamada encerrada."
          : "Chamada encerrada.");
  if (messageMode() && !interrupted) disconnectAudio();
  updatePttUi(false);
  if (!interrupted) beep([660]);
  renderCallPanel();
  renderUsers();
  // Só recado represado toca ao sair. Normal que chegou durante a
  // chamada é perdida: resumo/lista manual, sem autoplay.
  if (!interrupted) { stopHandsFree("chamada encerrada"); playVoiceQueue(); }
}

// Grupo: seleção discreta nos cards da tela de Chamadas; o botão
// chama só os marcados (você entra sempre).
async function startGroupCall() {
  if (!me || currentCall || !groupChecked.size) return;
  const participantIds = [...groupChecked];
  logInfo(`Chamada em grupo: chamando ${participantIds.length} selecionado(s)…`);
  connectAudioSoon();
  const r = await post("/api/v1/calls/group", { participantIds });
  if (r.error) {
    logWarn(`Chamada em grupo recusada: ${r.error.code || r.error.message}`);
    if (messageMode() && !currentCall) disconnectAudio();
    return alert(r.error.message);
  }
  groupChecked.clear();
  setParticipantsOpen(false);
  if (!currentCall || currentCall.id !== r.call.id) showCall(r.call);
  else { currentCall = r.call; renderCallPanel(); renderUsers(); }
  if (r.busyParticipants?.length)
    showCallNotice(
      `Não entrou no grupo (ocupado): ` +
      `${r.busyParticipants.map((u) => u.name).join(", ")}.`);
  if (r.interruptedParticipants?.length)
    logInfo(`Central puxou ocupado(s) p/ o grupo: ` +
      r.interruptedParticipants.map((u) => u.name).join(", ") + ".");
}

async function startIndividualCall(toId, { urgent = false, choiceMade = false } = {}) {
  const target = users.get(toId);
  // Central chamando ocupado escolhe: entrar, puxar urgente ou recado.
  if (me.role === "operator" && target && isBusyUser(target) &&
      !choiceMade && !currentCall?.participants.some((u) => u.id === toId)) {
    showCallNotice(`${target.name} está ocupado em outra chamada. ` +
      "Você, como central, pode:", [
      { label: "Entrar na chamada",
        fn: () => startIndividualCall(toId, { choiceMade: true }) },
      { label: "Chamar urgente",
        fn: () => startIndividualCall(toId, { urgent: true, choiceMade: true }) },
      { label: "Deixar recado", secondary: true, fn: () => armRecado(target.name) },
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
      showCallNotice(`${name} está ocupado em outra chamada.`, [
        { label: "Deixar recado", fn: () => armRecado(name) },
        { label: "Fechar", secondary: true, fn: () => {} },
      ]);
      return;
    }
    return alert(r.error.message);
  }
  hideCallNotice();
  if (r.ringing || r.call.state === "ringing") {
    showOutgoingRing(r);
    renderUsers();
    return;
  }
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
    showCallNotice(`Não entrou (ocupado): ` +
      `${r.busyParticipants.map((u) => u.name).join(", ")}.`);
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
$("manageAddBtn").onclick = addSelectedParticipants;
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
  if (m.recado || m.kind === "recado") return "recado";
  if (m.scope === "general")
    return "para " + ((m.channelGroupLabels || []).join(" + ") || "todos");
  if (m.scope === "group") return "para o grupo";
  return m.recipientRole === "operator" ? "para a central" : "privada";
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
  setIndividualMessageSelectValue({ role: "collaborator", name });
  selectMessageDestination("private");
  setParticipantsOpen(false);
  updateRecadoUi();
  setRecordStatus("");
  setStatus(`Recado para ${name}: toque em FALAR e grave.`);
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
function missedMessageAutoplayEnabled() {
  return config?.features?.missedMessageAutoplay === true ||
    config?.clientGuidance?.messages?.missedMessageAutoplay === true ||
    config?.messageAutoplay?.missedMessageAutoplay === true;
}
// Resumo discreto de não ouvidas (recentes e antigas). Não tocam
// sozinhas; dá p/ ouvir manualmente na lista de recentes.
function showUnreadSummary(summary) {
  const el = $("expiredSummary");
  if (!summary || !summary.count) { el.hidden = true; return; }
  const senders = (summary.senders || [])
    .map((x) => x.count > 1 ? `${x.name} (${x.count})` : x.name).join(", ");
  el.textContent = `${summary.count} mensagem(ns) sem ouvir` +
    (senders ? ` (de ${senders})` : "") +
    ". Não tocam sozinhas; toque em Ouvir na lista, se quiser.";
  el.hidden = false;
}
// Compatibilidade: servidor antigo só manda expiredSummary.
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
  el.textContent = `${summary.count} mensagem(ns) antiga(s) sem ouvir` +
    (senders ? ` (de ${senders}${period})` : "") +
    ". Toque em Ouvir na lista, se quiser.";
  el.hidden = false;
}
function enqueueVoiceMessages(messages, { source = "pending" } = {}) {
  for (const m of messages || []) {
    if (m.kind === "missed-call" || m.system) continue; // aviso de texto
    if (voiceSeen.has(m.id)) continue;
    voiceSeen.add(m.id);
    // Já ouviu os pedaços do quase ao vivo: não toca a mensagem
    // final de novo no autoplay (supressão pelo messageId e pelo
    // nearLiveTxId, p/ cobrir a corrida SSE x WS).
    if (suppressedMessageIds.has(m.id) ||
        (m.nearLiveTxId && (heardNearLiveTxIds.has(m.nearLiveTxId) ||
          nearLiveRx.has(m.nearLiveTxId)))) {
      logInfo("Mensagem já ouvida quase ao vivo; autoplay duplicado suprimido.");
      continue;
    }
    // Defesa v1.8.0: recado intencional toca ao entrar/sair da
    // chamada. Normal perdida nunca toca ao voltar: só entra se foi
    // entrega ao vivo p/ quem já estava online e livre, dentro da
    // janela curta do servidor e criada depois da entrada na sala.
    const isRecado = m.recado || m.kind === "recado";
    if (!isRecado && !missedMessageAutoplayEnabled()) {
      const createdAt = Date.parse(m.createdAt || "");
      const autoplayUntil = Date.parse(m.autoplayUntil || "");
      const live = source === "live" &&
        (m.delivery === "live" || m.liveDelivery === true) &&
        m.autoplayEligible === true && !currentCall &&
        !outgoingRing && !incomingRing &&
        (!Number.isFinite(createdAt) || !roomEnteredAt ||
          createdAt >= roomEnteredAt - 5000) &&
        (!Number.isFinite(autoplayUntil) || Date.now() <= autoplayUntil);
      if (!live) {
        logInfo(`Mensagem ${messageScopeLabel(m)} de ${m.sender?.name || "?"} ` +
          "perdida/sem autoplay; não toca sozinha (ouça na lista).");
        continue;
      }
    } else if (m.autoplayEligible === false) {
      logInfo(`Mensagem ${messageScopeLabel(m)} de ${m.sender?.name || "?"} ` +
        "sem autoplay; não toca sozinha (ouça na lista).");
      continue;
    }
    voiceQueue.push(m);
    logInfo(`Mensagem de voz ${messageScopeLabel(m)} de ${m.sender?.name || "?"} na fila para ouvir.`);
  }
  if (voiceQueue.length) playVoiceQueue();
}

// Ao entrar em chamada, normal ainda na fila vira perdida e sai do
// autoplay (não toca ao sair). Recado fica represado p/ depois.
function dropQueuedNormalMessages(reason) {
  let dropped = 0;
  for (let i = voiceQueue.length - 1; i >= 0; i--) {
    const m = voiceQueue[i];
    if (!(m.recado || m.kind === "recado")) {
      voiceQueue.splice(i, 1);
      dropped++;
    }
  }
  if (dropped)
    logInfo(`${dropped} mensagem(ns) normal(is) fora do autoplay ` +
      `(${reason}); ouvir manualmente na lista.`);
}
async function playVoiceQueue() {
  // Quase ao vivo tocando tem prioridade; a fila espera ele acabar.
  if (voicePlaying || currentCall || outgoingRing || incomingRing ||
      nearLiveRxActive || !voiceQueue.length) return;
  voicePlaying = true;
  const message = voiceQueue[0];
  $("voiceBox").hidden = false;
  $("playVoiceBtn").hidden = true;
  $("voiceText").textContent = (message.recado || message.kind === "recado")
    ? `Recado de ${message.sender.name} — ouvindo…`
    : `Mensagem de ${message.sender.name}` +
      (message.channelGroupLabels?.length
        ? ` (${message.channelGroupLabels.join(" + ")})` : "") + " — ouvindo…";
  if (message.beep) beepGroup(message.beep); else beep();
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
    $("voiceText").textContent = "Mensagem ouvida.";
    setTimeout(() => { if (!voiceQueue.length) $("voiceBox").hidden = true; }, 4000);
  } catch (err) {
    voicePlaying = false;
    if (err?.name === "NotAllowedError") {
      logWarn("Mensagem de voz: autoplay bloqueado pelo navegador; aguardando toque.");
      // Autoplay bloqueado: um toque só e a fila toca inteira.
      $("voiceText").textContent =
        `${voiceQueue.length} mensagem(ns) esperando para ouvir.`;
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
  if (!me) return;
  const { messages, expiredSummary, unreadSummary } =
    await get("/api/v1/messages?limit=30");
  if (unreadSummary) showUnreadSummary(unreadSummary);
  else if (expiredSummary) showExpiredSummary(expiredSummary);
  const ul = $("messageList");
  ul.innerHTML = "";
  for (const m of messages || []) {
    const li = document.createElement("li");
    const isRecado = m.recado || m.kind === "recado";
    const isMissed = m.kind === "missed-call";
    const isExpired = m.myStatus === "expirada" || m.expiredForMe ||
      m.status === "expired";
    const isNew = m.direction === "received" && !m.playedByMe &&
      m.status !== "cancelled" && !isExpired;
    if (isExpired) li.classList.add("expired");
    if (isNew) li.classList.add("unplayed");
    const when = new Date(m.createdAt).toLocaleTimeString("pt-BR",
      { hour: "2-digit", minute: "2-digit" });
    const dest = m.scope === "general"
      ? "Para " + ((m.channelGroupLabels || []).join(" + ") || "todos")
      : m.scope === "group"
        ? `Para ${(m.recipients || []).map((r) => r.name).join(", ") || "o grupo"}`
      : m.recipientRole === "operator" ? "Para a central"
      : `Para ${m.recipient || "?"}`;
    const heard = (m.receipts || []).filter((r) => r.playedAt).map((r) => r.name);
    const status = isMissed ? "Não atendeu"
      : m.status === "cancelled" || m.myStatus === "cancelada"
      ? "Cancelada"
      : isNew ? "Nova"
      : heard.length ? `Ouvida por ${heard.join(", ")}`
      : isRecado ? "Recado esperando"
      : isExpired ? "Antiga"
      : "Esperando ouvir";
    li.appendChild(avatarEl(m.sender || { name: "?" }));
    const main = document.createElement("span");
    main.className = "msgMain";
    const top = document.createElement("span");
    top.className = "msgTop";
    const name = document.createElement("span");
    name.className = "msgName";
    name.textContent = isMissed
      ? (m.text || `Chamada não atendida de ${m.sender?.name || "?"}`)
      : isRecado && m.direction === "received"
      ? `Recado de ${m.sender?.name || "?"}`
      : (m.sender?.name || "?") + (m.mine ? " (você)" : "");
    const time = document.createElement("span");
    time.className = "msgTime";
    time.textContent = when;
    top.append(name, time);
    const meta = document.createElement("span");
    meta.className = "msgMeta";
    meta.textContent = isMissed
      ? `${dest} · ${status}`
      : `${dest}` +
        (m.durationSec ? ` · ${Math.round(m.durationSec)}s` : "") +
        ` · ${status}`;
    main.append(top, document.createElement("br"), meta);
    li.appendChild(main);
    const btns = document.createElement("span");
    btns.className = "msgBtns";
    if (m.audioAvailable) {
      const play = document.createElement("button");
      play.className = "playBtn";
      play.textContent = "Ouvir";
      play.title = "Ouvir de novo";
      play.onclick = (e) => { e.stopPropagation(); replayMessage(m); };
      btns.appendChild(play);
      li.title = "Toque para ouvir de novo";
      li.onclick = () => replayMessage(m);
    }
    if (!isMissed && (m.mine || me.role === "operator") && !heard.length &&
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
    ul.innerHTML = "<li>Nenhuma mensagem ainda.</li>";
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
  if (value === "general") {
    const groups = speakGroups.length ? [...speakGroups]
      : me?.role === "operator" ? myGroups() : [myGroups()[0]];
    return { scope: "general", to: null, groups,
      label: groupLabels(groups).join(" + ") };
  }
  const selected = $("messageToSelect")?.value || "";
  const separator = selected.indexOf(":");
  const role = separator >= 0 ? selected.slice(0, separator) : "";
  const name = separator >= 0 ? selected.slice(separator + 1) : "";
  const groups = speakGroups.length ? [...speakGroups] : myGroups();
  if (me?.role === "operator")
    return { scope: "private", to: name, label: name || "colaborador",
      groups, recado: !!recadoTarget };
  return { scope: "private", to: "operator", groups,
    label: role === "operator" && name ? name : "Central" };
}
function selectMessageDestination(value) {
  const radio = document.querySelector(`input[name="messageDest"][value="${value}"]`);
  if (radio) radio.checked = true;
  updateDestinationUi();
}
function updateDestinationUi() {
  const dest = selectedMessageDestination();
  $("destPrivateLabel").textContent =
    me?.role === "operator" ? "Uma pessoa" : "Central";
  const showSelect = dest.scope === "private" && !recadoTarget;
  $("messageToLabel").hidden = !showSelect;
  $("messageToSelect").hidden = !showSelect;
  if (showSelect) renderIndividualMessageSelect();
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
// SELECT de mensagem individual: escolher a pessoa arma o destino;
// voltar para "Escolher pessoa" retorna ao geral.
$("messageToSelect").addEventListener("change", () => {
  const selected = $("messageToSelect").value;
  if (!selected) {
    selectMessageDestination("general");
    return;
  }
  clearRecadoMode();
  selectMessageDestination("private");
  const dest = selectedMessageDestination();
  setStatus(`Mensagem individual para ${dest.label}: toque em FALAR e grave.`);
  logInfo(`Mensagem individual selecionada para ${dest.label}.`);
});

function setRecordStatus(text) {
  $("messageRecordStatus").textContent = text;
}
function setRecordingUi(on) {
  messageRecording = on;
  // Um botão só: o FALAR grava, para e envia.
  $("cancelMessageBtn").hidden = !on;
  if (me) updateMessageButton();
  updateSpeakerBanner();
}

function pickRecorderMime() {
  if (!window.MediaRecorder) return null;
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"])
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  return ""; // deixa o navegador escolher
}

async function toggleRecording() {
  if (nearLiveTx) {
    // Toque seguinte para e envia; finalizando, ignora o toque.
    if (nearLiveTx.state === "capturing") stopNearLiveRecording();
    return;
  }
  if (recorder?.state === "recording") return recorder.stop(); // para e envia
  if (recordStarting) return; // clique duplo enquanto captura o mic
  const dest = selectedMessageDestination();
  if (dest.scope === "private" && !dest.to)
    return alert("Informe o nome do colaborador (pode estar offline).");
  // Quase ao vivo: modo message, sem recado e com a feature ligada
  // no servidor. Recado e fallback (desligado/sem WS) seguem pelo
  // MediaRecorder abaixo, como sempre.
  if (messageMode() && !dest.recado && nearLiveEnabled() &&
      await startNearLiveRecording(dest))
    return;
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
      ? `scope=general&groups=${encodeURIComponent((dest.groups || []).join(","))}&durationSec=${durationSec.toFixed(1)}`
      : `to=${encodeURIComponent(dest.to)}&durationSec=${durationSec.toFixed(1)}` +
        (dest.groups?.length
          ? `&groups=${encodeURIComponent(dest.groups.join(","))}` : "") +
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
      setRecordStatus(data.error?.message || "Não consegui enviar.");
      return;
    }
    logInfo(`${dest.recado ? "Recado enviado" : "Mensagem de voz enviada"} ` +
      `para ${dest.label} (${dest.scope}, ${Math.round(durationSec)}s, ` +
      `${Math.round(blob.size / 1024)} KB).`);
    setRecordStatus(dest.recado
      ? `Recado deixado para ${dest.label}.`
      : `Mensagem enviada para ${dest.label}.`);
    if (dest.recado) clearRecadoMode(); // recado é só o próximo envio
    if (dest.scope === "private") selectMessageDestination("general");
    refreshMessageList();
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
    setRecordStatus(`Gravando para ${dest.label}… ${sec}s`);
    if (messageMode()) updateMessageButton();
    if (sec >= maxSec && recorder?.state === "recording") recorder.stop();
  }, 250);
  setRecordStatus(`Gravando para ${dest.label}…`);
}
function cancelRecording() {
  if (nearLiveTx) return cancelNearLiveRecording();
  recordCancelled = true;
  if (recorder?.state === "recording") recorder.stop();
}
$("cancelMessageBtn").onclick = cancelRecording;

// ----- quase ao vivo (v1.5.0): pedaços de PCM pelo WS de áudio -----
// Remetente: captura PCM com o mesmo worklet da chamada, agrupa em
// pedaços de chunkMs numerados, mantém cópia p/ reenviar os
// faltantes que o servidor pedir (near-live-missing) e encerra com
// totalChunks. Receptor: toca com ~bufferMs de atraso, pede os
// pedaços que faltaram (near-live-request), confirma played ao
// terminar e suprime o autoplay duplicado da mensagem final.
// Recado NÃO passa por aqui; sem WS/quase ao vivo desligado, o
// fallback é o MediaRecorder de sempre (toggleRecording decide).
let nearLiveTx = null;        // transmissão minha em andamento
let nearLiveStartWaiter = null; // resolve do near-live-started/error
const nearLiveRx = new Map(); // txId -> recepção em andamento
let nearLiveRxActive = null;  // txId tocando agora (um por vez)
const suppressedMessageIds = new Set(); // já ouvidas quase ao vivo
const heardNearLiveTxIds = new Set();

function pcmToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(bin);
}
function base64ToPcm(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function sendNearLive(obj) {
  if (audioWs && audioReady && audioWs.readyState === WebSocket.OPEN) {
    audioWs.send(JSON.stringify(obj));
    return true;
  }
  return false;
}
async function waitAudioReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (audioReady) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return audioReady;
}
function nearLiveDestination(dest) {
  if (dest.scope === "general")
    return { scope: "general", groups: dest.groups || speakGroups };
  return { scope: "private", to: dest.to,
    groups: dest.groups || speakGroups };
}

// Retorna true se o quase ao vivo assumiu (começou ou erro já
// mostrado); false = fallback p/ o caminho gravado (sem WS).
async function startNearLiveRecording(dest) {
  if (nearLiveTx) return true;
  connectAudio(true);
  if (!(await waitAudioReady(2500))) {
    logWarn("Quase ao vivo: canal de áudio não ficou pronto; " +
      "usando o caminho gravado (fallback).");
    return false;
  }
  recordStarting = true;
  const stream = await requestMicStream("quase ao vivo");
  recordStarting = false;
  if (!stream) {
    setRecordStatus("Microfone indisponível para falar; você continua ouvindo.");
    return true;
  }
  const tx = {
    txId: null, dest, stream, state: "starting",
    chunks: new Map(), nextSeq: 0, partial: new Uint8Array(0),
    chunkBytes: nearLiveChunkMs() * 32, acked: new Set(),
    missingRounds: 0, timer: null, finishTimer: null,
  };
  nearLiveTx = tx;
  const started = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      nearLiveStartWaiter = null;
      resolve(null);
    }, 3000);
    nearLiveStartWaiter = (msg) => { clearTimeout(timer); resolve(msg); };
    if (!sendNearLive({ type: "near-live-start",
        destination: nearLiveDestination(dest) })) {
      clearTimeout(timer);
      nearLiveStartWaiter = null;
      resolve(null);
    }
  });
  if (nearLiveTx !== tx) return true; // cancelado enquanto esperava
  if (!started) {
    cleanupNearLiveTx(tx);
    logWarn("Quase ao vivo: servidor não respondeu; usando o caminho gravado.");
    return false;
  }
  if (started.type === "near-live-error") {
    cleanupNearLiveTx(tx);
    logWarn(`Quase ao vivo recusado (${started.code || "erro"}).`);
    setRecordStatus("❌ " + (started.message || "quase ao vivo recusado"));
    return true;
  }
  tx.txId = started.txId;
  // O servidor manda chunkMs; o cliente obedece.
  if (Number.isInteger(started.chunkMs) && started.chunkMs > 0)
    tx.chunkBytes = started.chunkMs * 32;
  tx.state = "capturing";
  recordStartedAt = Date.now();
  setRecordingUi(true);
  try {
    await startCapture(stream); // frames PCM -> appendNearLivePcm
  } catch (err) {
    logWarn(`Quase ao vivo: captura falhou (${err.message}); fallback gravado.`);
    sendNearLive({ type: "near-live-cancel", txId: tx.txId });
    cleanupNearLiveTx(tx);
    return false;
  }
  if (nearLiveTx !== tx || tx.state !== "capturing") return true;
  const maxSec = config.voiceMessage?.maxDurationSec ||
    config.clientGuidance?.maxDurationSec || 60;
  tx.timer = setInterval(() => {
    const elapsedMs = Date.now() - recordStartedAt;
    const sec = Math.floor(elapsedMs / 1000);
    setRecordStatus(`🔴 Quase ao vivo para ${dest.label}… ${sec}s (máx. ${maxSec}s)`);
    if (messageMode()) updateMessageButton();
    // Para um pedaço antes do teto: o flush do resto não pode
    // passar da duração máxima que o servidor aceita.
    if (elapsedMs >= maxSec * 1000 - tx.chunkBytes / 32)
      stopNearLiveRecording();
  }, 250);
  setRecordStatus(`🔴 Quase ao vivo para ${dest.label}… 0s`);
  logInfo(`Quase ao vivo iniciado p/ ${dest.label} (${dest.scope}, ` +
    `pedaços de ${tx.chunkBytes / 32} ms).`);
  return true;
}

function appendNearLivePcm(buffer) {
  const tx = nearLiveTx;
  if (!tx || tx.state !== "capturing") return;
  const frame = new Uint8Array(buffer);
  const merged = new Uint8Array(tx.partial.length + frame.length);
  merged.set(tx.partial);
  merged.set(frame, tx.partial.length);
  let offset = 0;
  while (merged.length - offset >= tx.chunkBytes) {
    sendNearLiveChunk(tx, merged.subarray(offset, offset + tx.chunkBytes));
    offset += tx.chunkBytes;
  }
  tx.partial = merged.slice(offset);
}
function sendNearLiveChunk(tx, bytes) {
  const seq = tx.nextSeq++;
  const pcm = pcmToBase64(bytes);
  tx.chunks.set(seq, pcm); // cópia p/ reenviar faltantes
  sendNearLive({ type: "near-live-chunk", txId: tx.txId, seq, pcm });
}

function stopNearLiveRecording() {
  const tx = nearLiveTx;
  if (!tx || tx.state !== "capturing") return;
  tx.state = "finishing";
  clearInterval(tx.timer);
  stopCapture();
  stopMicStream(tx.stream, "fim do quase ao vivo");
  tx.stream = null;
  if (tx.partial.length) {
    sendNearLiveChunk(tx, tx.partial);
    tx.partial = new Uint8Array(0);
  }
  if (!tx.nextSeq) {
    sendNearLive({ type: "near-live-cancel", txId: tx.txId });
    cleanupNearLiveTx(tx);
    setRecordStatus("Gravação curta demais; nada enviado.");
    return;
  }
  setRecordStatus(`Enviando para ${tx.dest.label}… aguardando confirmação.`);
  logInfo(`Quase ao vivo: encerrando com ${tx.nextSeq} pedaço(s) ` +
    `(${tx.acked.size} confirmado(s)).`);
  sendNearLive({ type: "near-live-end", txId: tx.txId,
    totalChunks: tx.nextSeq });
  armNearLiveFinishTimer(tx);
}

function armNearLiveFinishTimer(tx) {
  clearTimeout(tx.finishTimer);
  tx.finishTimer = setTimeout(() => {
    if (nearLiveTx === tx)
      failNearLiveTx("servidor não confirmou o envio");
  }, 10000);
}
function cleanupNearLiveTx(tx) {
  clearInterval(tx.timer);
  clearTimeout(tx.finishTimer);
  if (tx.state === "capturing") stopCapture();
  if (tx.stream) stopMicStream(tx.stream, "quase ao vivo encerrado");
  tx.stream = null;
  if (nearLiveTx === tx) nearLiveTx = null;
  setRecordingUi(false);
}
function cancelNearLiveRecording(reason = "botão") {
  const tx = nearLiveTx;
  if (!tx) return;
  if (tx.txId) sendNearLive({ type: "near-live-cancel", txId: tx.txId });
  cleanupNearLiveTx(tx);
  logInfo(`Quase ao vivo cancelado (${reason}); nenhuma mensagem criada.`);
  setRecordStatus("Gravação cancelada.");
}
function failNearLiveTx(message) {
  const tx = nearLiveTx;
  if (nearLiveStartWaiter) {
    const waiter = nearLiveStartWaiter;
    nearLiveStartWaiter = null;
    waiter(null);
  }
  if (!tx) return;
  cleanupNearLiveTx(tx);
  logWarn(`Quase ao vivo falhou: ${message}.`);
  setRecordStatus("❌ Quase ao vivo falhou (" + message + "). Toque p/ tentar de novo.");
}

// --- recepção: buffer ~bufferMs, pede faltantes, confirma played ---
function handleNearLiveMessage(msg) {
  // Resposta do meu start (started ou erro sem seq).
  if (nearLiveStartWaiter &&
      (msg.type === "near-live-started" ||
        (msg.type === "near-live-error" && msg.seq === undefined))) {
    const waiter = nearLiveStartWaiter;
    nearLiveStartWaiter = null;
    waiter(msg);
    return;
  }
  const tx = nearLiveTx;
  if (tx && msg.txId === tx.txId) {
    if (msg.type === "near-live-ack") { tx.acked.add(msg.seq); return; }
    if (msg.type === "near-live-missing") {
      // Reenvia os faltantes da cópia local e encerra de novo.
      if (++tx.missingRounds > 5)
        return failNearLiveTx("pedaços faltando demais");
      logWarn(`Quase ao vivo: reenviando pedaço(s) ${(msg.seqs || []).join(", ")}.`);
      for (const seq of msg.seqs || []) {
        const pcm = tx.chunks.get(seq);
        if (pcm) sendNearLive({ type: "near-live-chunk",
          txId: tx.txId, seq, pcm });
      }
      sendNearLive({ type: "near-live-end", txId: tx.txId,
        totalChunks: tx.nextSeq });
      armNearLiveFinishTimer(tx);
      return;
    }
    if (msg.type === "near-live-ended") {
      const label = tx.dest.label;
      cleanupNearLiveTx(tx);
      logInfo(`Quase ao vivo enviado para ${label}; virou mensagem no histórico.`);
      setRecordStatus(`✅ Mensagem enviada para ${label}. Status: aguardando ouvir.`);
      if (tx.dest?.scope === "private") selectMessageDestination("general");
      refreshMessageList();
        return;
    }
    if (msg.type === "near-live-cancelled") {
      cleanupNearLiveTx(tx);
      setRecordStatus("Gravação cancelada.");
      return;
    }
    if (msg.type === "near-live-error") {
      // Erro de um pedaço (taxa/tamanho): a cópia local fica e o
      // faltante é reenviado no near-live-missing. Erro da sessão
      // inteira encerra.
      if (msg.seq !== undefined && msg.seq !== null) {
        logWarn(`Quase ao vivo: pedaço ${msg.seq} recusado (${msg.code}); ` +
          "será reenviado se o servidor pedir.");
        return;
      }
      failNearLiveTx(msg.message || msg.code || "erro do servidor");
      return;
    }
  }
  // Lado de quem ouve.
  if (msg.type === "near-live-start") return startNearLiveRx(msg);
  if (msg.type === "near-live-chunk") return chunkNearLiveRx(msg);
  if (msg.type === "near-live-end") return endNearLiveRx(msg);
  if (msg.type === "near-live-cancel") return cancelNearLiveRx(msg);
}

function startNearLiveRx(msg) {
  if (!me || msg.fromId === me.userId || nearLiveRx.has(msg.txId)) return;
  const rx = {
    txId: msg.txId, from: msg.from || "?", scope: msg.scope,
    bufferMs: Number.isInteger(msg.bufferMs) ? msg.bufferMs : nearLiveBufferMs(),
    chunks: new Map(), highest: -1, nextSeq: 0,
    firstChunkAt: 0, playing: false, nextTime: 0, lastEndTime: 0,
    sources: new Set(), ended: false, messageId: null,
    lastRequestAt: 0, giveUpAt: 0, timer: null,
  };
  nearLiveRx.set(msg.txId, rx);
  if (msg.beep) beepGroup(msg.beep); else beep();
  $("voiceBox").hidden = false;
  $("playVoiceBtn").hidden = true;
  $("voiceText").textContent =
    `🔊 Quase ao vivo: ${rx.from} está falando` +
    (msg.channelGroupLabels?.length
      ? ` (${msg.channelGroupLabels.join(" + ")})` : "") + "…";
  logInfo(`Quase ao vivo: ouvindo ${rx.from} (${rx.scope}, ` +
    `buffer ${rx.bufferMs} ms).`);
  rx.timer = setInterval(() => tickNearLiveRx(rx), 200);
}
function chunkNearLiveRx(msg) {
  const rx = nearLiveRx.get(msg.txId);
  if (!rx || rx.chunks.has(msg.seq)) return;
  let bytes;
  try { bytes = base64ToPcm(msg.pcm || ""); } catch { return; }
  if (!bytes.length || bytes.length % 2) return;
  rx.chunks.set(msg.seq, bytes);
  rx.highest = Math.max(rx.highest, msg.seq);
  if (!rx.firstChunkAt) rx.firstChunkAt = Date.now();
  tickNearLiveRx(rx);
}
function endNearLiveRx(msg) {
  const rx = nearLiveRx.get(msg.txId);
  if (!rx) return;
  rx.ended = true;
  rx.messageId = msg.messageId || null;
  if (rx.chunks.size && rx.messageId) {
    // Ouviu os pedaços: a mensagem final não toca de novo.
    suppressedMessageIds.add(rx.messageId);
    heardNearLiveTxIds.add(rx.txId);
    const i = voiceQueue.findIndex((m) => m.id === rx.messageId);
    if (i >= 0) voiceQueue.splice(i, 1);
  }
  rx.giveUpAt = Date.now() + 4000; // prazo p/ faltantes chegarem
  tickNearLiveRx(rx);
}
function cancelNearLiveRx(msg) {
  const rx = nearLiveRx.get(msg.txId);
  if (!rx) return;
  logInfo(`Quase ao vivo de ${rx.from} cancelado; nada p/ ouvir.`);
  cleanupNearLiveRx(rx);
  $("voiceText").textContent = "Transmissão cancelada.";
  setTimeout(() => { if (!voiceQueue.length && !nearLiveRx.size)
    $("voiceBox").hidden = true; }, 3000);
}
function cleanupNearLiveRx(rx) {
  clearInterval(rx.timer);
  for (const src of rx.sources) { try { src.stop(); } catch {} }
  rx.sources.clear();
  nearLiveRx.delete(rx.txId);
  if (nearLiveRxActive === rx.txId) nearLiveRxActive = null;
}
// Abandona recepções (chamada entrou, canal caiu): sem suprimir a
// mensagem final — ela toca pelo autoplay normal depois.
function abandonNearLiveRx(reason) {
  for (const rx of [...nearLiveRx.values()]) {
    if (rx.messageId) suppressedMessageIds.delete(rx.messageId);
    heardNearLiveTxIds.delete(rx.txId);
    cleanupNearLiveRx(rx);
    logInfo(`Quase ao vivo de ${rx.from} interrompido (${reason}); ` +
      "a mensagem final toca pelo caminho normal.");
  }
}
function tickNearLiveRx(rx) {
  if (!nearLiveRx.has(rx.txId)) return;
  if (currentCall || voicePlaying) return; // chamada/fila têm prioridade
  if (nearLiveRxActive && nearLiveRxActive !== rx.txId) return;
  const ctx = ensureAudioCtx();
  if (!rx.playing) {
    if (!rx.chunks.size) {
      if (rx.ended) {
        cleanupNearLiveRx(rx); // nada ouvido: final toca normal
        if (!voiceQueue.length && !nearLiveRx.size)
          $("voiceBox").hidden = true;
      }
      return;
    }
    // Espera o buffer encher (ou o fim chegar) antes de tocar.
    if (!rx.ended && Date.now() - rx.firstChunkAt < rx.bufferMs) return;
    rx.playing = true;
    nearLiveRxActive = rx.txId;
    rx.nextTime = ctx.currentTime + 0.05;
    $("voiceBox").hidden = false;
    $("voiceText").textContent = `🔊 Ouvindo ${rx.from} (quase ao vivo)…`;
  }
  // Agenda os pedaços contíguos que já chegaram, em sequência.
  while (rx.chunks.has(rx.nextSeq)) {
    const bytes = rx.chunks.get(rx.nextSeq);
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset,
      bytes.length / 2);
    const audioBuffer = ctx.createBuffer(1, pcm.length, 16000);
    const channel = audioBuffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);
    const startAt = Math.max(rx.nextTime, ctx.currentTime + 0.03);
    source.start(startAt);
    rx.nextTime = startAt + audioBuffer.duration;
    rx.lastEndTime = rx.nextTime;
    rx.sources.add(source);
    source.onended = () => rx.sources.delete(source);
    rx.nextSeq++;
  }
  // Faltantes abaixo do maior seq recebido: pede ao servidor.
  const missing = [];
  for (let seq = rx.nextSeq; seq <= rx.highest; seq++)
    if (!rx.chunks.has(seq)) missing.push(seq);
  if (missing.length && Date.now() - rx.lastRequestAt > 600) {
    rx.lastRequestAt = Date.now();
    sendNearLive({ type: "near-live-request", txId: rx.txId,
      seqs: missing.slice(0, 120) });
  }
  if (!rx.ended) return;
  if (missing.length) {
    if (Date.now() > rx.giveUpAt) {
      // Não completou: ouve a mensagem final inteira pelo autoplay.
      logWarn(`Quase ao vivo de ${rx.from} incompleto; ` +
        "ouvindo a mensagem final pelo caminho normal.");
      const { messageId, txId, from, scope } = rx;
      if (messageId) suppressedMessageIds.delete(messageId);
      heardNearLiveTxIds.delete(txId);
      cleanupNearLiveRx(rx);
      if (messageId)
        enqueueVoiceMessages([{ id: messageId, scope,
          sender: { name: from }, autoplayEligible: true,
          delivery: "live", liveDelivery: true,
          createdAt: new Date().toISOString(),
          nearLiveTxId: txId }], { source: "live" });
    }
    return;
  }
  if (rx.nextSeq > rx.highest &&
      ctx.currentTime >= rx.lastEndTime - 0.05) {
    const { messageId, from } = rx;
    cleanupNearLiveRx(rx);
    logInfo(`Quase ao vivo de ${from} ouvido até o fim.`);
    $("voiceText").textContent = "Mensagem ouvida.";
    setTimeout(() => { if (!voiceQueue.length && !nearLiveRx.size)
      $("voiceBox").hidden = true; }, 4000);
    if (messageId)
      post(`/api/v1/messages/${messageId}/played`)
        .then(() => refreshMessageList()).catch(() => {});
    playVoiceQueue();
  }
}

async function refreshKnownNames() {
  if (me?.role !== "operator") return;
  const { names } = await get("/api/v1/known-names");
  knownContacts = names || [];
  renderUsers(); // offline entram na lista única e no SELECT
}

// ----- auditoria de transmissões (só central) -----
const AUDIT_RESULT_LABEL = {
  delivered: "ouvida", "no-listeners": "ninguém ouviu",
  interrupted: "interrompida",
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
    ? "A gravação das falas está ligada no servidor."
    : "Só o registro de quem falou, quando e para quem. Sem gravação.";
  for (const t of data.transmissions || []) {
    const li = document.createElement("li");
    const when = new Date(t.startedAt).toLocaleString("pt-BR",
      { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const scope = t.scope === "group" ? "grupo"
      : t.scope === "individual" ? `chamada com ${t.peer?.name || "?"}`
      : t.scope === "private" ? `chamada com ${t.peer?.name || "?"}` : "para todos";
    const text = document.createElement("span");
    text.textContent = `${when} · ${t.speaker?.name || "?"} · ${scope} · ` +
      `${(t.durationMs / 1000).toFixed(1)}s · ${t.listeners} ouvinte(s)` +
      (t.framesWithoutListeners ? ` · ${t.framesWithoutListeners} frame(s) sem ouvinte` : "") +
      ` · ` +
      (AUDIT_RESULT_LABEL[t.result] || t.result);
    li.appendChild(text);
    if (t.recording) {
      const btn = document.createElement("button");
      btn.textContent = "Ouvir";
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
  if ($("joinGroups")) $("joinGroups").hidden = role === "operator";
  $("joinBtn").textContent = "ENTRAR";
}
document.querySelectorAll('input[name="role"]').forEach((r) => (r.onchange = refreshJoinForm));

function showVersion(v) {
  const label = v ? `v${v}` : "v?";
  $("versionBadge").textContent = label;
  $("roomVersion").textContent = label;
  $("versionFooter").textContent = `Sentinela ${label}`;
  document.title = `Sentinela ${label} — Sala Geral`;
}
// CHAMADAS abre tela exclusiva (só voltar, grupo e cards com
// Ligar); voltar retorna à sala com FALAR GERAL e mensagens.
let callsOpen = false;
function setParticipantsOpen(open) {
  callsOpen = open === undefined ? callsOpen : !!open;
  $("participantsPanel").hidden = !callsOpen;
  document.body.classList.toggle("callsOpen", callsOpen);
  $("callsBtn").setAttribute("aria-expanded", String(callsOpen));
  if (callsOpen) {
    hideCallNotice();
    renderUsers();
    refreshKnownNames();
    $("callsBackBtn").focus();
  }
}
$("callsBtn").onclick = () => setParticipantsOpen(true);
$("callsBackBtn").onclick = () => setParticipantsOpen(false);
// A tela segue o servidor sem mostrar modo técnico: o FALAR grava
// mensagem (message/hybrid ou destino privado) ou fala ao vivo
// (live p/ todos); dentro de chamada, sempre fala na chamada.
function applyModeUi() {
  if (me) renderCallPanel();
  else $("callPanel").hidden = !callsEnabled();
  updateDestinationUi();
  if (!me) {
    $("pttLabel").textContent = "FALAR GERAL";
    $("pttSub").textContent = "entre na sala para falar";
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
    `quase ao vivo ${c.features?.nearLive
      ? `ligado (pedaço ${c.capabilities?.nearLive?.chunkMs} ms, ` +
        `buffer ${c.capabilities?.nearLive?.bufferMs} ms)` : "desligado"}, ` +
    `gravação ${c.recordingEnabled ? "LIGADA" : "desligada"}.`);
  config = c;
  renderJoinGroups();
  applyModeUi();
  showVersion(c.version);
  $("serverStatus").classList.remove("offline");
  $("serverStatusText").textContent = "Pronto para entrar";
  $("joinServerInfo").textContent = `Servidor: ${location.host}`;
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
  $("serverStatusText").textContent = "Sem conexão com o servidor";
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
    if (ev.type === "groups-updated") {
      if (ev.user) setUser(ev.user);
      if (me && ev.user?.id === me.userId) {
        me.groups = ev.groups || me.groups;
        try {
          localStorage.setItem("sentinela-groups",
            JSON.stringify(me.groups));
        } catch {}
        speakGroups = [myGroups()[0]];
        renderSpeakGroupSelector();
        $("meLabel").textContent = `${me.name} · ` +
          groupLabels(myGroups()).join(" + ");
        setStatus("Seu grupo agora é: " +
          groupLabels(myGroups()).join(" + ") + ".");
      }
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
    // Privada tocando: aceitar/recusar (recebendo) ou aguardando
    // aceitar (chamando). Áudio só depois do aceite.
    if (ev.type === "call-ringing") showIncomingRing(ev);
    if (ev.type === "call-ringing-state") {
      if (!outgoingRing || outgoingRing.callId === ev.sessionId)
        showOutgoingRing(ev);
    }
    if (ev.type === "call-accepted") {
      clearRingState();
      showCall(ev.call, { incoming: ev.call.startedBy.id !== me.userId });
    }
    if (["call-rejected", "call-timeout", "call-cancelled"].includes(ev.type))
      handleRingTerminal(ev);
    // Grupo e privada direta/aceita: entrar ouvindo é automático.
    if (ev.type === "call-started" && ev.call.state !== "ringing") {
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
        callSpeaker = isFullDuplexCall() ? null : ev.call.speaker || null;
        syncLegacyPrivateAlias();
        renderCallPanel();
        renderUsers();
        syncFullDuplexMic();
      } else if (!currentCall && ev.call.state !== "ringing" &&
          ev.call.participants.some((u) => u.id === me.userId)) {
        showCall(ev.call, { incoming: true });
      }
    }
    if (ev.type === "call-floor") {
      if (isFullDuplexCall()) {
        // Sem floor exclusivo na ligação individual.
      } else if (currentCall?.id === ev.callId) {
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
      showCallNotice(`${ev.from?.name || "Alguém"} tentou chamar você. ` +
        "Sua chamada continua.", [], { discreet: true });
    }
    // Interrupção da central: aviso claro (entrou ou puxou).
    if (ev.type === "call-interrupted") {
      logWarn(`Chamada interrompida pela central (${ev.mode}): ${ev.message || ""}`);
      showCallNotice(ev.mode === "join"
        ? `${ev.by?.name || "Central"} entrou nesta chamada.`
        : `${ev.by?.name || "Central"} chamou ${ev.target?.name || "você"} urgente.`);
      beep([980, 980]);
    }
    // Eventos legados da chamada privada: o servidor emite os dois;
    // com call-* presente, private-* é só confirmação (sem duplicar).
    if (ev.type === "private-call-delivered") {
      logInfo(`Chamada entregue para ${ev.call.target?.name || "o colaborador"}.`);
      setStatus("Chamada entregue. Toque em FALAR para falar.");
    }
    // Mensagem de voz (geral/privado): toca sozinha, sem interação.
    if (ev.type === "missed-call-notice") {
      logInfo(`Aviso de não atendimento registrado: ${ev.text || ""}`);
      refreshMessageList();
    }
    if (ev.type === "voice-message-pending") {
      enqueueVoiceMessages([ev.message], { source: "live" });
      refreshMessageList();
    }
    if (ev.type === "voice-messages-pending") {
      if (ev.unreadSummary) showUnreadSummary(ev.unreadSummary);
      else if (ev.expiredSummary) showExpiredSummary(ev.expiredSummary);
      enqueueVoiceMessages(ev.messages); // pendente: só recado toca
      refreshMessageList();
    }
    if (ev.type === "voice-message-cancelled") {
      logInfo("Mensagem de voz cancelada pelo remetente/central; fora da fila.");
      const i = voiceQueue.findIndex((m) => m.id === ev.message?.id);
      if (i >= 0) voiceQueue.splice(i, 1);
      refreshMessageList();
      }
    if (ev.type === "connected") {
      logInfo("Servidor confirmou a conexão de eventos (connected).");
      if (ev.config) { config = ev.config; applyModeUi(); }
      // Ressincroniza após queda/reconexão: tocando volta como
      // toque (aceitar/recusar ou aguardando), ativa como chamada.
      if (ev.ringingCall || ev.call?.state === "ringing") {
        const ring = ev.ringingCall || ev.call;
        if (ring.recipientId === me.userId || ring.recipient?.id === me.userId)
          showIncomingRing(ring.call ? ring : { ...ring, call: ring });
        else showOutgoingRing(ring.call ? ring : { ...ring, call: ring });
      } else if (ev.call && currentCall?.id !== ev.call.id)
        showCall(ev.call, { incoming: ev.call.startedBy.id !== me.userId });
      else if (ev.call && currentCall?.id === ev.call.id) {
        currentCall = ev.call; // resumo fresco após reconexão
        callSpeaker = isFullDuplexCall() ? null : ev.call.speaker || null;
        syncLegacyPrivateAlias();
        renderCallPanel();
        syncFullDuplexMic();
      } else if (!ev.call && currentCall)
        hideCall("ended");
      else if (!ev.call && (outgoingRing || incomingRing))
        clearRingState();
      if (ev.unreadSummary) showUnreadSummary(ev.unreadSummary);
      else if (ev.expiredSummary) showExpiredSummary(ev.expiredSummary);
      enqueueVoiceMessages(ev.pendingMessages); // reconexão: só recado
      refreshMessageList();
    }
    if (ev.type === "voice-message-status") {
      logInfo(`Mensagem de voz: status = ${ev.message?.status || "atualizado"}` +
        (ev.message?.receiptsSummary
          ? ` (ouvida por ${ev.message.receiptsSummary.played})` : "") + ".");
        refreshMessageList();
    }
  };
}

// Monta a sessão após join (ou reentrada): presença, SSE e áudio.
function setupSession(joined) {
  roomEnteredAt = Date.now();
  if (joined.config) config = joined.config;
  me = { userId: joined.user.id, name: joined.user.name,
    role: joined.user.role, token: joined.token,
    groups: joined.user.groups || [] };
  speakGroups = me.role === "operator" ? myGroups() : [myGroups()[0]];
  renderSpeakGroupSelector();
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
  outgoingRing = null;
  incomingRing = null;
  stopRingTone();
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
    `${me.name} · ${me.role === "operator" ? "Central"
      : groupLabels(myGroups()).join(" + ")}`;
  hideCallNotice();
  setParticipantsOpen(false);
  applyModeUi();
  setStatus("Toque em FALAR para gravar. Mensagem nova toca na hora; perdida fica na lista.");
  $("pttBtn").disabled = false;
  updatePttUi(false);
  renderUsers();
  // Reconexão tocando: volta o toque. Chamada ativa: entra ouvindo.
  // Quem entra na sala não entra em grupo existente.
  if (joined.ringingCall || joined.call?.state === "ringing") {
    const ring = joined.ringingCall || { ...joined.call, call: joined.call };
    if (ring.recipient?.id === me.userId) showIncomingRing(ring);
    else showOutgoingRing(ring);
  } else if (joined.call) showCall(joined.call, { incoming: true });
  if (me.role === "operator") {
    $("auditBtn").hidden = false;
    refreshKnownNames();
  }
  if (joined.unreadSummary) showUnreadSummary(joined.unreadSummary);
  else showExpiredSummary(joined.expiredSummary);
  enqueueVoiceMessages(joined.pendingMessages); // ao entrar: só recado toca
  refreshMessageList();
}

$("leaveBtn").onclick = async () => {
  if (!me) return;
  logInfo("Saindo da sala pelo botão Sair.");
  stopHandsFree("saiu da sala");
  clearRingState();
  if (nearLiveTx) cancelNearLiveRecording("saiu da sala");
  abandonNearLiveRx("saiu da sala");
  await post("/api/v1/leave").catch(() => {});
  if (eventsSource) eventsSource.close();
  disconnectAudio(true);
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
  const groups = role === "collaborator" ? selectedJoinGroups() : undefined;
  if (role === "collaborator" && !groups.length)
    return alert("Escolha seu grupo: Portaria, Técnica ou os dois.");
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
    capabilities: { privateCallRing: true },
    ...(groups ? { groups } : {}),
  };
  const joined = await post("/api/v1/join", joinParams);
  if (joined.error) {
    logWarn(`Entrada recusada pelo servidor (${joined.error.code || "erro"}).`);
    return alert(joined.error.message);
  }
  logInfo(`Entrou na sala ${joined.room.name} como ${joined.user.name} ` +
    `(${joined.user.role === "operator" ? "central" : "colaborador"}); ` +
    `${joined.peers.length} pessoa(s) já na sala.`);
  $("room").textContent = joined.room.name;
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
  if (isFullDuplexCall()) {
    setStatus("Em ligação — microfone já aberto, fale normalmente.");
    return;
  }
  if (!currentCall && !liveEnabled()) {
    showCallNotice("Mãos livres funciona dentro de uma chamada. " +
      "Entre numa chamada e ligue de novo.");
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
  setStatus("Mãos livres ligado — é só falar.");
  const data = new Float32Array(voxAnalyser.fftSize);
  voxTimer = setInterval(() => {
    if (!handsFreeOn || !voxAnalyser) return;
    if (isFullDuplexCall()) return stopHandsFree("ligação individual");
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
    setStatus("Fala encerrada no limite de 60 segundos.");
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
    r = await post(floorStartPath(),
      currentCall ? undefined : { groups: speakGroups });
  } catch (err) {
    if (seq === pttSeq) {
      pttOn = false;
      updatePttUi(false);
      setStatus("⚠️ Não consegui pedir o canal. Verifique a conexão e toque de novo.");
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
    setStatus(r.code === "call_ringing"
      ? "Aguarde a pessoa aceitar a chamada."
      : currentCall
        ? "Alguém está falando — aguarde sua vez."
        : "Ocupado — aguarde sua vez.");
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
  if (outgoingRing || incomingRing) return; // aceite/recuse/cancele primeiro
  if (isFullDuplexCall()) {
    setStatus("Em ligação — microfone aberto, fale normalmente.");
    syncFullDuplexMic();
    return;
  }
  // Um botão só: na chamada fala na chamada; fora dela, grava
  // mensagem quando o destino é uma pessoa/recado ou no modo
  // mensagem; para todos no modo ao vivo, fala ao vivo.
  if (!currentCall && (messageMode() || recadoTarget ||
      selectedMessageDestination().scope === "private")) {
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
  if (nearLiveTx) cancelNearLiveRecording("página fechando");
  if (recorder?.state === "recording") { recordCancelled = true; recorder.stop(); }
  stopMicStream(recordStream, "página fechando");
  recordStream = null;
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "hidden") return;
  if ((pttOn || transmitting || micStream) && !isFullDuplexCall()) {
    logInfo("Página oculta: desligando transmissão, liberando microfone e floor.");
    stopTalk("página oculta");
  }
  if (nearLiveTx) {
    logInfo("Página oculta: cancelando quase ao vivo e liberando microfone.");
    cancelNearLiveRecording("página oculta");
  }
  if (recorder?.state === "recording") {
    logInfo("Página oculta: cancelando gravação e liberando microfone.");
    recordCancelled = true;
    recorder.stop();
  }
});
