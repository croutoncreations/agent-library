// Only replace the entry to the OAuth GET handler. Keep rate limiting and all
// validation, consent, POST and callback paths in the original module.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sha = s => createHash('sha256').update(s).digest('hex');
const input = readFileSync('src/index.js', 'utf8');
const base = sha(input);
if (base !== '4eb1f59d83b613f7e7f03a0eb1da53424a3e438bc6fe6b985c9ff7ef5b3a994f') throw Error('Review OAuth handoff base: ' + base);
const anchor = 'async function authorizeGet(req, env, as, origin) {\n';
const parts = input.split(anchor);
if (parts.length !== 2) throw Error('Expected one authorizeGet');
const insert = readFileSync('src/web/oauth-handoff.js', 'utf8');
const out = parts[0] + anchor + insert + parts[1];
writeFileSync('src/index.js', out);
writeFileSync('oauth-handoff-preservation.json', JSON.stringify({
  base_oauth_idem_scope_sha256: base, integrated_sha256: sha(out),
  preserved_prefix_sha256: sha(parts[0] + anchor), preserved_suffix_sha256: sha(parts[1]),
  handoff_sha256: sha(insert)
}, null, 2) + '\n');
