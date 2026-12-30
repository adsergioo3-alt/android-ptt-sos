// Chamada privada como telefonema (v1.6.0, local): destinatário que
// declarou capabilities.privateCallRing recebe toque (ringing) e só
// entra no aceite; legado sem capacidade entra direto. Recusa/
// timeout oferecem recado; cancelamento, isolamento, prioridade da
// central, interrupção explícita direta e grupo auto-entrando.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.SENTINELA_MODE;
delete process.env.SENTINELA_CALLS;
delete process.env.SENTINELA_PRIVATE_CALL_RING;
delete process.env.ROOM_PIN;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.PRIVATE_CALL_RING_TIMEOUT_MS = "700";
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinela-toque-"));
process.env.SENTINELA_DATA_DIR = dataDir;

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
const join = async (name, { capable = true, operator = false } = {}) =>
  (await call("/join", { method: "POST", body: {
    name,
    ...(operator && { role: "operator", password: "senha-teste-operador" }),
    ...(capable && { capabilities: { privateCallRing: true } }),
  } })).json;
async function events(user) {
  const r = await call(`/events/poll?cursor=${user.cursor}&timeout=1`,
    { token: user.token });
  user.cursor = r.json.cursor;
  return r.json.events;
}
const leaveAll = async (users) => {
  for (const u of users) await call("/leave", { method: "POST", token: u.token });
};
async function sendRecado(token, to) {
  const r = await fetch(`${base}/messages?to=${encodeURIComponent(to)}&recado=1`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", Authorization: `Bearer ${token}` },
    body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

// Cliente WebSocket mínimo (como em tests/chamadas.test.js).
function encodeClientFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) { header = Buffer.alloc(2); header[1] = 0x80 | data.length; }
  else { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(data.length, 2); }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}
class WsClient {
  constructor() { this.messages = []; this.waiters = []; this.buffer = Buffer.alloc(0); }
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
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
      if (buf.length < offset + len) return;
      const payload = buf.subarray(offset, offset + len);
      this.buffer = buf.subarray(offset + len);
      if (opcode === 0x1) this._push({ kind: "text", data: JSON.parse(payload.toString("utf8")) });
      else if (opcode === 0x2) this._push({ kind: "binary", data: Buffer.from(payload) });
      else if (opcode === 0x9) this.socket.write(encodeClientFrame(0xa, payload));
    }
  }
  _push(msg) {
    this.messages.push(msg);
    this.waiters = this.waiters.filter(({ pred, resolve }) =>
      pred(msg) ? (resolve(msg), false) : true);
  }
  waitFor(pred, timeoutMs = 3000) {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout WS")), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }
  texts(type) { return this.messages.filter((m) => m.kind === "text" && m.data.type === type); }
  binaries() { return this.messages.filter((m) => m.kind === "binary"); }
  sendText(obj) { this.socket.write(encodeClientFrame(0x1, JSON.stringify(obj))); }
  sendBinary(buf) { this.socket.write(encodeClientFrame(0x2, buf)); }
  async auth(token, capabilities) {
    this.sendText({ type: "auth", token, ...(capabilities && { capabilities }) });
    return (await this.waitFor((m) => m.kind === "text" && m.data.type === "ready")).data;
  }
  close() { try { this.socket.destroy(); } catch {} }
}
const pcmFrame = () => {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) buf.writeInt16LE(1000, i * 2);
  return buf;
};
async function connectAuthed(user, capabilities = { nearLive: true, privateCallRing: true }) {
  const ws = await WsClient.connect();
  await ws.auth(user.token, capabilities);
  return ws;
}

