// v1.3.0: grupo selecionável, vários grupos, ocupado/call-waiting,
// recado ao ocupado represado, central interrompendo qualquer
// chamada (join/pull/grupo/privada legada), gerenciar participantes,
// auditoria e web com a cara do app. Colaborador nunca interrompe.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.SENTINELA_MODE;
delete process.env.SENTINELA_CALLS;
delete process.env.ROOM_PIN;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-interrupcao-"));

let base, port, server;
before(async () => {
  server = require("../src/server");
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
  base = `http://localhost:${port}/api/v1`;
});
after(() => server.close());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(pathname, { method = "GET", token, body } = {}) {
  const r = await fetch(base + pathname, {
    method,
    headers: { "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const join = async (name) =>
  (await call("/join", { method: "POST", body: { name } })).json;
const joinOperator = async (name = "Central Teste") =>
  (await call("/join", { method: "POST",
    body: { name, role: "operator", password: "senha-teste-operador" } })).json;
async function poll(user) {
  const r = await call(`/events/poll?cursor=${user.cursor}&timeout=0.3`,
    { token: user.token });
  user.cursor = r.json.cursor;
  return r.json.events;
}
const leaveAll = async (users) => {
  for (const u of users) await call("/leave", { method: "POST", token: u.token });
};
const current = async (user) =>
  (await call("/calls/current", { token: user.token })).json.call;
async function sendMsg(token, query) {
  const r = await fetch(`${base}/messages?${query}`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", Authorization: `Bearer ${token}` },
    body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]),
  });
  return { status: r.status, json: await r.json() };
}

// Cliente WebSocket mínimo p/ provar isolamento de áudio.
function encodeClientFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) { header = Buffer.alloc(2); header[1] = 0x80 | data.length; }
  else {
    header = Buffer.alloc(4); header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}
class WsClient {
  constructor() { this.messages = []; this.buffer = Buffer.alloc(0); }
  static connect() {
    return new Promise((resolve, reject) => {
      const client = new WsClient();
      const socket = net.connect(port, "localhost");
      client.socket = socket;
      let handshake = Buffer.alloc(0), upgraded = false;
      socket.on("connect", () => socket.write(
        "GET /api/v1/audio HTTP/1.1\r\n" + `Host: localhost:${port}\r\n` +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
        "Sec-WebSocket-Version: 13\r\n\r\n"));
      socket.on("data", (chunk) => {
        if (!upgraded) {
          handshake = Buffer.concat([handshake, chunk]);
          const idx = handshake.indexOf("\r\n\r\n");
          if (idx < 0) return;
          if (!handshake.subarray(0, idx).toString("latin1").includes("101"))
            return reject(new Error("upgrade recusado"));
          upgraded = true;
          client._onData(handshake.subarray(idx + 4));
          return resolve(client);
        }
        client._onData(chunk);
      });
      socket.on("error", (err) => { if (!upgraded) reject(err); });
    });
  }
  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, offset = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2)); offset = 10;
      }
      if (buf.length < offset + len) return;
      const payload = buf.subarray(offset, offset + len);
      this.buffer = buf.subarray(offset + len);
      if (opcode === 0x1) this.messages.push({ kind: "text", data: JSON.parse(payload.toString("utf8")) });
      else if (opcode === 0x2) this.messages.push({ kind: "binary", data: Buffer.from(payload) });
      else if (opcode === 0x9) this.socket.write(encodeClientFrame(0xa, payload));
    }
  }
  binaries() { return this.messages.filter((m) => m.kind === "binary"); }
  texts(type) { return this.messages.filter((m) => m.kind === "text" && m.data.type === type); }
  sendText(obj) { this.socket.write(encodeClientFrame(0x1, JSON.stringify(obj))); }
  sendBinary(buf) { this.socket.write(encodeClientFrame(0x2, buf)); }
  async auth(token) {
    this.sendText({ type: "auth", token });
    for (let i = 0; i < 50 && !this.texts("ready").length; i++) await sleep(50);
    assert.ok(this.texts("ready").length, "ready do canal de áudio");
  }
  close() { try { this.socket.destroy(); } catch {} }
}
const pcmFrame = () => {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) buf.writeInt16LE(1000, i * 2);
  return buf;
};

