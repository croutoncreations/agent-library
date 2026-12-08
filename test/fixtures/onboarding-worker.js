// Test entry for onboarding (test/onboarding.test.mjs): the self-host Worker plus a lifecycle.cron hook that logs the
// onboarding email candidates core hands an installation, so the test can read them from the server log. Synthetic
// data only. Never deploy.
import { createWorker, onboardingEmailCandidates } from "../../packages/core/src/index.js";
import { selfHostIdentity } from "../../packages/self-host/src/access-identity.js";

export default createWorker({
  identity: selfHostIdentity,
  lifecycle: {
    async cron(env) {
      const c = await onboardingEmailCandidates(env, { days: 14 });
      console.log("synthetic_onboarding_cron " + JSON.stringify(c.map((x) => ({ principal_id: x.principal_id, steps: x.steps, sent: x.sent }))));
    }
  }
});
