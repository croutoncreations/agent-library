// Test entry for the email sign-in form (test/signin-toggle.test.mjs): core with a synthetic identity adapter whose
// upstream offers email + password and email links, like a hosted provider. No network: an email link "sends" by
// logging and returning the check-your-email page, and one synthetic person (ada@example.test) has a password,
// "synthetic-pass-phrase-1". Never deploy.
import { createWorker } from "../../packages/core/src/index.js";
import { HttpError } from "../../packages/core/src/util.js";

const upstream = {
  origins: () => [],
  choices: () => [{ id: "password", label: "Sign in", password: true }, { id: "email", label: "Email me a sign-in link", email: true }],
  async start({ choice, email }) {
    if (choice !== "email" || !email) throw new HttpError(400, "bad_choice", "Unknown sign-in option");
    console.log("synthetic_link_sent");
    return "/auth/check-email";
  },
  async finish() { throw new HttpError(401, "upstream_denied", "No provider in this test"); },
  async passwordSignIn({ email, password }) {
    if (email !== "ada@example.test" || password !== "synthetic-pass-phrase-1") throw new HttpError(401, "invalid_credentials", "Invalid login credentials");
    return { issuer: "https://idp.example.test", subject: "synthetic-ada", email, emailVerified: true };
  },
  async passwordSignUp() {},
  async passwordResetStart() {}
};

export default createWorker({
  identity: { name: "synthetic-signin", multiUser: () => true, upstream: () => upstream, browserSignIn: () => true, createAccounts: () => true }
});
