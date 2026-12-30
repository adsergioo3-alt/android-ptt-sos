// Web v1.7.0: sala simples no painel estreito do Conecta Hub e
// tela EXCLUSIVA de Chamadas (voltar, grupo e cards pequenos com
// Ligar + Mensagem/Recado discretos). FALAR retangular grande no topo da sala.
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
  // Mãos livres mora na chamada em grupo, não na linha nem em Chamadas.
  assert.ok(!nav.includes("handsFreeBtn"));
  const participants = html.slice(html.indexOf('id="participantsPanel"'),
    html.indexOf('id="messagePanel"'));
  assert.ok(!participants.includes('id="handsFreeBtn"'));
  assert.ok(!participants.includes('id="auditBtn"'));
  assert.ok(html.includes('id="handsFreeBtn"'));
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
  assert.match(app, /: busy \? "Ocupado"\s+: "Livre"\) \+ groupText;/);
  assert.doesNotMatch(app, /centralSeal|busySeal|freeSeal|msgBadge/);
});

test("mensagens mostram 3 itens e rolam por dentro", () => {
  assert.match(css,
    /#messageList, #callParticipants, \.selectList \{[^}]*max-height: calc\(3 \* 62px/s);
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

test("Chamadas exclusiva: voltar, cards pequenos com Ligar/Mensagem/Recado e grupo discreto", () => {
  assert.equal((html.match(/<ul id="users"><\/ul>/g) || []).length, 1);
  assert.ok(!html.includes("knownNamesList"));
  assert.ok(!html.includes("Recado para quem está fora"));
  assert.match(html, /id="participantsPanel" class="callsScreen" hidden/);
  assert.match(html, /id="callsBackBtn" type="button">← Voltar</);
  assert.match(html, /<h2>Chamadas<\/h2>/);
  assert.match(app, /document\.body\.classList\.toggle\("callsOpen", callsOpen\)/);
  assert.match(css, /body\.callsOpen #messagePanel/);
  assert.match(css, /body\.callsOpen \.pttDock/);
  assert.match(css, /body\.callsOpen \.secondaryActions/);
  const calls = html.slice(html.indexOf('id="participantsPanel"'),
    html.indexOf('id="messagePanel"'));
  assert.ok(!calls.includes("messageList"));
  assert.ok(!calls.includes("handsFreeBtn"));
  assert.ok(!calls.includes("auditBtn"));
  assert.match(app, /const offlineContacts/);
  assert.match(app, /onlineKeys\.has\(identityKeyOf/);
  assert.match(app, /"Fora da sala"/);
  // Card: Ligar + Mensagem discreta central<->colaborador e
  // Recado discreto só p/ central (+ caixinha de grupo).
  assert.ok(app.includes('btn.textContent = "Ligar"'));
  assert.ok(app.includes('msgBtn.textContent = "Mensagem"'));
  assert.ok(app.includes('recadoBtn.textContent = "Recado"'));
  assert.match(app, /function canIndividualMessage/);
  assert.match(app, /function armIndividualMessage/);
  assert.match(app, /mensagem individual para/);
  assert.match(app, /check\.className = "groupCheck"/);
  assert.match(css, /#users li \{[^}]*min-height: 52px/s);
  assert.match(html, /para todos · toque para gravar/);
});

test("individual full-duplex web: microfone aberto, grupo com PTT", () => {
  assert.match(app, /function isFullDuplexCall/);
  assert.match(app, /async function syncFullDuplexMic/);
  assert.match(app, /echoCancellation: true, noiseSuppression: true/);
  assert.match(app, /"EM LIGAÇÃO"/);
  assert.match(app, /microfone aberto · fale normalmente/);
  assert.match(app, /handsFreeBtn"\)\.hidden = !group/);
});

test("painel estreito sem overflow nem rolagem horizontal", () => {
  assert.match(css, /html, body \{ max-width: 100%; overflow-x: clip; \}/);
  assert.match(css, /main\.appShell \{[^}]*margin: 0 auto;[^}]*min-width: 0;/s);
  assert.match(css, /#users \.userActions \{ display: flex; flex: 0 0 auto; \}/);
  assert.match(css, /@media \(max-width: 520px\)/);
});