test("config v1.3.0: features/guidance novas e busy sem revelar participantes", async () => {
  const { json } = await call("/config");
  assert.equal(json.version, "1.3.3");
  assert.equal(json.protocolVersion, 2);
  for (const f of ["selectableGroupCall", "busyStatus", "callWaiting",
      "operatorInterrupt", "busyRecado"])
    assert.equal(json.features[f], true, f);
  for (const f of ["selectableParticipants", "busyStatus", "callWaiting",
      "operatorInterrupt", "busyRecado"])
    assert.equal(json.clientGuidance.calls[f], true, f);

  const a = await join("Ana Busy");
  const b = await join("Bia Busy");
  const c = await join("Caio Busy");
  await call("/calls/individual", { method: "POST", token: a.token, body: { toId: b.user.id } });
  const presence = await call("/presence", { token: c.token });
  const seenA = presence.json.online.find((u) => u.id === a.user.id);
  assert.equal(seenA.busy, true);
  assert.equal(seenA.status, "private");
  assert.equal(seenA.participants, undefined);
  assert.equal(presence.json.online.find((u) => u.id === c.user.id).busy, false);
  await leaveAll([a, b, c]);
});

test("grupo só escolhidos: não escolhido isolado de eventos e áudio", async () => {
  const a = await join("Ana Seletiva");
  const b = await join("Bia Seletiva");
  const c = await join("Caio Fora");
  const d = await join("Duda Fora");
  const ws = {};
  for (const [key, u] of Object.entries({ a, b, c, d })) {
    ws[key] = await WsClient.connect();
    await ws[key].auth(u.token);
  }
  const started = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id, "id-inexistente"] } });
  assert.equal(started.status, 201);
  assert.deepEqual(started.json.call.participants.map((u) => u.id).sort(),
    [a.user.id, b.user.id].sort());
  assert.deepEqual(started.json.call.selectedParticipantIds,
    [a.user.id, b.user.id, "id-inexistente"]);
  assert.deepEqual(started.json.unavailableParticipantIds, ["id-inexistente"]);
  assert.deepEqual(started.json.busyParticipants, []);
  assert.equal(started.json.canLeaveRecado, false);
  const groupId = started.json.call.id;

  assert.ok((await poll(b)).some((e) => e.type === "call-started" && e.call.id === groupId));
  for (const u of [c, d]) {
    assert.equal(await current(u), null);
    assert.ok(!(await poll(u)).some((e) => e.type.startsWith("call-")));
  }
  // Áudio só p/ escolhidos.
  await call(`/calls/${groupId}/ptt/start`, { method: "POST", token: a.token });
  for (let i = 0; i < 3; i++) ws.a.sendBinary(pcmFrame());
  await sleep(250);
  await call(`/calls/${groupId}/ptt/stop`, { method: "POST", token: a.token });
  assert.equal(ws.b.binaries().length, 3);
  assert.equal(ws.c.binaries().length, 0);
  assert.equal(ws.d.binaries().length, 0);
  assert.equal(ws.c.texts("tx-start").length, 0);
  // Não escolhido segue mensagem: geral chega p/ ele.
  const msg = await sendMsg(c.token, "scope=general");
  assert.equal(msg.status, 201);
  assert.ok((await poll(d)).some((e) => e.type === "voice-message-pending"));

  await call(`/calls/${groupId}/end`, { method: "POST", token: a.token });
  for (const w of Object.values(ws)) w.close();
  await leaveAll([a, b, c, d]);
});

