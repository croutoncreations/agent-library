// Real first visit through creation, discovery and upload selection on a clean library.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { startServer, setupProject } from "./helpers.mjs";
import { SERVER_PORTS } from "./ports.mjs";

const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const puppeteer = process.env.HOME + "/.npm-packages/lib/node_modules/puppeteer";
const haveChrome = existsSync(chrome) && existsSync(puppeteer);

test(
  "first project, Home creation, recent projects, search and mobile upload",
  { skip: !haveChrome && "Chrome unavailable" },
  async (t) => {
    const server = await startServer("library-home", SERVER_PORTS["library-home"]);
    t.after(() => server.stop());
    const browser = await createRequire(import.meta.url)(puppeteer).launch({
      executablePath: chrome,
      headless: true,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 840 });
    const visible = (sel) => page.waitForSelector(sel, { visible: true, timeout: 8000 });
    await page.goto(server.base);
    await visible("input[name=passphrase]");
    await page.type("input[name=passphrase]", server.passphrase());
    await page.click("button[type=submit]");
    await visible('.state a[href="#/projects/new"]');
    await page.click('.state a[href="#/projects/new"]');
    await visible('[aria-label="New project name"]');
    await page.type('[aria-label="New project name"]', "Coast");
    await page.click('form[aria-label="New project"] button[type=submit]');
    await page.waitForFunction(() => location.hash.startsWith("#/p/"));
    const pid = await page.evaluate(() => location.hash.split("/")[2]);
    await setupProject(await server.login(), "second", "Studio");
    async function home() {
      await page.click("#nav [data-nav=home]");
      await visible(".library-search input");
    }
    async function choose(id, action) {
      await page.click(".library-bar > button");
      await visible(".library-new #destination");
      assert.equal(await page.$eval("#destination", (e) => e.value), "");
      assert.ok(await page.$eval(".create-actions button", (e) => e.disabled));
      await page.select("#destination", id);
      await page.click(".create-actions button:" + action + "-of-type");
    }
    await home();
    await choose(pid, "first");
    await visible('[aria-label="New document title"]');
    await page.type('[aria-label="New document title"]', "Shellfish survey");
    await page.keyboard.press("Tab");
    await page.keyboard.down("Control");
    await page.keyboard.press("k");
    await page.keyboard.up("Control");
    assert.equal(await page.evaluate(() => location.hash), "#/p/" + pid);
    await page.focus('[aria-label="New document title"]');
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => location.hash.includes("/a/"));
    await page.waitForFunction(() => !!window.__alActiveEditor());
    await page.goBack();
    await page.waitForFunction((pid) => location.hash === "#/p/" + pid, {}, pid);
    await page.waitForSelector('[aria-label="New document title"]');
    assert.equal(
      await page.$eval('[aria-label="New document title"]', (el) => el.getClientRects().length),
      0,
    );
    await home();
    await visible(".home-list time");
    assert.equal(
      await page.$eval(
        ".library-links a[aria-current], .library-links a[href^='#/p/']",
        (a) => a.textContent,
      ),
      "Coast",
    );
    await page.keyboard.down("Control");
    await page.keyboard.press("k");
    await page.keyboard.up("Control");
    assert.equal(await page.evaluate(() => document.activeElement.matches(".library-search input")), true);
    await page.keyboard.type("Shellfish");
    await page.keyboard.press("Enter");
    await visible(".search-hit");
    assert.match(await page.$eval(".search-hit", (e) => e.innerText), /Shellfish survey/);
    await page.setViewport({ width: 320, height: 740 });
    await home();
    await visible(".home-list time");
    assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    await choose("second", "last");
    await visible("input[type=file]");
    assert.equal(await page.evaluate(() => location.hash), "#/p/second");
  },
);