test("config: privateCallRing aditivo no protocolo 2, timeout configurável", async () => {
  const { json } = await call("/config");
  assert.equal(json.version, "1.10.0");
  assert.equal(json.protocolVersion, 2);
  assert.deepEqual(json.privateCallRing, { enabled: true, timeoutMs: 700 });
  assert.deepEqual(json.capabilities.privateCallRing, json.privateCallRing);
  assert.equal(json.features.privateCallRing, true);
  assert.equal(json.features.privateCallFullDuplex, true);
  assert.equal(json.features.missedCallNotice, true);
  assert.equal(json.clientGuidance.calls.individualAudioMode, "full-duplex");
  assert.equal(json.clientGuidance.calls.groupAudioMode, "push-to-talk");
  assert.equal(json.clientGuidance.privateCallRing.enabled, true);
  assert.equal(json.clientGuidance.calls.privateCallRing, true);
  assert.equal(json.features.nearLive, true); // quase ao vivo preservado
  delete process.env.PRIVATE_CALL_RING_TIMEOUT_MS;
  try {
    const padrao = (await call("/config")).json;
    assert.equal(padrao.privateCallRing.timeoutMs, 30000); // padrão
  } finally {
    process.env.PRIVATE_CALL_RING_TIMEOUT_MS = "700";
  }
});

test("ringing: toca, sem áudio/floor, aceite libera só p/ o par, auditoria", async () => {
  const a = await join("Ana Toque");
  const b = await join("Bia Toque");
  const c = await join("Caio Terceiro Toque");
  const [wa, wb, wc] = await Promise.all([a, b, c].map((u) => connectAuthed(u)));
  await events(a); await events(b); await events(c);

  const started = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  assert.equal(started.status, 201);
  assert.equal(started.json.state, "ringing");
  assert.equal(started.json.ringing, true);
  assert.equal(started.json.sessionId, started.json.call.id);
  assert.equal(started.json.timeoutMs, 700);
  assert.equal(started.json.priority, false);
  const callId = started.json.call.id;

  const evA = await events(a);
  assert.ok(evA.some((e) => e.type === "call-ringing-state" &&
    e.sessionId === callId && e.recipient.id === b.user.id));
  assert.ok(!evA.some((e) => e.type === "call-started"));
  const evB = await events(b);
  const ring = evB.find((e) => e.type === "call-ringing");
  assert.ok(ring, "destinatário recebe call-ringing");
  assert.equal(ring.from.id, a.user.id);
  assert.equal(ring.from.role, "collaborator");
  assert.equal(ring.sessionId, callId);
  assert.equal(ring.timeoutMs, 700);
  assert.ok(!evB.some((e) => e.type === "call-started"));
  // Isolamento: terceiro não recebe toque nem sabe o par.
  const evC = await events(c);
  assert.ok(!evC.some((e) => e.type.startsWith("call-")));
  const presence = await call("/presence", { token: c.token });
  assert.equal(presence.json.online.find((u) => u.id === b.user.id).busy, true);
  assert.equal(presence.json.call, null);

  // Sem aceite: floor negado e frame de áudio não chega a ninguém.
  const floor = await call(`/calls/${callId}/ptt/start`,
    { method: "POST", token: a.token });
  assert.deepEqual([floor.json.granted, floor.json.code], [false, "call_ringing"]);
  wa.sendBinary(pcmFrame());
  await sleep(200);
  assert.equal(wb.binaries().length, 0);
  assert.equal(wc.binaries().length, 0);
  assert.equal(wb.texts("tx-start").length, 0);

  // Terceiro não aceita; destinatário aceita e libera.
  assert.equal((await call(`/calls/${callId}/accept`,
    { method: "POST", token: c.token })).status, 403);
  const accepted = await call(`/calls/${callId}/accept`,
    { method: "POST", token: b.token });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.state, "active");
  assert.equal(accepted.json.call.fullDuplex, true);
  assert.equal(accepted.json.call.audioMode, "full-duplex");
  assert.equal(accepted.json.call.requiresPtt, false);
  const evA2 = await events(a);
  assert.ok(evA2.some((e) => e.type === "call-accepted"));
  assert.ok(evA2.some((e) => e.type === "call-started"));
  const evC2 = await events(c);
  assert.ok(!evC2.some((e) => e.type.startsWith("call-")));

  const floor2 = await call(`/calls/${callId}/ptt/start`,
    { method: "POST", token: a.token });
  assert.equal(floor2.json.granted, true);
  wa.sendBinary(pcmFrame());
  await sleep(200);
  await call(`/calls/${callId}/ptt/stop`, { method: "POST", token: a.token });
  assert.equal(wb.binaries().length, 1);
  assert.equal(wc.binaries().length, 0);

  await call(`/calls/${callId}/end`, { method: "POST", token: a.token });
  // Auditoria: callLog com desfecho + audit.jsonl com os estados.
  const op = await join("Central Toque", { operator: true });
  const history = await call("/calls/history", { token: op.token });
  const log = history.json.calls.find((entry) => entry.id === callId);
  assert.ok(log);
  assert.deepEqual(log.ringEvents.map((e) => e.outcome), ["ringing", "accepted"]);
  assert.equal(log.ringOutcome, "accepted");
  const auditLines = fs.readFileSync(path.join(dataDir, "audit.jsonl"), "utf8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(auditLines.some((e) => e.type === "private-call-ringing" && e.callId === callId));
  assert.ok(auditLines.some((e) => e.type === "private-call-accepted" && e.callId === callId));

  for (const w of [wa, wb, wc]) w.close();
  await leaveAll([a, b, c, op]);
});

