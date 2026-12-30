// Modo mensagem de voz (v1.0.0; chamadas v1.1.0): escopos
// geral/privado, receipts por destinatário, fila offline, replay,
// contrato dirigido pelo servidor (config/negociação/modo), recusa
// do geral ao vivo no modo message e chamadas ligadas nele.
// SENTINELA_MODE não é definido aqui de propósito: o padrão tem que
// ser "message". A virada para hybrid é testada no fim, via env.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
delete process.env.SENTINELA_MODE; // padrão = message
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinela-modo-msg-"));
process.env.SENTINELA_DATA_DIR = dataDir;

let base, server, port;
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
  base = `http://localhost:${port}/api/v1`;
});
after(() => server.close());

async function call(pathname, { method = "GET", token, body, headers = {} } = {}) {
  const r = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json", ...headers,
      ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const join = (name, extra = {}) =>
  call("/join", { method: "POST", body: { name, pin: "1234", ...extra } })
    .then((r) => r.json);
const joinOperator = (name = "Central") =>
  call("/join", { method: "POST",
    body: { name, role: "operator", password: "senha-teste-operador" } })
    .then((r) => r.json);
const poll = (user, cursor) =>
  call(`/events/poll?cursor=${cursor}&timeout=2`, { token: user.token });
const fakeWebm = (size = 64) =>
  Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(size)]);
async function sendMsg(token, query, bytes = fakeWebm(), headers = {}) {
  const r = await fetch(`${base}/messages?${query}`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", Authorization: `Bearer ${token}`, ...headers },
    body: bytes,
  });
  return { status: r.status, json: await r.json() };
}
const download = (token, id, headers = {}) =>
  fetch(`${base}/messages/${id}/audio`,
    { headers: { Authorization: `Bearer ${token}`, ...headers } });

test("config: modo message padrão, features, orientações e negociação", async () => {
  const plain = await call("/config"); // cliente antigo, sem versão
  assert.equal(plain.json.communicationMode, "message");
  assert.equal(plain.json.protocolVersion, 2);
  assert.equal(plain.json.minSupportedProtocolVersion, 1);
  assert.equal(plain.json.features.voiceMessages, true);
  assert.equal(plain.json.features.generalMessages, true);
  assert.equal(plain.json.features.privateMessages, true);
  // Chamadas ligadas por padrão mesmo no modo message (v1.1.0):
  // liveAudio reflete o canal disponível para chamada.
  assert.equal(plain.json.features.liveAudio, true);
  assert.equal(plain.json.features.groupCall, true);
  assert.equal(plain.json.features.privateCall, true);
  assert.equal(plain.json.features.privateCalls, true);
  assert.equal(plain.json.features.audit, true);
  assert.equal(plain.json.audio.enabled, true);
  assert.equal(plain.json.audio.forGeneralLive, false);
  assert.equal(plain.json.audio.forCalls, true);
  assert.deepEqual(plain.json.clientGuidance.calls, { group: true, individual: true, autoJoinListen: true, toggleTalk: true,
    selectableParticipants: true, busyStatus: true, callWaiting: true,
    operatorInterrupt: true, busyRecado: true, privateCallRing: true,
    privateCallRingTimeoutMs: 30000, declarePrivateCallRingCapability: true,
    ringAcceptReject: true, offerRecadoOnRejectOrTimeout: true,
    privateCallFullDuplex: true, individualAudioMode: "full-duplex",
    groupAudioMode: "push-to-talk", groupPushToTalk: true,
    openMicOnIndividualAccept: true, missedCallNotice: true,
    missedCallNoticeKind: "missed-call" });
  for (const f of ["selectableGroupCall", "busyStatus", "callWaiting",
      "operatorInterrupt", "busyRecado"])
    assert.equal(plain.json.features[f], true, f);
  assert.equal(plain.json.audio.transport, "websocket"); // campo antigo preservado
  assert.equal(plain.json.clientGuidance.primaryAction, "record-message");
  assert.equal(plain.json.clientGuidance.recordToggle, true);
  assert.equal(plain.json.clientGuidance.autoplayMessages, true);
  assert.deepEqual(plain.json.clientGuidance.destinations.collaborator,
    ["general", "operator"]);
  assert.equal(plain.json.negotiation.clientProtocolVersion, null);
  assert.equal(plain.json.negotiation.compatible, true);
  assert.equal(plain.json.negotiation.updateRecommended, true);
  assert.equal(plain.json.negotiation.updateRequired, false);
  // Campos antigos continuam (compatibilidade aditiva).
  assert.equal(plain.json.voiceMessage.maxBytes, 2 * 1024 * 1024);
  assert.equal(plain.json.voiceMessage.maxDurationSec, 60);

  const current = await call("/config", { headers: { "X-Sentinela-Protocol": "2" } });
  assert.equal(current.json.negotiation.clientProtocolVersion, 2);
  assert.equal(current.json.negotiation.updateRecommended, false);

  const old = await call("/config?protocolVersion=1");
  assert.equal(old.json.negotiation.clientProtocolVersion, 1);
  assert.equal(old.json.negotiation.compatible, true);
  assert.equal(old.json.negotiation.updateRecommended, true);

  // Join devolve o mesmo snapshot + negociação do corpo.
  const ana = await join("Ana Config", { protocolVersion: 2 });
  assert.equal(ana.config.communicationMode, "message");
  assert.equal(ana.config.negotiation.clientProtocolVersion, 2);
  assert.ok(Array.isArray(ana.pendingMessages));
  await call("/leave", { method: "POST", token: ana.token });
});

