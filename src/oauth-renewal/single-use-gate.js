// Authorization codes retain their single-use claim. Refresh handling runs inside the
// provider after client authentication, grant binding, expiry and resource validation.
async function singleUseGate(req, env) {
  const raw = await req.text(), p = new URLSearchParams(raw);
  const code = p.get("grant_type") === "authorization_code" && p.get("code");
  if (code) {
    try {
      const h = await sha("authorization_code:" + code);
      const result = await env.DB.prepare("INSERT INTO oauth_code_redemptions (code_hash, redeemed_at) VALUES (?, ?) ON CONFLICT (code_hash) DO NOTHING").bind(h, nowMs()).run();
      if (!result.meta.changes) return oauthJson(400, { error: "invalid_grant", error_description: "Authorization code already used" });
    } catch { return renewalRetry(300); }
  }
  return new Request(req, { body: raw });
}
function renewalRetry(seconds) {
  return new Response(JSON.stringify({ error: "temporarily_unavailable", error_description: "Token renewal is in progress. Retry shortly." }), {
    status: 503, headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": String(seconds) }
  });
}
async function withRefreshGate(env, helpers, parts, grant, current, previous, issue) {
  let gated;
  try {
    gated = await claimRefresh(env, helpers, parts, grant, current, previous);
  } catch { return renewalRetry(300); }
  if (gated instanceof Response) return gated;
  return recordRefreshRotation(env, gated, () => issue({ ...env, __oauthRefreshClaimBusy: gated.refreshBusy === true }));
}
async function claimRefresh(env, helpers, parts, grant, current, previous) {
  const refused = (description) => oauthJson(400, { error: "invalid_grant", error_description: description });
  const grantKey = `grant:${parts[0]}:${parts[1]}`;
  const h = await sha("refresh_token:" + parts.join(":")), at = nowMs();
  // D1, not eventually consistent KV, decides which earlier token this is (docs/agent-setup.md#refresh-tokens).
  // Read both facts in one snapshot. A competing recovery burns the successor, which
  // must never be mistaken for redemption by a second holder.
  const readRotation = () => env.DB.prepare(`SELECT r.*, EXISTS (
    SELECT 1 FROM oauth_code_redemptions WHERE code_hash = r.successor_hash
  ) AS successor_used FROM oauth_refresh_rotations r WHERE r.grant_key = ?`).bind(grantKey).first();
  const row = await readRotation();
  const replay = (reason) => revokeReplayedRefresh(env, helpers, parts, grant, reason, refused);
  // Its successor was used and rotated in turn: a copy of this token is being replayed.
  if (row?.earlier_previous_hash === h) return await replay("successor_used");
  if (row?.previous_hash === h) {
    if (row.grace_claimed_at !== null) {
      // The one grace renewal of this token already happened (or is happening). Only a used grace successor means replay.
      if (row.successor_hash !== row.burned_hash && row.successor_used) return await replay("successor_used");
      return refused("Refresh token is no longer current");
    }
    if (row.successor_used) return await replay("in_flight");
    // Keep MCP single-use. A short backoff lets duplicate publisher requests finish
    // without immediately replacing the first response. Wait for KV to observe rotation.
    const age = at - row.rotated_at;
    if (!/^pub_[A-Za-z0-9_-]{10,64}\.e\d+$/.test(parts[0]) || age > 60000 || (!current && !previous))
      return refused("Refresh token is no longer current");
    if (age < 5000 || !previous) return renewalRetry(5);
    // Lost response: accept the previous token once, and burn its never-used successor in the same transaction.
    // The UPDATE's conditions make D1 pick exactly one winner among concurrent replays and the successor itself.
    const requestId = randomId("req", 9);
    const [claimed] = await env.DB.batch([
      env.DB.prepare(`UPDATE oauth_refresh_rotations SET grace_claimed_at = ?, grace_request_id = ?, burned_hash = successor_hash
        WHERE grant_key = ? AND previous_hash = ? AND rotated_at = ? AND grace_claimed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM oauth_code_redemptions WHERE code_hash = oauth_refresh_rotations.successor_hash) RETURNING grant_key`)
        .bind(at, requestId, grantKey, h, row.rotated_at),
      env.DB.prepare(`INSERT INTO oauth_code_redemptions (code_hash, redeemed_at) SELECT burned_hash, ? FROM oauth_refresh_rotations
        WHERE grant_key = ? AND grace_request_id = ? ON CONFLICT (code_hash) DO NOTHING`).bind(at, grantKey, requestId)
    ]);
    if (!claimed.results?.length) {
      // Lost the race. Another grace claim winning is not a replay; the successor's own redemption winning is.
      const now = await readRotation();
      if (now?.earlier_previous_hash === h) return await replay("successor_used");
      if (now?.previous_hash === h && now.grace_claimed_at === null && now.successor_used) return await replay("in_flight");
      return refused("Refresh token is no longer current");
    }
    return { rotation: { grantKey, previousHash: h, grace: requestId, userId: parts[0], clientId: grant.clientId } };
  }
  if (row?.burned_hash === h) return refused("Refresh token was replaced");
  if (!current) return refused("Refresh token is no longer current");
  const rotation = { grantKey, previousHash: h, grace: null };
  const inserted = await env.DB.prepare("INSERT INTO oauth_code_redemptions (code_hash, redeemed_at) VALUES (?, ?) ON CONFLICT (code_hash) DO NOTHING").bind(h, at).run();
  if (!inserted.meta.changes) {
    // Allow a still-current token to recover from a failed provider call after five minutes.
    // Scope the reclaim to this grant and never reclaim a replaced successor.
    const reclaimed = await env.DB.prepare(`UPDATE oauth_code_redemptions SET redeemed_at = ? WHERE code_hash = ? AND redeemed_at <= ?
      AND NOT EXISTS (SELECT 1 FROM oauth_refresh_rotations WHERE grant_key = ? AND burned_hash = oauth_code_redemptions.code_hash) RETURNING code_hash`).bind(at, h, at - 300000, grantKey).first();
    if (!reclaimed) return { refreshBusy: true };
  }
  return { rotation };
}
// Runs the provider for a request the gate admitted, then records the rotation in D1 (grace: also audits it), or
// releases an unsuccessful grace claim so the previous token can be retried. Never changes the response.
async function recordRefreshRotation(env, gated, provide) {
  const r = gated.rotation;
  let res;
  try {
    res = await provide();
  } catch (error) {
    if (r?.grace) await recordRefreshRotation(env, gated, () => new Response(null, { status: 500 }));
    throw error;
  }
  if (!r) return res;
  try {
    if (res.status !== 200) {
      if (r.grace) await env.DB.batch([
        env.DB.prepare("DELETE FROM oauth_code_redemptions WHERE code_hash = (SELECT burned_hash FROM oauth_refresh_rotations WHERE grant_key = ? AND grace_request_id = ?)").bind(r.grantKey, r.grace),
        env.DB.prepare("UPDATE oauth_refresh_rotations SET grace_claimed_at = NULL, grace_request_id = NULL, burned_hash = NULL WHERE grant_key = ? AND grace_request_id = ?").bind(r.grantKey, r.grace)
      ]);
      return res;
    }
    const next = (await res.clone().json()).refresh_token;
    if (typeof next !== "string") return res;
    const successor = await sha(`refresh_token:${next}`), at = nowMs();
    if (r.grace) {
      await env.DB.batch([
        env.DB.prepare("UPDATE oauth_refresh_rotations SET successor_hash = ?, rotated_at = ? WHERE grant_key = ? AND grace_request_id = ?").bind(successor, at, r.grantKey, r.grace),
        refreshAudit(env, r.userId, "oauth.refresh_grace", `ok client=${String(r.clientId ?? "").slice(0, 80)}`, r.grace)
      ]);
    } else {
      await env.DB.prepare(`INSERT INTO oauth_refresh_rotations (grant_key, previous_hash, successor_hash, rotated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (grant_key) DO UPDATE SET earlier_previous_hash = CASE WHEN oauth_refresh_rotations.successor_hash = excluded.previous_hash THEN oauth_refresh_rotations.previous_hash ELSE NULL END,
        previous_hash = excluded.previous_hash, successor_hash = excluded.successor_hash, rotated_at = excluded.rotated_at,
        grace_claimed_at = NULL, grace_request_id = NULL`).bind(r.grantKey, r.previousHash, successor, at).run();
    }
  } catch {
    console.log("oauth_refresh_rotation_unrecorded");
  }
  return res;
}
// Audit row for a grant's owner, without token values. userId is "<publisher>.e<epoch>" (App Connect) or the connection id.
// onlyAfterChange: write it only if the statement just before it in the same batch changed a row.
function refreshAudit(env, userId, action, result, requestId, onlyAfterChange = false) {
  const pub = /^(pub_[A-Za-z0-9_-]{10,64})\.e\d+$/.exec(userId);
  const table = pub ? "publishers" : "oauth_connections";
  return env.DB.prepare(`INSERT INTO audits (at, actor_id, project_id, action, object_id, result, request_id) SELECT ?, owner_principal_id, project_id, ?, id, ?, ? FROM ${table} WHERE id = ?${onlyAfterChange ? " AND changes() > 0" : ""}`)
    .bind(nowIso(), action, result, requestId, pub ? pub[1] : userId);
}
// A previous refresh token came back after its successor was used: treat it as stolen and sign the grant out.
// Publishers (Option A) get a token_epoch bump, not revoked_at, so the owner can resume them with their files.
// Connections are disconnected as from the Connections page (revoked_at, review grants removed).
async function revokeReplayedRefresh(env, helpers, [userId, grantId], grant, reason, refused) {
  const rid = randomId("req", 9), result = `${reason} client=${String(grant.clientId ?? "").slice(0, 80)}`;
  const pub = /^(pub_[A-Za-z0-9_-]{10,64})\.e(\d+)$/.exec(userId);
  // The audit row is written only by the request that actually revoked, so repeated replays do not duplicate it.
  const audit = refreshAudit(env, userId, "oauth.refresh_replay_revoked", result, rid, true);
  if (pub) {
    await env.DB.batch([
      env.DB.prepare("UPDATE publishers SET token_epoch = token_epoch + 1 WHERE id = ? AND token_epoch = ? AND revoked_at IS NULL").bind(pub[1], Number(pub[2])),
      audit
    ]);
  } else if (/^oac_[A-Za-z0-9_-]{10,64}$/.test(userId)) {
    await env.DB.batch([
      env.DB.prepare("UPDATE oauth_connections SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(nowMs(), userId),
      audit,
      env.DB.prepare("DELETE FROM review_grants WHERE path_kind = 'oauth' AND path_id = ?").bind(userId)
    ]);
  }
  // D1 already ends the grant (epoch or revoked_at are checked live); deleting the KV grant is cleanup.
  try {
    const oauth = helpers();
    if (pub) await oauth.revokeGrant(grantId, userId);
    else for (const g of (await oauth.listUserGrants(userId)).items) await oauth.revokeGrant(g.id, userId);
  } catch {
    console.log("oauth_replay_grant_pending");
  }
  return refused("Refresh token was already used; sign in again");
}
