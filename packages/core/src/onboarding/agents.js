// The agents offered in guided setup (docs/onboarding.md), in the order shown. The order is fixed (popular general
// assistants first, then coding agents and the rest), not from our own usage; revisit it once there's usage to go on.
// how: "directory" (a connector directory listing, when the installation configured its link), "connector" (add a
// custom connector or MCP server with the MCP URL), "cli" (a terminal command), "agent-connect" (the agent connects
// itself; for agents without MCP) or "api-key". Every agent but the last two also works with the MCP URL.
// Text is plain; {mcp} and {connect} are filled in with this installation's URLs. No installation-specific values.
export const AGENTS = [
  { key: "chatgpt", name: "ChatGPT", sub: "Also Dots and Codex in ChatGPT", how: "directory", directory: "chatgpt",
    steps: ["Open the Agent Library listing in ChatGPT and click Connect.", "Sign in to Agent Library when ChatGPT asks, choose which projects it may use, and click Connect."],
    fallback: ["In ChatGPT, open Settings → Plugins (called Apps in some versions), turn on developer mode, then Create.", "Paste {mcp}, choose OAuth, and create it.", "Sign in to Agent Library, choose the projects, and click Connect."],
    prompt: 'Save a short note called "Hello from ChatGPT" to my Agent Library.' },
  { key: "claude", name: "Claude", sub: "Web, desktop and mobile; also Duet", how: "directory", directory: "claude",
    steps: ["Open Agent Library in Claude and choose Add if prompted.", "Select Connect, sign in to Agent Library and choose which projects to share.", "Return here to check the connection."],
    fallback: ["In Claude, go to Customize → Connectors → Add → Custom → Web.", "Name it Agent Library, paste {mcp} and select Continue.", "Follow the prompts to add it, then select Connect and choose which projects to share."],
    prompt: 'Save a short note called "Hello from Claude" to my Agent Library.' },
  { key: "claude-code", name: "Claude Code", sub: "Terminal", how: "cli", icon: "claude",
    command: "claude mcp add --transport http agent-library {mcp}",
    steps: ["Run this in your terminal:", "In Claude Code, type /mcp, pick agent-library and sign in. Choose the projects and click Connect."],
    prompt: 'Save a short note called "Hello from Claude Code" to my Agent Library.' },
  { key: "codex", name: "Codex", sub: "CLI and IDE", how: "cli",
    command: "codex mcp add agent-library --url {mcp}",
    steps: ["Run this in your terminal:", "Then run codex mcp login agent-library, sign in to Agent Library in the browser, choose the projects, and click Connect."],
    prompt: 'Save a short note called "Hello from Codex" to my Agent Library.' },
  { key: "grok-bot", name: "Grok Bot", sub: "xAI's always-on agent", how: "connector",
    steps: ["In Grok, open Connectors (grok.com/connectors) and choose New Connector, then Custom.", "Paste {mcp} and save.", "Sign in to Agent Library when asked, choose the projects, and click Connect."],
    prompt: 'Save a short note called "Hello from Grok Bot" to my Agent Library.' },
  { key: "muse", name: "Muse", sub: "Meta's agent", how: "connector",
    steps: ["Ask Muse: \u201CAdd a custom connector for the MCP server at {mcp}.\u201D", "Sign in to Agent Library when Muse asks, choose the projects, and click Connect.", "Muse may ask you to approve each use. That's Muse's setting."],
    prompt: 'Save a short note called "Hello from Muse" to my Agent Library.' },
  { key: "cursor", name: "Cursor", sub: "IDE and agents", how: "connector",
    command: '{ "mcpServers": { "agent-library": { "url": "{mcp}" } } }', commandLabel: "mcp.json",
    steps: ["Add this to ~/.cursor/mcp.json (or add a server with this URL in Cursor's MCP settings):", "In Cursor's MCP settings, click to log in to agent-library, sign in to Agent Library, choose the projects, and click Connect."],
    prompt: 'Save a short note called "Hello from Cursor" to my Agent Library.' },
  { key: "hermes", name: "Hermes", sub: "Nous Research's open agent", how: "cli",
    command: "hermes mcp add agent-library --url {mcp} --auth oauth",
    steps: ["Run this in your terminal:", "Then run hermes mcp login agent-library, sign in to Agent Library in the browser, choose the projects, and click Connect. In a running Hermes, /reload mcp picks it up."],
    prompt: 'Save a short note called "Hello from Hermes" to my Agent Library.' },
  { key: "instinct", name: "Instinct", sub: "Texts you on WhatsApp or iMessage", how: "agent-connect",
    steps: ["Send Instinct this message:", "Instinct registers itself and texts you a link and a code. Open the link, check the code matches, choose the projects, and click Connect.", "If Instinct asks to save the key in its vault, allow it, so it can use Agent Library later."],
    message: "Connect to Agent Library at {connect}.",
    prompt: 'Save a short note called "Hello from Instinct" to my Agent Library and send me the link.' },
  { key: "other", name: "Another agent", sub: "Any MCP client, or one that browses", how: "ask", generic: true,
    steps: ["Give your agent this message. It works for any agent that can add an MCP server, browse the web or make web requests:"],
    message: "Connect to Agent Library. If you can add a remote MCP server, add {mcp} and I'll sign in. If you can't, open {connect} and follow the steps there; you'll get a link and a code to send me.",
    prompt: 'Save a short note called "Hello" to my Agent Library.' },
  { key: "script", name: "A script or bot", sub: "HTTP API key", how: "api-key", generic: true,
    steps: ["Create an API key with the projects it may use, then send it as Authorization: Bearer <key> to {api}."],
    prompt: null },
];

/** The catalog with this installation's URLs filled in (for /api/onboarding/agents). */
export function agentCatalog({ mcpUrl = "", directory = {} } = {}) {
  const fill = (t) => typeof t === "string" ? t.replaceAll("{mcp}", mcpUrl ? mcpUrl + "/mcp" : "your Agent Library MCP address").replaceAll("{connect}", mcpUrl ? mcpUrl + "/agent-connect" : "your Agent Library /agent-connect page").replaceAll("{api}", mcpUrl ? mcpUrl + "/v1" : "your API base") : t;
  return AGENTS.map((a) => {
    const link = a.directory ? directory[a.directory] ?? null : null;
    // No listing configured: the directory agents fall back to the custom-connector steps.
    const steps = a.how === "directory" && !link ? a.fallback : a.steps;
    return {
      key: a.key, name: a.name, sub: a.sub, how: a.how === "directory" && !link ? "connector" : a.how, icon: "/icons/agents/" + (a.icon ?? a.key) + ".png",
      generic: !!a.generic, steps: steps.map(fill), directory_url: link, command: fill(a.command ?? null), command_label: a.command ? a.commandLabel ?? "Command" : null, message: fill(a.message ?? null), prompt: a.prompt,
      mcp_url: mcpUrl ? mcpUrl + "/mcp" : null,
    };
  });
}
