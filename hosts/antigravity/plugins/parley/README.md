# <img src="assets/logo.svg" alt="Parley" width="32" height="32" align="absmiddle" /> Parley Antigravity Plugin

This plugin bundles the **Parley** MCP server and two host-driven skills:

- **`parley`** — Get cross-vendor second opinions in read-only mode, continue multi-turn threads, run provider-native code reviews, and explicitly delegate isolated Git worktree edits. Routes between host-native and external seats with one shared rule (delegation policy and safety → explicit intent among eligible routes → trusted `preferredRuntime` → host-native first).
- **`council`** — Convene a structured, blind-pass **Agent Council** requiring at least two distinct model vendors, with optional cross-examination and Chair synthesis. Under the protocol, Antigravity contributes at most one host-native seat (a `research` subagent inheriting the session model, counted only when the session's vendor is verified) alongside external CLI seats; `swarm`, `CreateConversation`, and opaque tier aliases cannot fill vendor slots.

## Setup

Because `mcp_config.json` requires a machine-local path to `src/mcp/server.mjs`, `mcp_config.json` is gitignored and generated locally by Parley's cross-platform setup command:

```bash
# Installed from npm (stages an immutable release under ~/.parley/releases/)
npx @brunotnasc/parley setup

# Local contributor checkout (zero-copy link mode)
node scripts/setup.mjs --link
```

`setup` generates `mcp_config.json` and registers the Parley plugin in `~/.gemini/config/plugins.json`. Run `parley doctor` (or `node scripts/doctor.mjs`) to verify the registered launcher, and `parley uninstall` to unregister and clean up staged releases.
