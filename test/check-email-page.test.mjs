// The "Check your email" page after an email link was requested (identity/browser.js checkEmailPage). The same answer
// goes to an existing account (a sign-in link) and a new address (a "Confirm your email" message), so the default copy
// must cover both without revealing which one was sent. Loaded from the real sources (test/load-worker.mjs).
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { loadWorker } from "./load-worker.mjs";

let W;
before(async () => { W = await loadWorker({ "identity/browser.js": ["checkEmailPage"] }); });
const lede = async (r) => /<p class="lede">([^<]*)<\/p>/.exec(await r.text())?.[1].replace(/&#39;/g, "'");

test("the default check-email copy covers signing in and confirming a new address", async () => {
  const r = W.checkEmailPage(new URL("https://app.example.test/auth/check-email"));
  assert.equal(r.status, 200);
  const msg = await lede(r);
  assert.equal(msg, "We've sent a link to your email address. Open it in this browser within 10 minutes to sign in, or to confirm your address if you're new. Nothing arrived? Check your spam folder, or go back and request a new link.");
  assert.doesNotMatch(msg, /sign-in link/);
});

test("the reset and sign-up check-email copy is unchanged", async () => {
  const reset = await lede(W.checkEmailPage(new URL("https://app.example.test/auth/check-email?reset=1")));
  assert.match(reset, /^If there's an account for that address, we've sent a link to set a new password\./);
  const signup = await lede(W.checkEmailPage(new URL("https://app.example.test/auth/check-email?signup=1")));
  assert.match(signup, /^If you can create an account with that address, we've sent a link to confirm it\./);
});
