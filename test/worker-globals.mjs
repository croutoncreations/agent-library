// For tests that import the deploy bundle into Node instead of running it in workerd. workerd exposes the config's
// compatibility flags as `Cloudflare.compatibilityFlags`; Node has no such global, so without this the OAuth provider
// runs with Client ID Metadata Documents off and warns that a flag is missing that every config sets.
// The flags come from the real local config, so the provider still warns if the flag is ever dropped there.
import { readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";

/** Call before importing the bundle: the provider checks the flags while it loads. */
export function installCompatibilityFlags() {
  const { compatibility_flags = [] } = parseToml(readFileSync(new URL("../wrangler.local.toml", import.meta.url), "utf8"));
  globalThis.Cloudflare = { compatibilityFlags: Object.fromEntries(compatibility_flags.map((flag) => [flag, true])) };
}
