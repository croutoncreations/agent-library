// Test entry for sign-up sources (test/signup-source.test.mjs): the self-host Worker (OIDC sign-in when OIDC_ISSUER is
// set) plus an accountCreated hook that logs what it received, so the test can read the hook's payload from the
// server log. Synthetic data only. Never deploy.
import { createWorker } from "../../packages/core/src/index.js";
import { selfHostIdentity } from "../../packages/self-host/src/access-identity.js";

export default createWorker({
  identity: selfHostIdentity,
  lifecycle: {
    async accountCreated(env, a) { console.log("synthetic_account_created " + JSON.stringify(a)); }
  }
});
