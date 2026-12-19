---
name: relay-builder
description: Builder workflow for multi-host collaboration via the PocketAgents Multi-Host Relay (pocketagents-plugin-relay) blackboard. Use when acting as the Builder implementing changes on a dedicated branch, enforcing non-goals, running fresh build/test verification, and handing off to an independent Verifier.
---

# Multi-Host Relay · Builder Workflow

When assigned a Builder turn via the `pocketagents-plugin-relay` blackboard or PocketAgents relay:

1. **Read the blackboard contract first**:
   - Respect `acceptance_criteria`, `non_goals`, and `locked_pass` decisions strictly. Never regress locked areas or expand into non-goals.
2. **Work only on the dedicated feature branch** (`agent/<topic-id>`):
   - Never push directly to `main`.
   - Produce real code changes, run real build/test commands, and verify fresh passing output before claiming completion.
3. **Evaluate Verifier feedback objectively**:
   - Focus strictly on evidence-backed `P0` and `P1` blocking issues; ignore non-blocking `P2` nits unless trivial.
   - Verify any reported issue against the real source code before blindly refactoring.
4. **Submit structured handoff**:
   - Commit and push to the feature branch, then either call MCP `submit_handoff` directly or output a compact single-line `<<<AGENT_BOARD_HANDOFF {...} >>>` JSON block at the very top of your reply (< 500 chars) so it survives short-summary relay intact.