test("geral: entrega a todos online e a quem entra depois; receipts e replay", async () => {
  const op = await joinOperator();
  const bia = await join("Bia Geral");
  const caio = await join("Caio Geral");

  const sent = await sendMsg(bia.token, "scope=general&durationSec=999");
  assert.equal(sent.status, 201);
  const msg = sent.json.message;
  assert.equal(msg.scope, "general");
  assert.equal(msg.recipient, null);
  assert.equal(msg.durationSec, 60); // clamp no teto do servidor
  assert.equal(msg.direction, "sent");
  assert.equal(msg.audioAvailable, true);

  // Online (central e outro colaborador) recebem o evento; remetente não.
  const evCaio = await poll(caio, caio.cursor);
  assert.ok(evCaio.json.events.some((e) =>
    e.type === "voice-message-pending" && e.message.id === msg.id));
  const evOp = await poll(op, op.cursor);
  assert.ok(evOp.json.events.some((e) =>
    e.type === "voice-message-pending" && e.message.id === msg.id));
  const pendingBia = await call("/messages/pending", { token: bia.token });
  assert.ok(!pendingBia.json.messages.some((m) => m.id === msg.id));

  // Quem entra depois perdeu o áudio: fora da fila, só no resumo.
  const duda = await join("Duda Geral");
  assert.ok(!duda.pendingMessages.some((m) => m.id === msg.id));
  assert.ok(duda.unreadSummary.count >= 1);

  // Caio baixa (delivered dele) e ouve (played dele); Duda ouve manual.
  assert.equal((await download(caio.token, msg.id)).status, 200);
  const played = await call(`/messages/${msg.id}/played`,
    { method: "POST", token: caio.token });
  assert.equal(played.json.message.playedByMe, true);
  assert.equal(played.json.message.receiptsSummary.played, 1);
  assert.equal(played.json.message.receipts[0].name, "Caio Geral");
  assert.ok(played.json.message.receipts[0].deliveredAt);
  assert.ok(played.json.message.receipts[0].playedAt);
  assert.equal(played.json.message.status, "played"); // agregado: alguém ouviu

  const pendingDuda = await call("/messages/pending", { token: duda.token });
  assert.ok(!pendingDuda.json.messages.some((m) => m.id === msg.id));
  assert.ok(pendingDuda.json.unreadSummary.count >= 1);
  const pendingCaio = await call("/messages/pending", { token: caio.token });
  assert.ok(!pendingCaio.json.messages.some((m) => m.id === msg.id));

  // Replay depois de ouvida: áudio NÃO foi apagado (nem p/ quem ouviu,
  // nem p/ o remetente ouvir a própria).
  assert.equal((await download(caio.token, msg.id)).status, 200);
  assert.equal((await download(bia.token, msg.id)).status, 200);
  // Range para player nativo buscar trecho.
  const ranged = await download(duda.token, msg.id, { Range: "bytes=0-9" });
  assert.equal(ranged.status, 206);
  assert.equal((await ranged.arrayBuffer()).byteLength, 10);

  // Já ouvida por alguém: não cancela mais.
  const cancelLate = await call(`/messages/${msg.id}/cancel`,
    { method: "POST", token: bia.token });
  assert.equal(cancelLate.status, 409);
  assert.equal(cancelLate.json.error.code, "already_played");

  // Lista do colaborador: só as dele (geral entra), com direção/filtro.
  const listCaio = await call("/messages?scope=general&direction=received",
    { token: caio.token });
  assert.ok(listCaio.json.messages.some((m) => m.id === msg.id && m.playedByMe));
  const listBiaSent = await call("/messages?direction=sent", { token: bia.token });
  assert.ok(listBiaSent.json.messages.some((m) => m.id === msg.id));

  for (const u of [op, bia, caio, duda])
    await call("/leave", { method: "POST", token: u.token });
});

