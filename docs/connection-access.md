# Project access for connected apps

An app connected over MCP can only use the projects the owner approved. When a project is created later, the owner can add it to the live connection without reconnecting, and the agent can say exactly where.

## The flow

1. An agent is asked to use a project its connection doesn't have. The tool error includes `manage_access_url` and `next_action`.
2. The agent gives the user the link: `https://APP_HOST/connections/<connection>?project=<project>`.
3. The owner signs in. The page opens that connection's card with the project listed first. They choose **Read** or **Read & edit** and save.
4. The agent retries the same call. Access is checked on every request, so it works at once.

The owner can start from either end instead: **Connections → Projects** on an app's card, or the list of connected apps offered right after creating a project in the browser.

## What the link does and doesn't do

- **It grants nothing.** Opening it changes nothing, and no access is preselected. Only the signed-in owner can save. There is no agent tool to request or change access.
- **It doesn't reveal projects.** The error and link are the same whether the project is hidden from the connection or doesn't exist, and never include a title. The project ID in the link is the one the agent sent, and only if it could be an ID.
- `list_projects` and `connection_info` return the same page without a project, for when the agent only knows a name.

Legacy grant tokens and API keys don't get the link. A grant token covers one project; API key access is edited under **Connections → API keys**.

## API (owner session only)

`PATCH /api/connections/{id}/projects`

```json
{ "changes": [{ "project_id": "prj_…", "access": "read" }], "confirm_new_access": true }
```

`access` is `none`, `read` or `read_write`. Projects that aren't listed keep their access. Up to 100 changes are saved together or not at all.

| Status | Code | Meaning |
|---|---|---|
| 404 | `not_found` | No such connection or project in this library |
| 409 | `confirmation_required` | The change adds access; send `confirm_new_access: true`. `new_access` lists it |
| 409 | `reconnect_required` | The app was approved for reading only, so its token can't write. Reconnect it and choose Edit |
| 409 | `last_project` | An app keeps at least one project; disconnect it instead |
| 409 | `too_many_projects` | At most 50 projects per app |
| 409 | `access_changed` | Another change landed at the same time and nothing was saved; reload and try again |
| 409 | `inactive` | The connection was disconnected or expired |

Removing a project also removes the connection's review permission there. Each change is audited as `oauth.scope`. Projects that don't change keep their `list_changes` checkpoints. The response's `changed` lists what this request really changed; if another tab got there first, that project is left out and not audited again.

## Implementation

`src/connection-access/service.js` is added by `build-connection-access.mjs`, the last build step. The UI is in `src/web/app.js` (`accessEditor`, `shareNewProject`). It uses the existing `oauth_connection_projects` table: no migration, config or new resources. The service worker deliberately leaves `/connections/…` to the network, so Cloudflare Access sees the whole link and returns to it after sign-in. Tests: `test/connection-access.test.mjs` and `test/connection-access-ui.test.mjs` (Chrome).
