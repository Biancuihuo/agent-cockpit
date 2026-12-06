# agy-bridge

Local zero-dependency Node.js bridge that exposes VS Code's running **Google Antigravity** (`agy --hub`) daemon to **Agent Cockpit** over localhost HTTP + NDJSON streaming.

## Why Bridge VS Code's Running `agy --hub` (Single-Writer Rule)

Each Antigravity process holds live conversation state in memory and periodically flushes it to `~/.gemini/antigravity/conversations/<id>.db`. Spawning a second independent `agy` process on the same conversation causes silent state divergence and lost turns.

Instead, `agy-bridge` discovers the active `agy --hub` (or desktop language server fallback) from `~/.gemini/antigravity/daemon/hub_<port>.json` and calls the exact same local gRPC-web JSON APIs VS Code uses (`JetboxSubscribeToSummaries`, `StartCascade`, `SendUserCascadeMessage`, `CancelCascadeInvocation`, `StreamAgentStateUpdates`, `GetCascadeModelConfigData`). Because there is only **one writer**, every message sent from your iPad or phone shows up live inside VS Code, and vice versa.

## Security & Startup

- Binds strictly to `127.0.0.1` (default port `3091`).
- Rejects any request carrying a browser `Origin` header and requires a shared secret token in `x-cc-bridge-token` (loaded from `~/.config/agy-cc-bridge/token`, mode `0600`).
- Read-only file endpoint (`/agy/file?path=`) is restricted strictly to `~/.gemini/antigravity/brain/<uuid>/` artifacts (8 MB cap).

```bash
# 1. Generate a 256-bit local shared token
mkdir -p ~/.config/agy-cc-bridge
openssl rand -hex 32 > ~/.config/agy-cc-bridge/token
chmod 600 ~/.config/agy-cc-bridge/token

# 2. Start the local bridge on your Mac/desktop
AGY_WORK_DIR=/path/to/your/workspace node bridges/agy-bridge/bridge.mjs

# 3. Point Agent Cockpit server at it (same machine, Tailscale, or SSH reverse tunnel)
V2_AGY_URL=http://127.0.0.1:3091 V2_AGY_TOKEN_FILE=~/.config/agy-cc-bridge/token
```
