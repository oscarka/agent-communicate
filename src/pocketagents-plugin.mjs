#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual, createHash, createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  BlackboardStore,
  BoardGuardError,
  DEFAULT_DB_PATH,
  DEFAULT_MEDIA_DIR,
} from './store.mjs';
import { extractBoardBlock } from './protocol-parser.mjs';
import {
  buildScopingPrompt,
  buildBuilderPrompt,
  buildVerifierPrompt,
} from './dispatch-prompts.mjs';
import { renderDashboardHtml } from './dashboard-ui.mjs';

const PLUGIN_VERSION = '0.3.2';
const MAX_BODY_BYTES = 1_048_576; // 1 MB

function normalizeWorkspaceKey({ project = '', cwd = '' } = {}) {
  const cleanProject = String(project || '').trim();
  if (cleanProject) return cleanProject.toLowerCase();
  const cleanCwd = String(cwd || '').trim().replace(/[\\/]+$/, '');
  if (!cleanCwd) return 'default';
  return path.basename(cleanCwd).toLowerCase() || 'default';
}

function safeEqualToken(actual = '', expected = '') {
  if (!expected || !actual) return false;
  const a = Buffer.from(String(actual), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function resolveOrCreateAccessToken(explicitToken, dbPath) {
  const clean = String(explicitToken || '').trim();
  if (clean) return { token: clean, tokenFilePath: '' };
  if (!dbPath || dbPath === ':memory:') {
    return { token: randomBytes(24).toString('hex'), tokenFilePath: '' };
  }
  const dir = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFilePath = path.join(dir, 'plugin-access.token');
  try {
    if (fs.existsSync(tokenFilePath)) {
      const existing = fs.readFileSync(tokenFilePath, 'utf8').trim();
      if (existing.length >= 16) return { token: existing, tokenFilePath };
    }
  } catch {
    // regenerate below
  }
  const generated = randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFilePath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tokenFilePath, 0o600);
  } catch {
    // ignore
  }
  return { token: generated, tokenFilePath };
}

function parseHostnameFromHostHeader(hostHeader = '') {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 0 ? raw.slice(1, end) : '';
  }
  return raw.split(':')[0] || '';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function sessionMatchesBinding(binding, hostId = '', agentId = '') {
  if (!binding || !hostId || !agentId) return false;
  if (String(binding.host_id || '') !== String(hostId)) return false;
  const boundAgent = String(binding.agent_id || '');
  const actualAgent = String(agentId);
  return (
    boundAgent === actualAgent ||
    boundAgent.endsWith(`:${actualAgent}`) ||
    actualAgent.endsWith(`:${boundAgent}`)
  );
}

function extractBoardBlockFromBody(body, expectedKind) {
  const candidates = [];
  if (typeof body?.fullOutput === 'string' && body.fullOutput.trim()) {
    candidates.push(body.fullOutput);
  }
  if (typeof body?.lastOutput === 'string' && body.lastOutput.trim()) {
    candidates.push(body.lastOutput);
  }
  if (Array.isArray(body?.recentTurns)) {
    for (let i = body.recentTurns.length - 1; i >= 0; i -= 1) {
      const turn = body.recentTurns[i];
      if (turn && turn.role === 'assistant') {
        const txt = String(turn.text || turn.content || '').trim();
        if (txt) {
          candidates.push(txt);
          break;
        }
      }
    }
  }
  let firstFailure = null;
  for (const text of candidates) {
    const res = extractBoardBlock(text, expectedKind);
    if (res.ok) return res;
    if (!firstFailure) firstFailure = res;
  }
  return firstFailure || extractBoardBlock('', expectedKind);
}

function shortHash(text = '') {
  return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
}

function formatBindingsSummary(bindings = {}) {
  const lines = [];
  for (const role of ['pm', 'builder', 'verifier']) {
    const b = bindings[role];
    if (b) {
      lines.push(`- ${role.toUpperCase()}: ${b.host_name || b.host_id} / ${b.session_title || b.agent_id}`);
    } else {
      lines.push(`- ${role.toUpperCase()}: 未绑定`);
    }
  }
  return lines.join('\n');
}

function statusMeta(status) {
  const map = {
    SCOPING: { badge: '第0轮调研中', tone: 'info' },
    WAITING_SCOPE_CONFIRM: { badge: '待确认范围', tone: 'warning' },
    ACTIVE: { badge: '自动协作中', tone: 'info' },
    PAUSED_MAX_ROUNDS: { badge: '已达轮次上限', tone: 'warning' },
    ESCALATED_TO_HUMAN: { badge: '触发熔断·待拍板', tone: 'danger' },
    APPROVED: { badge: '验收通过', tone: 'success' },
    CLOSED: { badge: '已关闭', tone: 'neutral' },
  };
  return map[status] || { badge: status, tone: 'neutral' };
}

