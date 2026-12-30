// Chamadas em grupo e individual: capacidade aditiva no
// modo message (padrão, sem central para iniciar), isolamento no
// servidor, floor um por vez com prioridade do operador, audioReady
// no handshake, frame fora de chamada rejeitado e volta ao normal
// ao encerrar. Cliente WebSocket mínimo (RFC 6455) como em
// tests/audio-relay.test.js.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.SENTINELA_MODE; // padrão = message
delete process.env.SENTINELA_CALLS; // chamadas ligadas por padrão
delete process.env.ROOM_PIN; // sem PIN neste teste
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-chamadas-"));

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
const joinOperator = async (name = "Central") =>
  (await call("/join", { method: "POST",
    body: { name, role: "operator", password: "senha-teste-operador" } })).json;
const poll = (user) =>
  call(`/events/poll?cursor=${user.cursor}&timeout=1`, { token: user.token });
const leaveAll = async (users) => {
  for (const u of users) await call("/leave", { method: "POST", token: u.token });
};

function encodeClientFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

class WsClient {
  constructor() {
    this.messages = [];
    this.waiters = [];
    this.buffer = Buffer.alloc(0);
  }
  static connect() {
    return new Promise((resolve, reject) => {
      const client = new WsClient();
      const socket = net.connect(port, "localhost");
      client.socket = socket;
      let handshake = Buffer.alloc(0);
      let upgraded = false;
      socket.on("connect", () => {
        socket.write(
          "GET /api/v1/audio HTTP/1.1\r\n" +
          `Host: localhost:${port}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n` +
          "Sec-WebSocket-Version: 13\r\n\r\n");
      });
      socket.on("data", (chunk) => {
        if (!upgraded) {
          handshake = Buffer.concat([handshake, chunk]);
          const idx = handshake.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const head = handshake.subarray(0, idx).toString("latin1");
          if (!head.includes("101")) return reject(new Error("upgrade recusado: " + head));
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
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2)); offset = 10;
      }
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
    this.waiters = this.waiters.filter(({ pred, resolve }) => {
      if (pred(msg)) { resolve(msg); return false; }
      return true;
    });
  }
  waitFor(pred, timeoutMs = 3000) {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("timeout esperando mensagem WS")), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }
  texts(type) {
    return this.messages.filter((m) => m.kind === "text" && m.data.type === type);
  }
  binaries() {
    return this.messages.filter((m) => m.kind === "binary");
  }
  sendText(obj) { this.socket.write(encodeClientFrame(0x1, JSON.stringify(obj))); }
  sendBinary(buf) { this.socket.write(encodeClientFrame(0x2, buf)); }
  async auth(token) {
    this.sendText({ type: "auth", token });
    const ready = await this.waitFor((m) => m.kind === "text" && m.data.type === "ready");
    return ready.data;
  }
  close() {
    try { this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0))); } catch {}
    this.socket.destroy();
  }
}
const pcmFrame = (value = 1000) => {
  const buf = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) buf.writeInt16LE(value, i * 2);
  return buf;
};
async function connectAuthed(user) {
  const ws = await WsClient.connect();
  const ready = await ws.auth(user.token);
  assert.equal(ready.audioReady, true);
  return ws;
}