test("privado colaborador->central: só a central acessa; terceiro 403", async () => {
  const op = await joinOperator();
  const eli = await join("Eli Privado");
  const terceiro = await join("Terceiro Privado");

  const sent = await sendMsg(eli.token, "to=operator&durationSec=3.26");
  assert.equal(sent.status, 201);
  const msg = sent.json.message;
  assert.equal(msg.scope, "private");
  assert.equal(msg.recipientRole, "operator");
  assert.equal(msg.durationSec, 3.3);

  // Central online é avisada ao vivo; fila pending é só recado.
  const evOp = await poll(op, op.cursor);
  assert.ok(evOp.json.events.some((e) =>
    e.type === "voice-message-pending" && e.message.id === msg.id));
  const pendingOp = await call("/messages/pending", { token: op.token });
  assert.ok(!pendingOp.json.messages.some((m) => m.id === msg.id));

  // Terceiro: não lista, não baixa, não confirma, não vê status.
  const listTerceiro = await call("/messages", { token: terceiro.token });
  assert.ok(!listTerceiro.json.messages.some((m) => m.id === msg.id));
  assert.equal((await download(terceiro.token, msg.id)).status, 403);
  assert.equal((await call(`/messages/${msg.id}/played`,
    { method: "POST", token: terceiro.token })).status, 403);
  assert.equal((await call(`/messages/${msg.id}`,
    { token: terceiro.token })).status, 403);
  const pendingTerceiro = await call("/messages/pending", { token: terceiro.token });
  assert.ok(!pendingTerceiro.json.messages.some((m) => m.id === msg.id));

  // Central ouve; remetente acompanha o receipt na lista dele.
  assert.equal((await download(op.token, msg.id)).status, 200);
  await call(`/messages/${msg.id}/played`, { method: "POST", token: op.token });
  const listEli = await call("/messages?direction=sent", { token: eli.token });
  const mine = listEli.json.messages.find((m) => m.id === msg.id);
  assert.equal(mine.receiptsSummary.played, 1);
  assert.equal(mine.receipts[0].role, "operator");

  // Colaborador para outro colaborador pelo nome: recusado com código.
  const forbidden = await sendMsg(eli.token, "to=Terceiro%20Privado");
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.error.code, "private_recipient_not_allowed");
  // Sem destino e scope inválido: 400.
  assert.equal((await sendMsg(eli.token, "")).status, 400);
  assert.equal((await sendMsg(eli.token, "scope=banana")).status, 400);

  for (const u of [op, eli, terceiro])
    await call("/leave", { method: "POST", token: u.token });
});

