// Consent page copy (oauth/server.js clientFacts, cxGrantPage): the return address is said once, with the full callback
// URL kept where it is a trust signal, and the project picker's footer tells "nothing picked" apart from "no projects".
// The real Worker source bundled for Node (test/load-worker.mjs); synthetic apps and projects only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadWorker } from "./load-worker.mjs";

const { clientFacts, cxGrantPage } = await loadWorker({ "oauth/server.js": ["clientFacts", "cxGrantPage"] });
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const CHATGPT = { clientName: "ChatGPT", clientId: "c1", redirectHost: "chatgpt.com", redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect", redirectIsLoopback: false, clientDomain: null };
const LOCAL = { clientName: "Zero Claude", clientId: "c2", redirectHost: "127.0.0.1:5998", redirectUri: "http://127.0.0.1:5998/cb", redirectIsLoopback: true, clientDomain: null };
const UNVERIFIED = { clientName: "Weekend Agent", clientId: "c3", redirectHost: "agent.example.com", redirectUri: "https://agent.example.com/cb", redirectIsLoopback: false, clientDomain: null };
const IMPOSTOR = { clientName: "Claude", clientId: "c4", redirectHost: "evil-agent.example.com", redirectUri: "https://evil-agent.example.com/cb", redirectIsLoopback: false, clientDomain: null };
const grantPage = async (d, projects) => (await cxGrantPage(d, "ada@example.test", projects, null, { handle: "h".repeat(43), headers: new Headers() })).text();

test("a known app's return address is said once: the chip, with the full callback URL as its tooltip", () => {
  const html = clientFacts(CHATGPT);
  assert.equal(text(html).match(/Returns to/g).length, 1, text(html));
  assert.match(html, /<span class="chip host" title="https:\/\/chatgpt\.com\/connector_platform_oauth_redirect">[^]*Returns to chatgpt\.com/);
  assert.match(html, /Known app \u00B7 chatgpt\.com/);
});

test("local, unverified and impersonating apps keep their warnings and show the full callback URL, without repeating 'Returns to'", () => {
  for (const [d, warning] of [[LOCAL, /This sends access to an app on this computer/], [UNVERIFIED, /Agent Library can't verify this app\. It would send access to agent\.example\.com/],
    [IMPOSTOR, /This may not be Claude\./]]) {
    const html = clientFacts(d);
    assert.match(text(html), warning, d.clientName);
    assert.equal(text(html).match(/Returns to/g).length, 1, d.clientName);
    assert.match(html, new RegExp(`Full address <code class="url">${d.redirectUri.replace(/[./]/g, "\\$&")}</code>`), d.clientName);
    assert.match(html, new RegExp(`title="${d.redirectUri.replace(/[./]/g, "\\$&")}"`), d.clientName);
  }
  assert.match(clientFacts(IMPOSTOR), /class="callout bad risk" role="alert"/);
});

test("the callback URL in the tooltip and the line is escaped", () => {
  const html = clientFacts({ ...UNVERIFIED, redirectUri: 'https://agent.example.com/cb?a="x"&b=<y>' });
  assert.match(html, /title="https:\/\/agent\.example\.com\/cb\?a=&#34;x&#34;&#38;b=&#60;y&#62;"/);
  assert.doesNotMatch(html, /<y>|"x"/);
});

test("project picker footer: 'No projects selected' when the person has projects, 'No projects yet' only when they have none", async () => {
  const some = await grantPage(CHATGPT, [{ id: "p1", title: "Alpha", workspace_id: "w1" }, { id: "p2", title: "Beta", workspace_id: "w1" }]);
  assert.match(some, /<span class="none">No projects selected \u2014 you can share projects later in Connections<\/span>/);
  assert.doesNotMatch(some, /No projects yet/);
  assert.equal(text(some).match(/Returns to/g).length, 1, "the picker step says the return address once too");
  const none = await grantPage(CHATGPT, []);
  assert.match(none, /<span class="none">No projects yet \u2014 you can share projects later in Connections<\/span>/);
  assert.doesNotMatch(none, /No projects selected/);
});
