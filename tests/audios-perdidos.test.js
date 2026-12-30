// Áudios perdidos (v1.8.0): mensagem normal que chegou offline,
// fora da sala ou durante chamada NÃO toca automática ao voltar,
// mesmo recente. Online e livre ouve na hora. Recado intencional
// da central continua tocando ao entrar.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.ROOM_PIN;
delete process.env.SENTINELA_MISSED_MESSAGE_AUTOPLAY;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-perdidos-"));

let base, server;
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  base = `http://localhost:${server.address().port}/api/v1`;
});
after(() => server.close());

async function call(pathname, { method = "GET", token, body } = {}) {
  const r = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function sendMsg(token, query) {
  const r = await fetch(`${base}/messages?${query}`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm",
      Authorization: `Bearer ${token}` },
    body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(64)]),
  });
  return { status: r.status, json: await r.json() };
}
const join = async (name) =>
  (await call("/join", { method: "POST", body: { name } })).json;
const joinOperator = async (name = "Central Perdidos") =>
  (await call("/join", { method: "POST",
    body: { name, role: "operator",
      password: "senha-teste-operador" } })).json;
const poll = (user, cursor = user.cursor) =>
  call(`/events/poll?cursor=${cursor}&timeout=1`, { token: user.token });
const leaveAll = async (users) => {
  for (const u of users)
    await call("/leave", { method: "POST", token: u.token });
};

test("config manda a regra: perdido não toca, ao vivo e recado tocam", async () => {
  const config = (await call("/config")).json;
  assert.equal(config.version, "1.11.0");
  assert.equal(config.features.missedMessageAutoplay, false);
  assert.equal(config.features.liveMessageAutoplay, true);
  assert.equal(config.features.recadoAutoplay, true);
  assert.equal(config.features.unreadSummary, true);
  assert.equal(config.clientGuidance.messages.missedMessageAutoplay, false);
  assert.equal(config.clientGuidance.messages.autoplayMissedMessages, false);
  assert.equal(config.messageAutoplay.missedMessageAutoplay, false);
  assert.equal(config.voiceMessage.missedAutoplay, false);
});

test("offline recente: fora do pending, no unreadSummary, manual; recado toca", async () => {
  const op = await joinOperator();
  const normal = await sendMsg(op.token, "to=Lia%20Perdida");
  const recado = await sendMsg(op.token, "to=Lia%20Perdida&recado=1");
  assert.equal(normal.status, 201);
  assert.equal(recado.status, 201);

  const lia = await join("Lia Perdida");
  assert.deepEqual(lia.pendingMessages.map((m) => m.id),
    [recado.json.message.id]);
  assert.equal(lia.pendingMessages[0].autoplayEligible, true);
  assert.equal(lia.unreadSummary.count, 1);
  assert.deepEqual(lia.unreadSummary.senders,
    [{ name: "Central Perdidos", role: "operator", count: 1 }]);
  assert.equal(lia.unreadSummary.recentCount, 1);
  assert.equal(lia.expiredSummary.count, 0);

  const pending = await call("/messages/pending", { token: lia.token });
  assert.deepEqual(pending.json.messages.map((m) => m.id),
    [recado.json.message.id]);
  assert.equal(pending.json.unreadSummary.count, 1);

  const list = await call("/messages", { token: lia.token });
  const item = list.json.messages.find(
    (m) => m.id === normal.json.message.id);
  assert.equal(item.autoplayEligible, false);
  assert.equal(item.myStatus, "nova");
  assert.equal(item.audioAvailable, true);
  assert.equal(list.json.unreadSummary.count, 1);

  // Manual continua funcionando e limpa o resumo.
  const download = await fetch(
    `${base}/messages/${normal.json.message.id}/audio`,
    { headers: { Authorization: `Bearer ${lia.token}` } });
  assert.equal(download.status, 200);
  await download.arrayBuffer();
  await call(`/messages/${normal.json.message.id}/played`,
    { method: "POST", token: lia.token });
  const afterPlayed = await call("/messages/pending",
    { token: lia.token });
  assert.equal(afterPlayed.json.unreadSummary.count, 0);
  assert.deepEqual(afterPlayed.json.messages.map((m) => m.id),
    [recado.json.message.id]);

  await leaveAll([op, lia]);
});

