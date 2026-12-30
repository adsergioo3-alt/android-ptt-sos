// Mensagens atrasadas + RECADO AO ENTRAR (v1.2.0):
// - normal não ouvida passada da validade de autoplay
//   (VOICE_MESSAGE_AUTOPLAY_TTL_MS, aqui curto p/ teste) NÃO entra na
//   fila pending daquele destinatário, aparece no expiredSummary e
//   com myStatus "expirada", mas continua ouvível manualmente;
// - recado (só central -> colaborador nomeado, ?recado=1) não expira
//   p/ autoplay: antigo, entra na fila ao entrar, em ordem, até ouvir;
// - isolamento do recado (terceiro não recebe/baixa/confirma);
// - auditoria message-expired/recado-created/recado-played fora da
//   listagem de transmissões; /config expõe os campos novos.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.ROOM_PIN = "1234";
process.env.OPERATOR_PASSWORD = "senha-teste-operador";
process.env.VOICE_MESSAGE_AUTOPLAY_TTL_MS = "600"; // validade curta p/ teste
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinela-recado-"));
process.env.SENTINELA_DATA_DIR = dataDir;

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
    headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}
async function sendMsg(token, query) {
  const r = await fetch(`${base}/messages?${query}`, {
    method: "POST",
    headers: { "Content-Type": "audio/webm", Authorization: `Bearer ${token}` },
    body: Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]),
  });
  return { status: r.status, json: await r.json() };
}
const join = async (name) =>
  (await call("/join", { method: "POST", body: { name, pin: "1234" } })).json;
const joinOperator = async () =>
  (await call("/join", { method: "POST",
    body: { name: "Central Recado", role: "operator", password: "senha-teste-operador" } })).json;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auditEntries = () => fs.readFileSync(path.join(dataDir, "audit.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("config expõe recado/expiredSummary/autoplay (padrão 2h) e resumo vazio", async () => {
  delete process.env.VOICE_MESSAGE_AUTOPLAY_TTL_MS;
  const config = (await call("/config")).json;
  assert.equal(config.version, "1.12.0");
  assert.equal(config.protocolVersion, 2);
  assert.equal(config.features.recadoAoEntrar, true);
  assert.equal(config.features.expiredSummary, true);
  assert.equal(config.capabilities.voiceMessageAutoplayTtlMs, 7200000);
  assert.equal(config.voiceMessage.autoplayTtlMs, 7200000);
  assert.deepEqual(config.clientGuidance.messages, {
    autoplayTtlMs: 7200000, expiredSummary: true,
    recadoAoEntrar: true, recadoAutoplay: true,
    liveMessageAutoplay: true, missedMessageAutoplay: false,
    autoplayMissedMessages: false, unreadSummary: true,
    individualMessage: true, individualMessageSelect: true,
    individualMessageSelectByGroup: true,
    privateMessageFromCalls: true,
    individualMessageScope: "operator-collaborator",
    channelGroups: ["portaria", "tecnica"],
  });
  assert.equal(config.features.missedMessageAutoplay, false);
  assert.equal(config.messageAutoplay.missedMessageAutoplay, false);
  process.env.VOICE_MESSAGE_AUTOPLAY_TTL_MS = "600";

  const ana = await join("Ana Resumo Vazio");
  assert.deepEqual(ana.expiredSummary, { count: 0, senders: [], from: null, to: null });
  assert.equal(ana.config.features.recadoAoEntrar, true);
  const pending = await call("/messages/pending", { token: ana.token });
  assert.deepEqual(pending.json.expiredSummary, ana.expiredSummary);
  await call("/leave", { method: "POST", token: ana.token });
});

