// Grupos Portaria/Técnica (v1.10.0): isolamento total, quem está
// nos dois ouve os dois, central ajusta participação e fala com um
// ou ambos, chamada de grupo por canal e mista por seleção.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
delete process.env.ROOM_PIN;
delete process.env.SENTINELA_GROUPS;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-grupos-"));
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
  const r = await fetch(base + pathname, { method,
    headers: { "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
async function sendMsg(token, query) {
  const r = await fetch(`${base}/messages?${query}`, { method: "POST",
    headers: { "Content-Type": "audio/webm",
      Authorization: `Bearer ${token}` },
    body: Buffer.concat([Buffer.from([0x1a,0x45,0xdf,0xa3]),
      Buffer.alloc(64)]) });
  return { status: r.status, json: await r.json() };
}
const join = async (name, groups) =>
  (await call("/join", { method: "POST", body: { name, groups } })).json;
const joinOperator = async (name = "Central Grupos") =>
  (await call("/join", { method: "POST", body: { name,
    role: "operator", password: "senha-teste-operador" } })).json;
const poll = (user, cursor = user.cursor) =>
  call(`/events/poll?cursor=${cursor}&timeout=1`, { token: user.token });
const leaveAll = async (users) => {
  for (const u of users) await call("/leave", { method: "POST", token: u.token });
};
const hasMessage = async (user, id, cursor) => {
  const ev = await poll(user, cursor);
  return { found: ev.json.events.some((e) => e.message?.id === id),
    event: ev.json.events.find((e) => e.message?.id === id),
    cursor: ev.json.cursor };
};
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


async function wsAuth(user) {
  const ws = await WsClient.connect();
  ws.send({ type: "auth", token: user.token,
    capabilities: { nearLive: true } });
  await ws.waitFor((m) => m.kind === "text" &&
    (m.data.type === "audio-ready" || m.data.type === "auth-ok" ||
     m.data.type === "ready"), 3000).catch(() => sleep(300));
  return ws;
}

test("config define Portaria/Técnica com bipe diferente", async () => {
  const config = (await call("/config")).json;
  assert.equal(config.version, "1.12.0");
  assert.deepEqual(config.groups.map((g) => g.id), ["portaria", "tecnica"]);
  assert.deepEqual(config.groups.map((g) => g.label), ["Portaria", "Técnica"]);
  assert.notEqual(config.groups[0].beep.hz, config.groups[1].beep.hz);
  assert.equal(config.features.channelGroups, true);
  assert.equal(config.clientGuidance.groups.chooseOnJoin, true);
  assert.equal(config.clientGuidance.groups.isolation, true);
});

test("mensagem geral isolada; quem está nos dois ouve os dois", async () => {
  const op = await joinOperator();
  const portaria = await join("Paulo Portaria", ["portaria"]);
  const tecnica = await join("Tina Técnica", ["tecnica"]);
  const ambos = await join("Ambos Grupos", ["portaria", "tecnica"]);
  assert.deepEqual(portaria.user.groups, ["portaria"]);
  assert.deepEqual(ambos.user.groupLabels, ["Portaria", "Técnica"]);

  const daPortaria = await sendMsg(portaria.token,
    "scope=general&groups=portaria");
  assert.equal(daPortaria.status, 201);
  assert.deepEqual(daPortaria.json.message.channelGroups, ["portaria"]);
  assert.deepEqual(daPortaria.json.message.channelGroupLabels, ["Portaria"]);
  assert.equal((await hasMessage(tecnica, daPortaria.json.message.id)).found, false);
  const evAmbos = await hasMessage(ambos, daPortaria.json.message.id);
  assert.equal(evAmbos.found, true);
  assert.equal(evAmbos.event.message.beep.group, "portaria");
  assert.equal((await hasMessage(op, daPortaria.json.message.id)).found, true);
  const listTecnica = await call("/messages", { token: tecnica.token });
  assert.ok(!listTecnica.json.messages.some(
    (m) => m.id === daPortaria.json.message.id));
  const dl = await fetch(`${base}/messages/${daPortaria.json.message.id}/audio`,
    { headers: { Authorization: `Bearer ${tecnica.token}` } });
  assert.equal(dl.status, 403);

  // Quem está nos dois escolhe um por vez.
  const daTecnica = await sendMsg(ambos.token, "scope=general&groups=tecnica");
  assert.equal(daTecnica.status, 201);
  assert.equal((await hasMessage(tecnica, daTecnica.json.message.id)).found, true);
  assert.equal((await hasMessage(portaria, daTecnica.json.message.id)).found, false);
  const proibida = await sendMsg(portaria.token, "scope=general&groups=tecnica");
  assert.equal(proibida.status, 400);
  assert.equal(proibida.json.error.code, "group_not_allowed");
  const dois = await sendMsg(ambos.token,
    "scope=general&groups=portaria,tecnica");
  assert.equal(dois.status, 400);

  // Central fala com ambos num aviso geral.
  const aviso = await sendMsg(op.token,
    "scope=general&groups=portaria,tecnica");
  assert.equal(aviso.status, 201);
  assert.equal((await hasMessage(portaria, aviso.json.message.id)).found, true);
  assert.equal((await hasMessage(tecnica, aviso.json.message.id)).found, true);
  await leaveAll([op, portaria, tecnica, ambos]);
});

test("central ajusta participação online e offline", async () => {
  const op = await joinOperator("Central Ajuste");
  const duda = await join("Duda Ajuste", ["portaria"]);
  const denied = await call("/groups/membership", { method: "POST",
    token: duda.token, body: { name: "Duda Ajuste", groups: ["tecnica"] } });
  assert.equal(denied.status, 403);
  const adjusted = await call("/groups/membership", { method: "POST",
    token: op.token,
    body: { userId: duda.user.id, groups: ["portaria", "tecnica"] } });
  assert.equal(adjusted.status, 200);
  assert.deepEqual(adjusted.json.user.groups, ["portaria", "tecnica"]);
  const ev = await poll(duda);
  assert.ok(ev.json.events.some((e) => e.type === "groups-updated"));
  await leaveAll([duda]);
  await call("/groups/membership", { method: "POST", token: op.token,
    body: { name: "Duda Ajuste", groups: ["tecnica"] } });
  const duda2 = await join("Duda Ajuste"); // sem escolha: vale o ajuste
  assert.deepEqual(duda2.user.groups, ["tecnica"]);
  await leaveAll([op, duda2]);
});

test("chamada de grupo respeita canal; seleção mista junta os dois", async () => {
  const op = await joinOperator("Central Chamada Grupo");
  const paulo = await join("Paulo Chamada", ["portaria"]);
  const tina = await join("Tina Chamada", ["tecnica"]);
  const ambos = await join("Ambos Chamada", ["portaria", "tecnica"]);
  const started = await call("/calls/group", { method: "POST",
    token: paulo.token, body: { groups: ["portaria"] } });
  assert.equal(started.status, 201);
  assert.deepEqual(started.json.call.channelGroups, ["portaria"]);
  const names = started.json.call.participants.map((p) => p.name);
  assert.ok(names.includes("Paulo Chamada"));
  assert.ok(names.includes("Ambos Chamada"));
  assert.ok(!names.includes("Tina Chamada"));
  await call(`/calls/${started.json.call.id}/end`,
    { method: "POST", token: paulo.token });

  const mixed = await call("/calls/group", { method: "POST",
    token: paulo.token,
    body: { participantIds: [tina.user.id, ambos.user.id] } });
  assert.equal(mixed.status, 201);
  assert.deepEqual(mixed.json.call.participants.map((p) => p.name).sort(),
    ["Ambos Chamada", "Paulo Chamada", "Tina Chamada"]);
  await call(`/calls/${mixed.json.call.id}/end`,
    { method: "POST", token: paulo.token });
  await leaveAll([op, paulo, tina, ambos]);
});

test("quase ao vivo da Portaria não chega à Técnica", async () => {
  const paulo = await join("Paulo Quase", ["portaria"]);
  const tina = await join("Tina Quase", ["tecnica"]);
  const ambos = await join("Ambos Quase", ["portaria", "tecnica"]);
  const wsPaulo = await wsAuth(paulo);
  const wsTina = await wsAuth(tina);
  const wsAmbos = await wsAuth(ambos);
  wsPaulo.send({ type: "near-live-start",
    destination: { scope: "general", groups: ["portaria"] } });
  const started = await wsPaulo.waitFor((m) => m.kind === "text" &&
    m.data.type === "near-live-started", 3000);
  const txId = started.data.txId;
  const startAmbos = await wsAmbos.waitFor((m) => m.kind === "text" &&
    m.data.type === "near-live-start" && m.data.txId === txId, 3000);
  assert.deepEqual(startAmbos.data.channelGroups, ["portaria"]);
  assert.equal(startAmbos.data.beep.group, "portaria");
  const pcm = Buffer.alloc(16000).toString("base64");
  wsPaulo.send({ type: "near-live-chunk", txId, seq: 0, pcm });
  await wsAmbos.waitFor((m) => m.kind === "text" &&
    m.data.type === "near-live-chunk" && m.data.txId === txId, 3000);
  await sleep(300);
  assert.ok(!wsTina.messages.some((m) => m.data?.txId === txId));
  wsPaulo.send({ type: "near-live-end", txId, totalChunks: 1 });
  await wsPaulo.waitFor((m) => m.kind === "text" &&
    m.data.type === "near-live-ended", 3000);
  wsPaulo.close(); wsTina.close(); wsAmbos.close();
  await leaveAll([paulo, tina, ambos]);
});

test("web: escolha na entrada, seletor discreto e bipe por grupo", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(html, /id="joinGroups"/);
  assert.match(html, /id="speakGroupSelector"/);
  assert.match(app, /function renderJoinGroups/);
  assert.match(app, /function renderSpeakGroupSelector/);
  assert.match(app, /label: "Ambos"/);
  assert.match(app, /function beepGroup/);
  assert.match(app, /cycleMembership\(u\)/);
  assert.match(app, /startChannelGroupCall\(id\)/);
});

test("android: escolha, seletor, canal, ajuste e bipe por grupo", () => {
  const base = path.join(__dirname, "..", "..", "sentinela-xp-android",
    "app", "src", "main", "java", "br", "com", "sentinela", "ptt");
  const main = fs.readFileSync(path.join(base, "MainActivity.kt"), "utf8");
  const engine = fs.readFileSync(path.join(base, "RadioEngine.kt"), "utf8");
  const estado = fs.readFileSync(path.join(base, "EstadoRadio.kt"), "utf8");
  const audio = fs.readFileSync(path.join(base, "AudioHelper.kt"), "utf8");
  assert.match(main, /Seu grupo/);
  assert.match(main, /desenharSeletorGrupos/);
  assert.match(main, /"Ambos"/);
  assert.match(main, /Chamar \$\{grupo\.rotulo\}/);
  assert.match(main, /ajustarGruposPessoa/);
  assert.match(engine, /corpo\.put\("groups", JSONArray\(escolhidos\)\)/);
  assert.match(engine, /\/api\/v1\/groups\/membership/);
  assert.match(engine, /groups-updated/);
  assert.match(engine, /iniciarChamadaCanal/);
  assert.match(estado, /fun lerGruposConfig/);
  assert.match(audio, /fun bipeGrupo/);
});