test("compatibilidade: POST antigo da central ?to=<nome> e offline recebe ao entrar", async () => {
  const op = await joinOperator();
  // Exatamente como o cliente antigo fazia (sem scope/durationSec).
  const sent = await sendMsg(op.token, "to=Maria%20Offline");
  assert.equal(sent.status, 201);
  assert.equal(sent.json.message.scope, "private");
  assert.equal(sent.json.message.recipient, "Maria Offline");
  assert.equal(sent.json.message.recipientRole, "collaborator");
  assert.equal(sent.json.message.durationSec, null);
  assert.equal(sent.json.message.status, "pending");

  const maria = await join("Maria Offline");
  assert.ok(!maria.pendingMessages.some((m) => m.id === sent.json.message.id));
  assert.ok(maria.unreadSummary.count >= 1);
  assert.equal((await download(maria.token, sent.json.message.id)).status, 200);
  await call(`/messages/${sent.json.message.id}/played`,
    { method: "POST", token: maria.token });
  // Replay também no privado antigo (antes o áudio era apagado ao ouvir).
  assert.equal((await download(maria.token, sent.json.message.id)).status, 200);

  // Histórico/auditoria da central: todas + CSV; colaborador não exporta.
  const all = await call("/messages?scope=private", { token: op.token });
  assert.ok(all.json.messages.some((m) => m.id === sent.json.message.id));
  assert.ok(all.json.total >= 1);
  const csv = await fetch(`${base}/messages?format=csv`,
    { headers: { Authorization: `Bearer ${op.token}` } });
  assert.equal(csv.status, 200);
  const csvText = await csv.text();
  assert.match(csvText, /remetente;papel_remetente;escopo;destinatario;duracao_seg/);
  assert.match(csvText, /Maria Offline/);
  const csvForbidden = await fetch(`${base}/messages?format=csv`,
    { headers: { Authorization: `Bearer ${maria.token}` } });
  assert.equal(csvForbidden.status, 403);

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: maria.token });
});

test("cancelar pelo remetente enquanto ninguém ouviu avisa e tira da fila", async () => {
  const fabio = await join("Fabio Cancela");
  const gabi = await join("Gabi Cancela");
  const sent = await sendMsg(fabio.token, "scope=general");
  const id = sent.json.message.id;

  // Gabi baixa (delivered) mas não ouve: ainda cancela.
  assert.equal((await download(gabi.token, id)).status, 200);
  const cancelled = await call(`/messages/${id}/cancel`,
    { method: "POST", token: fabio.token });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.message.status, "cancelled");
  assert.equal(cancelled.json.message.audioAvailable, false);

  const evGabi = await poll(gabi, gabi.cursor);
  assert.ok(evGabi.json.events.some((e) =>
    e.type === "voice-message-cancelled" && e.message.id === id));
  const pending = await call("/messages/pending", { token: gabi.token });
  assert.ok(!pending.json.messages.some((m) => m.id === id));
  assert.equal((await download(gabi.token, id)).status, 410);

  await call("/leave", { method: "POST", token: fabio.token });
  await call("/leave", { method: "POST", token: gabi.token });
});

