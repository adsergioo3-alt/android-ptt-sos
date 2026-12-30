// Quase ao vivo (v1.5.0, preparado localmente): pedaços numerados de
// PCM pelo WS /api/v1/audio no modo message; só quem declarou
// capabilities.nearLive no auth ouve os pedaços; ao encerrar vira a
// mensagem normal no histórico (WAV, receipts, fila offline).
// Escopos geral/privado/grupo com isolamento no servidor, reenvio de
// faltante só p/ destinatário, cancelamento e config do servidor.
// Cliente WebSocket mínimo à mão (mesmo padrão de audio-relay.test.js).
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

let base, port, server;
process.env.SENTINELA_MODE = "message";
process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
delete process.env.SENTINELA_NEAR_LIVE;
delete process.env.SENTINELA_NEAR_LIVE_CHUNK_MS;
delete process.env.SENTINELA_NEAR_LIVE_BUFFER_MS;
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "sentinela-quase-ao-vivo-"));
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
  (await call("/join", { method: "POST", body: { name, pin: "1234" } })).json;
const joinOperator = async (name = "Central") =>
  (await call("/join", { method: "POST",
    body: { name, role: "operator", password: "senha-teste-operador" } })).json;

function encodeClientFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mask = crypto.randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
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
      socket.on("close", () => client._push({ kind: "close", data: null }));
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
      else if (opcode === 0x9) this.socket.write(encodeClientFrame(0xa, payload));
      else if (opcode === 0x8) {
        this._push({ kind: "close", data: payload.length >= 2 ? payload.readUInt16BE(0) : null });
        this.socket.destroy();
      }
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
  // Espera a N-ésima mensagem que casa (p/ reenvios do mesmo seq).
  async waitForCount(pred, count, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.messages.filter(pred).length >= count) return;
      await sleep(20);
    }
    throw new Error(`timeout esperando ${count} mensagens WS`);
  }
  texts(type, txId) {
    return this.messages.filter((m) => m.kind === "text" &&
      m.data.type === type && (!txId || m.data.txId === txId));
  }
  send(obj) { this.socket.write(encodeClientFrame(0x1, JSON.stringify(obj))); }
  async auth(token, capable = true) {
    this.send({ type: "auth", token,
      ...(capable ? { capabilities: { nearLive: true } } : {}) });
    const ready = await this.waitFor(
      (m) => m.kind === "text" && m.data.type === "ready");
    return ready.data;
  }
  close() {
    try { this.socket.write(encodeClientFrame(0x8, Buffer.alloc(0))); } catch {}
    this.socket.destroy();
  }
}
async function connectWs(user, capable = true) {
  const ws = await WsClient.connect();
  const ready = await ws.auth(user.token, capable);
  assert.equal(ready.user.id, user.user.id);
  return ws;
}
// Pedaço de PCM de teste: 0,1 s (3200 bytes) com valor reconhecível.
const chunkPcm = (value) => {
  const buf = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) buf.writeInt16LE(value, i * 2);
  return buf;
};
const b64 = (buf) => buf.toString("base64");
async function startTx(ws, destination) {
  const from = ws.messages.length;
  ws.send({ type: "near-live-start", destination });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const found = ws.messages.slice(from).find((m) => m.kind === "text" &&
      (m.data.type === "near-live-started" || m.data.type === "near-live-error"));
    if (found) return found.data;
    await sleep(10);
  }
  throw new Error("timeout esperando near-live-started/error");
}
async function cleanup(pairs) {
  for (const [user, ws] of pairs) {
    if (ws) ws.close();
    if (user) await call("/leave", { method: "POST", token: user.token });
  }
  await sleep(30);
}

