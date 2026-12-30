// Seletor de mensagem individual filtrado pelo grupo selecionado
// (v1.12.0): Portaria só quem é da Portaria, Técnica idem, central
// em Ambos todos sem duplicar; servidor recusa envio individual
// para fora do grupo declarado (gravado e quase ao vivo).
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.ROOM_PIN;
delete process.env.SENTINELA_GROUPS;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-seletor-grupo-"));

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
const join = async (name, groups) =>
  (await call("/join", { method: "POST", body: { name, groups } })).json;
const joinOperator = async (name = "Central Seletor") =>
  (await call("/join", { method: "POST",
    body: { name, role: "operator",
      password: "senha-teste-operador" } })).json;
const leaveAll = async (users) => {
  for (const u of users)
    await call("/leave", { method: "POST", token: u.token });
};

test("config anuncia seletor individual por grupo", async () => {
  const config = (await call("/config")).json;
  assert.equal(config.version, "1.12.0");
  assert.equal(config.features.individualMessageSelectByGroup, true);
  assert.equal(
    config.clientGuidance.messages.individualMessageSelectByGroup, true);
});

test("servidor recusa individual fora do grupo selecionado", async () => {
  const op = await joinOperator();
  const paula = await join("Paula Portaria Seletor", ["portaria"]);
  const tiago = await join("Tiago Tecnica Seletor", ["tecnica"]);
  const bia = await join("Bia Ambos Seletor", ["portaria", "tecnica"]);

  // Portaria selecionada: só quem é da Portaria (Paula e Bia).
  const okPaula = await sendMsg(op.token,
    "to=Paula%20Portaria%20Seletor&groups=portaria");
  assert.equal(okPaula.status, 201);
  const okBia = await sendMsg(op.token,
    "to=Bia%20Ambos%20Seletor&groups=portaria");
  assert.equal(okBia.status, 201);
  const fora = await sendMsg(op.token,
    "to=Tiago%20Tecnica%20Seletor&groups=portaria");
  assert.equal(fora.status, 403);
  assert.equal(fora.json.error.code, "recipient_not_in_selected_group");

  // Técnica selecionada: Tiago e Bia sim, Paula não.
  const okTiago = await sendMsg(op.token,
    "to=Tiago%20Tecnica%20Seletor&groups=tecnica");
  assert.equal(okTiago.status, 201);
  const fora2 = await sendMsg(op.token,
    "to=Paula%20Portaria%20Seletor&groups=tecnica");
  assert.equal(fora2.status, 403);

  // Ambos: todos, inclusive quem está nos dois (uma vez só).
  for (const nome of ["Paula%20Portaria%20Seletor",
      "Tiago%20Tecnica%20Seletor", "Bia%20Ambos%20Seletor"]) {
    const sent = await sendMsg(op.token,
      `to=${nome}&groups=portaria,tecnica`);
    assert.equal(sent.status, 201, nome);
  }

  // Grupo inválido continua recusado; sem groups = cliente antigo.
  const invalido = await sendMsg(op.token,
    "to=Paula%20Portaria%20Seletor&groups=inexistente");
  assert.equal(invalido.status, 400);
  const legado = await sendMsg(op.token, "to=Tiago%20Tecnica%20Seletor");
  assert.equal(legado.status, 201);

  await leaveAll([op, paula, tiago, bia]);
});

test("web e Android filtram o seletor pelo grupo selecionado", () => {
  const app = fs.readFileSync(
    path.join(__dirname, "..", "public", "app.js"), "utf8");
  assert.match(app, /function inSelectedGroup/);
  assert.match(app, /canIndividualMessage\(u\) && inSelectedGroup\(u\)/);
  assert.match(app, /Pessoa fora do grupo selecionado/);
  assert.match(app, /renderIndividualMessageSelect\(\);\n      updateDestinationUi/);

  const android = path.join(__dirname, "..", "..",
    "sentinela-xp-android", "app", "src", "main", "java", "br",
    "com", "sentinela", "ptt");
  const main = fs.readFileSync(path.join(android, "MainActivity.kt"), "utf8");
  assert.match(main, /filtrado pelo grupo selecionado/);
  assert.match(main, /pessoa\.grupos\.any \{ it in selecionados \}/);
  assert.match(main, /Pessoa fora do grupo selecionado/);
  assert.match(main, /Ninguém do grupo selecionado/);
  const engine = fs.readFileSync(
    path.join(android, "RadioEngine.kt"), "utf8");
  assert.match(engine, /pessoa fora do grupo selecionado/);
  assert.match(engine, /queryGruposSelecionados/);
});
