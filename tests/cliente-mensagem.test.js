// Cliente web no modo mensagem (v1.0.0): guiado pelo /config, botão
// principal grava por toque alternado, seletor de destino, lista de
// recentes com replay, autoplay em sequência com bipe e mic liberado
// ao parar. Tema escuro/compacto preservados (CSS continua com as
// regras do v1.7.3; aqui só o acréscimo do painel).
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const app = fs.readFileSync(path.join(root, "public", "app.js"), "utf8");
const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
const css = fs.readFileSync(path.join(root, "public", "style.css"), "utf8");

test("painel de mensagens: destino, lista e cancelar gravação", () => {
  for (const id of ["messagePanel", "messageList", "messageTo",
    "destPrivateLabel", "messageRecordBtn", "cancelMessageBtn", "modePillText"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /name="messageDest" value="general"/);
  assert.match(html, /name="messageDest" value="private"/);
  // Tema escuro azul-marinho (cara do app) + variante clara.
  assert.match(css, /color-scheme: dark/);
  assert.match(css, /html\[data-theme="light"\]/);
  assert.match(css, /#messagePanel/);
  assert.match(css, /#messageList li\.unplayed/);
  assert.match(css, /--orange:/); // cara do app: laranja destaque
});

test("modo vem do servidor: config + snapshot do join + protocolo", () => {
  assert.match(app, /function communicationMode\(\)/);
  assert.match(app, /function liveEnabled\(\) \{\n  return communicationMode\(\) !== "message";/);
  assert.match(app, /config\.features\.groupCall \|\| config\.features\.privateCall/);
  assert.match(app, /clientGuidance\?\.calls\?\.group/);
  assert.match(app, /if \(joined\.config\) config = joined\.config;/);
  assert.match(app, /"X-Sentinela-Protocol": "2"/);
  assert.match(app, /protocolVersion: 2/);
  assert.match(app, /function applyModeUi\(\)/);
  assert.match(app, /setRoomView\(mode === "live" \? "participants" : roomView\);/);
});

test("botão principal grava por toque alternado no modo message", () => {
  assert.match(app, /if \(!currentCall && messageMode\(\)\) \{\n    logInfo\(`Mensagem: toque para/);
  assert.match(app, /"TOQUE P\/ FALAR"/);
  assert.match(app, /`GRAVANDO \$\{sec\}s`/);
  assert.match(app, /toque p\/ parar e enviar/);
  assert.match(app, /\$\("cancelMessageBtn"\)\.onclick = cancelRecording;/);
  // Mic capturado só gravando e liberado ao parar/cancelar.
  assert.match(app, /recordStream = await requestMicStream\("gravação de mensagem de voz"\)/);
  assert.match(app, /stopMicStream\(recordStream, "fim da gravação de mensagem de voz"\)/);
});

test("destino: geral, central ou colaborador; durationSec no envio", () => {
  assert.match(app, /return \{ scope: "general", to: null, label: "Geral" \};/);
  assert.match(app, /return \{ scope: "private", to: "operator", label: "Central" \};/);
  assert.match(app, /scope=general&durationSec=/);
  assert.match(app, /to=\$\{encodeURIComponent\(dest\.to\)\}&durationSec=/);
});

test("autoplay em sequência com bipe, confirmação e replay pela lista", () => {
  assert.match(app, /function enqueueVoiceMessages\(messages\)/);
  assert.match(app, /beep\(\);\n  try \{\n    const r = await fetch\(`\/api\/v1\/messages\/\$\{message\.id\}\/audio`/);
  assert.match(app, /post\(`\/api\/v1\/messages\/\$\{message\.id\}\/played`\)/);
  assert.match(app, /async function replayMessage\(m\)/);
  assert.match(app, /async function refreshMessageList\(\)/);
  assert.match(app, /voice-message-cancelled/);
});