test("config: nearLive aditivo no protocolo 2, env manda chunk/buffer e desliga", async () => {
  const config = (await call("/config")).json;
  assert.equal(config.version, "1.11.0");
  assert.equal(config.protocolVersion, 2);
  assert.equal(config.features.nearLive, true);
  assert.equal(config.features.groupMessages, true);
  for (const holder of [config.capabilities.nearLive,
      config.clientGuidance.nearLive, config.audio.nearLive, config.nearLive]) {
    assert.equal(holder.enabled, true);
    assert.equal(holder.chunkMs, 500);
    assert.equal(holder.bufferMs, 1500);
  }
  assert.equal(config.audio.forNearLive, true);
  assert.equal(config.audio.enabled, true);
  assert.equal(config.clientGuidance.nearLive.recadoUsesNearLive, false);
  assert.deepEqual(config.voiceMessage.scopes, ["general", "private", "group"]);

  process.env.SENTINELA_NEAR_LIVE_CHUNK_MS = "250";
  process.env.SENTINELA_NEAR_LIVE_BUFFER_MS = "900";
  try {
    const custom = (await call("/config")).json;
    assert.equal(custom.capabilities.nearLive.chunkMs, 250);
    assert.equal(custom.capabilities.nearLive.bufferMs, 900);
  } finally {
    delete process.env.SENTINELA_NEAR_LIVE_CHUNK_MS;
    delete process.env.SENTINELA_NEAR_LIVE_BUFFER_MS;
  }
  process.env.SENTINELA_NEAR_LIVE = "0";
  try {
    const off = (await call("/config")).json;
    assert.equal(off.features.nearLive, false);
    assert.equal(off.capabilities.nearLive.enabled, false);
    assert.equal(off.audio.forNearLive, false);
  } finally {
    delete process.env.SENTINELA_NEAR_LIVE;
  }
});