test("vários grupos; não convidado 409; central entra no existente", async () => {
  const a = await join("Ana Multi");
  const b = await join("Bia Multi");
  const c = await join("Caio Multi");
  const d = await join("Duda Multi");
  const e = await join("Eli Multi");
  const op = await joinOperator("Central Multi");
  const g1 = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id] } });
  const g2 = await call("/calls/group", { method: "POST", token: c.token,
    body: { participantIds: [d.user.id] } });
  assert.equal(g1.status, 201);
  assert.equal(g2.status, 201);
  assert.notEqual(g1.json.call.id, g2.json.call.id);
  assert.equal((await current(a)).id, g1.json.call.id);
  assert.equal((await current(c)).id, g2.json.call.id);

  // Sem lista e não convidado: não entra à força.
  const denied = await call("/calls/group", { method: "POST", token: e.token });
  assert.equal(denied.status, 409);
  assert.equal(denied.json.error.code, "group_in_progress");
  assert.equal(denied.json.busy, true);
  assert.equal(await current(e), null);
  // Com lista, cria o próprio grupo (solo).
  const solo = await call("/calls/group", { method: "POST", token: e.token,
    body: { participantIds: [] } });
  assert.equal(solo.status, 201);
  assert.equal(solo.json.call.participants.length, 1);
  await call(`/calls/${solo.json.call.id}/end`, { method: "POST", token: e.token });

  // Central sem lista entra/interrompe o grupo mais antigo.
  const joined = await call("/calls/group", { method: "POST", token: op.token });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.call.id, g1.json.call.id);
  assert.equal(joined.json.interrupted, true);
  assert.equal(joined.json.mode, "join");
  assert.ok((await poll(a)).some((ev) =>
    ev.type === "call-interrupted" && ev.mode === "join"));
  await leaveAll([a, b, c, d, e, op]);
});

test("gerenciar participantes: adicionar livre/ocupado, remover, permissões", async () => {
  const a = await join("Ana Gestora");
  const b = await join("Bia Gestora");
  const c = await join("Caio Gestor");
  const d = await join("Duda Gestora");
  const e = await join("Eli Gestor");
  const op = await joinOperator("Central Gestora");
  const g = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id] } });
  const groupId = g.json.call.id;
  await call("/calls/individual", { method: "POST", token: d.token, body: { toId: e.user.id } });
  await poll(a); await poll(b); await poll(c); await poll(d); await poll(e);

  // Adicionar livre: entra ouvindo.
  const added = await call(`/calls/${groupId}/participants`,
    { method: "POST", token: a.token, body: { addIds: [c.user.id] } });
  assert.equal(added.status, 200);
  assert.ok(added.json.call.participants.some((u) => u.id === c.user.id));
  assert.ok((await poll(c)).some((ev) => ev.type === "call-started" && ev.call.id === groupId));
  assert.ok((await poll(b)).some((ev) => ev.type === "call-updated"));

  // Adicionar ocupado sendo colaboradora: busy + call-waiting, não entra.
  const busyAdd = await call(`/calls/${groupId}/participants`,
    { method: "POST", token: a.token, body: { addIds: [d.user.id] } });
  assert.equal(busyAdd.json.busyParticipants[0].id, d.user.id);
  assert.equal(busyAdd.json.canLeaveRecado, true);
  assert.ok(!(await current(d)).participants.some((u) => u.id === a.user.id));
  const waiting = (await poll(d)).find((ev) => ev.type === "call-waiting");
  assert.ok(waiting);
  assert.equal(waiting.kind, "group");
  assert.equal(waiting.callId, groupId);
  assert.match(waiting.message, /está chamando/);

  // Quem não gerencia e remover a si mesmo: recusado.
  const forbidden = await call(`/calls/${groupId}/participants`,
    { method: "POST", token: b.token, body: { addIds: [e.user.id] } });
  assert.deepEqual([forbidden.status, forbidden.json.error.code],
    [403, "participants_not_allowed"]);
  const selfRemove = await call(`/calls/${groupId}/participants`,
    { method: "POST", token: a.token, body: { removeIds: [a.user.id] } });
  assert.deepEqual([selfRemove.status, selfRemove.json.error.code],
    [400, "cannot_remove_self"]);

  // Remover: sai com reason removed, grupo continua.
  const removed = await call(`/calls/${groupId}/participants`,
    { method: "POST", token: a.token, body: { removeIds: [b.user.id] } });
  assert.ok(!removed.json.call.participants.some((u) => u.id === b.user.id));
  assert.equal(await current(b), null);
  assert.ok((await poll(b)).some((ev) =>
    ev.type === "call-ended" && ev.reason === "removed" && ev.groupContinues));

  // Central gerencia grupo alheio e puxa ocupado p/ dentro.
  const pulled = await call(`/calls/${groupId}/participants`,
    { method: "POST", token: op.token, body: { addIds: [d.user.id] } });
  assert.equal(pulled.status, 200);
  assert.ok(pulled.json.call.participants.some((u) => u.id === d.user.id));
  assert.equal(pulled.json.interruptedParticipants[0].id, d.user.id);
  assert.equal(await current(e), null); // individual anterior encerrou
  assert.ok((await poll(d)).some((ev) =>
    ev.type === "call-interrupted" && ev.mode === "pull"));
  await leaveAll([a, b, c, d, e, op]);
});

