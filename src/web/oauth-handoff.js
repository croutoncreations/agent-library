  // Fetch metadata selects only this inert response, never an authorization
  // decision. An empty href resolves to this URL with its original query.
  // Never interpolate request data or include account-specific content here.
  // Explicit frame-ancestors takes precedence over the global legacy DENY in
  // modern browsers. Only the static link can be framed by Claude.
  if (req.headers.get("Sec-Fetch-Dest") === "iframe") {
    return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Agent Library</title>
<style>
  body { color-scheme:light dark; font:16px/1.5 system-ui,sans-serif; margin:2rem auto; padding:0 1rem; max-width:26rem }
  h1 { font-size:1.25rem } a { display:inline-block; padding:.7rem 1rem; border-radius:.5rem; background:#1d4ed8; color:white; font-weight:600; text-decoration:none }
</style>
<main><h1>Connect to Agent Library</h1>
<p>Open a new tab to sign in and review what the app can access. Nothing is shared until you approve.</p>
<a href="" target="_blank" rel="noopener noreferrer">Continue in browser ↗</a>
</main></html>`, { headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors https://claude.ai chrome-extension://fcoeoabgfenejglbffodgkkbkcdhcgfn",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "vary": "Sec-Fetch-Dest"
    } });
  }
