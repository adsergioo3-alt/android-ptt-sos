// Sessões duplicadas / diagnóstico no cliente web.
// Histórico: este arquivo testava o WebRTC mesh (createPeer
// idempotente, sendOffer sem duplicar, resumo ICE/TURN) da regressão
// de 2026-12-29. Esse código saiu de propósito na v1.6.0 (voz pelo
// servidor) e os testes ficaram vermelhos desde então. Reescrito na
// v1.0.0 para os equivalentes atuais: uma conexão de áudio por
// sessão com reconexão/backoff, reentrada se a sessão cair, log
// diferenciando sessões com o mesmo nome e aviso de transmissão sem
// ouvinte (tx-status do servidor).
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

test("sem WebRTC: nenhum peer/offer/ICE no cliente", () => {
  for (const dead of ["createPeer", "sendOffer", "RTCPeerConnection",
    "scheduleIceWatchdog", "iceServers"])
    assert.ok(!app.includes(dead), `código morto de WebRTC: ${dead}`);
});

test("uma conexão de áudio por sessão, reconexão com backoff", () => {
  assert.match(app, /let audioWs = null;/);
  assert.match(app, /wsBackoffMs = Math\.min\(wsBackoffMs \* 2, 15000\)/);
  assert.match(app, /scheduleRejoin\(\)/);
});

test("log diferencia sessões com o mesmo nome pelo id curto", () => {
  assert.match(app, /function shortId\(id\)/);
  assert.match(app, /\$\{u\.name\} \[\$\{shortId\(id\)\}\]/);
  assert.match(app, /Sessões na sala:/);
});

test("transmissão sem ouvinte é avisada (tx-status do servidor)", () => {
  assert.match(app, /msg\.type === "tx-status"/);
  assert.match(app, /ninguém com canal aberto para ouvir/);
});
