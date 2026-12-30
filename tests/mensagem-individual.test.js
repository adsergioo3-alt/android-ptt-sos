// Mensagem individual central<->colaborador (v1.9.0): ligar só se
// necessário. Isolamento nos dois sentidos, offline/ocupado sem
// autoplay, online livre com entrega live e recado separado.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.ROOM_PIN;
delete process.env.SENTINELA_MISSED_MESSAGE_AUTOPLAY;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-individual-"));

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
const joinOperator = async (name = "Central Individual") =>
  (await call("/join", { method: "POST",
    body: { name, role: "operator",
      password: "senha-teste-operador" } })).json;
const poll = (user, cursor = user.cursor) =>
  call(`/events/poll?cursor=${cursor}&timeout=1`, { token: user.token });
const leaveAll = async (users) => {
  for (const u of users)
    await call("/leave", { method: "POST", token: u.token });
};

test("config anuncia mensagem individual a partir de Chamadas", async () => {
  const config = (await call("/config")).json;
  assert.equal(config.version, "1.12.0");
  assert.equal(config.features.privateMessages, true);
  assert.equal(config.features.individualMessage, true);
  assert.equal(config.features.privateMessageFromCalls, true);
  assert.equal(config.clientGuidance.messages.individualMessage, true);
  assert.equal(
    config.clientGuidance.messages.individualMessageScope,
    "operator-collaborator");
});

test("central -> colaborador online livre: live isolada; resposta -> central", async () => {
  const op = await joinOperator();
  const lia = await join("Lia Individual");
  const terceiro = await join("Teo Terceiro Individual");

  const sent = await sendMsg(op.token, "to=Lia%20Individual");
  assert.equal(sent.status, 201);
  assert.equal(sent.json.message.scope, "private");
  assert.equal(sent.json.message.recipient, "Lia Individual");
  assert.equal(sent.json.message.recipientRole, "collaborator");

  const evLia = await poll(lia);
  const live = evLia.json.events.find((e) =>
    e.type === "voice-message-pending" &&
    e.message.id === sent.json.message.id);
  assert.ok(live);
  assert.equal(live.message.delivery, "live");
  assert.equal(live.message.autoplayEligible, true);

  const evTerceiro = await poll(terceiro);
  assert.ok(!evTerceiro.json.events.some((e) =>
    e.message?.id === sent.json.message.id));
  const listTerceiro = await call("/messages", { token: terceiro.token });
  assert.ok(!listTerceiro.json.messages.some(
    (m) => m.id === sent.json.message.id));
  const downloadTerceiro = await fetch(
    `${base}/messages/${sent.json.message.id}/audio`,
    { headers: { Authorization: `Bearer ${terceiro.token}` } });
  assert.equal(downloadTerceiro.status, 403);

  const reply = await sendMsg(lia.token, "to=operator");
  assert.equal(reply.status, 201);
  assert.equal(reply.json.message.scope, "private");
  assert.equal(reply.json.message.recipientRole, "operator");
  const evOp = await poll(op);
  const replyEv = evOp.json.events.find((e) =>
    e.type === "voice-message-pending" &&
    e.message.id === reply.json.message.id);
  assert.ok(replyEv);
  assert.equal(replyEv.message.delivery, "live");
  const evTerceiro2 = await poll(terceiro, evTerceiro.json.cursor);
  assert.ok(!evTerceiro2.json.events.some((e) =>
    e.message?.id === reply.json.message.id));

  await leaveAll([op, lia, terceiro]);
});

test("offline/ocupado: individual perdida não toca; recado toca ao entrar", async () => {
  const op = await joinOperator("Central Individual Offline");
  const normal = await sendMsg(op.token, "to=Nina%20Individual");
  const recado = await sendMsg(op.token, "to=Nina%20Individual&recado=1");
  assert.equal(normal.status, 201);
  assert.equal(recado.status, 201);

  const nina = await join("Nina Individual");
  assert.deepEqual(nina.pendingMessages.map((m) => m.id),
    [recado.json.message.id]);
  assert.equal(nina.unreadSummary.count, 1);

  // Ocupada em grupo: individual da central chega missed, sem autoplay.
  const par = await join("Par Individual");
  const started = await call("/calls/group",
    { method: "POST", token: par.token,
      body: { participantIds: [nina.user.id] } });
  assert.equal(started.status, 201);
  const busySent = await sendMsg(op.token, "to=Nina%20Individual");
  assert.equal(busySent.status, 201);
  const evNina = await poll(nina);
  const missed = evNina.json.events.find((e) =>
    e.type === "voice-message-pending" &&
    e.message.id === busySent.json.message.id);
  assert.ok(missed);
  assert.equal(missed.message.delivery, "missed");
  assert.equal(missed.message.autoplayEligible, false);
  await call(`/calls/${started.json.call.id}/end`,
    { method: "POST", token: par.token });
  const pending = await call("/messages/pending", { token: nina.token });
  assert.ok(!pending.json.messages.some(
    (m) => m.id === busySent.json.message.id));
  assert.ok(pending.json.messages.some(
    (m) => m.id === recado.json.message.id));

  await leaveAll([op, nina, par]);
});

test("web e Android: Mensagem discreta no card, principal simples", () => {
  const app = fs.readFileSync(
    path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(app, /function canIndividualMessage/);
  assert.match(app, /msgBtn\.textContent = "Mensagem"/);
  assert.match(app, /recadoBtn\.textContent = "Recado"/);
  assert.match(app, /armIndividualMessage\(u\)/);
  assert.match(app, /mensagem individual para/);
  assert.match(app, /dest\.scope === "private" \? "FALAR" : "FALAR GERAL"/);

  const main = fs.readFileSync(path.join(__dirname, "..", "..",
    "sentinela-xp-android", "app", "src", "main", "java", "br",
    "com", "sentinela", "ptt", "MainActivity.kt"), "utf8");
  assert.match(main, /text = "Mensagem"/);
  assert.match(main, /text = "Recado"/);
  assert.match(main, /armarMensagemIndividual\(nome, papel, grupos\)/);
  assert.match(main, /Mensagem individual p\/ \$nome/);
  assert.match(main, /estado\.destino != "general" -> "FALAR"/);
});

test("seletor de mensagem individual pega pessoas da sala sem duplicar", () => {
  const app = fs.readFileSync(
    path.join(__dirname, "..", "public", "app.js"), "utf8");
  const html = fs.readFileSync(
    path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.match(html, /<select id="messageToSelect"/);
  assert.match(html, /Escolher pessoa/);
  assert.doesNotMatch(html, /id="messageTo"/);
  assert.match(app, /function contactList\(\)/);
  assert.match(app, /function renderIndividualMessageSelect/);
  assert.match(app, /canIndividualMessage\(u\) && inSelectedGroup\(u\)/);
  assert.match(app, /u\.offline \? "Fora" : isBusyUser\(u\) \? "Ocupado" : "Livre"/);
  assert.match(app, /\$\("messageToSelect"\)\.addEventListener\("change"/);
  assert.match(app, /renderIndividualMessageSelect\(contacts\)/);

  const main = fs.readFileSync(path.join(__dirname, "..", "..",
    "sentinela-xp-android", "app", "src", "main", "java", "br",
    "com", "sentinela", "ptt", "MainActivity.kt"), "utf8");
  assert.match(main, /seletorMensagemIndividual/);
  assert.match(main, /Escolher pessoa/);
  assert.match(main, /distinctBy/);
  assert.match(main, /"Fora"|"Ocupado"|"Livre"/);
});