test("geral: pedaços em ordem c/ ack, vira mensagem; sem capacidade não recebe pedaço", async () => {
  const a = await join("Remetente Geral");
  const b = await join("Ouvinte Capaz");
  const c = await join("App Antigo");
  const wa = await connectWs(a);
  const wb = await connectWs(b, true);
  const wc = await connectWs(c, false); // não declarou a capacidade

  const started = await startTx(wa, { scope: "general" });
  assert.equal(started.type, "near-live-started");
  assert.equal(started.chunkMs, 500);
  assert.equal(started.bufferMs, 1500);
  const txId = started.txId;

  const startB = await wb.waitFor((m) => m.data.type === "near-live-start" &&
    m.data.txId === txId);
  assert.equal(startB.data.from, "Remetente Geral");
  assert.equal(startB.data.fromId, a.user.id);
  assert.equal(startB.data.scope, "general");
  assert.equal(startB.data.chunkMs, 500);
  assert.equal(startB.data.bufferMs, 1500);

  const parts = [chunkPcm(1000), chunkPcm(2000), chunkPcm(3000)];
  for (let seq = 0; seq < 3; seq++)
    wa.send({ type: "near-live-chunk", txId, seq, pcm: b64(parts[seq]) });
  await wb.waitForCount((m) => m.data.type === "near-live-chunk" &&
    m.data.txId === txId, 3);
  const received = wb.texts("near-live-chunk", txId).map((m) => m.data);
  assert.deepEqual(received.map((m) => m.seq), [0, 1, 2]); // em ordem
  assert.deepEqual(received.map((m) => Buffer.from(m.pcm, "base64")), parts);
  await wa.waitForCount((m) => m.data.type === "near-live-ack" &&
    m.data.txId === txId, 3);
  assert.deepEqual(wa.texts("near-live-ack", txId).map((m) => m.data.seq),
    [0, 1, 2]);
  // App antigo: nenhum pedaço, nenhum aviso de quase ao vivo.
  assert.equal(wc.messages.filter((m) =>
    String(m.data?.type || "").startsWith("near-live-")).length, 0);

  wa.send({ type: "near-live-end", txId, totalChunks: 3 });
  const ended = await wa.waitFor((m) => m.data.type === "near-live-ended" &&
    m.data.txId === txId);
  const messageId = ended.data.messageId;
  assert.ok(messageId);
  const endB = await wb.waitFor((m) => m.data.type === "near-live-end" &&
    m.data.txId === txId);
  assert.equal(endB.data.messageId, messageId);

  // Histórico: mensagem normal WAV, com marca do quase ao vivo.
  const listB = (await call("/messages?limit=30", { token: b.token })).json;
  const msg = listB.messages.find((m) => m.id === messageId);
  assert.ok(msg, "mensagem no histórico do ouvinte");
  assert.equal(msg.scope, "general");
  assert.equal(msg.kind, "message");
  assert.equal(msg.recado, false);
  assert.equal(msg.nearLive, true);
  assert.equal(msg.nearLiveTxId, txId);
  assert.equal(msg.mime, "audio/wav");
  assert.ok(msg.autoplayExpiresAt, "validade de autoplay de 2h presente");
  // Quem ouviu quase ao vivo entra com delivered, ainda sem played.
  const receiptB = msg.receipts.find((r) => r.name === "Ouvinte Capaz");
  assert.ok(receiptB?.deliveredAt);
  assert.equal(receiptB.playedAt, null);
  assert.equal(msg.receipts.some((r) => r.name === "App Antigo"), false);

  // App antigo online recebe a final ao vivo por evento; fila
  // pending não traz normal (só recado), resumo mostra não ouvida.
  const pendingC = (await call("/messages/pending", { token: c.token })).json;
  assert.ok(!pendingC.messages.some((m) => m.id === messageId));
  assert.ok(pendingC.unreadSummary.count >= 1);

  // Áudio final = WAV com os pedaços na ordem.
  const audioRes = await fetch(`${base}/messages/${messageId}/audio`,
    { headers: { Authorization: `Bearer ${b.token}` } });
  assert.equal(audioRes.status, 200);
  const wav = Buffer.from(await audioRes.arrayBuffer());
  assert.equal(wav.subarray(0, 4).toString("latin1"), "RIFF");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.deepEqual(wav.subarray(44), Buffer.concat(parts));

  // Confirma played pela API existente.
  const played = await call(`/messages/${messageId}/played`,
    { method: "POST", token: b.token });
  assert.equal(played.status, 200);
  assert.equal(played.json.message.playedByMe, true);

  await cleanup([[a, wa], [b, wb], [c, wc]]);
});

test("faltante no end: servidor pede, remetente reenvia e completa na ordem", async () => {
  const a = await join("Remetente Falha");
  const b = await join("Ouvinte Falha");
  const wa = await connectWs(a);
  const wb = await connectWs(b);
  const { txId } = await startTx(wa, { scope: "general" });
  const parts = [chunkPcm(1100), chunkPcm(2200), chunkPcm(3300)];
  wa.send({ type: "near-live-chunk", txId, seq: 0, pcm: b64(parts[0]) });
  wa.send({ type: "near-live-chunk", txId, seq: 2, pcm: b64(parts[2]) });
  wa.send({ type: "near-live-end", txId, totalChunks: 3 });
  const missing = await wa.waitFor((m) => m.data.type === "near-live-missing" &&
    m.data.txId === txId);
  assert.deepEqual(missing.data.seqs, [1]);
  // Ainda não virou mensagem.
  const before = (await call("/messages?limit=30", { token: a.token })).json;
  assert.equal(before.messages.some((m) => m.nearLiveTxId === txId), false);

  wa.send({ type: "near-live-chunk", txId, seq: 1, pcm: b64(parts[1]) });
  wa.send({ type: "near-live-end", txId, totalChunks: 3 });
  const ended = await wa.waitFor((m) => m.data.type === "near-live-ended" &&
    m.data.txId === txId);
  await wb.waitForCount((m) => m.data.type === "near-live-chunk" &&
    m.data.txId === txId, 3);
  const audioRes = await fetch(`${base}/messages/${ended.data.messageId}/audio`,
    { headers: { Authorization: `Bearer ${b.token}` } });
  const wav = Buffer.from(await audioRes.arrayBuffer());
  assert.deepEqual(wav.subarray(44), Buffer.concat(parts)); // ordem dos seqs
  await cleanup([[a, wa], [b, wb]]);
});

