# pocketagents-plugin-relay (Multi-Host Relay)

**Official [PocketAgents](https://github.com/oscarka/pocketagents) Multi-Host Workflow & Orchestration plugin** — turn two or more computers running **Antigravity, Claude Code, or OpenAI Codex** into an autonomous **Builder ↔ Verifier** relay loop with hard round caps, evidence-gated reviews, unattended Headless Chrome video recordings (`recording.mp4`), and mobile 1-tap escalation.

> **Category**: 🤝 Multi-Host Workflow · **Plugin ID**: `relay` · **Mobile Display Name**: `Multi-Host Relay` / `多机接力`  
> [中文文档](./README.zh-CN.md)

---

## Why This Exists

Running autonomous multi-agent loops across machines without guardrails burns tokens in endless nitpicking circles. **Multi-Host Relay** enforces **6 server-side hard boundaries** shared over a single zero-dependency SQLite blackboard (`~/.pocketagents-relay/board.db`, automatically reusing `~/.agent-communicate/board.db` if already present):

1. **Round-0 Scope Freeze (`WAITING_SCOPE_CONFIRM`)**: Turns vague goals into 2–4 verifiable `acceptance_criteria` + at least 2 explicit `non_goals`, pushed to your phone for 1-tap sign-off before coding starts.
2. **Hard Round Cap (`PAUSED_MAX_ROUNDS`)**: Default 10-round cap (configurable 4 / 6 / 10 / 15). Exceeding the cap locks the blackboard and escalates to your phone — round N+1 is refused in code.
3. **Evidence-Gated Reviews (`EVIDENCE_REQUIRED`)**: Every `P0` / `P1` rejection must attach verifiable evidence (recording timestamp, screenshot path, console/HTTP error, or repro steps). Hand-waving critiques are rejected without consuming a round.
4. **P2 Cannot Block (`P2_CANNOT_BLOCK`)**: If only `P2` style nits remain, the blackboard auto-approves the handoff while keeping the P2 notes for reference.
5. **No-Progress Breaker (`no_progress_streak`)**: Two consecutive rounds with the same `commit_sha` or zero file changes automatically halt the loop and alert your phone.
6. **Plateau Breaker (`plateau_streak`) & Human Priority**: If blocking issues stop decreasing or repeat across rounds, the loop pauses early and notifies you. Speaking manually from PocketAgents (`/api/events/user-spoke`) immediately pauses relay handoffs so AI never talks over you.

---

## Quick Start

### 1. Install Directly from Your Phone in PocketAgents (Recommended)

1. Open **PocketAgents → Settings → Extensions → ➕ Install from GitHub**.
2. Paste `https://github.com/oscarka/pocketagents-plugin-relay` and run the zero-trust security preview.
3. Confirm the pinned commit SHA — PocketAgents automatically installs:
   - The **🔁 Multi-Host Relay Studio drawer** (pick Builder computer, Verifier computer, max rounds, and plain-language goal in one screen);
   - The **computer-side companion components** (blackboard MCP server, unattended Headless Chrome video/screenshot recorder, and `relay-builder` / `relay-verifier` skills).
4. Tap **⚡ Sync** inside the `Multi-Host Relay` card to install onto your second computer in one tap.

### 2. Optional: Start the External Relay Service (for Automatic Cross-Computer Handoffs & Web Video Dashboard)

Run the zero-dependency relay server (recommended alongside your PocketAgents Hub or on a dedicated host):

```bash
cp .env.example .env
# Set POCKETAGENTS_HUB_URL and POCKETAGENTS_INBOUND_TOKEN from PocketAgents Settings

POCKETAGENTS_HUB_URL="http://127.0.0.1:8080" \
POCKETAGENTS_PLUGIN_ID="relay" \
POCKETAGENTS_INBOUND_TOKEN="pa_plg_your_token" \
npm run plugin
# Listens on http://127.0.0.1:8789 by default
```

Then register it in **PocketAgents → Settings → Extensions → External HTTP Plugins**:
- **Plugin ID**: `relay`
- **Plugin URL**: `http://127.0.0.1:8789` (or your deployed HTTPS URL)
- **Allowed Workspaces**: `["my-app"]`
- **Access Token**: auto-generated at `~/.pocketagents-relay/plugin-access.token` (`0600`) or set via `PLUGIN_ACCESS_TOKEN`
- Enable **Allow Reverse Dispatch (`allowReverseDispatch`)** and copy the generated `inboundToken` into `POCKETAGENTS_INBOUND_TOKEN`.
- Click **Test Connection** — should report `多机接力 (Multi-Host Relay) · 在线`.

---

## Two Ways to Launch a Relay Loop

- **Web Relay Dashboard (`http://127.0.0.1:8789`)**: Pick Builder + Verifier machines, max rounds, and goal in one modal; watch every round's H.264 `recording.mp4` video and screenshots live, or intervene from the bottom dock.
- **PocketAgents Mobile Studio (`🧩 Plugins` → `🔁 Multi-Host Relay`)**: Launch directly from any phone chat, check round progress, record mobile UI videos, or intervene mid-loop.

---

## CLI & Automated Verification

```bash
# Run full unit + MCP Stdio E2E + multi-host relay integration tests (Node >= 22.13)
npm test

# Record an unattended 390x844 mobile operation video (.mp4) + screenshots (.png) + report.json
npm run record -- ./path/to/scenario.json

# Inspect or intervene from CLI (human-only approvals)
npm run board -- list
npm run board -- show <topic_id>
npm run board -- intervene <topic_id> --action approve --message "Ship it"
```

## License

MIT
