// Web v1.6.0: uma tela só, óbvia no painel estreito do Conecta Hub.
// FALAR retangular grande no topo, no máximo 3 ações secundárias
// visíveis com nomes claros, listas simples de 3 com rolagem
// interna, estados em palavras simples, sem abas/selos/duplicados.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

test("FALAR retangular grande no topo, antes das listas", () => {
  const ordem = ["speakerBanner", "pttBtn", "secondaryActions",
    "participantsPanel", "messagePanel"].map((id) =>
    html.indexOf(id === "secondaryActions" ? 'class="secondaryActions"' : `id="${id}"`));
  assert.ok(ordem.every((i) => i >= 0), ordem.join(","));
  assert.deepEqual([...ordem].sort((a, b) => a - b), ordem);
  assert.match(html, /id="pttLabel">FALAR GERAL</);
  assert.match(css, /#pttBtn \{[^}]*width: 100%; min-height: 84px; border-radius: 16px;/s);
  assert.doesNotMatch(css, /#pttBtn \{[^}]*border-radius: 50%/s);
  assert.match(css, /#pttBtn\.transmitting/);
  assert.match(css, /#pttBtn\.recording/);
  assert.match(css, /#pttBtn\.pending/);
});

test("no máximo 3 ações secundárias visíveis, nomes claros", () => {
  const nav = html.match(/<nav class="secondaryActions"[\s\S]*?<\/nav>/)[0];
  const buttons = [...nav.matchAll(/<button id="([^"]+)"[^>]*>([^<]+)<\/button>/g)];
  assert.ok(buttons.length <= 3, buttons.map((b) => b[1]).join(","));
  assert.deepEqual(buttons.map((b) => b[2].trim()), ["CHAMADAS"]);
  // Mãos livres mora dentro de Participantes, não na linha.
  assert.ok(!nav.includes("handsFreeBtn"));
  const participants = html.slice(html.indexOf('id="participantsPanel"'));
  assert.ok(participants.includes('id="handsFreeBtn"'));
  assert.ok(participants.includes('id="auditBtn"'));       // histórico da central
});

test("sem abas, selos, duplicados ou texto técnico na sala", () => {
  assert.doesNotMatch(html, /class="bottomBar"|class="viewTabs"|id="tabMessages"|id="tabParticipants"/);
  // Um botão só de gravar/falar: sem gravar duplicado nem caixa privada duplicada.
  for (const gone of ["messageRecordBtn", "recordBtn", "cancelRecordBtn",
      "voiceTo", "sentMessages", "privateBox", "endCallBtn",
      "modePillText", "messageModeNote"])
    assert.ok(!html.includes(`id="${gone}"`), gone);
  assert.doesNotMatch(html, /CENTRAL<\/span>|Equipe em campo|quase ao vivo|audioReady/);
  assert.doesNotMatch(css, /\.secondaryActions \{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(css, /\.pttDock \{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(css, /Seal|msgBadge/);
});

test("estados em palavras simples: Livre, Gravando, Chamando, Ocupado", () => {
  assert.match(html, /id="speakerBanner"[^>]*>🟢 Livre</);
  for (const word of ['"🟢 Livre"', '"🔴 Gravando"', '"📞 Chamando"',
      '"🎙️ Falando"', "Ocupado —"])
    assert.ok(app.includes(word), word);
  // Participante: Livre/Ocupado/Falando, sem selo nem "áudio pronto".
  assert.match(app, /: busy \? "Ocupado"\s+: "Livre";/);
  assert.doesNotMatch(app, /centralSeal|busySeal|freeSeal|msgBadge/);
});

test("listas simples mostram 3 itens e rolam por dentro", () => {
  assert.match(css,
    /#messageList, #users, #callParticipants, \.selectList \{[^}]*max-height: calc\(3 \* 62px/s);
  assert.match(css,
    /#messageList, #users, #callParticipants, \.selectList \{[^}]*overflow-y: auto/s);
});

test("privada tocando: chamando com cancelar, aceitar/recusar com alerta", () => {
  for (const id of ["ringingBox", "ringingText", "ringCancelBtn",
      "ringOverlay", "ringTitle", "ringText", "ringAcceptBtn", "ringRejectBtn"])
    assert.match(html, new RegExp(`id="${id}"`), id);
  assert.match(html, /id="ringAcceptBtn" type="button">Aceitar</);
  assert.match(html, /id="ringRejectBtn" type="button">Recusar</);
  assert.match(html, /id="ringCancelBtn" type="button">Cancelar chamada</);
  assert.match(app, /aguardando aceitar/);
  assert.match(app, /está chamando você/);
  assert.match(app, /capabilities: \{ privateCallRing: true \}/); // join
  assert.match(app, /capabilities: \{ nearLive: true, privateCallRing: true \}/); // auth WS
  assert.match(app, /\/accept`/);
  assert.match(app, /\/reject`/);
  assert.match(app, /\/cancel`/);
  assert.match(app, /function startRingTone\(incoming\)/); // alerta WebAudio
  assert.match(app, /call-rejected/);
  assert.match(app, /call-timeout/);
  assert.match(app, /Deixar recado/); // recusada/sem resposta oferece recado
});

test("lista única de contatos, sem duplicado nem segunda lista", () => {
  assert.equal((html.match(/<ul id="users"><\/ul>/g) || []).length, 1);
  assert.ok(!html.includes("knownNamesList"));
  assert.ok(!html.includes("Recado para quem está fora"));
  assert.match(html, /<h2>Chamadas<\/h2>/);
  assert.match(html, /id="participantsPanel" hidden/); // contatos só dentro de Chamadas
  assert.match(app, /const offlineContacts/);
  assert.match(app, /onlineKeys\.has\(identityKeyOf/);
  assert.match(app, /"Fora da sala"/);
  // Por contato: Ligar, Mensagem e Recado.
  for (const label of ['"Ligar"', '"Mensagem"', '"Recado"'])
    assert.ok(app.includes("textContent = " + label), label);
  assert.match(html, /recado geral para todos/);
});

test("painel estreito sem overflow nem rolagem horizontal", () => {
  assert.match(css, /html, body \{ max-width: 100%; overflow-x: clip; \}/);
  assert.match(css, /main\.appShell \{[^}]*margin: 0 auto;[^}]*min-width: 0;/s);
  assert.match(css, /#users \.userActions \{ display: flex; gap: 6px; flex: 1 1 100%; \}/);
  assert.match(css, /@media \(max-width: 520px\)/);
});