test("online e livre ouve na hora: evento live com janela curta", async () => {
  const op = await joinOperator("Central Ao Vivo");
  const bia = await join("Bia Ao Vivo");
  const sent = await sendMsg(op.token, "to=Bia%20Ao%20Vivo");
  assert.equal(sent.status, 201);
  const ev = await poll(bia);
  const msgEv = ev.json.events.find((e) =>
    e.type === "voice-message-pending" &&
    e.message.id === sent.json.message.id);
  assert.ok(msgEv);
  assert.equal(msgEv.message.delivery, "live");
  assert.equal(msgEv.message.liveDelivery, true);
  assert.equal(msgEv.message.missed, false);
  assert.equal(msgEv.message.autoplayEligible, true);
  assert.ok(Date.parse(msgEv.message.autoplayUntil) > Date.now());
  await leaveAll([op, bia]);
});

test("ocupado em chamada: aviso missed sem autoplay e não toca ao sair", async () => {
  const a = await join("Ana Ocupada Perdido");
  const b = await join("Beto Ocupado Perdido");
  const started = await call("/calls/group",
    { method: "POST", token: a.token,
      body: { participantIds: [b.user.id] } });
  assert.equal(started.status, 201);
  const callId = started.json.call.id;

  const c = await join("Caio Livre Perdido");
  const sent = await sendMsg(c.token, "scope=general");
  assert.equal(sent.status, 201);
  const evB = await poll(b);
  const msgEv = evB.json.events.find((e) =>
    e.type === "voice-message-pending" &&
    e.message.id === sent.json.message.id);
  assert.ok(msgEv);
  assert.equal(msgEv.message.delivery, "missed");
  assert.equal(msgEv.message.missed, true);
  assert.equal(msgEv.message.autoplayEligible, false);
  assert.equal(msgEv.message.autoplayUntil, null);

  const ended = await call(`/calls/${callId}/end`,
    { method: "POST", token: a.token });
  assert.equal(ended.status, 200);
  const evAfter = await poll(b, evB.json.cursor);
  const pendingEv = evAfter.json.events.find((e) =>
    e.type === "voice-messages-pending");
  assert.ok(pendingEv);
  assert.ok(!pendingEv.messages.some(
    (m) => m.id === sent.json.message.id));
  assert.ok(pendingEv.unreadSummary.count >= 1);

  const pending = await call("/messages/pending", { token: b.token });
  assert.ok(!pending.json.messages.some(
    (m) => m.id === sent.json.message.id));
  assert.ok(pending.json.unreadSummary.count >= 1);

  await leaveAll([a, b, c]);
});

test("clientes têm defesa: pendente só recado, live com janela, fila cai na chamada", () => {
  const app = fs.readFileSync(
    path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(app, /missedMessageAutoplayEnabled/);
  assert.match(app, /source === "live"/);
  assert.match(app, /autoplayUntil/);
  assert.match(app, /roomEnteredAt/);
  assert.match(app, /dropQueuedNormalMessages\("chamada iniciada"\)/);
  assert.match(app, /showUnreadSummary/);
  assert.match(app, /enqueueVoiceMessages\(\[ev\.message\], \{ source: "live" \}\)/);

  const android = fs.readFileSync(path.join(__dirname, "..", "..",
    "sentinela-xp-android", "app", "src", "main", "java", "br",
    "com", "sentinela", "ptt", "RadioEngine.kt"), "utf8");
  assert.match(android, /autoplayPerdidas/);
  assert.match(android, /entrouNaSalaEmMs/);
  assert.match(android, /aplicarResumoNaoOuvidas/);
  assert.match(android, /descartarFilaNormal\("chamada iniciada"\)/);
  assert.match(android, /enfileirarMensagem\(mensagem, source = "live"\)/);

  const layout = fs.readFileSync(path.join(__dirname, "..", "..",
    "sentinela-xp-android", "app", "src", "main", "res", "layout",
    "activity_main.xml"), "utf8");
  assert.match(layout, /FALAR GERAL/);
  assert.match(layout, /android:text="CHAMADAS"/);
  assert.match(layout, /telaChamadas/);
  assert.match(layout, /Mensagens recentes/);
  assert.doesNotMatch(layout, /TOQUE P\/ FALAR/);
  const main = fs.readFileSync(path.join(__dirname, "..", "..",
    "sentinela-xp-android", "app", "src", "main", "java", "br",
    "com", "sentinela", "ptt", "MainActivity.kt"), "utf8");
  assert.match(main, /text = "Ligar"/);
  assert.doesNotMatch(main, /text = "Privado"/);
  assert.match(main, /selecionadosGrupo/);
});
