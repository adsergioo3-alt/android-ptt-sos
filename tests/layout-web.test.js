const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

test("FALAR retangular grande no topo, antes das listas", () => {
  // Ordem no HTML: estado -> FALAR -> ações -> mensagens/participantes.
  const ordem = ["speakerBanner", "pttBtn", "secondaryActions",
    "messagePanel", "participantsPanel"].map((id) =>
    html.indexOf(id === "secondaryActions" ? 'class="secondaryActions"' : `id="${id}"`));
  assert.ok(ordem.every((i) => i >= 0), ordem.join(","));
  assert.deepEqual([...ordem].sort((a, b) => a - b), ordem);
  // Retangular largura total, não redondo.
  assert.match(css, /#pttBtn \{[^}]*width: 100%; min-height: 84px; border-radius: 16px;/s);
  assert.doesNotMatch(css, /#pttBtn \{[^}]*border-radius: 50%/s);
  assert.match(css, /#pttBtn\.transmitting/); // verde falando
  assert.match(css, /#pttBtn\.recording/);    // vermelho gravando
  assert.match(css, /#pttBtn\.pending/);      // conectando
});

test("sem flutuantes, sem abas/selos duplicados, ações numa linha", () => {
  assert.doesNotMatch(html, /class="bottomBar"|class="roomScroll"|class="viewTabs"/);
  assert.doesNotMatch(html, /id="tabMessages"|id="tabParticipants"|id="callTalkBtn"/);
  assert.doesNotMatch(css, /\.secondaryActions \{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(css, /\.pttDock \{[^}]*position:\s*fixed/s);
  assert.match(css, /\.secondaryActions \{ display: flex;/);
  for (const id of ["groupCallBtn", "handsFreeBtn", "participantsBtn", "recadoBtn"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  // Recado na linha de ações é só da central.
  assert.match(app, /\$\("recadoBtn"\)\.hidden = me\.role !== "operator";/);
});

test("listas mostram 3 itens e rolam por dentro", () => {
  assert.match(css, /#messageList, #users, #callParticipants, \.selectList \{[^}]*max-height: calc\(3 \* 62px/s);
  assert.match(css, /#messageList, #users, #callParticipants, \.selectList \{[^}]*overflow-y: auto/s);
});