test("ocupado colaborador: 409 + call-waiting, urgent não interrompe, recado represado", async () => {
  const a = await join("Ana Ocupada");
  const b = await join("Bia Ocupada");
  const c = await join("Caio Chamando");
  const d = await join("Duda Terceira");
  const ind = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  await poll(a); await poll(b); await poll(c); await poll(d);

  const busy = await call("/calls/individual",
    { method: "POST", token: c.token, body: { toId: a.user.id, urgent: true, interrupt: true } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error.code, "target_busy");
  assert.equal(busy.json.busy, true);
  assert.equal(busy.json.target.id, a.user.id);
  assert.equal(busy.json.target.busy, true);
  assert.equal(busy.json.canLeaveRecado, true);
  assert.equal(busy.json.error.canLeaveRecado, true);
  // Não interrompeu: par continua na mesma chamada.
  assert.equal((await current(a)).id, ind.json.call.id);
  const waiting = (await poll(a)).find((ev) => ev.type === "call-waiting");
  assert.ok(waiting);
  assert.equal(waiting.kind, "individual");
  assert.equal(waiting.from.id, c.user.id);
  assert.match(waiting.message, /Caio Chamando está chamando/);

  // Recado ao ocupado: represado, não toca durante a chamada.
  const recado = await sendMsg(c.token, "to=Ana%20Ocupada&recado=1");
  assert.equal(recado.status, 201);
  assert.equal(recado.json.message.kind, "recado");
  assert.equal(recado.json.message.recipientRole, "collaborator");
  assert.equal(recado.json.message.recadoHeld, true);
  const pendingBusy = await call("/messages/pending", { token: a.token });
  assert.ok(!pendingBusy.json.messages.some((m) => m.id === recado.json.message.id));
  assert.ok(!(await poll(a)).some((ev) =>
    ev.type === "voice-message-pending" && ev.message.id === recado.json.message.id));
  // Isolamento: terceiro não lista nem baixa.
  const dList = await call("/messages", { token: d.token });
  assert.ok(!dList.json.messages.some((m) => m.id === recado.json.message.id));
  const dGet = await call(`/messages/${recado.json.message.id}`, { token: d.token });
  assert.equal(dGet.status, 403);
  // Recado p/ livre sendo colaborador continua recusado.
  const freeRecado = await sendMsg(c.token, "to=Duda%20Terceira&recado=1");
  assert.deepEqual([freeRecado.status, freeRecado.json.error.code],
    [403, "recado_operator_only"]);

  // Ao sair da chamada, o recado é entregue p/ tocar.
  await call(`/calls/${ind.json.call.id}/end`, { method: "POST", token: b.token });
  const delivered = (await poll(a)).find((ev) =>
    ev.type === "voice-messages-pending" &&
    ev.messages.some((m) => m.id === recado.json.message.id));
  assert.ok(delivered, "voice-messages-pending com o recado ao sair");
  const pendingFree = await call("/messages/pending", { token: a.token });
  const queued = pendingFree.json.messages.find((m) => m.id === recado.json.message.id);
  assert.ok(queued);
  assert.equal(queued.autoplayEligible, true);
  assert.equal(queued.recadoHeld, false);
  await call(`/messages/${recado.json.message.id}/played`,
    { method: "POST", token: a.token });
  await leaveAll([a, b, c, d]);
});

test("central entra (join) em grupo e em individual, com floor prioritário", async () => {
  const a = await join("Ana Join");
  const b = await join("Bia Join");
  const op = await joinOperator("Central Join");
  const g = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id] } });
  await call(`/calls/${g.json.call.id}/ptt/start`, { method: "POST", token: a.token });
  await poll(a); await poll(b); await poll(op);

  const joined = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: a.user.id } });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.interrupted, true);
  assert.equal(joined.json.mode, "join");
  assert.equal(joined.json.call.id, g.json.call.id);
  assert.ok(joined.json.call.participants.some((u) => u.id === op.user.id));
  for (const u of [a, b, op]) {
    const ev = (await poll(u)).find((x) => x.type === "call-interrupted");
    assert.ok(ev, "call-interrupted p/ envolvido");
    assert.equal(ev.mode, "join");
    assert.equal(ev.by.id, op.user.id);
    assert.equal(ev.target.id, a.user.id);
    assert.equal(ev.callId, g.json.call.id);
  }
  // Floor prioritário: central toma de quem falava.
  const floor = await call(`/calls/${g.json.call.id}/ptt/start`,
    { method: "POST", token: op.token });
  assert.equal(floor.json.granted, true);
  assert.equal(floor.json.speaker, op.user.id);
  await call(`/calls/${g.json.call.id}/end`, { method: "POST", token: op.token });

  // Join em individual, saindo do próprio grupo antes.
  const c = await join("Caio Join");
  const ind = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  const ownGroup = await call("/calls/group", { method: "POST", token: op.token,
    body: { participantIds: [c.user.id] } });
  const joinedInd = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: b.user.id } });
  assert.equal(joinedInd.json.mode, "join");
  assert.equal(joinedInd.json.call.id, ind.json.call.id);
  assert.equal(joinedInd.json.call.participants.length, 3);
  // Grupo anterior da central continua sem ela.
  const cCall = await current(c);
  assert.equal(cCall.id, ownGroup.json.call.id);
  assert.ok(!cCall.participants.some((u) => u.id === op.user.id));
  await leaveAll([a, b, c, op]);
});

