
function appOrigin(appHost) {
  if (!appHost) return null;
  const h = appHost.toLowerCase();
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(h)) return null;
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h) ? `http://${h}` : `https://${h}`;
}
/**
 * Where a person manages one connection's projects. The link grants nothing: they sign in, choose and save. `ref` is the
 * project exactly as the agent sent it (an id or an address), repeated only if it could be one and never resolved, so
 * the link says nothing about whether that project exists.
 */
function manageAccessUrl(env, connectionId, ref) {
  const origin = appOrigin(env.APP_HOST);
  if (!origin) return null;
  const named = typeof ref === "string" && /^(?:[A-Za-z0-9_-]{3,64}|[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9-]{0,63})$/.test(ref);
  return `${origin}/connections/${encodeURIComponent(connectionId)}${named ? "?project=" + encodeURIComponent(ref) : ""}`;
}
/** Added to a tool error the owner can fix by changing this connection's projects. */
function accessHelp(env, connectionId, ref) {
  const url = manageAccessUrl(env, connectionId, ref);
  return url ? { manage_access_url: url, next_action: "If the user expects this connection to have that access, give them manage_access_url. Only a person who manages this connection can allow it there, after signing in; the link itself grants nothing. When they say it is done, retry the same call; reconnecting is not needed, unless edit access was allowed and writing is still refused. The project may also not exist: check the name with the user." } : {};
}
function withWebUrls(tool, args, projectId, result, origin) {
  if (!origin || !result || typeof result !== "object" || result.error) return result;
  const pid = projectId ?? args?.project_id;
  switch (tool) {
    case "list_projects":
      return { ...result, projects: (result.projects ?? []).map((p) => ({ ...p, web_url: projectWebUrl(origin, p.id) })) };
    case "list_artifacts":
      return { ...result, artifacts: (result.artifacts ?? []).map((a) => {
        const p = a.project_id ?? pid;
        return {
          ...a,
          web_url: artifactWebUrl(origin, p, a.id),
          ...a.kind === "markdown" || a.kind === "html" ? { preview_url: previewWebUrl(origin, p, a.id) } : {},
          ...a.kind === "html" || a.kind === "binary" ? { open_url: openWebUrl(origin, p, a.id) } : {}
        };
      }) };
    case "read_artifact":
      if (!result.artifact) return result;
      {
        const p = result.artifact.project_id ?? pid, id = result.artifact.id;
        return { ...result, artifact: {
          ...result.artifact,
          web_url: artifactWebUrl(origin, p, id),
          ...result.artifact.kind === "markdown" || result.artifact.kind === "html" ? { preview_url: previewWebUrl(origin, p, id) } : {},
          ...result.artifact.kind === "html" || result.artifact.kind === "binary" ? { open_url: openWebUrl(origin, p, id) } : {}
        }, web_url_opens: "current_document" };
      }
    case "artifact_history":
      if (!pid || !args?.artifact_id) return result;
      return { ...result, revisions: (result.revisions ?? []).map((v) => ({ ...v, version_url: `${artifactWebUrl(origin, pid, args.artifact_id)}?v=${v.rev}` })), web_url: artifactWebUrl(origin, pid, args.artifact_id), web_url_opens: "current_document" };
    case "restore_revision":
    case "update_metadata":
    case "restore_metadata":
    case "create_markdown":
    case "save_markdown": {
      const aid = result.artifact_id ?? args?.artifact_id;
      if (!pid || !aid) return result;
      const isHtml = result.kind === "html" || args?.kind === "html";
      return { ...result, web_url: artifactWebUrl(origin, pid, aid), preview_url: previewWebUrl(origin, pid, aid), ...isHtml ? { open_url: openWebUrl(origin, pid, aid) } : {} };
    }
    default:
      return result;
  }
}
var WEB_ROUTE, projectWebUrl, artifactWebUrl, previewWebUrl, openWebUrl, WEB_URL_DESCRIPTION, PREVIEW_URL_DESCRIPTION, OPEN_URL_DESCRIPTION, U, PU, OU, OPENS, obj, WEB_URL_OUTPUT_SCHEMAS, WEB_URL_TOOL_NOTE;
WEB_ROUTE = /^\/(?:p\/([^/]+)(?:\/a\/([^/]+)(?:\/(preview|edit|open))?)?|connections\/[A-Za-z0-9_-]+)\/?$/;
projectWebUrl = (origin, projectId) => `${origin}/p/${encodeURIComponent(projectId)}`;
artifactWebUrl = (origin, projectId, artifactId) => `${projectWebUrl(origin, projectId)}/a/${encodeURIComponent(artifactId)}`;
previewWebUrl = (origin, projectId, artifactId) => `${artifactWebUrl(origin, projectId, artifactId)}/preview`;
openWebUrl = (origin, projectId, artifactId) => `${artifactWebUrl(origin, projectId, artifactId)}/open`;
WEB_URL_DESCRIPTION = "web_url: link for the user's web browser (Agent Library owner UI). It opens the item in the app and may require the user to sign in; it is not a public share link and grants no access. Do not fetch it as an API.";
PREVIEW_URL_DESCRIPTION = "preview_url (Markdown and HTML documents): opens the rendered, read-only view of the document. Documents also open rendered from web_url, with an Edit tab one tap away. Same sign-in rules as web_url; not a share link.";
OPEN_URL_DESCRIPTION = "open_url (HTML pages and binary files): opens the rendered asset directly in the user's browser on the isolated user-content domain (full HTML page with relative same-project links, or inline image/video/PDF). Same sign-in rules as web_url; not a share link. Rendered HTML restricts scripts, styles, images, media, fonts and fetch to 'self' data: blob:, so reference sibling project assets via relative paths or inline data URLs rather than external CDNs.";
U = { type: "string", description: WEB_URL_DESCRIPTION };
PU = { type: "string", description: PREVIEW_URL_DESCRIPTION };
OU = { type: "string", description: OPEN_URL_DESCRIPTION };
OPENS = { type: "string", enum: ["current_document"], description: "The web_url opens the current document; the browser app has no per-revision link." };
obj = (props) => ({ type: "object", properties: props, additionalProperties: true });
WEB_URL_OUTPUT_SCHEMAS = {
  list_projects: obj({ projects: { type: "array", items: obj({ id: { type: "string" }, title: { type: "string" }, web_url: { ...U, description: "Project page. " + WEB_URL_DESCRIPTION } }) } }),
  list_artifacts: obj({ artifacts: { type: "array", items: obj({ id: { type: "string" }, project_id: { type: "string" }, title: { type: "string" }, web_url: { ...U, description: "Document page (editor for Markdown). " + WEB_URL_DESCRIPTION }, preview_url: PU, open_url: OU }) } }),
  read_artifact: obj({ artifact: obj({ id: { type: "string" }, project_id: { type: "string" }, web_url: { ...U, description: "Current document page, editor for Markdown (even when a past revision was read). " + WEB_URL_DESCRIPTION }, preview_url: PU, open_url: OU }), web_url_opens: OPENS }),
  artifact_history: obj({ revisions: { type: "array", items: obj({ rev: { type: "integer" }, version_url: { ...U, description: "Opens this version read-only in the owner's app (History tab), with compare and restore. " + WEB_URL_DESCRIPTION } }) }, web_url: { ...U, description: "Current document page. " + WEB_URL_DESCRIPTION }, web_url_opens: OPENS }),
  create_markdown: obj({ artifact_id: { type: "string" }, revision: { type: "integer" }, web_url: { ...U, description: "Editor page of the created document. " + WEB_URL_DESCRIPTION }, preview_url: PU, open_url: OU }),
  save_markdown: obj({ artifact_id: { type: "string" }, revision: { type: "integer" }, web_url: { ...U, description: "Editor page of the saved document (current revision). " + WEB_URL_DESCRIPTION }, preview_url: PU, open_url: OU })
};
WEB_URL_TOOL_NOTE = " Results include browser links for the user (sign-in may be required): web_url opens the item in Agent Library; preview_url opens the rendered view for Markdown/HTML; open_url (HTML and binary files) opens the asset directly on the isolated viewer domain (HTML supports relative links to sibling project files and enforces CSP 'self' data: blob:).";

export { WEB_ROUTE, WEB_URL_OUTPUT_SCHEMAS, WEB_URL_TOOL_NOTE, accessHelp, appOrigin, manageAccessUrl, artifactWebUrl, openWebUrl, previewWebUrl, projectWebUrl, withWebUrls };
