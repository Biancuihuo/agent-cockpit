# dsh-bridge

Host plugin for **DeepSeek Harness (DSH)** exposing a compact localhost bridge for **Agent Cockpit**:

- `POST /cc-bridge/rpc`: list/create/prompt/cancel/page/selectModel/modelCatalog/answerQuestion against DSH's live `sessionController`.
- `GET /cc-bridge/follow`: initial transcript snapshot + live NDJSON events + token-by-token streaming deltas.
- `GET /cc-bridge/control`: queue inspection and queue clearing.

## Security

Enforces triple-check protection:
1. Localhost `Host` header only.
2. Rejects cross-origin browser requests (`Origin` header must be absent).
3. Shared secret bearer/header token stored in `~/.dsh/cc-bridge.token` (`0600`).

Point Agent Cockpit server at this bridge via `V2_DSH_URL` and `V2_DSH_TOKEN_FILE` (same host, Tailscale, or SSH reverse tunnel).