test("mensagem antiga no state.json (pré-1.8) continua legível", async () => {
  // Grava direto no state.json um registro no formato antigo (sem
  // scope/receipts/sender.role) + o arquivo de áudio, como um deploy
  // sobre dados existentes encontraria.
  const stateFile = path.join(dataDir, "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  fs.mkdirSync(path.join(dataDir, "messages"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "messages", "antiga-1.webm"), fakeWebm());
  const now = new Date();
  state.messages.push({
    id: "antiga-1",
    sender: { id: "op-antigo", name: "Central" },
    recipient: "Heitor Antigo", recipientNormalized: "heitor antigo",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
    sizeBytes: 68, mime: "audio/webm", status: "pending",
    deliveredAt: null, playedAt: null, cancelledAt: null, expiredAt: null,
    file: "antiga-1.webm",
  }, {
    id: "antiga-2", // já ouvida no formato antigo: áudio apagado na época
    sender: { id: "op-antigo", name: "Central" },
    recipient: "Heitor Antigo", recipientNormalized: "heitor antigo",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
    sizeBytes: 68, mime: "audio/webm", status: "played",
    deliveredAt: now.toISOString(), playedAt: now.toISOString(),
    cancelledAt: null, expiredAt: null, file: null,
  });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

  const heitor = await join("Heitor Antigo");
  assert.ok(!heitor.pendingMessages.some((m) => m.id === "antiga-1"));
  assert.ok(heitor.unreadSummary.count >= 1);
  assert.ok(!heitor.pendingMessages.some((m) => m.id === "antiga-2"));
  assert.equal((await download(heitor.token, "antiga-1")).status, 200);
  const played = await call("/messages/antiga-1/played",
    { method: "POST", token: heitor.token });
  assert.equal(played.json.message.scope, "private");
  assert.equal(played.json.message.receiptsSummary.played, 1);

  const op = await joinOperator();
  const old2 = await call("/messages/antiga-2", { token: op.token });
  assert.equal(old2.json.message.status, "played");
  assert.equal(old2.json.message.audioAvailable, false);
  assert.equal(old2.json.message.receipts[0].name, "Heitor Antigo"); // sintetizado

  await call("/leave", { method: "POST", token: heitor.token });
  await call("/leave", { method: "POST", token: op.token });
});

test("outra central não baixa áudio de privado alheio (só metadados)", async () => {
  const opA = await joinOperator("Central A");
  const opB = await joinOperator("Central B");
  const sent = await sendMsg(opA.token, "to=Lia%20Isolada");
  const id = sent.json.message.id;
  assert.equal((await download(opB.token, id)).status, 403);
  assert.equal((await call(`/messages/${id}`, { token: opB.token })).status, 403);
  const audit = await call("/messages?scope=private", { token: opB.token });
  assert.ok(audit.json.messages.some((m) => m.id === id)); // metadados sim
  assert.equal((await download(opA.token, id)).status, 200); // remetente sim
  await call(`/messages/${id}/cancel`, { method: "POST", token: opA.token });
  await call("/leave", { method: "POST", token: opA.token });
  await call("/leave", { method: "POST", token: opB.token });
});

test("modo message: geral ao vivo recusado, chamadas funcionam; hybrid reativa o geral", async () => {
  const op = await joinOperator();
  const ivan = await join("Ivan Modo");

  // PTT geral não concede, com código próprio (contrato granted preservado).
  const ptt = await call("/ptt/start", { method: "POST", token: ivan.token });
  assert.equal(ptt.json.granted, false);
  assert.equal(ptt.json.code, "live_disabled");
  assert.equal(ptt.json.communicationMode, "message");

  // Chamada privada legada funciona no modo message (chamadas ligadas).
  const callPrivate = await call("/calls/private", { method: "POST",
    token: op.token, body: { targetId: ivan.user.id } });
  assert.equal(callPrivate.status, 201);
  assert.equal(callPrivate.json.call.type, "individual");
  assert.equal(callPrivate.json.call.target.id, ivan.user.id);
  await call(`/calls/${callPrivate.json.call.id}/end`,
    { method: "POST", token: op.token });

  // Upgrade do canal de áudio permitido para chamada (101).
  const upgradeOk = await new Promise((resolve) => {
    const req = http.request({
      host: "localhost", port, path: "/api/v1/audio",
      headers: { Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13" },
    });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on("response", (res) => resolve(res.statusCode));
    req.on("error", () => resolve(0));
    req.end();
  });
  assert.equal(upgradeOk, 101);

  // SENTINELA_CALLS=0 desliga as chamadas; o canal continua aberto
  // p/ o quase ao vivo (v1.5.0), que só fecha com SENTINELA_NEAR_LIVE=0.
  const tryUpgrade = () => new Promise((resolve) => {
    const req = http.request({
      host: "localhost", port, path: "/api/v1/audio",
      headers: { Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13" },
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, data }));
    });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, data: "" }); });
    req.on("error", () => resolve({ status: 0, data: "" }));
    req.end();
  });
  process.env.SENTINELA_CALLS = "0";
  try {
    const config = await call("/config");
    assert.equal(config.json.features.groupCall, false);
    assert.equal(config.json.features.privateCall, false);
    assert.equal(config.json.features.liveAudio, false);
    assert.equal(config.json.features.nearLive, true);
    assert.equal(config.json.audio.enabled, true); // canal p/ quase ao vivo
    assert.equal(config.json.audio.forNearLive, true);
    assert.equal((await tryUpgrade()).status, 101);
    assert.deepEqual(config.json.clientGuidance.calls, { group: false, individual: false, autoJoinListen: false, toggleTalk: false,
      selectableParticipants: false, busyStatus: false, callWaiting: false,
      operatorInterrupt: false, busyRecado: false, privateCallRing: false,
      privateCallRingTimeoutMs: 30000, declarePrivateCallRingCapability: true,
      ringAcceptReject: false, offerRecadoOnRejectOrTimeout: false,
      privateCallFullDuplex: false, individualAudioMode: "push-to-talk",
      groupAudioMode: "push-to-talk", groupPushToTalk: true,
      openMicOnIndividualAccept: false, missedCallNotice: false,
      missedCallNoticeKind: "missed-call" });
    for (const f of ["selectableGroupCall", "busyStatus", "callWaiting",
        "operatorInterrupt", "busyRecado"])
      assert.equal(config.json.features[f], false, f);
    const group = await call("/calls/group", { method: "POST", token: ivan.token });
    assert.equal(group.status, 403);
    assert.equal(group.json.error.code, "calls_disabled");
    // Sem chamadas E sem quase ao vivo: canal fecha de vez.
    process.env.SENTINELA_NEAR_LIVE = "0";
    try {
      const off = await call("/config");
      assert.equal(off.json.features.nearLive, false);
      assert.equal(off.json.audio.enabled, false);
      const upgrade = await tryUpgrade();
      assert.equal(upgrade.status, 403);
      assert.match(upgrade.data, /live_disabled/);
    } finally {
      delete process.env.SENTINELA_NEAR_LIVE;
    }
  } finally {
    delete process.env.SENTINELA_CALLS;
  }

  // Virar a chave no servidor reativa o geral ao vivo p/ o mesmo cliente.
  process.env.SENTINELA_MODE = "hybrid";
  try {
    const config = await call("/config");
    assert.equal(config.json.communicationMode, "hybrid");
    assert.equal(config.json.features.liveAudio, true);
    assert.equal(config.json.features.privateCalls, true);
    assert.equal(config.json.features.groupCall, true);
    assert.equal(config.json.audio.forGeneralLive, true);
    assert.equal(config.json.clientGuidance.primaryAction, "push-to-talk");
    const ptt2 = await call("/ptt/start", { method: "POST", token: ivan.token });
    assert.equal(ptt2.json.granted, true);
    await call("/ptt/stop", { method: "POST", token: ivan.token });
    // Mensagens continuam funcionando no hybrid.
    const sent = await sendMsg(ivan.token, "scope=general");
    assert.equal(sent.status, 201);
  } finally {
    delete process.env.SENTINELA_MODE;
  }
  const back = await call("/config");
  assert.equal(back.json.communicationMode, "message");

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: ivan.token });
});