test("central puxa urgente (grupo e individual), privada legada puxa, auditoria", async () => {
  const a = await join("Ana Pull");
  const b = await join("Bia Pull");
  const op = await joinOperator("Central Pull");
  const g = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id] } });
  await poll(a); await poll(b); await poll(op);

  const pulled = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: a.user.id, urgent: true } });
  assert.equal(pulled.status, 201);
  assert.equal(pulled.json.interrupted, true);
  assert.equal(pulled.json.mode, "pull");
  assert.equal(pulled.json.call.type, "individual");
  assert.deepEqual(pulled.json.call.participants.map((u) => u.id).sort(),
    [a.user.id, op.user.id].sort());
  // Grupo anterior continua sem a Ana.
  const bCall = await current(b);
  assert.equal(bCall.id, g.json.call.id);
  assert.ok(!bCall.participants.some((u) => u.id === a.user.id));
  for (const u of [a, b, op]) {
    const ev = (await poll(u)).find((x) => x.type === "call-interrupted");
    assert.ok(ev && ev.mode === "pull" && ev.fromCallId === g.json.call.id &&
      ev.toCallId === pulled.json.call.id);
  }
  await call(`/calls/${pulled.json.call.id}/end`, { method: "POST", token: op.token });
  await call(`/calls/${g.json.call.id}/end`, { method: "POST", token: op.token });

  // Pull de individual anterior: encerra p/ o par que ficou.
  const ind = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  const pulled2 = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: b.user.id, interrupt: true } });
  assert.equal(pulled2.json.mode, "pull");
  assert.equal(await current(a), null);
  assert.ok((await poll(a)).some((ev) =>
    ev.type === "call-ended" && ev.call.id === ind.json.call.id &&
    ev.reason === "interrupted"));
  await call(`/calls/${pulled2.json.call.id}/end`, { method: "POST", token: op.token });

  // Privada legada p/ ocupado também puxa, com eventos legados.
  const g2 = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id] } });
  await poll(a); await poll(b); await poll(op);
  const legacy = await call("/calls/private",
    { method: "POST", token: op.token, body: { targetId: a.user.id } });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.json.interrupted, true);
  assert.equal(legacy.json.mode, "pull");
  assert.equal(legacy.json.call.operator.id, op.user.id);
  assert.equal(legacy.json.call.target.id, a.user.id);
  const evA = await poll(a);
  assert.ok(evA.some((ev) => ev.type === "private-call-incoming"));
  assert.ok(evA.some((ev) => ev.type === "call-interrupted" && ev.mode === "pull"));
  assert.equal((await current(b)).id, g2.json.call.id);

  // Auditoria: seleção, mudanças e interrupções; só operador.
  const audit = await call("/audit?limit=50", { token: op.token });
  const groupLog = audit.json.callLog.find((entry) => entry.id === g.json.call.id);
  assert.deepEqual(groupLog.selectedParticipantIds, [a.user.id, b.user.id]);
  assert.ok(groupLog.interruptions.some((i) =>
    i.mode === "pull" && i.by.id === op.user.id && i.target.id === a.user.id &&
    i.fromCallId === g.json.call.id));
  assert.ok(groupLog.participantChanges.some((ch) =>
    ch.action === "removed" && ch.user.id === a.user.id));
  const history = await call("/calls/history", { token: op.token });
  assert.ok(history.json.calls.some((entry) =>
    entry.id === legacy.json.call.id && entry.interruptions.length));
  const forbidden = await call("/calls/history", { token: a.token });
  assert.equal(forbidden.status, 403);
  await leaveAll([a, b, op]);
});