test("request: reenvio só p/ destinatário; terceiro não recebe nada", async () => {
  const op = await joinOperator("Central Pedido");
  const b = await join("Destino Pedido");
  const terceiro = await join("Terceiro Pedido");
  const wop = await connectWs(op);
  const wb = await connectWs(b);
  const wt = await connectWs(terceiro);
  const { txId } = await startTx(wop,
    { scope: "private", to: "Destino Pedido" });
  await wb.waitFor((m) => m.data.type === "near-live-start" && m.data.txId === txId);
  wop.send({ type: "near-live-chunk", txId, seq: 0, pcm: b64(chunkPcm(4000)) });
  await wb.waitForCount((m) => m.data.type === "near-live-chunk" &&
    m.data.txId === txId, 1);
  // Terceiro não foi avisado e, mesmo pedindo com o txId, nada recebe.
  assert.equal(wt.texts("near-live-start", txId).length, 0);
  assert.equal(wt.texts("near-live-chunk", txId).length, 0);
  wt.send({ type: "near-live-request", txId, seqs: [0] });
  await sleep(200);
  assert.equal(wt.texts("near-live-chunk", txId).length, 0);
  // Destinatário pede o faltante: reenvio só p/ ele.
  wb.send({ type: "near-live-request", txId, seqs: [0, 9] });
  await wb.waitForCount((m) => m.data.type === "near-live-chunk" &&
    m.data.txId === txId, 2);
  assert.equal(wop.texts("near-live-chunk", txId).length, 0);
  assert.equal(wt.texts("near-live-chunk", txId).length, 0);

  wop.send({ type: "near-live-end", txId, totalChunks: 1 });
  const ended = await wop.waitFor((m) => m.data.type === "near-live-ended" &&
    m.data.txId === txId);
  // Isolamento do privado final: terceiro não lista nem baixa.
  const listT = (await call("/messages?limit=30", { token: terceiro.token })).json;
  assert.equal(listT.messages.some((m) => m.id === ended.data.messageId), false);
  const getT = await call(`/messages/${ended.data.messageId}`,
    { token: terceiro.token });
  assert.equal(getT.status, 403);
  const pendingB = (await call("/messages/pending", { token: b.token })).json;
  assert.ok(!pendingB.messages.some((m) => m.id === ended.data.messageId));
  await cleanup([[op, wop], [b, wb], [terceiro, wt]]);
});

test("privado colaborador->central; colaborador->colaborador é recusado", async () => {
  const op = await joinOperator("Central Privado");
  const a = await join("Colab Privado");
  const outro = await join("Outro Privado");
  const wop = await connectWs(op);
  const wa = await connectWs(a);
  const wo = await connectWs(outro);

  const refused = await startTx(wa, { scope: "private", to: "Outro Privado" });
  assert.equal(refused.type, "near-live-error");
  assert.equal(refused.code, "private_recipient_not_allowed");

  const { txId } = await startTx(wa, { scope: "private", to: "operator" });
  await wop.waitFor((m) => m.data.type === "near-live-start" && m.data.txId === txId);
  wa.send({ type: "near-live-chunk", txId, seq: 0, pcm: b64(chunkPcm(5000)) });
  await wop.waitForCount((m) => m.data.type === "near-live-chunk" &&
    m.data.txId === txId, 1);
  assert.equal(wo.texts("near-live-chunk", txId).length, 0);
  wa.send({ type: "near-live-end", txId, totalChunks: 1 });
  const ended = await wa.waitFor((m) => m.data.type === "near-live-ended" &&
    m.data.txId === txId);
  const msgOp = (await call(`/messages/${ended.data.messageId}`,
    { token: op.token })).json.message;
  assert.equal(msgOp.scope, "private");
  assert.equal(msgOp.recipientRole, "operator");
  assert.ok(msgOp.receipts.some((r) => r.name === "Central Privado" && r.deliveredAt));
  const getOutro = await call(`/messages/${ended.data.messageId}`,
    { token: outro.token });
  assert.equal(getOutro.status, 403);
  await cleanup([[op, wop], [a, wa], [outro, wo]]);
});