test("recusa: quem chamou recebe estado claro e consegue deixar recado", async () => {
  const a = await join("Ana Recusa");
  const b = await join("Bia Recusa");
  const c = await join("Caio Recusa");
  await events(a); await events(b); await events(c);
  const started = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  const callId = started.json.call.id;
  await events(a); await events(b);

  assert.equal((await call(`/calls/${callId}/reject`,
    { method: "POST", token: a.token })).status, 403); // quem chamou não recusa
  const rejected = await call(`/calls/${callId}/reject`,
    { method: "POST", token: b.token });
  assert.equal(rejected.json.state, "rejected");
  const evA = await events(a);
  const ev = evA.find((e) => e.type === "call-rejected");
  assert.ok(ev);
  assert.equal(ev.canLeaveRecado, true);
  assert.equal(ev.offerRecado, true);
  assert.equal((await call("/calls/current", { token: a.token })).json.call, null);
  assert.equal((await call("/calls/current", { token: b.token })).json.call, null);
  const evC = await events(c);
  assert.ok(!evC.some((e) => e.type.startsWith("call-")));

  // Aviso automático persistente p/ quem chamou + cópia p/ central.
  assert.equal(ev.missedCallNotice.kind, "missed-call");
  assert.equal(ev.missedCallNotice.audioAvailable, false);
  assert.equal(ev.missedCallNotice.autoplayEligible, false);
  assert.match(ev.missedCallNoticeText, /não pôde atender sua chamada/);
  const noticesA = await call("/messages?mine=1&limit=20", { token: a.token });
  assert.ok(noticesA.json.messages.some((m) =>
    m.id === ev.missedCallNotice.id && m.kind === "missed-call" &&
    m.text.includes("não pôde atender")));
  const pendingA = await call("/messages/pending", { token: a.token });
  assert.ok(!pendingA.json.messages.some((m) => m.id === ev.missedCallNotice.id));
  const opNotice = await join("Central Aviso Recusa", { operator: true });
  const noticesOp = await call("/messages?limit=30", { token: opNotice.token });
  assert.ok(noticesOp.json.messages.some((m) =>
    m.kind === "missed-call" && m.recipientRole === "operator" &&
    m.text.includes("Ana Recusa")));
  await leaveAll([opNotice]);

  // Recado pelo caminho existente, na janela pós-recusa.
  const recado = await sendRecado(a.token, "Bia Recusa");
  assert.equal(recado.status, 201);
  assert.equal(recado.json.message.kind, "recado");
  const pendingB = await call("/messages/pending", { token: b.token });
  assert.ok(pendingB.json.messages.some((m) => m.id === recado.json.message.id));
  const pendingC = await call("/messages/pending", { token: c.token });
  assert.ok(!pendingC.json.messages.some((m) => m.id === recado.json.message.id));
  // Janela consumida: segundo recado p/ pessoa livre volta à regra antiga.
  assert.equal((await sendRecado(a.token, "Bia Recusa")).status, 403);
  await leaveAll([a, b, c]);
});