export function createPocketAgentsPluginServer({
  dbPath = DEFAULT_DB_PATH,
  mediaRoot = DEFAULT_MEDIA_DIR,
  hubUrl = process.env.POCKETAGENTS_HUB_URL || '',
  pluginId = process.env.POCKETAGENTS_PLUGIN_ID || 'agent-communicate',
  inboundToken = process.env.POCKETAGENTS_INBOUND_TOKEN || '',
  accessToken = process.env.PLUGIN_ACCESS_TOKEN || '',
  allowedHosts = [],
  maxRoundsDefault = Number.parseInt(process.env.DEFAULT_MAX_ROUNDS || '10', 10) || 10,
  fetchImpl = globalThis.fetch,
} = {}) {
  const store = new BlackboardStore(dbPath);
  const { token: resolvedAccessToken, tokenFilePath } = resolveOrCreateAccessToken(accessToken, dbPath);
  const resolvedMediaRoot = path.resolve(mediaRoot || DEFAULT_MEDIA_DIR);
  fs.mkdirSync(resolvedMediaRoot, { recursive: true, mode: 0o700 });
  const mediaSigningKey = createHmac('sha256', resolvedAccessToken).update(randomBytes(32)).digest();

  const envAllowedHosts = String(process.env.PLUGIN_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const allowedHostSet = new Set([
    '127.0.0.1',
    'localhost',
    '::1',
    ...envAllowedHosts,
    ...(allowedHosts || []).map((h) => String(h || '').trim().toLowerCase()).filter(Boolean),
  ]);

  const cleanHubUrl = String(hubUrl || '').trim().replace(/\/+$/, '');
  const activePluginId = String(pluginId || 'agent-communicate').trim() || 'agent-communicate';
  const processedEvents = new Map();
  const dispatchedTurns = new Set();
  const formatRetries = new Map();

  function rememberProcessed(key) {
    const now = Date.now();
    for (const [k, ts] of processedEvents.entries()) {
      if (now - ts > 10 * 60 * 1000) processedEvents.delete(k);
    }
    if (processedEvents.has(key)) return false;
    processedEvents.set(key, now);
    return true;
  }

  function signMediaUrl(topicId, rawFile, ttlMs = 10 * 60 * 1000) {
    const resolved = path.resolve(rawFile);
    const exp = String(Date.now() + ttlMs);
    const sig = createHmac('sha256', mediaSigningKey)
      .update(`${topicId}\n${resolved}\n${exp}`)
      .digest('hex');
    const q = new URLSearchParams({ topicId, file: rawFile, exp, sig });
    return `/api/media?${q.toString()}`;
  }

  function verifyMediaTicket(urlObj) {
    const topicId = String(urlObj.searchParams.get('topicId') || '').trim();
    const rawFile = String(urlObj.searchParams.get('file') || '').trim();
    const expStr = String(urlObj.searchParams.get('exp') || '').trim();
    const sig = String(urlObj.searchParams.get('sig') || '').trim();
    if (!topicId || !rawFile || !expStr || !sig) return false;
    const exp = Number.parseInt(expStr, 10);
    if (!Number.isFinite(exp) || exp < Date.now()) return false;
    const resolved = path.resolve(rawFile);
    const expected = createHmac('sha256', mediaSigningKey)
      .update(`${topicId}\n${resolved}\n${expStr}`)
      .digest('hex');
    return safeEqualToken(sig, expected);
  }

  function checkHostAndOrigin(req, pathname = '') {
    const hostHeader = String(req.headers.host || '').trim();
    if (!hostHeader) {
      return { ok: false, error: 'Forbidden: missing Host header' };
    }
    const hostname = parseHostnameFromHostHeader(hostHeader);
    if (!hostname || !allowedHostSet.has(hostname)) {
      return { ok: false, error: 'Forbidden: invalid Host header' };
    }
    const isTopLevelUiNav = req.method === 'GET' && (pathname === '/' || pathname === '/ui');
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    const originHeader = String(req.headers.origin || '').trim();
    if (!isTopLevelUiNav && (fetchSite === 'cross-site' || (fetchSite === 'same-site' && !originHeader))) {
      return { ok: false, error: 'Forbidden: cross-site request blocked' };
    }
    if (originHeader && !isTopLevelUiNav) {
      let originUrl;
      try {
        originUrl = new URL(originHeader);
      } catch {
        return { ok: false, error: 'Forbidden: invalid Origin header' };
      }
      const originHost = originUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!allowedHostSet.has(originHost)) {
        return { ok: false, error: 'Forbidden: cross-origin request blocked' };
      }
      if (originUrl.host.toLowerCase() !== hostHeader.toLowerCase()) {
        return { ok: false, error: 'Forbidden: origin port/host mismatch' };
      }
    }
    if (req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      const contentLen = String(req.headers['content-length'] || '').trim();
      if (contentLen !== '0' && !ct.startsWith('application/json')) {
        return { ok: false, error: 'Forbidden: JSON Content-Type required for POST requests' };
      }
    }
    return { ok: true };
  }

  function checkAuth(req, urlObj = null) {
    const header = String(req.headers.authorization || '').trim();
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (bearer && safeEqualToken(bearer, resolvedAccessToken)) return true;
    // Allow short-lived, single-file HMAC tickets ONLY on GET /api/media (never master token in URL)
    if (req.method === 'GET' && urlObj && urlObj.pathname === '/api/media') {
      if (verifyMediaTicket(urlObj)) return true;
    }
    return false;
  }

  function normalizeTargetList(hubResp, workspaceKey = '') {
    const raw = hubResp?.ok
      ? Array.isArray(hubResp.data?.targets)
        ? hubResp.data.targets
        : Array.isArray(hubResp.data)
          ? hubResp.data
          : []
      : [];
    const ws = String(workspaceKey || '').trim().toLowerCase();
    return [...raw]
      .filter((t) => t && t.hostId && t.agentId)
      .sort((a, b) => {
        const aOn = a.online === false ? 1 : 0;
        const bOn = b.online === false ? 1 : 0;
        if (aOn !== bOn) return aOn - bOn;
        if (ws) {
          const aWs = normalizeWorkspaceKey(a) === ws ? 0 : 1;
          const bWs = normalizeWorkspaceKey(b) === ws ? 0 : 1;
          if (aWs !== bWs) return aWs - bWs;
        }
        return String(a.hostName || a.hostId).localeCompare(String(b.hostName || b.hostId));
      });
  }

  function shortTargetBtnLabel(t, prefix = '💻') {
    const host = String(t.hostName || t.hostId || '').slice(0, 16);
    const title = String(t.title || t.sessionTitle || t.project || t.agentId || '').slice(0, 18);
    return `${prefix} ${host} · ${title}`;
  }

  function serializeTarget(t) {
    return {
      hostId: String(t.hostId || ''),
      hostName: String(t.hostName || t.hostId || ''),
      agentId: String(t.agentId || ''),
      sessionTitle: String(t.title || t.sessionTitle || t.agentId || ''),
      project: String(t.project || ''),
      harness: String(t.harness || ''),
      cwd: String(t.cwd || ''),
    };
  }

  async function hubFetchTargets() {
    if (!cleanHubUrl || !inboundToken) {
      return {
        ok: false,
        code: 'HUB_NOT_CONFIGURED',
        error: '未配置 POCKETAGENTS_HUB_URL 或 POCKETAGENTS_INBOUND_TOKEN，无法查询在线主机。',
      };
    }
    const url = `${cleanHubUrl}/api/copilot/plugins/${encodeURIComponent(activePluginId)}/targets`;
    try {
      const resp = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${inboundToken}` },
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          code: data.code || `HTTP_${resp.status}`,
          error: data.error || `Hub targets failed (${resp.status})`,
        };
      }
      return { ok: true, data };
    } catch (err) {
      return { ok: false, code: 'HUB_UNREACHABLE', error: err?.message || String(err) };
    }
  }

  async function hubDispatch({ target, text, type = 'prompt', idempotencyKey, meta = {} }) {
    if (!cleanHubUrl || !inboundToken) {
      return {
        ok: false,
        code: 'HUB_NOT_CONFIGURED',
        error: '未配置 POCKETAGENTS_HUB_URL 或 POCKETAGENTS_INBOUND_TOKEN，无法跨机自动唤醒。',
      };
    }
    const url = `${cleanHubUrl}/api/copilot/plugins/${encodeURIComponent(activePluginId)}/dispatch`;
    try {
      const resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${inboundToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          type,
          text,
          idempotencyKey,
          target: {
            hostId: target.host_id,
            agentId: target.agent_id,
            fallbackToActiveInWorkspace: false,
          },
          meta,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          code: data.code || `HTTP_${resp.status}`,
          error: data.error || `Dispatch failed (${resp.status})`,
        };
      }
      return { ok: true, data };
    } catch (err) {
      return { ok: false, code: 'HUB_UNREACHABLE', error: err?.message || String(err) };
    }
  }

  function resolveBindingForRole(workspaceKey, role) {
    const bindings = store.getRoleBindings(workspaceKey);
    if (bindings[role]) return bindings[role];
    // Phase-0 PM gracefully falls back to builder if no dedicated 3rd machine is bound
    if (role === 'pm' && bindings.builder) return bindings.builder;
    return null;
  }

  async function dispatchNextTurn(topic, { humanNote = '', attempt = 1 } = {}) {
    const role = topic.next_turn_role;
    if (!['pm', 'builder', 'verifier'].includes(role)) {
      return { ok: false, code: 'NO_AGENT_TURN', error: `Next turn is '${role}', not an agent.` };
    }
    const binding = resolveBindingForRole(topic.workspace_key, role);
    if (!binding) {
      return {
        ok: false,
        code: 'ROLE_UNBOUND',
        error: `角色 '${role}' 尚未绑定任何在线电脑会话，请先在对应会话点「绑定为 ${role}」。`,
      };
    }

    const board = store.readBoard({ topic_id: topic.id, limit: 60 });
    let text = '';
    if (role === 'pm') {
      text = buildScopingPrompt({ topic: board.topic, revisionNote: humanNote });
    } else if (role === 'builder') {
      text = buildBuilderPrompt({
        topic: board.topic,
        decisions: board.decisions,
        messages: board.messages,
        humanNote,
      });
    } else if (role === 'verifier') {
      text = buildVerifierPrompt({
        topic: board.topic,
        decisions: board.decisions,
        messages: board.messages,
        humanNote,
      });
    }

    const expectedRound = role === 'pm' ? 0 : topic.current_round + 1;
    const idempotencyKey = `ac:${topic.id}:r${expectedRound}:${role}:a${attempt}`;
    const res = await hubDispatch({
      target: binding,
      text,
      type: 'prompt',
      idempotencyKey,
      meta: {
        topicId: topic.id,
        expectedRound,
        role,
        workspaceKey: topic.workspace_key,
      },
    });
    return { ...res, binding, role, expectedRound };
  }

  function buildTopicPanel({
    topic,
    bindings = {},
    decisions = [],
    headline = '',
    extraBody = '',
    notify = null,
    currentCtx = {},
    overrideTone = '',
    overrideBadge = '',
  }) {
    const meta = statusMeta(topic.status);
    const lockedCount = decisions.filter((d) => d.kind === 'locked_pass').length;
    const tags = [
      `轮次 ${topic.current_round}/${topic.max_rounds}`,
      `下一步: ${topic.next_turn_role}`,
    ];
    if (topic.git_branch) tags.push(topic.git_branch);
    if (lockedCount > 0) tags.push(`锁定通过 ${lockedCount} 项`);
    if (topic.consecutive_rejects > 0) {
      tags.push(`连打回 ${topic.consecutive_rejects}/${topic.max_stalled_rounds}`);
    }
    if (!topic.auto_relay && topic.status === 'ACTIVE') tags.push('自动接力已暂停');

    const bodyParts = [];
    if (headline) bodyParts.push(headline);
    if (extraBody) bodyParts.push(extraBody);
    if (topic.human_paused_reason) {
      bodyParts.push(`原因：${topic.human_paused_reason}`);
    }
    if (topic.status === 'WAITING_SCOPE_CONFIRM') {
      const ac = (topic.contract?.acceptance_criteria || [])
        .map((c, i) => `  ${i + 1}. ${c}`)
        .join('\n');
      const ng = (topic.contract?.non_goals || []).map((n) => `  - ${n}`).join('\n');
      bodyParts.push(`验收标准：\n${ac}\n明确不做（防越界）：\n${ng}`);
    }

    const options = [];
    if (topic.status === 'WAITING_SCOPE_CONFIRM') {
      options.push(
        {
          id: 'confirm_scope',
          label: `✅ 确认范围，开跑 ${topic.max_rounds} 轮`,
          style: 'primary',
          kind: 'callback',
          actionId: 'confirm_scope_and_start',
          payload: { topicId: topic.id },
        },
        {
          id: 'revise_scope',
          label: '✏️ 调整范围 / 加不做项',
          style: 'default',
          kind: 'callback',
          actionId: 'revise_scope',
          payload: { topicId: topic.id },
          inputPlaceholder: '输入你想改的方向或明确不做的事',
        },
        {
          id: 'close_scope',
          label: '取消任务',
          style: 'danger',
          kind: 'callback',
          actionId: 'close_topic',
          payload: { topicId: topic.id },
        }
      );
    } else if (topic.status === 'PAUSED_MAX_ROUNDS' || topic.status === 'ESCALATED_TO_HUMAN') {
      options.push(
        {
          id: 'approve_now',
          label: '✅ 按现版批准收工',
          style: 'primary',
          kind: 'callback',
          actionId: 'approve_topic',
          payload: { topicId: topic.id },
        },
        {
          id: 'extend_4',
          label: '➕ 再加 4 轮继续',
          style: 'default',
          kind: 'callback',
          actionId: 'extend_rounds',
          payload: { topicId: topic.id, extraRounds: 4 },
        },
        {
          id: 'redirect',
          label: '💬 插话纠偏并继续',
          style: 'default',
          kind: 'callback',
          actionId: 'redirect_topic',
          payload: { topicId: topic.id },
          inputPlaceholder: '输入你的纠偏指示（如：别动配色，只修按钮）',
        },
        {
          id: 'close_now',
          label: '终止关闭',
          style: 'danger',
          kind: 'callback',
          actionId: 'close_topic',
          payload: { topicId: topic.id },
        }
      );
    } else if (topic.status === 'ACTIVE' || topic.status === 'SCOPING') {
      if (topic.auto_relay) {
        options.push({
          id: 'pause_auto',
          label: '⏸ 暂停自动接力',
          style: 'default',
          kind: 'callback',
          actionId: 'pause_auto',
          payload: { topicId: topic.id },
        });
      } else {
        options.push({
          id: 'resume_auto',
          label: '▶ 恢复并派发下一轮',
          style: 'primary',
          kind: 'callback',
          actionId: 'resume_auto',
          payload: { topicId: topic.id },
        });
      }
      options.push(
        {
          id: 'redirect_live',
          label: '💬 插话纠偏',
          style: 'default',
          kind: 'callback',
          actionId: 'redirect_topic',
          payload: { topicId: topic.id },
          inputPlaceholder: '输入新指令或新增不做项',
        },
        {
          id: 'approve_early',
          label: '✅ 提前批准收工',
          style: 'ghost',
          kind: 'callback',
          actionId: 'approve_topic',
          payload: { topicId: topic.id },
        }
      );
    } else if (topic.status === 'APPROVED') {
      options.push(
        {
          id: 'new_topic_wizard_done',
          label: '🚀 新建协作任务（选机+选轮数）',
          style: 'primary',
          kind: 'callback',
          actionId: 'wizard_open',
          payload: { workspaceKey: topic.workspace_key },
        },
        {
          id: 'new_topic_after_done',
          label: '⚡ 用上次配置直接开跑',
          style: 'default',
          kind: 'callback',
          actionId: 'start_scoping',
          payload: { workspaceKey: topic.workspace_key },
          inputPlaceholder: '输入你的大目标（如：优化移动端结果卡片可读性与导出体验）',
        }
      );
    }

    // Always allow quick role binding of the current chat if either Builder or Verifier is missing
    if (currentCtx.hostId && currentCtx.agentId && (!bindings.builder || !bindings.verifier)) {
      if (!bindings.builder) {
        options.push({
          id: 'bind_builder_quick',
          label: '绑定本会话为 Builder',
          style: 'ghost',
          kind: 'callback',
          actionId: 'bind_role',
          payload: { role: 'builder', workspaceKey: topic.workspace_key },
        });
      }
      if (!bindings.verifier) {
        options.push({
          id: 'bind_verifier_quick',
          label: '绑定本会话为 Verifier',
          style: 'ghost',
          kind: 'callback',
          actionId: 'bind_role',
          payload: { role: 'verifier', workspaceKey: topic.workspace_key },
        });
      }
    }

    const panel = {
      id: `ac_${topic.id}_r${topic.current_round}_${Date.now()}`,
      title: `📋 协作黑板 · ${topic.title}`,
      badge: overrideBadge || meta.badge,
      tone: overrideTone || meta.tone,
      subtitle: `${topic.current_round}/${topic.max_rounds} 轮`,
      thinking: `当前角色绑定：\n${formatBindingsSummary(bindings)}`,
      thinkingCollapsed: true,
      body: bodyParts.filter(Boolean).join('\n\n'),
      tags: tags.slice(0, 8),
      options: options.slice(0, 8),
    };

    return notify ? { ok: true, panel, notify } : { ok: true, panel };
  }

  function buildControlCenterPanel(ctx = {}) {
    const workspaceKey = normalizeWorkspaceKey(ctx);
    const bindings = store.getRoleBindings(workspaceKey);
    const latest = store.getLatestActiveTopic(workspaceKey);

    if (latest) {
      const board = store.readBoard({ topic_id: latest.id, limit: 10 });
      const lastMsg = board.messages[board.messages.length - 1];
      return buildTopicPanel({
        topic: board.topic,
        bindings,
        decisions: board.decisions,
        headline: lastMsg ? `最新动态：[R${lastMsg.round} ${lastMsg.sender_role}] ${lastMsg.summary}` : '',
        currentCtx: ctx,
      });
    }

    const ready = Boolean(bindings.builder && bindings.verifier);
    const options = [
      {
        id: 'wizard_open_main',
        label: '🚀 新建协作任务（选机+选轮数）',
        style: 'primary',
        kind: 'callback',
        actionId: 'wizard_open',
        payload: { workspaceKey, repo: ctx.project || '' },
      },
    ];

    if (ready) {
      options.push({
        id: 'start_scoping',
        label: `⚡ 用当前配置直接发起（${maxRoundsDefault} 轮）`,
        style: 'default',
        kind: 'callback',
        actionId: 'start_scoping',
        payload: { workspaceKey, repo: ctx.project || '' },
        inputPlaceholder: '输入大白话目标（如：优化移动端结果卡片排版与导出清晰度）',
      });
    }

    options.push(
      {
        id: 'bind_builder',
        label: bindings.builder ? '重绑本会话为 Builder' : '① 绑定本会话为 Builder',
        style: 'ghost',
        kind: 'callback',
        actionId: 'bind_role',
        payload: { role: 'builder', workspaceKey },
      },
      {
        id: 'bind_verifier',
        label: bindings.verifier ? '重绑本会话为 Verifier' : '② 绑定本会话为 Verifier',
        style: 'ghost',
        kind: 'callback',
        actionId: 'bind_role',
        payload: { role: 'verifier', workspaceKey },
      }
    );

    return {
      ok: true,
      panel: {
        id: `ac_setup_${workspaceKey}_${Date.now()}`,
        title: `📋 多机协作黑板 · ${workspaceKey}`,
        badge: ready ? '双机已就绪' : '一步启动向导',
        tone: ready ? 'success' : 'info',
        subtitle: `默认上限 ${maxRoundsDefault} 轮`,
        body: ready
          ? `点「新建协作任务」可在当前窗口一次选好开发机、验收机、轮数和目标；也可以直接复用下方已绑定配置：\n\n${formatBindingsSummary(bindings)}`
          : `无需切换两台电脑！直接点「新建协作任务」，在当前窗口里一步步选好 Builder、Verifier、轮数并输入目标即可开跑。\n\n${formatBindingsSummary(bindings)}`,
        tags: [
          `Builder: ${bindings.builder ? '已绑' : '未绑'}`,
          `Verifier: ${bindings.verifier ? '已绑' : '未绑'}`,
          `硬上限 ${maxRoundsDefault} 轮`,
        ],
        options: options.slice(0, 8),
      },
    };
  }

  async function handleTaskCompleted(body) {
    const workspaceKey = normalizeWorkspaceKey(body);
    const triggerMeta = body.triggerMeta && typeof body.triggerMeta === 'object' ? body.triggerMeta : {};
    const hostId = String(body.hostId || '');
    const agentId = String(body.agentId || '');
    const lastOutput = String(body.lastOutput || '');

    // 1. Identify matching topic and role
    let topic = null;
    let role = '';
    if (triggerMeta.topicId) {
      try {
        topic = store.readBoard({ topic_id: triggerMeta.topicId, limit: 5 }).topic;
        role = String(triggerMeta.role || '').toLowerCase();
      } catch {
        topic = null;
      }
    }
    if (!topic) {
      const bound = store.findRoleBySession(hostId, agentId, workspaceKey);
      if (!bound) return { ok: true, panel: null };
      const candidate = store.getLatestActiveTopic(bound.workspace_key);
      if (!candidate) return { ok: true, panel: null };
      if (!['SCOPING', 'ACTIVE'].includes(candidate.status)) return { ok: true, panel: null };
      if (candidate.next_turn_role !== bound.role && !(candidate.status === 'SCOPING' && bound.role === 'builder' && !store.getRoleBindings(bound.workspace_key).pm)) {
        return { ok: true, panel: null };
      }
      topic = candidate;
      role = candidate.status === 'SCOPING' ? 'pm' : bound.role;
    }

    // Strict caller identity verification (fail-closed): NEVER trust unbound/unverified callbacks!
    const expectedRoundNum = Number.parseInt(triggerMeta.expectedRound, 10);
    const validClaimedRole = ['pm', 'builder', 'verifier'].includes(role);
    const claimedBinding = validClaimedRole ? resolveBindingForRole(topic.workspace_key, role) : null;

    // MCP-first completion / breaker notification: if the bound agent already moved the topic to
    // APPROVED / PAUSED_MAX_ROUNDS / ESCALATED_TO_HUMAN via MCP directly, still emit phone push notify once.
    if (
      Number.isFinite(expectedRoundNum) &&
      topic.current_round >= expectedRoundNum &&
      ['APPROVED', 'PAUSED_MAX_ROUNDS', 'ESCALATED_TO_HUMAN'].includes(topic.status)
    ) {
      if (!validClaimedRole || !claimedBinding || !sessionMatchesBinding(claimedBinding, hostId, agentId)) {
        return { ok: true, panel: null, ignored: 'CALLER_ROLE_MISMATCH' };
      }
      const notifyKey = `notify:${topic.id}:r${topic.current_round}:${topic.status}`;
      if (dispatchedTurns.has(notifyKey)) {
        return { ok: true, panel: null };
      }
      dispatchedTurns.add(notifyKey);
      const boardDone = store.readBoard({ topic_id: topic.id, limit: 15 });
      const bindingsDone = store.getRoleBindings(topic.workspace_key);
      const notifyTitle =
        topic.status === 'APPROVED'
          ? `✅ 验收通过 (${topic.current_round}/${topic.max_rounds}轮) · ${topic.title}`
          : topic.status === 'PAUSED_MAX_ROUNDS'
            ? `⏹ 已满 ${topic.max_rounds} 轮 · ${topic.title}`
            : `🛑 触发熔断待拍板 · ${topic.title}`;
      return buildTopicPanel({
        topic: boardDone.topic,
        bindings: bindingsDone,
        decisions: boardDone.decisions,
        headline:
          topic.status === 'APPROVED'
            ? `🎉 已通过黑板 MCP 完成第 ${topic.current_round}/${topic.max_rounds} 轮并验收通过！`
            : topic.human_paused_reason || `任务进入 ${topic.status}，请查看黑板拍板。`,
        notify: {
          title: notifyTitle,
          body: topic.human_paused_reason || `当前进度 ${topic.current_round}/${topic.max_rounds} 轮，点开查看详情。`,
        },
        currentCtx: body,
      });
    }

    if (!['SCOPING', 'ACTIVE'].includes(topic.status)) {
      return { ok: true, panel: null };
    }

    const expectedRole = topic.status === 'SCOPING' ? 'pm' : topic.next_turn_role;
    const expectedBinding = resolveBindingForRole(topic.workspace_key, expectedRole);

    // MCP-first active auto-relay: if the bound agent already committed this round via MCP directly into SQLite,
    // advance auto-relay once without requiring the full text block to survive truncation.
    if (
      Number.isFinite(expectedRoundNum) &&
      topic.status === 'ACTIVE' &&
      topic.current_round >= expectedRoundNum &&
      topic.next_turn_role !== role &&
      ['builder', 'verifier'].includes(topic.next_turn_role)
    ) {
      if (!validClaimedRole || !claimedBinding || !sessionMatchesBinding(claimedBinding, hostId, agentId)) {
        return { ok: true, panel: null, ignored: 'CALLER_ROLE_MISMATCH' };
      }
      const turnDispatchKey = `${topic.id}:r${topic.current_round}:${topic.next_turn_role}`;
      if (!dispatchedTurns.has(turnDispatchKey) && topic.auto_relay) {
        dispatchedTurns.add(turnDispatchKey);
        const bindingsNow = store.getRoleBindings(topic.workspace_key);
        const dispatchRes = await dispatchNextTurn(topic);
        const boardNow = store.readBoard({ topic_id: topic.id, limit: 15 });
        return buildTopicPanel({
          topic: boardNow.topic,
          bindings: bindingsNow,
          decisions: boardNow.decisions,
          headline: dispatchRes.ok
            ? `已通过黑板 MCP 记录第 ${topic.current_round}/${topic.max_rounds} 轮，并自动唤醒下一角色（${topic.next_turn_role}）。`
            : `第 ${topic.current_round}/${topic.max_rounds} 轮已记录，但未能自动唤醒 ${topic.next_turn_role}。`,
          overrideTone: dispatchRes.ok ? '' : 'warning',
          currentCtx: body,
        });
      }
      return { ok: true, panel: null };
    }

    // Enforce strict turn ownership AND bound session identity (fail-closed when unbound!)
    if (!validClaimedRole || role !== expectedRole) {
      return { ok: true, panel: null };
    }
    if (!expectedBinding || !sessionMatchesBinding(expectedBinding, hostId, agentId)) {
      return { ok: true, panel: null, ignored: 'CALLER_ROLE_MISMATCH' };
    }

    const dedupeKey = `${topic.id}:${topic.status}:${role}:${triggerMeta.expectedRound ?? 'na'}:${shortHash(lastOutput)}`;
    if (!rememberProcessed(dedupeKey)) {
      return { ok: true, panel: null };
    }

    const bindings = store.getRoleBindings(topic.workspace_key);

    // Respect human pause / user-spoke
    if (!topic.auto_relay) {
      const board = store.readBoard({ topic_id: topic.id, limit: 10 });
      return buildTopicPanel({
        topic: board.topic,
        bindings,
        decisions: board.decisions,
        headline: '自动接力当前处于暂停状态，未自动派发给下一台电脑。',
        currentCtx: body,
      });
    }

    // ---------- Phase 0: PM Scoping ----------
    if (topic.status === 'SCOPING') {
      const parsed = extractBoardBlockFromBody(body, 'contract');
      if (!parsed.ok) {
        store.setAutoRelay({
          topic_id: topic.id,
          enabled: false,
          reason: `第 0 轮调研输出缺少标准契约区块（${parsed.reason}），已暂停防空转。`,
        });
        const board = store.readBoard({ topic_id: topic.id, limit: 10 });
        return buildTopicPanel({
          topic: board.topic,
          bindings,
          decisions: board.decisions,
          headline: '调研回复未按格式输出 <<<AGENT_BOARD_CONTRACT>>> 区块，已安全暂停。',
          overrideTone: 'warning',
          overrideBadge: '格式待补发',
          notify: {
            title: `⚠️ 范围冻结需确认 · ${topic.title}`,
            body: 'PM 输出缺少结构化契约区块，点开恢复或手动微调。',
          },
          currentCtx: body,
        });
      }

      try {
        const criteria =
          parsed.data.acceptance_criteria || parsed.data.criteria || parsed.data.requirements || [];
        const nonGoals =
          parsed.data.non_goals || parsed.data.out_of_scope || parsed.data.exclusions || [];
        const res = store.submitScopeProposal({
          topic_id: topic.id,
          sender_id: `${body.hostName || hostId}/${role}`,
          title: parsed.data.title,
          summary: parsed.data.summary,
          acceptance_criteria: Array.isArray(criteria) ? criteria : [],
          non_goals: Array.isArray(nonGoals) ? nonGoals : [],
          aesthetic_anchor: parsed.data.aesthetic_anchor || parsed.data.style_anchor || '',
          git_branch: parsed.data.git_branch || parsed.data.branch || '',
          body: parsed.data.summary || parsed.data.body || '',
          auto_confirm: false,
        });
        const board = store.readBoard({ topic_id: topic.id, limit: 10 });
        return buildTopicPanel({
          topic: res.topic,
          bindings,
          decisions: board.decisions,
          headline: `调研已完成：${parsed.data.summary || '已生成改造契约'}。请花 10 秒确认范围后再开跑，防后续跑偏。`,
          notify: {
            title: `📋 请确认改造范围 · ${res.topic.title}`,
            body: `${parsed.data.summary || '已生成验收标准与不做清单'} — 点开 1 键开跑 ${res.topic.max_rounds} 轮`,
          },
          currentCtx: body,
        });
      } catch (err) {
        store.setAutoRelay({
          topic_id: topic.id,
          enabled: false,
          reason: err.message,
        });
        const board = store.readBoard({ topic_id: topic.id, limit: 10 });
        return buildTopicPanel({
          topic: board.topic,
          bindings,
          decisions: board.decisions,
          headline: `契约校验未通过：${err.message}`,
          overrideTone: 'warning',
          currentCtx: body,
        });
      }
    }

    // ---------- Phase 1+: Builder Turn ----------
    if (role === 'builder') {
      const parsed = extractBoardBlockFromBody(body, 'handoff');
      if (!parsed.ok) {
        store.setAutoRelay({
          topic_id: topic.id,
          enabled: false,
          reason: `Builder 回复缺少 <<<AGENT_BOARD_HANDOFF>>> 区块（${parsed.reason}），已安全暂停，未盲目唤醒验收机。`,
        });
        const board = store.readBoard({ topic_id: topic.id, limit: 10 });
        return buildTopicPanel({
          topic: board.topic,
          bindings,
          decisions: board.decisions,
          headline: 'Builder 未输出标准交接区块，已安全暂停防止空转。',
          overrideTone: 'warning',
          overrideBadge: '待补交接单',
          notify: {
            title: `⚠️ Builder 未交接 · ${topic.title}`,
            body: '缺少结构化交接区块，点开检查或恢复自动接力。',
          },
          currentCtx: body,
        });
      }

      const changedFiles = Array.isArray(
        parsed.data.changed_files || parsed.data.files_changed || parsed.data.files
      )
        ? parsed.data.changed_files || parsed.data.files_changed || parsed.data.files
        : [];
      const commitSha = parsed.data.commit_sha || parsed.data.commit || parsed.data.sha || '';
      const buildStatus =
        parsed.data.build_status ||
        (parsed.data.verification
          ? JSON.stringify(parsed.data.verification).slice(0, 200)
          : 'unknown');

      let handoffRes;
      try {
        handoffRes = store.submitHandoff({
          topic_id: topic.id,
          sender_id: `${body.hostName || hostId}/builder`,
          summary: parsed.data.summary || 'Builder submitted update',
          body: parsed.data.notes || parsed.data.body || '',
          changed_files: changedFiles,
          commit_sha: commitSha,
          git_branch: parsed.data.git_branch || parsed.data.branch || '',
          verification_hint: parsed.data.verification_hint || '',
          build_status: buildStatus,
          artifacts: parsed.data.artifacts || [],
          enforce_code_delta: true,
        });
      } catch (err) {
        const board = store.readBoard({ topic_id: topic.id, limit: 10 });
        return buildTopicPanel({
          topic: board.topic,
          bindings,
          decisions: board.decisions,
          headline: `交接被黑板拦截：${err.message}`,
          overrideTone: 'danger',
          notify: {
            title: `🛑 黑板拦截 · ${topic.title}`,
            body: err.message,
          },
          currentCtx: body,
        });
      }

      const updated = handoffRes.topic;
      const board = store.readBoard({ topic_id: topic.id, limit: 15 });

      if (updated.status === 'PAUSED_MAX_ROUNDS' || updated.status === 'ESCALATED_TO_HUMAN') {
        return buildTopicPanel({
          topic: updated,
          bindings,
          decisions: board.decisions,
          headline: handoffRes.notice,
          notify: {
            title:
              updated.status === 'PAUSED_MAX_ROUNDS'
                ? `⏹ 已满 ${updated.max_rounds} 轮 · ${updated.title}`
                : `🛑 触发防空转熔断 · ${updated.title}`,
            body: updated.human_paused_reason || handoffRes.notice,
          },
          currentCtx: body,
        });
      }

      // Auto-dispatch to Verifier machine!
      const dispatchRes = await dispatchNextTurn(updated);
      if (dispatchRes.ok) {
        dispatchedTurns.add(`${updated.id}:r${updated.current_round}:${updated.next_turn_role}`);
      }
      if (!dispatchRes.ok) {
        store.setAutoRelay({
          topic_id: topic.id,
          enabled: false,
          reason: `自动唤醒 Verifier 失败（${dispatchRes.code}）：${dispatchRes.error}`,
        });
        const pausedBoard = store.readBoard({ topic_id: topic.id, limit: 15 });
        return buildTopicPanel({
          topic: pausedBoard.topic,
          bindings,
          decisions: pausedBoard.decisions,
          headline: `第 ${updated.current_round}/${updated.max_rounds} 轮交接已记录，但未能自动唤醒 Verifier。`,
          overrideTone: 'warning',
          overrideBadge: '验收机离线',
          notify: {
            title: `⚠️ 验收机未唤醒 · ${updated.title}`,
            body: dispatchRes.error,
          },
          currentCtx: body,
        });
      }

      return buildTopicPanel({
        topic: updated,
        bindings,
        decisions: board.decisions,
        headline: `第 ${updated.current_round}/${updated.max_rounds} 轮交接成功，已自动唤醒 Verifier（${dispatchRes.binding.host_name || dispatchRes.binding.host_id}）独立验收。`,
        extraBody: handoffRes.no_progress_detected
          ? '⚠️ 注意：本轮未检测到新 commit 或改动文件，若连续两轮无代码变更将自动熔断。'
          : `改动：${(changedFiles || []).slice(0, 5).join(', ') || '已提交'}${commitSha ? ` (${commitSha})` : ''}`,
        currentCtx: body,
      });
    }

    // ---------- Phase 1+: Verifier Turn ----------
    if (role === 'verifier') {
      const parsed = extractBoardBlockFromBody(body, 'review');
      if (!parsed.ok) {
        store.setAutoRelay({
          topic_id: topic.id,
          enabled: false,
          reason: `Verifier 回复缺少 <<<AGENT_BOARD_REVIEW>>> 区块（${parsed.reason}），已安全暂停。`,
        });
        const board = store.readBoard({ topic_id: topic.id, limit: 10 });
        return buildTopicPanel({
          topic: board.topic,
          bindings,
          decisions: board.decisions,
          headline: 'Verifier 未输出标准验收区块，已安全暂停防止瞎循环。',
          overrideTone: 'warning',
          overrideBadge: '待补验收单',
          notify: {
            title: `⚠️ Verifier 格式异常 · ${topic.title}`,
            body: '缺少结构化验收区块，点开处理。',
          },
          currentCtx: body,
        });
      }

      let reviewRes;
      let autoCorrectedFromP2 = false;
      const rawVerdict = String(parsed.data.verdict || parsed.data.decision || '').trim().toLowerCase();
      const normVerdict =
        rawVerdict === 'approved' || rawVerdict === 'pass'
          ? 'approve'
          : rawVerdict === 'reject' || rawVerdict === 'changes_requested' || rawVerdict === 'fail'
            ? 'request_changes'
            : rawVerdict;

      function normalizeIssueList(data) {
        const direct = data.issues || data.findings;
        if (Array.isArray(direct)) return direct;
        const out = [];
        for (const sev of ['p0', 'p1', 'p2']) {
          const bucket = data[sev] || data[sev.toUpperCase()];
          if (!Array.isArray(bucket)) continue;
          for (const item of bucket) {
            if (typeof item === 'string') {
              out.push({ severity: sev.toUpperCase(), title: item, evidence: '' });
            } else if (item && typeof item === 'object') {
              out.push({
                severity: sev.toUpperCase(),
                title: item.title || item.note || item.message || item.summary || 'Issue',
                evidence: item.evidence || item.detail || item.note || '',
                contract_ref: item.contract_ref || '',
                location: item.location || item.file || '',
              });
            }
          }
        }
        return out;
      }

      const normIssues = normalizeIssueList(parsed.data);
      const normScreenshots = Array.isArray(parsed.data.screenshots || parsed.data.artifacts)
        ? parsed.data.screenshots || parsed.data.artifacts
        : [];
      const normPassed = Array.isArray(
        parsed.data.passed_items ||
          parsed.data.locked_items ||
          parsed.data.locked_pass ||
          parsed.data.verified_checks
      )
        ? parsed.data.passed_items ||
          parsed.data.locked_items ||
          parsed.data.locked_pass ||
          parsed.data.verified_checks
        : [];
      try {
        reviewRes = store.submitReview({
          topic_id: topic.id,
          sender_id: `${body.hostName || hostId}/verifier`,
          verdict: normVerdict,
          summary: parsed.data.summary || 'Verifier completed review',
          body: parsed.data.notes || parsed.data.body || '',
          issues: normIssues,
          screenshots: normScreenshots,
          passed_items: normPassed,
          enable_plateau_breaker: true,
        });
      } catch (err) {
        // Anti-nitpicking boundary enforcement:
        // If Verifier tried to reject with ONLY P2 nits -> auto-convert to approve with P2 notes!
        if (err instanceof BoardGuardError && err.code === 'P2_CANNOT_BLOCK') {
          autoCorrectedFromP2 = true;
          reviewRes = store.submitReview({
            topic_id: topic.id,
            sender_id: `${body.hostName || hostId}/verifier`,
            verdict: 'approve',
            summary: `[系统防挑刺自动放行：仅含 P2 非阻塞建议] ${parsed.data.summary || ''}`.trim(),
            body: 'Verifier attempted request_changes with zero P0/P1 issues; auto-approved per protocol.',
            issues: normIssues,
            screenshots: normScreenshots,
            passed_items: normPassed,
            enable_plateau_breaker: true,
          });
        } else if (err instanceof BoardGuardError && err.code === 'EVIDENCE_REQUIRED') {
          // Evidence boundary enforcement: retry once asking Verifier for concrete evidence, else pause for human
          const retryKey = `${topic.id}:r${topic.current_round}:evidence`;
          const used = formatRetries.get(retryKey) || 0;
          if (used < 1) {
            formatRetries.set(retryKey, used + 1);
            const binding = resolveBindingForRole(topic.workspace_key, 'verifier');
            if (binding) {
              await hubDispatch({
                target: binding,
                type: 'prompt',
                idempotencyKey: `ac:${topic.id}:r${topic.current_round}:evidence-retry`,
                text: `[黑板协议拒收] 你提交的 P0/P1 问题缺少可核验的客观证据（${err.message}）。请补充真实截图路径、Console 报错或复现步骤后重新输出 <<<AGENT_BOARD_REVIEW>>>；如果拿不出硬证据，请降级为 P2 并给出 "verdict": "approve"。`,
                meta: { topicId: topic.id, expectedRound: topic.current_round + 1, role: 'verifier' },
              });
              const board = store.readBoard({ topic_id: topic.id, limit: 10 });
              return buildTopicPanel({
                topic: board.topic,
                bindings,
                decisions: board.decisions,
                headline: `Verifier 的 P0/P1 意见缺少客观证据，黑板已自动拒收并要求其补交截图/日志（不消耗轮次）。`,
                overrideTone: 'warning',
                overrideBadge: '已拦截无证据挑刺',
                currentCtx: body,
              });
            }
          }
          store.escalateToHuman({
            topic_id: topic.id,
            sender_role: 'system',
            reason: `Verifier 多次提交无客观证据的 P0/P1 意见：${err.message}`,
          });
          const board = store.readBoard({ topic_id: topic.id, limit: 10 });
          return buildTopicPanel({
            topic: board.topic,
            bindings,
            decisions: board.decisions,
            headline: `Verifier 仍未提供有效证据，已暂停并交给你决定是否直接放行。`,
            notify: {
              title: `🛑 拦截无证据挑刺 · ${topic.title}`,
              body: 'Verifier 无法提供截图或报错证据，点开一键批准或纠偏。',
            },
            currentCtx: body,
          });
        } else {
          const board = store.readBoard({ topic_id: topic.id, limit: 10 });
          return buildTopicPanel({
            topic: board.topic,
            bindings,
            decisions: board.decisions,
            headline: `验收提交被拦截：${err.message}`,
            overrideTone: 'danger',
            currentCtx: body,
          });
        }
      }

      const updated = reviewRes.topic;
      const board = store.readBoard({ topic_id: topic.id, limit: 15 });

      if (updated.status === 'APPROVED') {
        const shots = (parsed.data.screenshots || []).slice(0, 4);
        return buildTopicPanel({
          topic: updated,
          bindings,
          decisions: board.decisions,
          headline: autoCorrectedFromP2
            ? `🎉 第 ${updated.current_round}/${updated.max_rounds} 轮验收通过（已自动过滤仅 P2 吹毛求疵项，防止空转）！`
            : `🎉 第 ${updated.current_round}/${updated.max_rounds} 轮验收通过！`,
          extraBody: `${parsed.data.summary || ''}${updated.git_branch ? `\n分支：${updated.git_branch}` : ''}${shots.length ? `\n截图证据：${shots.join(', ')}` : ''}`,
          notify: {
            title: `✅ 验收通过 (${updated.current_round}/${updated.max_rounds}轮) · ${updated.title}`,
            body: `${parsed.data.summary || '可以检查分支并合并'}`,
          },
          currentCtx: body,
        });
      }

      if (updated.status === 'PAUSED_MAX_ROUNDS' || updated.status === 'ESCALATED_TO_HUMAN') {
        return buildTopicPanel({
          topic: updated,
          bindings,
          decisions: board.decisions,
          headline: reviewRes.notice,
          extraBody: parsed.data.summary || '',
          notify: {
            title:
              updated.status === 'PAUSED_MAX_ROUNDS'
                ? `⏹ 已满 ${updated.max_rounds} 轮 · ${updated.title}`
                : `🛑 提前熔断防空转 · ${updated.title}`,
            body: updated.human_paused_reason || reviewRes.notice,
          },
          currentCtx: body,
        });
      }

      // Auto-dispatch back to Builder machine with filtered P0/P1 issues!
      const dispatchRes = await dispatchNextTurn(updated);
      if (dispatchRes.ok) {
        dispatchedTurns.add(`${updated.id}:r${updated.current_round}:${updated.next_turn_role}`);
      }
      if (!dispatchRes.ok) {
        store.setAutoRelay({
          topic_id: topic.id,
          enabled: false,
          reason: `自动唤醒 Builder 失败（${dispatchRes.code}）：${dispatchRes.error}`,
        });
        const pausedBoard = store.readBoard({ topic_id: topic.id, limit: 15 });
        return buildTopicPanel({
          topic: pausedBoard.topic,
          bindings,
          decisions: pausedBoard.decisions,
          headline: `第 ${updated.current_round}/${updated.max_rounds} 轮验收已记录，但未能自动唤醒 Builder。`,
          overrideTone: 'warning',
          overrideBadge: '开发机离线',
          notify: {
            title: `⚠️ 开发机未唤醒 · ${updated.title}`,
            body: dispatchRes.error,
          },
          currentCtx: body,
        });
      }

      const blocking = (parsed.data.issues || []).filter(
        (i) => i.severity === 'P0' || i.severity === 'P1'
      );
      return buildTopicPanel({
        topic: updated,
        bindings,
        decisions: board.decisions,
        headline: `第 ${updated.current_round}/${updated.max_rounds} 轮发现 ${blocking.length} 个有证据的 P0/P1 问题，已自动派回 Builder（${dispatchRes.binding.host_name || dispatchRes.binding.host_id}）精准修复。`,
        extraBody: blocking.map((i) => `- [${i.severity}] ${i.title}`).join('\n'),
        currentCtx: body,
      });
    }

    return { ok: true, panel: null };
  }

  async function handleAction(body) {
    const actionId = String(body.actionId || '').trim();
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const inputText = String(body.inputText || '').trim();
    const workspaceKey = payload.workspaceKey || normalizeWorkspaceKey(body);

    // ---------- Native PocketAgents Studio Drawer Actions ----------
    if (actionId === 'studio_launch') {
      const fields = payload.fields && typeof payload.fields === 'object' ? payload.fields : {};
      const resolved =
        payload.resolvedSessions && typeof payload.resolvedSessions === 'object'
          ? payload.resolvedSessions
          : {};
      const goal = String(inputText || payload.prompt || '').trim();
      if (!goal) {
        return { ok: false, error: '请先填写任务目标' };
      }
      const parseSessionField = (key) => {
        if (resolved[key] && resolved[key].hostId && resolved[key].agentId) return resolved[key];
        const raw = String(fields[key] || '').trim();
        const sep = raw.indexOf('::');
        if (sep > 0) {
          return {
            hostId: raw.slice(0, sep),
            agentId: raw.slice(sep + 2),
            project: body.project || workspaceKey,
          };
        }
        return null;
      };
      const builder = parseSessionField('builder');
      const verifier = parseSessionField('verifier');
      const ws = normalizeWorkspaceKey({
        project: builder?.project || payload.workspaceKey || body.project || workspaceKey,
      });
      const out = await handleUiStart({
        workspaceKey: ws,
        repo: builder?.project || body.project || ws,
        builder,
        verifier,
        maxRounds: Number(fields.max_rounds || payload.maxRounds || maxRoundsDefault),
        mode: fields.start_mode === 'direct' ? 'direct' : 'scoping',
        goal,
      });
      if (!out.ok) return out;
      const board = store.readBoard({ topic_id: out.topic.id, limit: 10 });
      return {
        ok: true,
        toast: out.toast,
        panel: buildTopicPanel({
          topic: out.topic,
          bindings: store.getRoleBindings(out.topic.workspace_key),
          decisions: board.decisions,
          headline: out.toast,
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'studio_intervene') {
      const fields = payload.fields && typeof payload.fields === 'object' ? payload.fields : {};
      const message = String(inputText || payload.prompt || '').trim();
      const nonGoal = String(fields.non_goal || '').trim();
      const extraRounds = Number.parseInt(fields.extra_rounds || '0', 10) || 0;
      const explicitTopicId = String(payload.topicId || '').trim();
      let active = null;
      if (explicitTopicId) {
        try {
          const cand = store.readBoard({ topic_id: explicitTopicId, limit: 1 }).topic;
          if (cand && !['CLOSED', 'APPROVED'].includes(cand.status)) active = cand;
        } catch {
          active = null;
        }
      } else {
        // Strictly stay inside the current workspace and NEVER revive APPROVED/CLOSED topics
        active = store.getLatestOpenTopic(workspaceKey);
      }
      if (!active) {
        return { ok: false, error: `当前工作区（${workspaceKey}）没有进行中的协作任务可插话` };
      }
      const action =
        active.status === 'SCOPING' || active.status === 'WAITING_SCOPE_CONFIRM'
          ? 'revise_scope'
          : extraRounds > 0
            ? 'extend'
            : 'redirect';
      const out = await handleUiIntervene({
        topicId: active.id,
        action,
        message: message || '老板从 PocketAgents 面板发送插话指示',
        extraRounds,
        addNonGoals: nonGoal ? [nonGoal] : [],
      });
      if (!out.ok) return out;
      const board = store.readBoard({ topic_id: active.id, limit: 10 });
      return {
        ok: true,
        toast: out.toast,
        panel: buildTopicPanel({
          topic: out.topic,
          bindings: store.getRoleBindings(out.topic.workspace_key),
          decisions: board.decisions,
          headline: out.toast,
          currentCtx: body,
        }).panel,
      };
    }

    // ---------- Single-Place 4-Step Launch Wizard ----------
    if (actionId === 'wizard_open') {
      const targetsResp = await hubFetchTargets();
      const targets = normalizeTargetList(targetsResp, workspaceKey);
      const onlineTargets = targets.filter((t) => t.online !== false);
      const choices = (onlineTargets.length ? onlineTargets : targets).slice(0, 6);
      const options = choices.map((t, idx) => ({
        id: `wiz_b_${idx}`,
        label: shortTargetBtnLabel(t, t.online === false ? '⚪' : '🟢'),
        style: idx === 0 ? 'primary' : 'default',
        kind: 'callback',
        actionId: 'wizard_pick_builder',
        payload: { workspaceKey: normalizeWorkspaceKey(t) || workspaceKey, repo: t.project || payload.repo || '', builder: serializeTarget(t) },
      }));
      if (options.length === 0 && body.hostId && body.agentId) {
        options.push({
          id: 'wiz_b_self',
          label: `💻 使用当前会话（${body.hostName || body.hostId}）`,
          style: 'primary',
          kind: 'callback',
          actionId: 'wizard_pick_builder',
          payload: {
            workspaceKey,
            repo: body.project || '',
            builder: {
              hostId: String(body.hostId),
              hostName: String(body.hostName || body.hostId),
              agentId: String(body.agentId),
              sessionTitle: String(body.sessionTitle || body.agentId),
              project: String(body.project || workspaceKey),
              harness: String(body.harness || ''),
              cwd: String(body.cwd || ''),
            },
          },
        });
      }
      options.push({
        id: 'wiz_cancel',
        label: '取消',
        style: 'ghost',
        kind: 'callback',
        actionId: 'wizard_cancel',
        payload: { workspaceKey },
      });
      return {
        ok: true,
        panel: {
          id: `ac_wiz_1_${Date.now()}`,
          title: '🚀 新建协作任务（第 1/4 步：选开发机 Builder）',
          badge: '步骤 1/4',
          tone: 'info',
          subtitle: choices.length ? `已发现 ${choices.length} 个在线会话` : '本地模式',
          body: choices.length
            ? '点选哪台电脑的会话担任 Builder（负责写代码并推分支）：'
            : '未能从 Hub 拉取到其他在线电脑，可直接选当前会话，或稍后在浏览器打开黑板网页手动配置。',
          tags: ['① 选开发机', '② 选验收机', '③ 选轮数', '④ 填目标'],
          options: options.slice(0, 8),
        },
      };
    }

    if (actionId === 'wizard_cancel') {
      const res = buildControlCenterPanel({ ...body, project: workspaceKey });
      return { ok: true, toast: '已取消向导', panel: res.panel };
    }

    if (actionId === 'wizard_pick_builder') {
      const b = payload.builder;
      if (b && b.hostId && b.agentId) {
        store.bindRoleSession({
          workspace_key: workspaceKey,
          role: 'builder',
          host_id: b.hostId,
          host_name: b.hostName || b.hostId,
          agent_id: b.agentId,
          session_title: b.sessionTitle || '',
          harness: b.harness || '',
          cwd: b.cwd || '',
        });
      }
      const bindings = store.getRoleBindings(workspaceKey);
      const chosenBuilder = bindings.builder;
      const targetsResp = await hubFetchTargets();
      const targets = normalizeTargetList(targetsResp, workspaceKey).filter((t) => t.online !== false);
      const others = targets.filter(
        (t) => !(chosenBuilder && t.hostId === chosenBuilder.host_id && t.agentId === chosenBuilder.agent_id)
      );
      const sameFallback = targets.filter(
        (t) => chosenBuilder && t.hostId === chosenBuilder.host_id && t.agentId === chosenBuilder.agent_id
      );
      const ordered = [...others, ...sameFallback].slice(0, 6);
      const options = ordered.map((t, idx) => {
        const isSame = Boolean(chosenBuilder && t.hostId === chosenBuilder.host_id && t.agentId === chosenBuilder.agent_id);
        return {
          id: `wiz_v_${idx}`,
          label: isSame ? `${shortTargetBtnLabel(t, '🔁')} (同会话)` : shortTargetBtnLabel(t, '🔍'),
          style: idx === 0 ? 'primary' : 'default',
          kind: 'callback',
          actionId: 'wizard_pick_verifier',
          payload: { workspaceKey, repo: payload.repo || t.project || '', verifier: serializeTarget(t) },
        };
      });
      options.push({
        id: 'wiz_back_1',
        label: '← 重选开发机',
        style: 'ghost',
        kind: 'callback',
        actionId: 'wizard_open',
        payload: { workspaceKey },
      });
      return {
        ok: true,
        toast: `已选开发机：${chosenBuilder?.host_name || chosenBuilder?.host_id || ''}`,
        panel: {
          id: `ac_wiz_2_${Date.now()}`,
          title: '🚀 新建协作任务（第 2/4 步：选验收机 Verifier）',
          badge: '步骤 2/4',
          tone: 'info',
          subtitle: `Builder: ${chosenBuilder?.host_name || chosenBuilder?.host_id || '已选'}`,
          body: `✅ 开发机（Builder）：${chosenBuilder?.host_name || chosenBuilder?.host_id} / ${chosenBuilder?.session_title || chosenBuilder?.agent_id}\n\n请点选哪台电脑的会话担任 Verifier（只读代码 · 自动录屏截图验收）：`,
          tags: ['✅ ① 开发机已选', '② 选验收机', '③ 选轮数', '④ 填目标'],
          options: options.slice(0, 8),
        },
      };
    }

    if (actionId === 'wizard_pick_verifier') {
      const v = payload.verifier;
      if (!payload.skipRebind && v && v.hostId && v.agentId) {
        store.bindRoleSession({
          workspace_key: workspaceKey,
          role: 'verifier',
          host_id: v.hostId,
          host_name: v.hostName || v.hostId,
          agent_id: v.agentId,
          session_title: v.sessionTitle || '',
          harness: v.harness || '',
          cwd: v.cwd || '',
        });
      }
      const bindings = store.getRoleBindings(workspaceKey);
      return {
        ok: true,
        toast: payload.skipRebind
          ? '请重新选择最大轮数'
          : `已选验收机：${bindings.verifier?.host_name || bindings.verifier?.host_id || ''}`,
        panel: {
          id: `ac_wiz_3_${Date.now()}`,
          title: '🚀 新建协作任务（第 3/4 步：选最大轮数）',
          badge: '步骤 3/4',
          tone: 'info',
          subtitle: '防空转硬上限',
          body: `✅ 开发机：${bindings.builder?.host_name || bindings.builder?.host_id} / ${bindings.builder?.session_title || ''}\n✅ 验收机：${bindings.verifier?.host_name || bindings.verifier?.host_id} / ${bindings.verifier?.session_title || ''}\n\n请选择最多自动跑几轮（满轮自动锁死并推手机通知你）：`,
          tags: ['✅ ① 开发机', '✅ ② 验收机', '③ 选轮数', '④ 填目标'],
          options: [
            {
              id: 'wiz_r_4',
              label: '⚡ 4 轮（快速小改）',
              style: 'default',
              kind: 'callback',
              actionId: 'wizard_pick_rounds',
              payload: { workspaceKey, repo: payload.repo || '', maxRounds: 4 },
            },
            {
              id: 'wiz_r_6',
              label: '🎯 6 轮（常规优化）',
              style: 'default',
              kind: 'callback',
              actionId: 'wizard_pick_rounds',
              payload: { workspaceKey, repo: payload.repo || '', maxRounds: 6 },
            },
            {
              id: 'wiz_r_10',
              label: '🔥 10 轮（深度打磨 · 推荐）',
              style: 'primary',
              kind: 'callback',
              actionId: 'wizard_pick_rounds',
              payload: { workspaceKey, repo: payload.repo || '', maxRounds: 10 },
            },
            {
              id: 'wiz_r_custom',
              label: '🛠️ 自定义轮数',
              style: 'default',
              kind: 'callback',
              actionId: 'wizard_pick_rounds',
              payload: { workspaceKey, repo: payload.repo || '' },
              inputPlaceholder: '输入 2~30 之间的数字（如 8）',
            },
            {
              id: 'wiz_back_2',
              label: '← 重选机器',
              style: 'ghost',
              kind: 'callback',
              actionId: 'wizard_open',
              payload: { workspaceKey },
            },
          ],
        },
      };
    }

    if (actionId === 'wizard_pick_rounds') {
      const parsedRounds = Number.parseInt(payload.maxRounds || inputText || maxRoundsDefault, 10);
      const maxRounds = Number.isFinite(parsedRounds)
        ? Math.max(2, Math.min(30, parsedRounds))
        : maxRoundsDefault;
      const bindings = store.getRoleBindings(workspaceKey);
      return {
        ok: true,
        toast: `已设最大轮数：${maxRounds} 轮`,
        panel: {
          id: `ac_wiz_4_${Date.now()}`,
          title: '🚀 新建协作任务（第 4/4 步：输入目标开跑）',
          badge: '准备就绪',
          tone: 'success',
          subtitle: `最多 ${maxRounds} 轮`,
          body: `✅ 开发机（Builder）：${bindings.builder?.host_name || bindings.builder?.host_id} / ${bindings.builder?.session_title || ''}\n✅ 验收机（Verifier）：${bindings.verifier?.host_name || bindings.verifier?.host_id} / ${bindings.verifier?.session_title || ''}\n✅ 硬上限：${maxRounds} 轮（所有改动仅推独立分支，不碰 main）\n\n点下方按钮输入你的大白话目标，立刻开始执行：`,
          tags: ['✅ ① 开发机', '✅ ② 验收机', `✅ ③ ${maxRounds} 轮`, '④ 填目标'],
          options: [
            {
              id: 'wiz_go_scoping',
              label: `🚀 输入目标·先确认范围再跑（推荐）`,
              style: 'primary',
              kind: 'callback',
              actionId: 'start_scoping',
              payload: { workspaceKey, repo: payload.repo || body.project || '', maxRounds },
              inputPlaceholder: '输入大白话目标（如：优化移动端结果卡片排版与导出清晰度）',
            },
            {
              id: 'wiz_go_direct',
              label: `⚡ 输入目标·直接开跑第 1 轮`,
              style: 'default',
              kind: 'callback',
              actionId: 'start_direct',
              payload: { workspaceKey, repo: payload.repo || body.project || '', maxRounds },
              inputPlaceholder: '输入具体改造目标，跳过第 0 轮调研直接开写',
            },
            {
              id: 'wiz_back_3',
              label: '← 重选轮数',
              style: 'ghost',
              kind: 'callback',
              actionId: 'wizard_pick_verifier',
              payload: { workspaceKey, repo: payload.repo || '', skipRebind: true },
            },
          ],
        },
      };
    }

    if (actionId === 'start_direct') {
      if (!inputText) {
        return { ok: true, toast: '请先输入你的改造目标' };
      }
      const created = store.createTopic({
        title: inputText.slice(0, 48),
        repo: payload.repo || body.project || '',
        workspace_key: workspaceKey,
        goal: inputText,
        acceptance_criteria: [inputText, '390x844 手机端 0 横向溢出、0 Console 报错，且构建/测试通过'],
        non_goals: ['不改动与当前目标无关的模块', '严禁直接推送 main 分支'],
        max_rounds: payload.maxRounds || maxRoundsDefault,
      });
      const dispatchRes = await dispatchNextTurn(created.topic);
      const bindings = store.getRoleBindings(workspaceKey);
      const board = store.readBoard({ topic_id: created.topic.id, limit: 10 });
      if (!dispatchRes.ok) {
        store.setAutoRelay({
          topic_id: created.topic.id,
          enabled: false,
          reason: dispatchRes.error,
        });
        return {
          ok: true,
          toast: `已建任务，但唤醒开发机失败：${dispatchRes.code}`,
          panel: buildTopicPanel({
            topic: store.readBoard({ topic_id: created.topic.id, limit: 5 }).topic,
            bindings,
            decisions: board.decisions,
            headline: `任务已创建，但无法自动唤醒开发机：${dispatchRes.error}`,
            overrideTone: 'warning',
            currentCtx: body,
          }).panel,
        };
      }
      return {
        ok: true,
        toast: `已直接唤醒开发机开跑第 1/${created.topic.max_rounds} 轮`,
        panel: buildTopicPanel({
          topic: created.topic,
          bindings,
          decisions: board.decisions,
          headline: `已跳过第 0 轮调研，直接唤醒 Builder（${dispatchRes.binding.host_name || dispatchRes.binding.host_id}）开跑第 1/${created.topic.max_rounds} 轮！`,
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'bind_role') {
      const role = String(payload.role || '').toLowerCase();
      store.bindRoleSession({
        workspace_key: workspaceKey,
        role,
        host_id: String(body.hostId || ''),
        host_name: String(body.hostName || body.hostId || ''),
        agent_id: String(body.agentId || ''),
        session_title: String(body.sessionTitle || ''),
        harness: String(body.harness || ''),
        cwd: String(body.cwd || ''),
      });
      const res = buildControlCenterPanel({ ...body, project: workspaceKey });
      return {
        ok: true,
        toast: `已绑定当前会话为 ${role.toUpperCase()}`,
        panel: res.panel,
      };
    }

    if (actionId === 'start_scoping') {
      if (!inputText) {
        return { ok: true, toast: '请先输入你的改造目标' };
      }
      const created = store.createScopingTopic({
        title: inputText.slice(0, 48),
        repo: payload.repo || body.project || '',
        workspace_key: workspaceKey,
        goal: inputText,
        max_rounds: payload.maxRounds || maxRoundsDefault,
      });
      const dispatchRes = await dispatchNextTurn(created.topic);
      const bindings = store.getRoleBindings(workspaceKey);
      const board = store.readBoard({ topic_id: created.topic.id, limit: 10 });
      if (!dispatchRes.ok) {
        store.setAutoRelay({
          topic_id: created.topic.id,
          enabled: false,
          reason: dispatchRes.error,
        });
        return {
          ok: true,
          toast: `已建任务，但派发调研失败：${dispatchRes.code}`,
          panel: buildTopicPanel({
            topic: store.readBoard({ topic_id: created.topic.id, limit: 5 }).topic,
            bindings,
            decisions: board.decisions,
            headline: `任务已创建，但无法自动唤醒调研机器：${dispatchRes.error}`,
            overrideTone: 'warning',
            currentCtx: body,
          }).panel,
        };
      }
      return {
        ok: true,
        toast: `已启动第 0 轮范围调研（最多 ${created.topic.max_rounds} 轮）`,
        panel: buildTopicPanel({
          topic: created.topic,
          bindings,
          decisions: board.decisions,
          headline: `已派发第 0 轮调研给 ${dispatchRes.binding.host_name || dispatchRes.binding.host_id}，出方案后会在手机提醒你确认。`,
          currentCtx: body,
        }).panel,
      };
    }

    const topicId = payload.topicId || store.getLatestActiveTopic(workspaceKey)?.id;
    if (!topicId) {
      return { ok: true, toast: '当前工作区没有活跃协作任务' };
    }

    if (actionId === 'confirm_scope_and_start') {
      const confirmed = store.confirmScope({ topic_id: topicId, message: inputText });
      const dispatchRes = await dispatchNextTurn(confirmed.topic, { humanNote: inputText });
      const bindings = store.getRoleBindings(confirmed.topic.workspace_key);
      const board = store.readBoard({ topic_id: topicId, limit: 15 });
      if (!dispatchRes.ok) {
        store.setAutoRelay({ topic_id: topicId, enabled: false, reason: dispatchRes.error });
        return {
          ok: true,
          toast: `范围已冻结，但唤醒 Builder 失败：${dispatchRes.code}`,
          panel: buildTopicPanel({
            topic: store.readBoard({ topic_id: topicId, limit: 5 }).topic,
            bindings,
            decisions: board.decisions,
            headline: `范围已冻结，但唤醒 Builder 失败：${dispatchRes.error}`,
            overrideTone: 'warning',
            currentCtx: body,
          }).panel,
        };
      }
      return {
        ok: true,
        toast: '范围已冻结，已自动唤醒 Builder 开跑第 1 轮',
        panel: buildTopicPanel({
          topic: confirmed.topic,
          bindings,
          decisions: board.decisions,
          headline: `范围已确认！已自动唤醒 Builder（${dispatchRes.binding.host_name || dispatchRes.binding.host_id}）开跑第 1/${confirmed.topic.max_rounds} 轮。`,
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'revise_scope') {
      let board;
      try {
        board = store.readBoard({ topic_id: topicId, limit: 10 });
      } catch {
        return { ok: false, error: `Topic '${topicId}' not found` };
      }
      if (!['SCOPING', 'WAITING_SCOPE_CONFIRM'].includes(board.topic.status)) {
        return {
          ok: false,
          error: `无法调整范围：当前任务状态为 ${board.topic.status}（仅在调研/待确认范围阶段允许调整）`,
        };
      }
      store.humanIntervene({
        topic_id: topicId,
        action: 'redirect',
        message: inputText || '请收窄改造范围并补充更明确的 Non-goals',
        next_turn_role: 'pm',
      });
      // Re-enter SCOPING so PM proposal flows cleanly
      store.db
        .prepare("UPDATE topics SET status = 'SCOPING', next_turn_role = 'pm', auto_relay = 1 WHERE id = ?")
        .run(topicId);
      const updated = store.readBoard({ topic_id: topicId, limit: 10 });
      const dispatchRes = await dispatchNextTurn(updated.topic, {
        humanNote: inputText,
        attempt: Date.now() % 10000,
      });
      const bindings = store.getRoleBindings(updated.topic.workspace_key);
      return {
        ok: true,
        toast: dispatchRes.ok ? '已发回 PM 重新收窄范围' : `派发失败：${dispatchRes.code}`,
        panel: buildTopicPanel({
          topic: updated.topic,
          bindings,
          decisions: updated.decisions,
          headline: dispatchRes.ok
            ? `已将你的调整意见发回调研机重新生成契约：${inputText || '收窄范围'}`
            : `重新派发失败：${dispatchRes.error}`,
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'pause_auto') {
      const updated = store.setAutoRelay({
        topic_id: topicId,
        enabled: false,
        reason: '已由你在手机手动暂停自动接力',
      });
      const board = store.readBoard({ topic_id: topicId, limit: 10 });
      return {
        ok: true,
        toast: '已暂停自动接力',
        panel: buildTopicPanel({
          topic: updated,
          bindings: store.getRoleBindings(updated.workspace_key),
          decisions: board.decisions,
          headline: '自动接力已暂停。你可以随时点按钮恢复。',
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'resume_auto') {
      const updated = store.setAutoRelay({ topic_id: topicId, enabled: true });
      const dispatchRes = await dispatchNextTurn(updated, { attempt: Date.now() % 10000 });
      const board = store.readBoard({ topic_id: topicId, limit: 10 });
      return {
        ok: true,
        toast: dispatchRes.ok
          ? `已恢复并派发给 ${dispatchRes.role}`
          : `已恢复但派发失败：${dispatchRes.code}`,
        panel: buildTopicPanel({
          topic: updated,
          bindings: store.getRoleBindings(updated.workspace_key),
          decisions: board.decisions,
          headline: dispatchRes.ok
            ? `已恢复自动接力，唤醒 ${dispatchRes.role}（${dispatchRes.binding.host_name || dispatchRes.binding.host_id}）。`
            : `自动派发失败：${dispatchRes.error}`,
          overrideTone: dispatchRes.ok ? '' : 'warning',
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'approve_topic') {
      const res = store.humanIntervene({
        topic_id: topicId,
        action: 'approve',
        message: inputText || '老板在 PocketAgents 手机端一键批准收工',
      });
      const board = store.readBoard({ topic_id: topicId, limit: 10 });
      return {
        ok: true,
        toast: '已批准收工',
        panel: buildTopicPanel({
          topic: res.topic,
          bindings: store.getRoleBindings(res.topic.workspace_key),
          decisions: board.decisions,
          headline: `✅ 任务已由你批准收工（共运行 ${res.topic.current_round} 轮）。`,
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'extend_rounds' || actionId === 'redirect_topic') {
      const res = store.humanIntervene({
        topic_id: topicId,
        action: actionId === 'extend_rounds' ? 'extend' : 'redirect',
        extra_rounds: payload.extraRounds || (actionId === 'extend_rounds' ? 4 : 0),
        message: inputText || (actionId === 'extend_rounds' ? '老板追加轮次继续打磨' : '老板插话纠偏'),
        next_turn_role: payload.nextTurnRole || 'builder',
      });
      const dispatchRes = await dispatchNextTurn(res.topic, {
        humanNote: inputText,
        attempt: Date.now() % 10000,
      });
      const board = store.readBoard({ topic_id: topicId, limit: 15 });
      return {
        ok: true,
        toast: dispatchRes.ok
          ? `已继续，唤醒 ${dispatchRes.role}`
          : `状态已更新，但派发失败：${dispatchRes.code}`,
        panel: buildTopicPanel({
          topic: res.topic,
          bindings: store.getRoleBindings(res.topic.workspace_key),
          decisions: board.decisions,
          headline: dispatchRes.ok
            ? `${res.notice} 已自动唤醒 ${dispatchRes.role}。`
            : `${res.notice} 但自动派发失败：${dispatchRes.error}`,
          overrideTone: dispatchRes.ok ? '' : 'warning',
          currentCtx: body,
        }).panel,
      };
    }

    if (actionId === 'close_topic') {
      const res = store.humanIntervene({
        topic_id: topicId,
        action: 'close',
        message: inputText || '老板关闭任务',
      });
      return {
        ok: true,
        toast: `已关闭任务 ${res.topic.id}`,
        panel: null,
      };
    }

    return { ok: false, error: `Unknown actionId: ${actionId}` };
  }

  function handleUserSpoke(body) {
    const hostId = String(body.hostId || '');
    const agentId = String(body.agentId || '');
    const bound = store.findRoleBySession(hostId, agentId);
    if (!bound) return { ok: true, paused: false };
    const latest = store.getLatestActiveTopic(bound.workspace_key);
    if (latest && ['ACTIVE', 'SCOPING'].includes(latest.status) && latest.auto_relay) {
      store.setAutoRelay({
        topic_id: latest.id,
        enabled: false,
        reason: `你在 ${bound.role} 会话中手动插话，已自动暂停接力避免打架（随时可一键恢复）。`,
      });
      return { ok: true, paused: true, topicId: latest.id };
    }
    return { ok: true, paused: false };
  }

  function serveMediaFile(req, res, urlObj) {
    const topicId = String(urlObj.searchParams.get('topicId') || '').trim();
    const rawFile = String(urlObj.searchParams.get('file') || '').trim();
    if (!topicId || !rawFile) {
      return sendJson(res, 400, { ok: false, error: 'topicId and file are required' });
    }
    let board;
    try {
      board = store.readBoard({ topic_id: topicId, limit: 200 });
    } catch {
      return sendJson(res, 404, { ok: false, error: 'Topic not found' });
    }

    // Strict allowlist: ONLY files explicitly referenced in this topic's blackboard messages
    const allowed = new Set();
    for (const m of board.messages || []) {
      for (const a of m.artifacts || []) {
        if (typeof a === 'string' && a.trim()) allowed.add(path.resolve(a.trim()));
      }
      const shots = m.structured?.screenshots;
      if (Array.isArray(shots)) {
        for (const s of shots) {
          if (typeof s === 'string' && s.trim()) allowed.add(path.resolve(s.trim()));
        }
      }
    }

    const resolved = path.resolve(rawFile);
    if (!allowed.has(resolved)) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: file is not registered as blackboard evidence' });
    }

    const ext = path.extname(resolved).toLowerCase();
    const MIME = {
      '.mp4': 'video/mp4',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
    };
    const contentType = MIME[ext];
    if (!contentType) {
      return sendJson(res, 403, { ok: false, error: 'Unsupported media file type' });
    }
    if (!fs.existsSync(resolved)) {
      return sendJson(res, 404, { ok: false, error: 'Evidence file no longer exists on disk' });
    }

    // Confine media serving strictly inside resolvedMediaRoot and reject symlinks
    let lstat;
    try {
      lstat = fs.lstatSync(resolved);
    } catch {
      return sendJson(res, 404, { ok: false, error: 'Evidence file cannot be accessed' });
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: symlinks and non-regular files are blocked' });
    }
    let realRoot;
    let realTarget;
    try {
      realRoot = fs.realpathSync(resolvedMediaRoot);
      realTarget = fs.realpathSync(resolved);
    } catch {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: media path resolution failed' });
    }
    const relToRoot = path.relative(realRoot, realTarget);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden: file is outside managed media directory' });
    }

    const total = lstat.size;
    const streamFile = (opts = {}) => {
      const stream = fs.createReadStream(realTarget, opts);
      stream.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'Failed to stream media file' });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader && ext === '.mp4') {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (m) {
        const start = m[1] ? Number.parseInt(m[1], 10) : 0;
        const end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
        if (start >= 0 && start <= end && end < total) {
          res.writeHead(206, {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Cache-Control': 'private, max-age=60',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer',
          });
          streamFile({ start, end });
          return;
        }
      }
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=60',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    streamFile();
  }

  async function handleUiStart(body) {
    const goal = String(body.goal || '').trim();
    if (!goal) return { ok: false, error: '请输入任务目标' };
    const mode = body.mode === 'direct' ? 'direct' : 'scoping';
    const parsedRounds = Number.parseInt(body.maxRounds || maxRoundsDefault, 10);
    const maxRounds = Number.isFinite(parsedRounds)
      ? Math.max(2, Math.min(30, parsedRounds))
      : maxRoundsDefault;
    const workspaceKey = normalizeWorkspaceKey({
      project: body.workspaceKey || body.repo || body.builder?.project || 'default',
    });

    if (body.builder?.hostId && body.builder?.agentId) {
      store.bindRoleSession({
        workspace_key: workspaceKey,
        role: 'builder',
        host_id: String(body.builder.hostId),
        host_name: String(body.builder.hostName || body.builder.hostId),
        agent_id: String(body.builder.agentId),
        session_title: String(body.builder.sessionTitle || ''),
        harness: String(body.builder.harness || ''),
        cwd: String(body.builder.cwd || ''),
      });
    }
    if (body.verifier?.hostId && body.verifier?.agentId) {
      store.bindRoleSession({
        workspace_key: workspaceKey,
        role: 'verifier',
        host_id: String(body.verifier.hostId),
        host_name: String(body.verifier.hostName || body.verifier.hostId),
        agent_id: String(body.verifier.agentId),
        session_title: String(body.verifier.sessionTitle || ''),
        harness: String(body.verifier.harness || ''),
        cwd: String(body.verifier.cwd || ''),
      });
    }

    const created =
      mode === 'direct'
        ? store.createTopic({
            title: String(body.title || goal).slice(0, 48),
            repo: String(body.repo || workspaceKey),
            workspace_key: workspaceKey,
            goal,
            acceptance_criteria:
              Array.isArray(body.acceptanceCriteria) && body.acceptanceCriteria.length
                ? body.acceptanceCriteria
                : [goal, '390x844 手机端 0 横向溢出、0 Console 报错，且构建/测试通过'],
            non_goals:
              Array.isArray(body.nonGoals) && body.nonGoals.length
                ? body.nonGoals
                : ['不改动与当前目标无关的模块', '严禁直接推送 main 分支'],
            max_rounds: maxRounds,
          })
        : store.createScopingTopic({
            title: String(body.title || goal).slice(0, 48),
            repo: String(body.repo || workspaceKey),
            workspace_key: workspaceKey,
            goal,
            max_rounds: maxRounds,
          });

    let dispatch = { ok: false, code: 'HUB_NOT_CONFIGURED' };
    if (cleanHubUrl && inboundToken) {
      dispatch = await dispatchNextTurn(created.topic);
      if (!dispatch.ok) {
        store.setAutoRelay({
          topic_id: created.topic.id,
          enabled: false,
          reason: dispatch.error,
        });
      }
    }

    const latest = store.readBoard({ topic_id: created.topic.id, limit: 10 });
    return {
      ok: true,
      topic: latest.topic,
      dispatch,
      toast: dispatch.ok
        ? mode === 'direct'
          ? `已唤醒开发机开跑第 1/${maxRounds} 轮`
          : `已派发第 0 轮范围调研（最多 ${maxRounds} 轮）`
        : cleanHubUrl
          ? `任务已建好，但派发失败：${dispatch.code}`
          : `任务已创建在黑板（最多 ${maxRounds} 轮）`,
    };
  }

  async function handleUiIntervene(body) {
    const topicId = String(body.topicId || '').trim();
    const action = String(body.action || '').trim();
    const message = String(body.message || '').trim();
    const addNonGoals = Array.isArray(body.addNonGoals) ? body.addNonGoals : [];
    if (!topicId) return { ok: false, error: 'topicId is required' };

    if (action === 'confirm_scope') {
      const confirmed = store.confirmScope({ topic_id: topicId, message, add_non_goals: addNonGoals });
      const dispatch = cleanHubUrl && inboundToken ? await dispatchNextTurn(confirmed.topic, { humanNote: message }) : { ok: false };
      return {
        ok: true,
        topic: confirmed.topic,
        dispatch,
        toast: dispatch.ok ? '范围已冻结，已唤醒开发机开跑第 1 轮' : '范围已冻结，状态切为 ACTIVE',
      };
    }
    if (action === 'revise_scope') {
      let current;
      try {
        current = store.readBoard({ topic_id: topicId, limit: 1 }).topic;
      } catch {
        return { ok: false, error: `Topic '${topicId}' not found` };
      }
      if (!['SCOPING', 'WAITING_SCOPE_CONFIRM'].includes(current.status)) {
        return {
          ok: false,
          error: `Cannot revise_scope when topic '${topicId}' is '${current.status}' (only allowed during SCOPING / WAITING_SCOPE_CONFIRM).`,
        };
      }
      store.humanIntervene({
        topic_id: topicId,
        action: 'redirect',
        message: message || '请收窄范围并补充不做清单',
        add_non_goals: addNonGoals,
        next_turn_role: 'pm',
      });
      store.db
        .prepare("UPDATE topics SET status = 'SCOPING', next_turn_role = 'pm', auto_relay = 1 WHERE id = ?")
        .run(topicId);
      const updated = store.readBoard({ topic_id: topicId, limit: 5 }).topic;
      const dispatch =
        cleanHubUrl && inboundToken
          ? await dispatchNextTurn(updated, { humanNote: message, attempt: Date.now() % 10000 })
          : { ok: false };
      return { ok: true, topic: updated, dispatch, toast: '已将调整意见写入黑板并重新调研' };
    }
    if (action === 'pause_auto') {
      const updated = store.setAutoRelay({ topic_id: topicId, enabled: false, reason: '你在网页黑板手动暂停了自动接力' });
      return { ok: true, topic: updated, toast: '已暂停自动接力' };
    }
    if (action === 'resume_auto') {
      const updated = store.setAutoRelay({ topic_id: topicId, enabled: true });
      const dispatch =
        cleanHubUrl && inboundToken
          ? await dispatchNextTurn(updated, { attempt: Date.now() % 10000 })
          : { ok: false };
      return {
        ok: true,
        topic: updated,
        dispatch,
        toast: dispatch.ok ? `已恢复并唤醒 ${dispatch.role}` : '已恢复自动接力状态',
      };
    }
    if (['redirect', 'extend', 'approve', 'close'].includes(action)) {
      const res = store.humanIntervene({
        topic_id: topicId,
        action,
        message: message || `网页黑板操作：${action}`,
        extra_rounds: Number(body.extraRounds || (action === 'extend' ? 4 : 0)),
        add_non_goals: addNonGoals,
        next_turn_role: body.nextTurnRole || 'builder',
      });
      let dispatch = { ok: false };
      if ((action === 'redirect' || action === 'extend') && cleanHubUrl && inboundToken) {
        dispatch = await dispatchNextTurn(res.topic, { humanNote: message, attempt: Date.now() % 10000 });
      }
      return {
        ok: true,
        topic: res.topic,
        dispatch,
        toast:
          action === 'approve'
            ? '已批准收工'
            : action === 'close'
              ? '任务已关闭'
              : dispatch.ok
                ? `插话已记录，已唤醒 ${dispatch.role}`
                : '插话已写入黑板（最高优先级）',
      };
    }
    return { ok: false, error: `Unsupported action: ${action}` };
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      }
      const pathname = urlObj.pathname.replace(/\/+$/, '') || '/';

      const hostCheck = checkHostAndOrigin(req, pathname);
      if (!hostCheck.ok) {
        return sendJson(res, 403, { ok: false, error: hostCheck.error });
      }

      // Built-in Web Launch Modal + Visual Blackboard UI (no external assets)
      if (req.method === 'GET' && (pathname === '/' || pathname === '/ui')) {
        const html = renderDashboardHtml({
          defaultMaxRounds: maxRoundsDefault,
          pluginVersion: PLUGIN_VERSION,
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Content-Security-Policy':
            "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/health') {
        const activeCount = store.listTopics('ACTIVE').length + store.listTopics('SCOPING').length;
        return sendJson(res, 200, {
          ok: true,
          name: '多机协作黑板 (Agent Communicate)',
          shortLabel: '📋 协作黑板',
          version: PLUGIN_VERSION,
          statusText: cleanHubUrl
            ? `在线 · ${activeCount} 个活跃任务 · 上限 ${maxRoundsDefault} 轮`
            : `在线（未配 Hub URL）· ${activeCount} 个活跃任务`,
        });
      }

      if (!checkAuth(req, urlObj)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid Bearer token' });
      }

      if (req.method === 'GET' && pathname === '/api/media') {
        return serveMediaFile(req, res, urlObj);
      }

      if (req.method === 'GET' && pathname === '/api/ui/state') {
        const targetsResp = cleanHubUrl && inboundToken ? await hubFetchTargets() : { ok: false };
        const targets = normalizeTargetList(targetsResp);
        return sendJson(res, 200, {
          ok: true,
          topics: store.listTopics(),
          targets,
          bindingsByWorkspace: store.getAllRoleBindings(),
          hubConfigured: Boolean(cleanHubUrl && inboundToken),
          maxRoundsDefault,
        });
      }

      if (req.method === 'GET' && pathname === '/api/board') {
        return sendJson(res, 200, { ok: true, topics: store.listTopics() });
      }

      const boardMatch = /^\/api\/board\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && boardMatch) {
        let topicId;
        try {
          topicId = decodeURIComponent(boardMatch[1]);
        } catch {
          return sendJson(res, 400, { ok: false, error: 'Malformed topic ID encoding' });
        }
        try {
          const data = store.readBoard({ topic_id: topicId, limit: 100 });
          const mediaUrls = {};
          for (const m of data.messages || []) {
            const list = [
              ...(Array.isArray(m.artifacts) ? m.artifacts : []),
              ...(Array.isArray(m.structured?.screenshots) ? m.structured.screenshots : []),
            ];
            for (const f of list) {
              if (typeof f === 'string' && /\.(mp4|png|jpe?g|webp)$/i.test(f.trim())) {
                const raw = f.trim();
                mediaUrls[raw] = signMediaUrl(data.topic.id, raw);
              }
            }
          }
          return sendJson(res, 200, { ok: true, ...data, mediaUrls });
        } catch (err) {
          return sendJson(res, 404, { ok: false, code: err.code, error: err.message });
        }
      }

      if (req.method === 'GET' && (pathname === '/api/targets' || pathname === '/targets')) {
        const result = await hubFetchTargets();
        return sendJson(res, result.ok ? 200 : result.status || 502, result);
      }

      if (req.method !== 'POST') {
        return sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` });
      }

      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.message === 'BODY_TOO_LARGE' ? 413 : 400, {
          ok: false,
          error: err.message,
        });
      }

      if (pathname === '/api/ui/start') {
        const out = await handleUiStart(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (pathname === '/api/ui/intervene') {
        const out = await handleUiIntervene(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (
        pathname === '/api/panel' ||
        pathname === '/panel' ||
        pathname === '/api/panel/stream' ||
        pathname === '/panel/stream'
      ) {
        if (body.event === 'task_completed') {
          const out = await handleTaskCompleted(body);
          return sendJson(res, 200, out);
        }
        return sendJson(res, 200, buildControlCenterPanel(body));
      }

      if (pathname === '/api/action' || pathname === '/action') {
        const out = await handleAction(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (pathname === '/api/events/user-spoke' || pathname === '/events/user-spoke') {
        return sendJson(res, 200, handleUserSpoke(body));
      }

      return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${pathname}` });
    } catch (err) {
      if (!res.headersSent) {
        return sendJson(res, 500, {
          ok: false,
          code: err?.code || 'INTERNAL_ERROR',
          error: err?.message || String(err),
        });
      }
      res.destroy();
    }
  });

  return {
    server: httpServer,
    store,
    accessToken: resolvedAccessToken,
    tokenFilePath,
    mediaRoot: resolvedMediaRoot,
    close: () =>
      new Promise((resolve) => {
        httpServer.close(() => {
          store.close();
          resolve();
        });
      }),
  };
}

// Run standalone when executed directly
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const host = process.env.PLUGIN_HOST || '127.0.0.1';
  const port = Number.parseInt(process.env.PLUGIN_PORT || '8789', 10) || 8789;
  const instance = createPocketAgentsPluginServer();
  instance.server.listen(port, host, () => {
    const tokenHint = instance.tokenFilePath
      ? `auth token stored in ${instance.tokenFilePath} (0600)`
      : 'auth token loaded from PLUGIN_ACCESS_TOKEN';
    console.log(
      `[agent-communicate] PocketAgents External Plugin v1.1 listening on http://${host}:${port} (DB: ${DEFAULT_DB_PATH}, media: ${instance.mediaRoot}, ${tokenHint})`
    );
  });
}
