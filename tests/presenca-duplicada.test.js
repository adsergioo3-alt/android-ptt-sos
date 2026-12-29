// Presença sem duplicados: reconectar/reentrar com a mesma
// identidade (papel + nome normalizado) substitui a sessão antiga
// em vez de repetir a pessoa na lista (print do Adriano: "Tático"
// e "Tatico apoio" várias vezes). Central e colaborador com o
// mesmo nome coexistem (papel faz parte da identidade).
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

delete process.env.SENTINELA_MODE;
delete process.env.ROOM_PIN;
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.SENTINELA_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "sentinela-presenca-"));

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
const join = async (name, extra = {}) =>
  (await call("/join", { method: "POST", body: { name, ...extra } })).json;
const onlineNames = async (token) =>
  (await call("/presence", { token })).json.online;

test("entrar duas vezes com o mesmo nome não duplica na presença", async () => {
  const obs = await join("Observador Presenca");
  const a1 = await join("Tático");
  const a2 = await join("Tatico"); // mesmo nome normalizado
  assert.notEqual(a1.user.id, a2.user.id);
  const online = await onlineNames(obs.token);
  const taticos = online.filter((u) => u.name.toLowerCase().startsWith("t"));
  assert.equal(taticos.length, 1);
  assert.equal(taticos[0].id, a2.user.id); // vale a sessão nova
  // Token antigo invalidado; novo funciona.
  assert.equal((await call("/presence", { token: a1.token })).status, 401);
  assert.equal((await call("/presence", { token: a2.token })).status, 200);
  await call("/leave", { method: "POST", token: a2.token });
  await call("/leave", { method: "POST", token: obs.token });
});

test("reconexão substitui e mantém a pessoa na chamada", async () => {
  const a = await join("Ana Reconecta");
  const b1 = await join("Bia Reconecta");
  const started = await call("/calls/group", {
    method: "POST", token: a.token,
    body: { participantIds: [a.user.id, b1.user.id] },
  });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const b2 = await join("Bia Reconecta"); // reconectou (app reaberto)
  const presence = await call("/presence", { token: a.token });
  const bias = presence.json.online.filter((u) => u.name === "Bia Reconecta");
  assert.equal(bias.length, 1);
  assert.equal(bias[0].id, b2.user.id);
  assert.equal(bias[0].busy, true); // continua na chamada
  // A sessão nova enxerga a própria chamada.
  const mine = await call("/presence", { token: b2.token });
  assert.ok(mine.json.call, "sessão nova deve estar na chamada");
  assert.equal(mine.json.call.id, started.json.call.id);
  const parts = mine.json.call.participants.map((u) => u.id);
  assert.ok(parts.includes(b2.user.id));
  assert.ok(!parts.includes(b1.user.id));
  await call(`/calls/${started.json.call.id}/end`,
    { method: "POST", token: a.token, body: {} });
  await call("/leave", { method: "POST", token: a.token });
  await call("/leave", { method: "POST", token: b2.token });
});

test("nomes diferentes e mesmo nome em papéis diferentes coexistem", async () => {
  const a = await join("Tatico apoio");
  const b = await join("Tático");
  const op = await join("Tático",
    { role: "operator", password: "senha-teste-operador" });
  const online = await onlineNames(a.token);
  const names = online.map((u) => `${u.role}:${u.name}`);
  assert.ok(names.includes("collaborator:Tatico apoio"));
  assert.ok(names.includes("collaborator:Tático"));
  assert.ok(names.includes("operator:Tático"));
  await call("/leave", { method: "POST", token: a.token });
  await call("/leave", { method: "POST", token: b.token });
  await call("/leave", { method: "POST", token: op.token });
});