test("config: chamadas ligadas no modo message, guidance completa", async () => {
  const { json } = await call("/config");
  assert.equal(json.communicationMode, "message");
  assert.equal(json.features.groupCall, true);
  assert.equal(json.features.privateCall, true);
  assert.equal(json.features.liveAudio, true); // canal p/ chamada
  assert.equal(json.audio.forGeneralLive, false);
  assert.equal(json.audio.forCalls, true);
  assert.deepEqual(json.clientGuidance.calls, { group: true, individual: true, autoJoinListen: true, toggleTalk: true,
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
    assert.equal(json.features[f], true, f);
});

test("grupo: todos entram ouvindo, áudio p/ todos, floor um por vez, sair/encerrar", async () => {
  const a = await join("Ana Grupo");
  const b = await join("Bia Grupo");
  const c = await join("Caio Grupo");
  const wa = await connectAuthed(a);
  const wb = await connectAuthed(b);
  // Caio ainda sem canal: audioReady=false no resumo.

  // Frame fora de chamada no modo message: rejeitado, ninguém ouve.
  wa.sendBinary(pcmFrame(1111));
  await sleep(200);
  assert.equal(wb.binaries().length, 0);

  // Colaboradora inicia o grupo (sem central).
  const started = await call("/calls/group", { method: "POST", token: a.token });
  assert.equal(started.status, 201);
  const summary = started.json.call;
  assert.equal(summary.type, "group");
  assert.equal(summary.startedBy.id, a.user.id);
  assert.equal(summary.participants.length, 3);
  assert.equal(summary.speaker, null);
  const readyOf = (id) => summary.participants.find((u) => u.id === id).audioReady;
  assert.equal(readyOf(a.user.id), true);
  assert.equal(readyOf(b.user.id), true);
  assert.equal(readyOf(c.user.id), false);

  // Todos recebem call-started; iniciar de novo retorna o existente.
  for (const u of [b, c]) {
    const ev = await poll(u);
    assert.ok(ev.json.events.some((e) =>
      e.type === "call-started" && e.call.id === summary.id));
  }
  const again = await call("/calls/group", { method: "POST", token: b.token });
  assert.equal(again.status, 200);
  assert.equal(again.json.call.id, summary.id);

  // Caio abre o canal: prontidão confirmada + call-updated p/ os outros.
  const wc = await connectAuthed(c);
  const evA = await poll(a);
  assert.ok(evA.json.events.some((e) => e.type === "call-updated" &&
    e.call.participants.find((u) => u.id === c.user.id)?.audioReady === true));
  const current = await call("/calls/current", { token: c.token });
  assert.equal(current.json.call.id, summary.id);
  assert.ok(current.json.call.participants.every((u) => u.audioReady));

  // Floor um por vez: Ana fala, Bia é negada; áudio chega a Bia e Caio.
  const floorA = await call(`/calls/${summary.id}/ptt/start`,
    { method: "POST", token: a.token });
  assert.deepEqual([floorA.json.granted, floorA.json.scope, floorA.json.callId],
    [true, "group", summary.id]);
  const floorB = await call(`/calls/${summary.id}/ptt/start`,
    { method: "POST", token: b.token });
  assert.equal(floorB.json.granted, false);
  assert.equal(floorB.json.speaker, a.user.id);
  for (let i = 0; i < 3; i++) wa.sendBinary(pcmFrame(2000 + i));
  await sleep(200);
  await call(`/calls/${summary.id}/ptt/stop`, { method: "POST", token: a.token });
  for (const w of [wb, wc]) {
    const tx = await w.waitFor((m) => m.kind === "text" && m.data.type === "tx-start");
    assert.equal(tx.data.scope, "group");
    assert.equal(tx.data.callId, summary.id);
    assert.equal(w.binaries().length, 3);
  }
  assert.equal(wa.binaries().length, 0); // nunca volta ao transmissor
  const txStatus = wa.texts("tx-status").at(-1);
  assert.ok(txStatus, "tx-status p/ quem transmite");
  assert.equal(txStatus.data.readyRecipients.length, 2);
  assert.equal(txStatus.data.absentRecipients.length, 0);

  // Bia fala pelo botão geral (delega p/ sessão); Ana e Caio ouvem.
  const floorB2 = await call("/ptt/start", { method: "POST", token: b.token });
  assert.deepEqual([floorB2.json.granted, floorB2.json.scope], [true, "group"]);
  wb.sendBinary(pcmFrame(3000));
  await sleep(200);
  await call("/ptt/stop", { method: "POST", token: b.token });
  assert.equal(wa.binaries().length, 1);
  assert.equal(wc.binaries().length, 4);

  // Caio sai sem encerrar: grupo continua, ele fica sem chamada.
  const left = await call(`/calls/${summary.id}/leave`,
    { method: "POST", token: c.token });
  assert.equal(left.json.ok, true);
  assert.equal(left.json.ended, false);
  assert.equal((await call("/calls/current", { token: c.token })).json.call, null);
  const evC = await poll(c);
  assert.ok(evC.json.events.some((e) => e.type === "call-ended" &&
    e.reason === "left" && e.groupContinues === true));
  const currentA = await call("/calls/current", { token: a.token });
  assert.equal(currentA.json.call.participants.length, 2);
  // Quem saiu não chama individual quem está no grupo (ocupado).
  const busy = await call("/calls/individual",
    { method: "POST", token: c.token, body: { toId: a.user.id } });
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error.code, "target_busy");

  // Quem entra na sala durante o grupo NÃO entra automaticamente
  // (v1.3.0: grupo é de selecionados); segue livre p/ mensagem.
  const d = await join("Duda Grupo");
  assert.equal(d.call, null);
  assert.equal(d.peers.find((u) => u.id === a.user.id).busy, true);
  const currentAfterJoin = await call("/calls/current", { token: a.token });
  assert.ok(!currentAfterJoin.json.call.participants
    .some((u) => u.id === d.user.id));

  // Participante comum não encerra p/ todos; quem iniciou, sim.
  const endDenied = await call(`/calls/${summary.id}/end`,
    { method: "POST", token: b.token });
  assert.equal(endDenied.status, 403);
  assert.equal(endDenied.json.error.code, "end_not_allowed");
  const ended = await call(`/calls/${summary.id}/end`,
    { method: "POST", token: a.token });
  assert.equal(ended.json.ok, true);
  for (const u of [a, b]) {
    assert.equal((await call("/calls/current", { token: u.token })).json.call, null);
    const ev = await poll(u);
    assert.ok(ev.json.events.some((e) =>
      e.type === "call-ended" && e.call.id === summary.id));
  }
  // Duda, que não era do grupo, não recebeu o fim da chamada alheia.
  const evD = await poll(d);
  assert.ok(!evD.json.events.some((e) => e.type.startsWith("call-")));
  // Voltou ao normal: floor geral continua desligado no modo message.
  const ptt = await call("/ptt/start", { method: "POST", token: a.token });
  assert.deepEqual([ptt.json.granted, ptt.json.code], [false, "live_disabled"]);

  for (const w of [wa, wb, wc]) w.close();
  await leaveAll([a, b, c, d]);
});

test("individual: só o par ouve/recebe eventos; terceiro isolado; ocupado 409", async () => {
  const a = await join("Ana Individual");
  const b = await join("Bia Individual");
  const c = await join("Caio Terceiro");
  const [wa, wb, wc] = await Promise.all([a, b, c].map(connectAuthed));

  // Pelo nome, colaboradora -> colaboradora (sem central).
  const started = await call("/calls/individual",
    { method: "POST", token: a.token, body: { to: "bia individual" } });
  assert.equal(started.status, 201);
  const summary = started.json.call;
  assert.equal(summary.type, "individual");
  assert.deepEqual(summary.participants.map((u) => u.id).sort(),
    [a.user.id, b.user.id].sort());
  assert.ok(summary.participants.every((u) => u.audioReady));

  // Par recebe call-started; terceiro, nenhum evento da sessão.
  const evB = await poll(b);
  assert.ok(evB.json.events.some((e) =>
    e.type === "call-started" && e.call.id === summary.id));
  const evC = await poll(c);
  assert.ok(!evC.json.events.some((e) => e.type.startsWith("call-")));
  // Terceiro só vê o status público ocupado.
  const presence = await call("/presence", { token: c.token });
  assert.equal(presence.json.online.find((u) => u.id === b.user.id).status, "private");
  assert.equal(presence.json.call, null);

  // Ocupado: terceiro chamando quem está em individual e vice-versa.
  const busy1 = await call("/calls/individual",
    { method: "POST", token: c.token, body: { toId: a.user.id } });
  assert.deepEqual([busy1.status, busy1.json.error.code], [409, "target_busy"]);
  const busy2 = await call("/calls/individual",
    { method: "POST", token: a.token, body: { toId: c.user.id } });
  assert.deepEqual([busy2.status, busy2.json.error.code], [409, "caller_busy"]);
  // Terceiro não fala na sessão alheia.
  const forbidden = await call(`/calls/${summary.id}/ptt/start`,
    { method: "POST", token: c.token });
  assert.equal(forbidden.status, 403);

  // Full-duplex (v1.7.0): os dois transmitem ao mesmo tempo, sem
  // PTT/floor exclusivo; só o par ouve, Caio nada (nem tx-start).
  assert.equal(summary.fullDuplex, true);
  assert.equal(summary.audioMode, "full-duplex");
  assert.equal(summary.requiresPtt, false);
  const floorA = await call(`/calls/${summary.id}/ptt/start`,
    { method: "POST", token: a.token });
  assert.deepEqual([floorA.json.granted, floorA.json.scope,
    floorA.json.fullDuplex], [true, "individual", true]);
  const floorB = await call(`/calls/${summary.id}/ptt/start`,
    { method: "POST", token: b.token });
  assert.equal(floorB.json.granted, true);
  for (let i = 0; i < 3; i++) wa.sendBinary(pcmFrame(4000));
  wb.sendBinary(pcmFrame(5000));
  await sleep(200);
  const txB = await wb.waitFor((m) => m.kind === "text" && m.data.type === "tx-start");
  assert.equal(txB.data.scope, "individual");
  assert.equal(wb.binaries().length, 3);
  assert.equal(wa.binaries().length, 1);
  assert.equal(wc.binaries().length, 0);
  assert.equal(wc.texts("tx-start").length, 0);
  // ptt/stop de cliente antigo não fecha a ligação full-duplex.
  await call(`/calls/${summary.id}/ptt/stop`, { method: "POST", token: a.token });
  wa.sendBinary(pcmFrame(4000));
  await sleep(200);
  assert.equal(wb.binaries().length, 4);

  // Qualquer participante da individual encerra; terceiro nem o fim vê.
  const ended = await call(`/calls/${summary.id}/end`,
    { method: "POST", token: b.token });
  assert.equal(ended.json.ok, true);
  assert.equal((await call("/calls/current", { token: a.token })).json.call, null);
  const evC2 = await poll(c);
  assert.ok(!evC2.json.events.some((e) => e.type.startsWith("call-")));

  for (const w of [wa, wb, wc]) w.close();
  await leaveAll([a, b, c]);
});

test("operador preempta no grupo; privada legada continua; auditoria expõe callLog", async () => {
  const op = await joinOperator();
  const e = await join("Eli Operador");
  const f = await join("Fabio Operador");
  const [wop, we] = await Promise.all([op, e].map(connectAuthed));

  const started = await call("/calls/group", { method: "POST", token: e.token });
  const groupId = started.json.call.id;
  const floorE = await call(`/calls/${groupId}/ptt/start`,
    { method: "POST", token: e.token });
  assert.equal(floorE.json.granted, true);
  const floorF = await call(`/calls/${groupId}/ptt/start`,
    { method: "POST", token: f.token });
  assert.equal(floorF.json.granted, false);
  // Central toma o floor de quem está falando.
  const floorOp = await call(`/calls/${groupId}/ptt/start`,
    { method: "POST", token: op.token });
  assert.equal(floorOp.json.granted, true);
  assert.equal(floorOp.json.speaker, op.user.id);
  const floorE2 = await call(`/calls/${groupId}/ptt/start`,
    { method: "POST", token: e.token });
  assert.equal(floorE2.json.granted, false);
  wop.sendBinary(pcmFrame(6000));
  await sleep(200);
  await call(`/calls/${groupId}/ptt/stop`, { method: "POST", token: op.token });
  assert.equal(we.binaries().length, 1);
  // Fabio está sem canal pronto: tx-status da central indica ausente.
  const txStatus = wop.texts("tx-status").at(-1);
  assert.ok(txStatus.data.absentRecipients.some((r) => r.id === f.user.id));
  assert.ok(txStatus.data.readyRecipients.some((r) => r.id === e.user.id));
  // Operador encerra o grupo mesmo sem ter iniciado.
  await call(`/calls/${groupId}/end`, { method: "POST", token: op.token });
  assert.equal((await call("/calls/current", { token: e.token })).json.call, null);

  // Privada legada: só operador, campos/eventos antigos + novos.
  const forbidden = await call("/calls/private",
    { method: "POST", token: e.token, body: { targetId: f.user.id } });
  assert.equal(forbidden.status, 403);
  const legacy = await call("/calls/private",
    { method: "POST", token: op.token, body: { targetId: e.user.id } });
  assert.equal(legacy.status, 201);
  assert.equal(legacy.json.call.type, "individual");
  assert.equal(legacy.json.call.operator.id, op.user.id);
  assert.equal(legacy.json.call.target.id, e.user.id);
  const evE = await poll(e);
  assert.ok(evE.json.events.some((ev) => ev.type === "private-call-incoming"));
  assert.ok(evE.json.events.some((ev) => ev.type === "call-started"));
  const delivered = await call(`/calls/${legacy.json.call.id}/delivered`,
    { method: "POST", token: e.token });
  assert.ok(delivered.json.call.deliveredAt);
  const floorLegacy = await call("/ptt/start", { method: "POST", token: op.token });
  assert.deepEqual([floorLegacy.json.granted, floorLegacy.json.scope], [true, "private"]);
  wop.sendBinary(pcmFrame(7000));
  await sleep(200);
  await call("/ptt/stop", { method: "POST", token: op.token });
  assert.equal(we.binaries().length, 2);
  await call(`/calls/${legacy.json.call.id}/end`,
    { method: "POST", token: op.token });

  // Auditoria: callLog com sessões + transmissões com escopo da chamada.
  const auditRes = await call("/audit?limit=50", { token: op.token });
  assert.equal(auditRes.status, 200);
  const groupLog = auditRes.json.callLog.find((entry) => entry.id === groupId);
  assert.ok(groupLog, "sessão de grupo no callLog da auditoria");
  assert.equal(groupLog.type, "group");
  assert.equal(groupLog.startedBy.id, e.user.id);
  assert.equal(groupLog.participants.length, 3);
  assert.ok(groupLog.endedAt && groupLog.durationMs >= 0);
  assert.ok(auditRes.json.transmissions.some((t) =>
    t.scope === "group" && t.callId === groupId));
  assert.ok(auditRes.json.transmissions.some((t) => t.scope === "private"));
  const history = await call("/calls/history", { token: op.token });
  assert.ok(history.json.calls.some((entry) => entry.id === legacy.json.call.id));

  wop.close(); we.close();
  await leaveAll([op, e, f]);
});

test("audioReady cai ao desconectar o WS; timeout de inatividade encerra", async () => {
  const a = await join("Ana Prontidao");
  const b = await join("Bia Prontidao");
  const wa = await connectAuthed(a);
  const wb = await connectAuthed(b);
  const started = await call("/calls/group", { method: "POST", token: a.token });
  assert.ok(started.json.call.participants.every((u) => u.audioReady));

  wb.close();
  await sleep(300);
  const current = await call("/calls/current", { token: a.token });
  assert.equal(
    current.json.call.participants.find((u) => u.id === b.user.id).audioReady,
    false);
  const evA = await poll(a);
  assert.ok(evA.json.events.some((e) => e.type === "call-updated" &&
    e.call.participants.find((u) => u.id === b.user.id)?.audioReady === false));
  await call(`/calls/${started.json.call.id}/end`,
    { method: "POST", token: a.token });

  // Inatividade encerra sozinho e limpa o floor.
  process.env.PRIVATE_CALL_TIMEOUT_MS = "200";
  try {
    const individual = await call("/calls/individual",
      { method: "POST", token: a.token, body: { toId: b.user.id } });
    assert.equal(individual.status, 201);
    await call(`/calls/${individual.json.call.id}/ptt/start`,
      { method: "POST", token: a.token });
    await sleep(1600);
    assert.equal((await call("/calls/current", { token: a.token })).json.call, null);
    assert.equal((await call("/calls/current", { token: b.token })).json.call, null);
  } finally {
    delete process.env.PRIVATE_CALL_TIMEOUT_MS;
  }

  wa.close();
  await leaveAll([a, b]);
});
