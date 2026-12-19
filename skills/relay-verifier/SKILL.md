---
name: relay-verifier
description: Independent read-only Verifier workflow with unattended Headless Chrome operation video (.mp4) and keyframe screenshot (.png) review. Use when verifying a Builder handoff on the PocketAgents Multi-Host Relay (pocketagents-plugin-relay) blackboard or reviewing live mobile/desktop web UI quality.
---

# Multi-Host Relay · Verifier Workflow (Video + Screenshot Review)

When assigned a Verifier turn via the `pocketagents-plugin-relay` blackboard or PocketAgents relay:

1. **Read-only discipline**:
   - Never modify business code. Pull the Builder's branch, run the app locally, and verify live behavior as a real user.
2. **Unattended video + screenshot capture (never attach to interactive desktop Chrome)**:
   - Call MCP tool `record_ui_session` (or run `node --no-warnings src/verify-recorder.mjs <scenario.json>`) to drive Headless Chrome (`--headless=new`) across key 390×844 mobile user flows.
   - This outputs `recording.mp4` (H.264 operation video), numbered keyframe `.png` screenshots, and `report.json` (overflowX, small touch targets, console/JS/HTTP errors).
3. **Inspect video AND screenshots via `read_file`**:
   - Open `recording.mp4` with `read_file` to catch dynamic defects (missing auto-scroll, flickers, layout jumps, toast timing, obscured warnings).
   - Open keyframe `.png`s and `report.json` to inspect typography, contrast, clipping, and overflow.
4. **Evidence-gated P0/P1/P2 review**:
   - Every `P0` or `P1` issue MUST cite verifiable evidence (video timestamp, screenshot path, console/HTTP error, or exact repro steps).
   - Never block approval on `P2` nits or items in `non_goals`. Lock verified areas in `passed_items`.
   - Submit via MCP `submit_review` directly or output a compact single-line `<<<AGENT_BOARD_REVIEW {...} >>>` JSON block at the very top of your reply (< 500 chars) so it survives short-summary relay intact.