test("timeout: sem resposta vira call-timeout e oferece recado", async () => {
  const a = await join("Ana Timeout");
  const b = await join("Bia Timeout");
  await events(a); await events(b);
  const started = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  assert.equal(started.json.state, "ringing");
  await events(a); await events(b);
  await sleep(1000); // timeout de 700 ms
  const evA = await events(a);
  const ev = evA.find((e) => e.type === "call-timeout");
  assert.ok(ev, "call-timeout p/ quem chamou");
  assert.equal(ev.canLeaveRecado, true);
  assert.equal(ev.missedCallNotice.kind, "missed-call");
  assert.match(ev.missedCallNoticeText, /não atendeu sua chamada/);
  const noticesTimeout = await call("/messages?mine=1&limit=20",
    { token: a.token });
  assert.ok(noticesTimeout.json.messages.some((m) =>
    m.id === ev.missedCallNotice.id && m.kind === "missed-call"));
  const evB = await events(b);
  assert.ok(evB.some((e) => e.type === "call-timeout"));
  assert.equal((await call("/calls/current", { token: a.token })).json.call, null);
  assert.equal((await sendRecado(a.token, "Bia Timeout")).status, 201);
  await leaveAll([a, b]);
});

test("cancelamento: só quem chamou cancela enquanto toca", async () => {
  const a = await join("Ana Cancela");
  const b = await join("Bia Cancela");
  await events(a); await events(b);
  const started = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  const callId = started.json.call.id;
  await events(a); await events(b);
  assert.equal((await call(`/calls/${callId}/cancel`,
    { method: "POST", token: b.token })).status, 403);
  const cancelled = await call(`/calls/${callId}/cancel`,
    { method: "POST", token: a.token });
  assert.equal(cancelled.json.state, "cancelled");
  const evB = await events(b);
  assert.ok(evB.some((e) => e.type === "call-cancelled"));
  assert.equal((await call("/calls/current", { token: b.token })).json.call, null);
  // Aceitar depois de cancelada: não existe mais.
  assert.equal((await call(`/calls/${callId}/accept`,
    { method: "POST", token: b.token })).status, 404);
  await leaveAll([a, b]);
});

test("legado sem capacidade entra direto; heartbeat e auth WS declaram", async () => {
  const a = await join("Ana Legado");
  const legado = await join("Bia Legado", { capable: false });
  await events(a); await events(legado);
  const direct = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: legado.user.id } });
  assert.equal(direct.status, 201);
  assert.equal(direct.json.state, "active");
  assert.equal(direct.json.ringing, false);
  const evLegado = await events(legado);
  assert.ok(evLegado.some((e) => e.type === "call-started"));
  assert.ok(!evLegado.some((e) => e.type === "call-ringing"));
  await call(`/calls/${direct.json.call.id}/end`, { method: "POST", token: a.token });
  await events(a);

  // Declarando no heartbeat (presença), a próxima toca.
  const viaHeartbeat = await join("Cris Heartbeat", { capable: false });
  await call("/heartbeat", { method: "POST", token: viaHeartbeat.token,
    body: { capabilities: { privateCallRing: true } } });
  const ringing1 = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: viaHeartbeat.user.id } });
  assert.equal(ringing1.json.state, "ringing");
  await call(`/calls/${ringing1.json.call.id}/cancel`, { method: "POST", token: a.token });

  // Declarando no auth do WS de áudio, também toca.
  const viaWs = await join("Duda Ws", { capable: false });
  const ws = await connectAuthed(viaWs);
  const ringing2 = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: viaWs.user.id } });
  assert.equal(ringing2.json.state, "ringing");
  await call(`/calls/${ringing2.json.call.id}/cancel`, { method: "POST", token: a.token });
  ws.close();
  await leaveAll([a, legado, viaHeartbeat, viaWs]);
});