test("recado antigo entra na fila ao entrar (ordem), isolado, até ouvir/cancelar", async () => {
  const op = await joinOperator();
  // Dois recados + uma normal p/ colaboradora offline/desconhecida.
  const r1 = await sendMsg(op.token, "to=Duda%20Recado&recado=1");
  assert.equal(r1.status, 201);
  assert.equal(r1.json.message.kind, "recado");
  assert.equal(r1.json.message.recado, true);
  assert.equal(r1.json.message.scope, "private");
  assert.equal(r1.json.message.recipientRole, "collaborator");
  assert.equal(r1.json.message.autoplayExpiresAt, null);
  assert.equal(r1.json.message.myStatus, "enviada");
  // Áudio do recado retido até a retenção (padrão 7 dias), não o TTL.
  assert.ok(Date.parse(r1.json.message.expiresAt) -
    Date.parse(r1.json.message.createdAt) > 6 * 24 * 3600 * 1000);
  const r2 = await sendMsg(op.token, "to=Duda%20Recado&recado=1");
  const normal = await sendMsg(op.token, "to=Duda%20Recado");
  assert.equal(normal.json.message.kind, "message");
  assert.equal(normal.json.message.recado, false);
  assert.equal(Date.parse(normal.json.message.autoplayExpiresAt) -
    Date.parse(normal.json.message.createdAt), 600);

  await sleep(750); // passa a validade de autoplay da normal
  const duda = await join("Duda Recado");
  // Fila: só os recados, em ordem de criação; normal velha fora.
  assert.deepEqual(duda.pendingMessages.map((m) => m.id),
    [r1.json.message.id, r2.json.message.id]);
  assert.ok(duda.pendingMessages.every((m) =>
    m.kind === "recado" && m.recado && m.autoplayEligible &&
    m.myStatus === "nova" && !m.expiredForMe && m.autoplayExpiresAt === null));
  assert.equal(duda.expiredSummary.count, 1); // só a normal
  assert.deepEqual(duda.expiredSummary.senders,
    [{ name: "Central Recado", role: "operator", count: 1 }]);

  // Isolamento: terceiro não recebe, não lista, não baixa/confirma.
  const terceiro = await join("Terceiro Recado");
  assert.ok(!terceiro.pendingMessages.some((m) => m.id === r1.json.message.id));
  const listTerceiro = await call("/messages", { token: terceiro.token });
  assert.ok(!listTerceiro.json.messages.some((m) => m.id === r1.json.message.id));
  assert.equal((await fetch(`${base}/messages/${r1.json.message.id}/audio`,
    { headers: { Authorization: `Bearer ${terceiro.token}` } })).status, 403);
  assert.equal((await call(`/messages/${r1.json.message.id}/played`,
    { method: "POST", token: terceiro.token })).status, 403);
  assert.equal((await call(`/messages/${r1.json.message.id}`,
    { token: terceiro.token })).status, 403);

  // Ouvir o 1º recado tira só ele da fila; o 2º continua.
  const played = await call(`/messages/${r1.json.message.id}/played`,
    { method: "POST", token: duda.token });
  assert.equal(played.json.message.myStatus, "ouvida");
  let pending = await call("/messages/pending", { token: duda.token });
  assert.deepEqual(pending.json.messages.map((m) => m.id), [r2.json.message.id]);

  // Cancelar recado: mesmas regras (central, ninguém ouviu).
  const cancelled = await call(`/messages/${r2.json.message.id}/cancel`,
    { method: "POST", token: op.token });
  assert.equal(cancelled.json.message.status, "cancelled");
  assert.equal(cancelled.json.message.myStatus, "cancelada");
  pending = await call("/messages/pending", { token: duda.token });
  assert.equal(pending.json.messages.length, 0);
  const dudaList = await call("/messages", { token: duda.token });
  assert.equal(dudaList.json.messages.find((m) => m.id === r2.json.message.id).myStatus,
    "cancelada");

  // Auditoria: recado criado (x2) e ouvido (x1) registrados.
  const entries = auditEntries();
  assert.equal(entries.filter((e) =>
    e.type === "recado-created" && e.recipient.name === "Duda Recado").length, 2);
  assert.equal(entries.filter((e) =>
    e.type === "recado-played" && e.messageId === r1.json.message.id).length, 1);

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: duda.token });
  await call("/leave", { method: "POST", token: terceiro.token });
});