test("grupo selecionado: só escolhidos ouvem e veem; offline é recusado", async () => {
  const a = await join("Remetente Grupo");
  const b = await join("Selecionado Um");
  const c = await join("Selecionado Dois");
  const d = await join("Fora Do Grupo");
  const wa = await connectWs(a);
  const wb = await connectWs(b);
  const wc = await connectWs(c);
  const wd = await connectWs(d);

  const offline = await startTx(wa,
    { scope: "group", participants: ["Selecionado Um", "Fantasma Grupo"] });
  assert.equal(offline.type, "near-live-error");
  assert.equal(offline.code, "participant_offline");

  const { txId } = await startTx(wa, { scope: "group",
    participants: ["Selecionado Um", "Selecionado Dois"] });
  for (const w of [wb, wc]) {
    const start = await w.waitFor((m) => m.data.type === "near-live-start" &&
      m.data.txId === txId);
    assert.equal(start.data.scope, "group");
  }
  wa.send({ type: "near-live-chunk", txId, seq: 0, pcm: b64(chunkPcm(6000)) });
  for (const w of [wb, wc])
    await w.waitForCount((m) => m.data.type === "near-live-chunk" &&
      m.data.txId === txId, 1);
  await sleep(150);
  assert.equal(wd.texts("near-live-start", txId).length, 0);
  assert.equal(wd.texts("near-live-chunk", txId).length, 0);

  wa.send({ type: "near-live-end", txId, totalChunks: 1 });
  const ended = await wa.waitFor((m) => m.data.type === "near-live-ended" &&
    m.data.txId === txId);
  const msgB = (await call(`/messages/${ended.data.messageId}`,
    { token: b.token })).json.message;
  assert.equal(msgB.scope, "group");
  assert.equal(msgB.recipientKeys.length, 2);
  assert.deepEqual(msgB.recipients.map((r) => r.name).sort(),
    ["Selecionado Dois", "Selecionado Um"]);
  for (const u of [b, c]) {
    const pending = (await call("/messages/pending", { token: u.token })).json;
    assert.ok(!pending.messages.some((m) => m.id === ended.data.messageId));
  }
  const pendingD = (await call("/messages/pending", { token: d.token })).json;
  assert.equal(pendingD.messages.some((m) => m.id === ended.data.messageId), false);
  const listD = (await call("/messages?limit=30", { token: d.token })).json;
  assert.equal(listD.messages.some((m) => m.id === ended.data.messageId), false);
  assert.equal((await call(`/messages/${ended.data.messageId}`,
    { token: d.token })).status, 403);
  await cleanup([[a, wa], [b, wb], [c, wc], [d, wd]]);
});

test("cancelamento não cria mensagem e avisa quem ouvia", async () => {
  const a = await join("Remetente Cancela");
  const b = await join("Ouvinte Cancela");
  const wa = await connectWs(a);
  const wb = await connectWs(b);
  const { txId } = await startTx(wa, { scope: "general" });
  await wb.waitFor((m) => m.data.type === "near-live-start" && m.data.txId === txId);
  wa.send({ type: "near-live-chunk", txId, seq: 0, pcm: b64(chunkPcm(7000)) });
  await wb.waitForCount((m) => m.data.type === "near-live-chunk" &&
    m.data.txId === txId, 1);
  wa.send({ type: "near-live-cancel", txId });
  await wa.waitFor((m) => m.data.type === "near-live-cancelled" &&
    m.data.txId === txId);
  await wb.waitFor((m) => m.data.type === "near-live-cancel" &&
    m.data.txId === txId);
  const list = (await call("/messages?limit=30", { token: a.token })).json;
  assert.equal(list.messages.some((m) => m.nearLiveTxId === txId), false);
  await cleanup([[a, wa], [b, wb]]);
});

