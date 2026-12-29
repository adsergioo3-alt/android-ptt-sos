const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");

test("ações e PTT ficam em barra integrada, sem flutuar sobre a lista", () => {
  assert.match(html, /class="roomScroll"/);
  assert.match(html, /class="bottomBar"/);
  assert.doesNotMatch(css, /\.secondaryActions\s*\{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(css, /\.pttDock\s*\{[^}]*position:\s*fixed/s);
  assert.match(css, /\.roomScroll\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.bottomBar\s*\{[^}]*flex:\s*0 0 auto/s);
});

test("listas mostram 3 cartões e rolam por dentro", () => {
  assert.match(css, /#messageList, #users, #callParticipants, \.selectList \{[^}]*max-height: calc\(3 \* 74px/s);
  assert.match(css, /#messageList, #users, #callParticipants, \.selectList \{[^}]*overflow-y: auto/s);
});