test("grupo: central seleciona ocupado e puxa; colaborador seleciona e recebe busy", async () => {
  const a = await join("Ana GrupoBusy");
  const b = await join("Bia GrupoBusy");
  const c = await join("Caio GrupoBusy");
  const d = await join("Duda GrupoBusy");
  const op = await joinOperator("Central GrupoBusy");
  await call("/calls/individual", { method: "POST", token: a.token, body: { toId: b.user.id } });
  await poll(a); await poll(b); await poll(c); await poll(d); await poll(op);

  // Colaborador selecionando ocupado: não entra, busy + waiting.
  const gCollab = await call("/calls/group", { method: "POST", token: c.token,
    body: { participantIds: [a.user.id, d.user.id] } });
  assert.equal(gCollab.status, 201);
  assert.deepEqual(gCollab.json.busyParticipants.map((u) => u.id), [a.user.id]);
  assert.equal(gCollab.json.canLeaveRecado, true);
  assert.ok(!gCollab.json.call.participants.some((u) => u.id === a.user.id));
  assert.ok((await poll(a)).some((ev) =>
    ev.type === "call-waiting" && ev.kind === "group" &&
    ev.callId === gCollab.json.call.id));
  await call(`/calls/${gCollab.json.call.id}/end`, { method: "POST", token: c.token });

  // Central selecionando ocupado: puxa p/ o grupo.
  const gOp = await call("/calls/group", { method: "POST", token: op.token,
    body: { participantIds: [a.user.id, c.user.id] } });
  assert.equal(gOp.status, 201);
  assert.deepEqual(gOp.json.busyParticipants, []);
  assert.deepEqual(gOp.json.interruptedParticipants.map((u) => u.id), [a.user.id]);
  assert.ok(gOp.json.call.participants.some((u) => u.id === a.user.id));
  assert.equal(await current(b), null); // individual anterior encerrou
  assert.ok((await poll(a)).some((ev) =>
    ev.type === "call-interrupted" && ev.mode === "pull" &&
    ev.toCallId === gOp.json.call.id));
  await leaveAll([a, b, c, d, op]);
});