test("central: toca com prioridade; interrupção explícita continua direta", async () => {
  const op = await join("Central Prioridade", { operator: true });
  const b = await join("Bia Prioridade");
  const a = await join("Ana Prioridade");
  await events(op); await events(b); await events(a);

  // Normal da central p/ pessoa livre: toca com prioridade, não entra muda.
  const started = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: b.user.id } });
  assert.equal(started.json.state, "ringing");
  assert.equal(started.json.priority, true);
  assert.equal(started.json.priorityLevel, "high");
  const evB = await events(b);
  const ring = evB.find((e) => e.type === "call-ringing");
  assert.equal(ring.priority, true);
  assert.equal(ring.from.role, "operator");
  await call(`/calls/${started.json.call.id}/reject`, { method: "POST", token: b.token });
  await events(op);

  // Privada legada p/ livre capaz: também toca com prioridade.
  const legacy = await call("/calls/private",
    { method: "POST", token: op.token, body: { targetId: b.user.id } });
  assert.equal(legacy.json.state, "ringing");
  assert.equal(legacy.json.priority, true);
  const evB2 = await events(b);
  assert.ok(evB2.some((e) => e.type === "call-ringing"));
  assert.ok(!evB2.some((e) => e.type === "private-call-incoming"));
  await call(`/calls/${legacy.json.call.id}/accept`, { method: "POST", token: b.token });
  const evB3 = await events(b);
  assert.ok(evB3.some((e) => e.type === "private-call-incoming"));
  await call(`/calls/${legacy.json.call.id}/end`, { method: "POST", token: op.token });

  // Ocupado + urgente da central: puxa direto, sem tocar.
  const pair = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  await call(`/calls/${pair.json.call.id}/accept`, { method: "POST", token: b.token });
  const pulled = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: b.user.id, urgent: true } });
  assert.equal(pulled.status, 201);
  assert.equal(pulled.json.state, "active");
  assert.equal(pulled.json.ringing, false);
  assert.equal(pulled.json.interrupted, true);
  await call(`/calls/${pulled.json.call.id}/end`, { method: "POST", token: op.token });

  // Central entrando numa que ainda toca: ativa direto (interrupção).
  const ringing = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  assert.equal(ringing.json.state, "ringing");
  const joined = await call("/calls/individual",
    { method: "POST", token: op.token, body: { toId: b.user.id } });
  assert.equal(joined.json.call.state, "active");
  assert.equal(joined.json.call.participants.length, 3);
  assert.equal(joined.json.call.fullDuplex, false);
  assert.equal(joined.json.call.audioMode, "push-to-talk");
  assert.equal(joined.json.call.requiresPtt, true);
  const evA = await events(a);
  assert.ok(evA.some((e) => e.type === "call-interrupted"));
  await call(`/calls/${joined.json.call.id}/end`, { method: "POST", token: op.token });
  await leaveAll([op, b, a]);
});

test("grupo inalterado: selecionados entram direto ouvindo, sem tocar", async () => {
  const a = await join("Ana Grupo Toque");
  const b = await join("Bia Grupo Toque");
  const c = await join("Caio Grupo Toque");
  await events(a); await events(b); await events(c);
  const group = await call("/calls/group", { method: "POST", token: a.token,
    body: { participantIds: [b.user.id, c.user.id] } });
  assert.equal(group.status, 201);
  assert.equal(group.json.call.state, "active");
  assert.equal(group.json.call.participants.length, 3);
  for (const u of [b, c]) {
    const ev = await events(u);
    assert.ok(ev.some((e) => e.type === "call-started"));
    assert.ok(!ev.some((e) => e.type === "call-ringing"));
  }
  await call(`/calls/${group.json.call.id}/end`, { method: "POST", token: a.token });
  await leaveAll([a, b, c]);
});

test("ocupado preservado enquanto toca", async () => {
  const a = await join("Ana Ocupado Toque");
  const b = await join("Bia Ocupado Toque");
  const c = await join("Caio Ocupado Toque");
  const started = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: b.user.id } });
  assert.equal(started.json.state, "ringing");
  const busy1 = await call("/calls/individual",
    { method: "POST", token: c.token, body: { toId: b.user.id } });
  assert.deepEqual([busy1.status, busy1.json.error.code], [409, "target_busy"]);
  assert.equal(busy1.json.canLeaveRecado, true);
  const busy2 = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: c.user.id } });
  assert.deepEqual([busy2.status, busy2.json.error.code], [409, "caller_busy"]);
  await call(`/calls/${started.json.call.id}/cancel`, { method: "POST", token: a.token });
  await leaveAll([a, b, c]);
});