test("normal velha: fora do pending, no resumo, expirada p/ ela, ouvível manual", async () => {
  const op = await joinOperator();
  const caio = await join("Caio Geral");
  const priv = await sendMsg(op.token, "to=Bia%20Atrasada");
  const geral = await sendMsg(caio.token, "scope=general");
  assert.equal(priv.status, 201);
  assert.equal(geral.status, 201);

  await sleep(750); // as duas passam da validade de autoplay p/ a Bia
  const bia = await join("Bia Atrasada");
  assert.ok(!bia.pendingMessages.some((m) => m.id === priv.json.message.id));
  assert.ok(!bia.pendingMessages.some((m) => m.id === geral.json.message.id));
  // Resumo: contagem, remetentes (papel+contagem) e período.
  assert.equal(bia.expiredSummary.count, 2);
  assert.deepEqual(bia.expiredSummary.senders, [
    { name: "Caio Geral", role: "collaborator", count: 1 },
    { name: "Central Recado", role: "operator", count: 1 },
  ]);
  assert.equal(bia.expiredSummary.from, priv.json.message.createdAt);
  assert.equal(bia.expiredSummary.to, geral.json.message.createdAt);
  // Evento de fila carrega o resumo mesmo sem nada p/ tocar.
  const ev = await call(`/events/poll?cursor=${bia.cursor - 1}&timeout=2`,
    { token: bia.token });
  const pendingEv = ev.json.events.find((e) => e.type === "voice-messages-pending");
  assert.ok(pendingEv);
  assert.equal(pendingEv.expiredSummary.count, 2);

  const pending = await call("/messages/pending", { token: bia.token });
  assert.ok(!pending.json.messages.some((m) => m.id === priv.json.message.id));
  assert.equal(pending.json.expiredSummary.count, 2);

  // Histórico: expirada p/ ela, sem autoplay, áudio ainda disponível,
  // receipt com expiredAt gravado preguiçosamente.
  const list = await call("/messages", { token: bia.token });
  const item = list.json.messages.find((m) => m.id === priv.json.message.id);
  assert.equal(item.kind, "message");
  assert.equal(item.myStatus, "expirada");
  assert.equal(item.expiredForMe, true);
  assert.equal(item.autoplayEligible, false);
  assert.equal(item.audioAvailable, true);
  assert.ok(item.receipts.find((r) => r.name === "Bia Atrasada")?.expiredAt);
  assert.equal(list.json.expiredSummary.count, 2);

  // Ouvível manualmente enquanto o áudio existir; depois de ouvir,
  // sai do resumo e o status dela vira ouvida.
  const download = await fetch(`${base}/messages/${priv.json.message.id}/audio`,
    { headers: { Authorization: `Bearer ${bia.token}` } });
  assert.equal(download.status, 200);
  await download.arrayBuffer();
  const played = await call(`/messages/${priv.json.message.id}/played`,
    { method: "POST", token: bia.token });
  assert.equal(played.json.message.myStatus, "ouvida");
  assert.equal(played.json.message.expiredForMe, false);
  const after = await call("/messages/pending", { token: bia.token });
  assert.equal(after.json.expiredSummary.count, 1); // sobrou a geral

  // Auditoria da expiração por destinatário, fora das transmissões.
  assert.ok(auditEntries().some((e) => e.type === "message-expired" &&
    e.messageId === priv.json.message.id && e.recipient.name === "Bia Atrasada"));
  const audit = await call("/audit", { token: op.token });
  assert.ok(audit.json.transmissions.every((t) => !t.type || t.type === "transmission"));

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: caio.token });
  await call("/leave", { method: "POST", token: bia.token });
});

test("recado só da central p/ colaborador nomeado; online recebe na hora", async () => {
  const op = await joinOperator();
  const eli = await join("Eli Valida Recado");

  // Remetente colaborador: nunca.
  for (const q of ["to=Eli%20Valida%20Recado&recado=1", "scope=general&recado=1",
      "to=operator&recado=1"]) {
    const r = await sendMsg(eli.token, q);
    assert.equal(r.status, 403, q);
    assert.equal(r.json.error.code, "recado_operator_only", q);
  }
  // Central com destino errado: erro claro.
  for (const q of ["scope=general&recado=1", "to=general&recado=1",
      "to=operator&recado=1", "to=central&recado=1", "recado=1",
      "scope=private&recado=1"]) {
    const r = await sendMsg(op.token, q);
    assert.equal(r.status, 400, q);
    assert.equal(r.json.error.code, "invalid_recado_recipient", q);
  }
  const invalid = await sendMsg(op.token, "to=Eli%20Valida%20Recado&recado=banana");
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, "invalid_recado");

  // Colaborador online: recado chega por evento, destacado como recado.
  const sent = await sendMsg(op.token, "to=Eli%20Valida%20Recado&recado=1");
  assert.equal(sent.status, 201);
  const ev = await call(`/events/poll?cursor=${eli.cursor}&timeout=2`,
    { token: eli.token });
  const msgEv = ev.json.events.find((e) =>
    e.type === "voice-message-pending" && e.message.id === sent.json.message.id);
  assert.ok(msgEv);
  assert.equal(msgEv.message.kind, "recado");
  assert.equal(msgEv.message.recado, true);
  assert.equal(msgEv.message.myStatus, "nova");
  assert.equal(msgEv.message.autoplayEligible, true);

  await call("/leave", { method: "POST", token: op.token });
  await call("/leave", { method: "POST", token: eli.token });
});

test("cliente web: botão Recado, modo armado, resumo e destaque", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");
  for (const id of ["expiredSummary", "recadoModeBox", "recadoModeName",
      "recadoModeCancelBtn"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(app, /armRecado\(name\)/);          // fluxo contextual
  assert.match(app, /recadoBtn\.textContent = "Recado"/); // discreto no card (v1.9.0)
  assert.match(app, /offlineContacts/);             // conhecido/offline na lista única
  assert.match(app, /&recado=1/);                   // próximo envio é recado
  assert.match(app, /showExpiredSummary\(joined\.expiredSummary\)/);
  assert.match(app, /Recado de \$\{message\.sender\.name\}/); // destaque ao ouvir
  assert.match(app, /autoplayEligible === false/);  // fila velha não toca
  assert.match(app, /Recado esperando/);
  assert.match(css, /#messageList li\.expired/);
});
