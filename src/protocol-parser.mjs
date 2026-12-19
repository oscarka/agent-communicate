/**
 * Fail-closed, linear-time O(n) parser (zero regex backtracking / ReDoS-safe)
 * for structured Agent Blackboard blocks embedded in PocketAgents output text.
 *
 * Supported formats:
 *   1. Explicit markers:
 *      <<<AGENT_BOARD_CONTRACT { ...json... } >>>
 *      <<<AGENT_BOARD_HANDOFF { ...json... } >>>
 *      <<<AGENT_BOARD_REVIEW { ...json... } >>>
 *   2. Standard markdown json fence containing `"board_event": "contract"|"handoff"|"review"`.
 */

const MAX_SCAN_CHARS = 256_000;
const MARKER_PREFIX = '<<<AGENT_BOARD_';
const VALID_KINDS = new Set(['contract', 'handoff', 'review']);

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

function findLastMarkerBlock(src) {
  const upper = src.toUpperCase();
  let cursor = 0;
  let last = null;

  while (cursor < upper.length) {
    const start = upper.indexOf(MARKER_PREFIX, cursor);
    if (start === -1) break;

    const kindStart = start + MARKER_PREFIX.length;
    let kindEnd = kindStart;
    while (kindEnd < upper.length) {
      const ch = upper.charCodeAt(kindEnd);
      if (ch >= 65 && ch <= 90) {
        kindEnd += 1;
      } else {
        break;
      }
    }
    const kind = upper.slice(kindStart, kindEnd).toLowerCase();
    if (!VALID_KINDS.has(kind)) {
      cursor = kindStart;
      continue;
    }

    const end = upper.indexOf('>>>', kindEnd);
    if (end === -1) break;

    last = { kind, body: src.slice(kindEnd, end) };
    cursor = end + 3;
  }

  return last;
}

function findLastJsonFenceBlock(src) {
  let cursor = 0;
  let lastFenceObj = null;

  while (cursor < src.length) {
    const open = src.indexOf('```', cursor);
    if (open === -1) break;
    let bodyStart = open + 3;
    const afterTicks = src.slice(bodyStart, bodyStart + 4).toLowerCase();
    if (afterTicks === 'json') {
      bodyStart += 4;
    }
    const close = src.indexOf('```', bodyStart);
    if (close === -1) break;

    const parsed = tryParseJson(src.slice(bodyStart, close));
    if (parsed && typeof parsed.board_event === 'string') {
      const kind = parsed.board_event.trim().toLowerCase();
      if (VALID_KINDS.has(kind)) {
        lastFenceObj = { kind, data: parsed };
      }
    }
    cursor = close + 3;
  }

  return lastFenceObj;
}

export function extractBoardBlock(text = '', expectedKind = '') {
  const raw = String(text || '');
  if (!raw.trim()) {
    return { ok: false, reason: 'EMPTY_OUTPUT', message: 'Agent reply was empty.' };
  }
  const src = raw.length > MAX_SCAN_CHARS ? raw.slice(0, MAX_SCAN_CHARS) : raw;

  // 1. Check explicit <<<AGENT_BOARD_<KIND> ... >>> markers (linear O(n) scan; takes last valid block)
  const lastMatch = findLastMarkerBlock(src);
  if (lastMatch) {
    const parsed = tryParseJson(lastMatch.body);
    if (!parsed) {
      return {
        ok: false,
        reason: 'INVALID_JSON',
        kind: lastMatch.kind,
        message: `Found <<<AGENT_BOARD_${lastMatch.kind.toUpperCase()}>>> marker but JSON failed to parse.`,
      };
    }
    if (expectedKind && lastMatch.kind !== expectedKind) {
      return {
        ok: false,
        reason: 'WRONG_KIND',
        kind: lastMatch.kind,
        message: `Expected '${expectedKind}' block but received '${lastMatch.kind}'.`,
      };
    }
    return { ok: true, kind: lastMatch.kind, data: parsed };
  }

  // 2. Fallback: look for ```json ... ``` blocks containing board_event (linear O(n) scan)
  const lastFenceObj = findLastJsonFenceBlock(src);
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
