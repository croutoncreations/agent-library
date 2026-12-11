import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { startServer, setupProject } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const puppeteer = process.env.HOME + "/.npm-packages/lib/node_modules/puppeteer";
const available = existsSync(chrome) && existsSync(puppeteer);
const source = [
  "# Launch",
  "",
  "Group | **Day** | Invites",
  "--- | :---: | ---:",
  "Early \\| access | Tuesday | 50",
  "Open beta | Friday | 150",
  "",
  "```",
  "A | B",
  "--- | ---",
  "```",
  "",
  "<img src=x onerror=alert(1)>",
  "[external](https://example.test)",
].join("\n");
test(
  "Markdown layouts share edits, undo and autosave without activating draft markup",
  { skip: !available && "Chrome unavailable" },
  async (t) => {
    const server = await startServer("markdown-layout", SERVER_PORTS["markdown-layout"]);
    t.after(() => server.stop());
    const h = await server.login();
    await setupProject(h, "coast", "Coast");
    const path = "/api/projects/coast/artifacts";
    const create = async (body) => (await h.req("POST", path, body)).body.artifact_id;
    const id = await create({ title: "Launch", body: source });
    const html = await create({ title: "Page", body: "<p>Hello</p>", kind: "html" });
    const b = await createRequire(import.meta.url)(puppeteer).launch({
      executablePath: chrome,
      headless: true,
    });
    t.after(() => b.close());
    const p = await b.newPage(),
      errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.goto(server.base);
    await p.waitForSelector("input[name=passphrase]");
    await p.type("input[name=passphrase]", server.passphrase());
    await p.click("button[type=submit]");
    await p.waitForSelector("#nav a");
    const edit = async (aid) => {
      await p.goto(server.base + "/#/p/coast/a/" + aid + "/edit");
      await p.waitForSelector(".cm-content", { visible: true });
    };
    await edit(id);
    const mode = (name) => p.click('[data-mode="' + name + '"]');
    const value = () => p.evaluate(() => window.__alActiveEditor().value);
    const undo = async () => {
      const key = process.platform === "darwin" ? "Meta" : "Control";
      await p.keyboard.down(key);
      await p.keyboard.press("z");
      await p.keyboard.up(key);
    };
    for (const width of [1280, 390, 320]) {
      await p.setViewport({ width, height: 850 });
      await mode("split");
      const preview = await p.$eval(".md-preview table", (el) => el.outerHTML);
      assert.equal(await p.$(".md-preview :is(img,script,a[href])"), null);
      await mode("inline");
      assert.deepEqual(await p.$$eval(".inline-table table", (els) => els.map((e) => e.outerHTML)), [
        preview,
      ]);
      assert.ok(await p.evaluate(() => document.body.scrollWidth <= innerWidth));
      await p.click(".inline-table tbody tr:last-child td:nth-child(2)");
      await p.waitForSelector(".rich-source-row");
      await p.keyboard.type("Next ");
      await p.waitForFunction(() =>
        document.querySelector(".inline-table")?.innerText.includes("Next Friday"),
      );
      await p.click(".inline-table button");
      await mode("split");
      assert.equal(await value(), source.replace("Friday", "Next Friday"));
      await p.focus(".cm-content");
      await undo();
      await p.waitForFunction(
        () =>
          document.querySelector(".md-preview")?.innerText.includes("Friday") &&
          !document.querySelector(".md-preview").innerText.includes("Next Friday"),
      );
      assert.equal(await value(), source);
    }
    await mode("source");
    await p.evaluate(() => window.__alActiveEditor().setSelectionRange(2, 8));
    await p.click(".md-tools button");
    assert.equal(await value(), source.replace("Launch", "**Launch**"));
    await p.waitForFunction(() => document.body.innerText.includes("Saved - rev 2"));
    assert.equal((await h.req("GET", path + "/" + id)).body.body, await value());
    await edit(html);
    await p.waitForFunction(
      () => location.hash.includes("/edit") && document.querySelector('[aria-label="HTML source"]'),
    );
    assert.equal(await p.$(".md-bar"), null);
    assert.deepEqual(errors, []);
  },
);
