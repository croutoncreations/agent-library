// Only replace the entry to the OAuth GET handler. Keep rate limiting and all
// validation, consent, POST and callback paths in the original module.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const sha = s => createHash('sha256').update(s).digest('hex');
const input = readFileSync('src/index.js', 'utf8');
const base = sha(input);
if (base !== '89a3671db7516d2c8bbb2f286402772e3f476e7f6e966c19ad78d8819481b81c') throw Error('Review OAuth handoff base: ' + base);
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