test("limites: um por remetente, pedaço inválido, desligado e ocioso", async () => {
  const a = await join("Remetente Limites");
  const b = await join("Ouvinte Limites");
  const wa = await connectWs(a);
  const wb = await connectWs(b);
  const { txId } = await startTx(wa, { scope: "general" });
  const second = await startTx(wa, { scope: "general" });
  assert.equal(second.type, "near-live-error");
  assert.equal(second.code, "near_live_busy");

  wa.send({ type: "near-live-chunk", txId, seq: 0,
    pcm: b64(Buffer.alloc(24000)) }); // acima do teto do pedaço
  const invalid = await wa.waitFor((m) => m.data.type === "near-live-error" &&
    m.data.code === "invalid_chunk" && m.data.txId === txId);
  assert.equal(invalid.data.seq, 0);
  wa.send({ type: "near-live-chunk", txId, seq: -1, pcm: b64(chunkPcm(1)) });
  await wa.waitForCount((m) => m.data.type === "near-live-error" &&
    m.data.code === "invalid_chunk", 2);
  assert.equal(wb.texts("near-live-chunk", txId).length, 0);
  wa.send({ type: "near-live-cancel", txId });
  await wa.waitFor((m) => m.data.type === "near-live-cancelled" &&
    m.data.txId === txId);

  // Desligado por env: start recusado com código próprio.
  process.env.SENTINELA_NEAR_LIVE = "0";
  try {
    const off = await startTx(wa, { scope: "general" });
    assert.equal(off.type, "near-live-error");
    assert.equal(off.code, "near_live_disabled");
  } finally {
    delete process.env.SENTINELA_NEAR_LIVE;
  }

  // Ocioso: sem pedaço dentro do prazo, cancela e avisa o ouvinte.
  process.env.SENTINELA_NEAR_LIVE_IDLE_MS = "300";
  try {
    const idle = await startTx(wa, { scope: "general" });
    assert.equal(idle.type, "near-live-started");
    await wb.waitFor((m) => m.data.type === "near-live-start" &&
      m.data.txId === idle.txId);
    const cancel = await wb.waitFor((m) => m.data.type === "near-live-cancel" &&
      m.data.txId === idle.txId, 3000);
    assert.equal(cancel.data.reason, "session_timeout");
    const list = (await call("/messages?limit=30", { token: a.token })).json;
    assert.equal(list.messages.some((m) => m.nearLiveTxId === idle.txId), false);
  } finally {
    delete process.env.SENTINELA_NEAR_LIVE_IDLE_MS;
  }
  await cleanup([[a, wa], [b, wb]]);
});

test("cliente web: declara capacidade, envia/ouve pedaços e suprime duplicado", () => {
  const app = fs.readFileSync(
    path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(app, /capabilities: \{ nearLive: true, privateCallRing: true \}/);
  assert.match(app, /near-live-start/);
  assert.match(app, /near-live-chunk/);
  assert.match(app, /near-live-request/);
  assert.match(app, /near-live-end/);
  assert.match(app, /near-live-missing/);
  // Recado e fallback continuam pelo MediaRecorder.
  assert.match(app, /dest\.recado/);
  assert.match(app, /MediaRecorder/);
  // Supressão do autoplay duplicado pelo messageId/nearLiveTxId.
  assert.match(app, /nearLiveTxId/);
  assert.match(app, /suppressed/);
});
