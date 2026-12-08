// Test entry for the email sign-in form (test/signin-toggle.test.mjs): core with a synthetic identity adapter whose
// upstream offers email + password and email links, like a hosted provider. No network: an email link "sends" by
// logging and returning the check-your-email page, and one synthetic person (ada@example.test) has a password,
// "synthetic-pass-phrase-1". Sign-up (identity/signup-wait.js) logs "synthetic_signup <email> <code> <link>" instead of
// emailing: the link is the callback with ?token_hash= (checked by passwordSignUpConfirm, like the hosted template), the
// code is checked by passwordSignUpVerify. Never deploy.
import { createWorker } from "../../packages/core/src/index.js";
import { HttpError } from "../../packages/core/src/util.js";

const pending = new Map();   // email -> { code, link, subject }
const confirmed = new Map(); // email -> password
const linkCodes = new Map(); // link code -> email
const identity = (email) => ({ issuer: "https://idp.example.test", subject: "synthetic-" + email, email, emailVerified: true });
const upstream = {
  origins: () => [],
  choices: () => [{ id: "password", label: "Sign in", password: true }, { id: "email", label: "Email me a sign-in link", email: true }],
  async start({ choice, email }) {
    if (choice !== "email" || !email) throw new HttpError(400, "bad_choice", "Unknown sign-in option");
    console.log("synthetic_link_sent");
    return "/auth/check-email";
  },
  async finish({ url }) {
    const email = linkCodes.get(url.searchParams.get("code") ?? "");
    if (!email) throw new HttpError(401, "upstream_denied", "No provider in this test");
    linkCodes.delete(url.searchParams.get("code"));
    confirmed.set(email, pending.get(email)?.password); pending.delete(email);
    return identity(email);
  },
  async passwordSignIn({ email, password }) {
    if (confirmed.get(email) === password && password) return identity(email);
    if (email !== "ada@example.test" || password !== "synthetic-pass-phrase-1") throw new HttpError(401, "invalid_credentials", "Invalid login credentials");
    return { issuer: "https://idp.example.test", subject: "synthetic-ada", email, emailVerified: true };
  },
  async passwordSignUp({ email, password, redirectUri, state }) {
    const code = String(10000000 + Math.floor(Math.random() * 89999999)), lc = "lc" + Math.random().toString(36).slice(2, 12);
    linkCodes.set(lc, email);
    const link = `${redirectUri}?state=${encodeURIComponent(state)}&token_hash=${lc}`;
    pending.set(email, { code, password, lc });
    console.log("synthetic_signup", email, code, link);
  },
  // Like the hosted adapter: confirming sets the password typed in the confirming browser.
  async passwordSignUpVerify({ email, token, password }) {
    const p = pending.get(email);
    if (!p || p.code !== token) throw new HttpError(400, "invalid_code", "That code didn't work. Check the digits, or open the link in the email.");
    confirmed.set(email, password); pending.delete(email); linkCodes.delete(p.lc);
    return identity(email);
  },
  async passwordSignUpConfirm({ tokenHash, password, email: forEmail }) {
    const email = linkCodes.get(tokenHash);
    if (!email) throw new HttpError(400, "invalid_code", "This link has expired or was already used.");
    if (email !== forEmail) throw new HttpError(400, "invalid_code", "This link is for a different sign-up.");
    linkCodes.delete(tokenHash);
    confirmed.set(email, password); pending.delete(email);
    return identity(email);
  },
  async passwordResetStart() {}
};

export default createWorker({
  identity: { name: "synthetic-signin", multiUser: () => true, upstream: () => upstream, browserSignIn: () => true, createAccounts: () => true }
});
