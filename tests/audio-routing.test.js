// Roteamento de áudio do cliente web.
// Histórico: este arquivo testava o WebRTC mesh (track silenciosa,
// replaceTrack, ontrack) das regressões de 2026-12-29. Esse código
// saiu de propósito na v1.6.0 (voz pelo servidor, sem TURN) e os
// testes ficaram vermelhos desde então, contradizendo
// tests/cliente-audio.test.js. Reescrito na v1.0.0 para os
// equivalentes atuais: quem decide quem ouve é o servidor (floor),
// o cliente só envia PCM com o floor concedido e só abre o canal de
// áudio quando há canal (geral ao vivo ou chamada, v1.1.0).
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(
  path.join(__dirname, "..", "public", "app.js"), "utf8");

test("sem WebRTC: nenhum peer/track silenciosa/replaceTrack", () => {
  for (const dead of ["RTCPeerConnection", "replaceTrack",
    "createMediaStreamDestination", "ontrack", "iceServers"])
    assert.ok(!app.includes(dead), `código morto de WebRTC: ${dead}`);
});

test("microfone só captura com floor concedido e libera ao desligar", () => {
  assert.ok(app.indexOf("await setMic(true)") > app.indexOf("PTT: floor concedido"));
  assert.match(app, /stopMicStream\(stream, "fim da transmissão"\)/);
  assert.match(app, /stream\.getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/);
});

test("frames só saem com transmissão ligada e canal pronto", () => {
  assert.match(app, /function sendPcmFrame\(buffer\) \{\n  if \(!transmitting\) return;/);
  assert.match(app, /audioWs\.readyState === WebSocket\.OPEN/);
});

test("canal de áudio só abre se houver canal (geral ou chamada)", () => {
  assert.match(app, /function connectAudio\(force = false\) \{\n  if \(!me\) return;\n  if \(!audioChannelEnabled\(\)\)/);
  assert.match(app, /Modo mensagem: canal de áudio abre ao entrar numa chamada/);
  assert.match(app, /function disconnectAudio\(\)/);
});
