/**
 * Fail-closed parser for structured Agent Blackboard blocks embedded in
 * PocketAgents `lastOutput` text.
 *
 * Supported formats:
 *   1. Explicit markers:
 *      <<<AGENT_BOARD_CONTRACT
 *      { ...json... }
 *      >>>
 *      <<<AGENT_BOARD_HANDOFF ... >>>
 *      <<<AGENT_BOARD_REVIEW ... >>>
 *   2. Standard markdown json fence containing `"board_event": "contract"|"handoff"|"review"`.
 */

function tryParseJson(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return null;
  try {
    const obj = JSON.parse(cleaned);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

export function extractBoardBlock(text = '', expectedKind = '') {
  const src = String(text || '');
  if (!src.trim()) {
    return { ok: false, reason: 'EMPTY_OUTPUT', message: 'Agent reply was empty.' };
  }

  // 1. Check explicit <<<AGENT_BOARD_<KIND> ... >>> markers (take the LAST match in case prompt echoed an example)
  const markerRe = /<<<AGENT_BOARD_(CONTRACT|HANDOFF|REVIEW)\s*([\s\S]*?)>>>/gi;
  let lastMatch = null;
  for (const m of src.matchAll(markerRe)) {
    lastMatch = m;
  }
  if (lastMatch) {
    const kind = lastMatch[1].toLowerCase();
    const parsed = tryParseJson(lastMatch[2]);
    if (!parsed) {
      return {
        ok: false,
        reason: 'INVALID_JSON',
        kind,
        message: `Found <<<AGENT_BOARD_${kind.toUpperCase()}>>> marker but JSON failed to parse.`,
      };
    }
    if (expectedKind && kind !== expectedKind) {
      return {
        ok: false,
        reason: 'WRONG_KIND',
        kind,
        message: `Expected '${expectedKind}' block but received '${kind}'.`,
      };
    }
    return { ok: true, kind, data: parsed };
  }

  // 2. Fallback: look for ```json ... ``` blocks containing board_event
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let lastFenceObj = null;
  for (const m of src.matchAll(fenceRe)) {
    const parsed = tryParseJson(m[1]);
    if (parsed && typeof parsed.board_event === 'string') {
      const kind = parsed.board_event.trim().toLowerCase();
      if (['contract', 'handoff', 'review'].includes(kind)) {
        lastFenceObj = { kind, data: parsed };
      }
    }
  }
  if (lastFenceObj) {
    if (expectedKind && lastFenceObj.kind !== expectedKind) {
      return {
        ok: false,
        reason: 'WRONG_KIND',
        kind: lastFenceObj.kind,
        message: `Expected '${expectedKind}' block but received '${lastFenceObj.kind}'.`,
      };
    }
    return { ok: true, kind: lastFenceObj.kind, data: lastFenceObj.data };
  }

  return {
    ok: false,
    reason: 'MISSING_BLOCK',
    message: `No <<<AGENT_BOARD_${(expectedKind || 'HANDOFF|REVIEW|CONTRACT').toUpperCase()} ... >>> JSON block found in agent output.`,
  };
}