test("recado p/ central ocupada represado e entregue ao sair", async () => {
  const op = await joinOperator("Central Ocupada");
  const a = await join("Ana CentralOcupada");
  const c = await join("Caio CentralOcupada");
  const ind = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: a.user.id } });
  await poll(op); await poll(a); await poll(c);
  const recado = await sendMsg(c.token, "to=operator&recado=1");
  assert.equal(recado.status, 201);
  assert.equal(recado.json.message.recipientRole, "operator");
  assert.equal(recado.json.message.recipient, "Central Ocupada");
  assert.equal(recado.json.message.recadoHeld, true);
  const pendingBusy = await call("/messages/pending", { token: op.token });
  assert.ok(!pendingBusy.json.messages.some((m) => m.id === recado.json.message.id));
  await call(`/calls/${ind.json.call.id}/end`, { method: "POST", token: a.token });
  const delivered = (await poll(op)).find((ev) =>
    ev.type === "voice-messages-pending" &&
    ev.messages.some((m) => m.id === recado.json.message.id));
  assert.ok(delivered);
  await leaveAll([op, a, c]);
});

test("web com cara de app: login, sala, seleção, ocupado, mãos livres", () => {
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
  const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");
  for (const id of ["joinBox", "serverStatus", "serverStatusText", "joinBtn",
      "room", "roomVersion", "meLabel", "leaveBtn", "speakerBanner",
      "tabMessages", "tabParticipants", "messagePanel", "participantsPanel",
      "groupCallBtn", "handsFreeBtn", "participantsBtn", "pttBtn",
      "groupSelectBox", "groupSelectList", "groupConfirmBtn",
      "manageBox", "manageList", "manageAddBtn",
      "callNoticeBox", "callNoticeText", "callNoticeActions"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /Equipe em campo/);
  assert.match(html, /TOQUE P\/ FALAR/);
  assert.match(css, /--bg: #0a1628/);          // azul-marinho
  assert.match(css, /--orange: #f97316/);      // laranja destaque
  assert.match(css, /--green: #22c55e/);       // verde livre
  assert.match(css, /#pttBtn \{[^}]*border-radius: 50%/s); // PTT circular azul
  assert.match(css, /@media \(min-width: 980px\)/);        // desktop 2 colunas
  assert.match(app, /ENTRAR COMO CENTRAL/);
  assert.match(app, /function startGroupCall\(\)/);
  assert.match(app, /participantIds/);
  assert.match(app, /busySeal|Ocupado/);
  assert.match(app, /Entrar na chamada/);
  assert.match(app, /Puxar urgente/);
  assert.match(app, /Deixar recado/);
  assert.match(app, /call-waiting/);
  assert.match(app, /call-interrupted/);
  assert.match(app, /function armRecado\(name\)/);
  assert.match(app, /function setRoomView\(view\)/);
  assert.match(app, /function startHandsFree\(\)/);
  assert.match(app, /Mãos livres funciona dentro de uma chamada/);
  assert.match(app, /Servidor online/);
});
