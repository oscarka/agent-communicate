import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function resolveDefaultStateDir() {
  if (process.env.AGENT_BOARD_HOME) return path.resolve(process.env.AGENT_BOARD_HOME);
  const nextDir = path.join(os.homedir(), '.pocketagents-relay');
  const legacyDir = path.join(os.homedir(), '.agent-communicate');
  if (!fs.existsSync(nextDir) && fs.existsSync(legacyDir)) return path.resolve(legacyDir);
  return path.resolve(nextDir);
}

export const DEFAULT_STATE_DIR = resolveDefaultStateDir();

export const DEFAULT_DB_PATH = process.env.AGENT_BOARD_DB
  ? path.resolve(process.env.AGENT_BOARD_DB)
  : path.join(DEFAULT_STATE_DIR, 'board.db');

export const DEFAULT_MEDIA_DIR = path.resolve(
  process.env.AGENT_BOARD_MEDIA_DIR || path.join(DEFAULT_STATE_DIR, 'media')
);

export class BoardGuardError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BoardGuardError';
    this.code = code;
    this.details = details;
  }
}

const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const SAFE_TOPIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateGitBranch(rawBranch, fallback = '') {
  const candidate = String(rawBranch ?? '').trim();
  if (!candidate) {
    if (!fallback) return '';
    return validateGitBranch(fallback, '');
  }
  if (
    !SAFE_GIT_BRANCH_RE.test(candidate) ||
    candidate.includes('..') ||
    candidate.includes('//') ||
    candidate.includes('@{') ||
    candidate.endsWith('/') ||
    candidate.endsWith('.') ||
    candidate.endsWith('.lock') ||
    candidate.startsWith('-')
  ) {
    throw new BoardGuardError(
      'INVALID_GIT_BRANCH',
      `Unsafe git branch name '${candidate.slice(0, 64)}'. Allowed characters: letters, digits, '.', '_', '-', '/'.`
    );
  }
  return candidate;
}

function validateTopicId(rawId) {
  const clean = String(rawId || '').trim();
  if (!SAFE_TOPIC_ID_RE.test(clean) || clean.includes('..')) {
    throw new BoardGuardError(
      'INVALID_TOPIC_ID',
      `Invalid topic_id '${clean.slice(0, 64)}'. Allowed characters: letters, digits, '.', '_', '-'.`
    );
  }
  return clean;
}

function tryChmod(targetPath, mode) {
  try {
    if (fs.existsSync(targetPath)) fs.chmodSync(targetPath, mode);
  } catch {
    // ignore on platforms/filesystems without POSIX chmod
  }
}

function nowIso() {
  return new Date().toISOString();
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function slugify(text) {
  const base = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const suffix = Math.random().toString(36).slice(2, 6);
  return base ? `${base}-${suffix}` : `topic-${suffix}`;
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeFingerprint(title = '', location = '') {
  return `${String(title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ').trim()}@${String(location || '').toLowerCase().trim()}`;
}

export class BlackboardStore {
  constructor(dbPath = DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      tryChmod(dir, 0o700);
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this._initSchema();
    if (dbPath !== ':memory:') {
      tryChmod(dbPath, 0o600);
      tryChmod(`${dbPath}-wal`, 0o600);
      tryChmod(`${dbPath}-shm`, 0o600);
    }
  }

  close() {
    this.db.close();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        repo TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL,
        contract_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        max_rounds INTEGER NOT NULL DEFAULT 10,
        current_round INTEGER NOT NULL DEFAULT 0,
        max_stalled_rounds INTEGER NOT NULL DEFAULT 3,
        consecutive_rejects INTEGER NOT NULL DEFAULT 0,
        next_turn_role TEXT NOT NULL DEFAULT 'builder',
        locked_by TEXT,
        lock_paths_json TEXT NOT NULL DEFAULT '[]',
        lock_expires_at TEXT,
        git_branch TEXT NOT NULL DEFAULT '',
        last_commit_sha TEXT NOT NULL DEFAULT '',
        no_progress_streak INTEGER NOT NULL DEFAULT 0,
        last_blocking_count INTEGER NOT NULL DEFAULT -1,
        last_issue_fps_json TEXT NOT NULL DEFAULT '[]',
        plateau_streak INTEGER NOT NULL DEFAULT 0,
        auto_relay INTEGER NOT NULL DEFAULT 1,
        human_paused_reason TEXT NOT NULL DEFAULT '',
        workspace_key TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        round INTEGER NOT NULL,
        sender_role TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT '',
        msg_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        structured_json TEXT NOT NULL DEFAULT '{}',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_topic_id ON messages(topic_id, id);

      CREATE TABLE IF NOT EXISTS decisions_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_decisions_topic_id ON decisions_log(topic_id, id);

      CREATE TABLE IF NOT EXISTS role_bindings (
        workspace_key TEXT NOT NULL,
        role TEXT NOT NULL,
        host_id TEXT NOT NULL,
        host_name TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL,
        session_title TEXT NOT NULL DEFAULT '',
        harness TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_key, role)
      );
    `);

    // Forward-compatible column migrations for existing board.db files
    const existingCols = new Set(
      this.db.prepare('PRAGMA table_info(topics)').all().map((c) => c.name)
    );
    const migrations = [
      ['git_branch', "TEXT NOT NULL DEFAULT ''"],
      ['last_commit_sha', "TEXT NOT NULL DEFAULT ''"],
      ['no_progress_streak', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_blocking_count', 'INTEGER NOT NULL DEFAULT -1'],
      ['last_issue_fps_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['plateau_streak', 'INTEGER NOT NULL DEFAULT 0'],
      ['auto_relay', 'INTEGER NOT NULL DEFAULT 1'],
      ['human_paused_reason', "TEXT NOT NULL DEFAULT ''"],
      ['workspace_key', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, def] of migrations) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE topics ADD COLUMN ${col} ${def}`);
      }
    }
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  _getTopicRow(topicId) {
    const row = this.db.prepare('SELECT * FROM topics WHERE id = ?').get(topicId);
    if (!row) {
      throw new BoardGuardError('TOPIC_NOT_FOUND', `Topic '${topicId}' does not exist.`);
    }
    return row;
  }

  _formatTopic(row) {
    const leaseActive =
      row.locked_by && row.lock_expires_at && new Date(row.lock_expires_at).getTime() > Date.now();
    return {
      id: row.id,
      title: row.title,
      repo: row.repo,
      workspace_key: row.workspace_key || '',
      goal: row.goal,
      contract: safeJsonParse(row.contract_json, {
        acceptance_criteria: [],
        non_goals: [],
        aesthetic_anchor: '',
      }),
      status: row.status,
      current_round: row.current_round,
      max_rounds: row.max_rounds,
      remaining_rounds: Math.max(0, row.max_rounds - row.current_round),
      consecutive_rejects: row.consecutive_rejects,
      max_stalled_rounds: row.max_stalled_rounds,
      next_turn_role: row.next_turn_role,
      git_branch: row.git_branch || '',
      last_commit_sha: row.last_commit_sha || '',
      no_progress_streak: row.no_progress_streak || 0,
      last_blocking_count: row.last_blocking_count ?? -1,
      plateau_streak: row.plateau_streak || 0,
      auto_relay: Boolean(row.auto_relay),
      human_paused_reason: row.human_paused_reason || '',
      active_lease: leaseActive
        ? {
            holder: row.locked_by,
            paths: safeJsonParse(row.lock_paths_json, []),
            expires_at: row.lock_expires_at,
          }
        : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  _formatMessage(row) {
    return {
      id: row.id,
      topic_id: row.topic_id,
      round: row.round,
      sender_role: row.sender_role,
      sender_id: row.sender_id,
      msg_type: row.msg_type,
      summary: row.summary,
      body: row.body,
      structured: safeJsonParse(row.structured_json, {}),
      artifacts: safeJsonParse(row.artifacts_json, []),
      created_at: row.created_at,
    };
  }

  _assertAgentCanAdvance(row) {
    if (row.status === 'PAUSED_MAX_ROUNDS') {
      throw new BoardGuardError(
        'MAX_ROUNDS_REACHED',
        `Topic '${row.id}' reached its hard round limit (${row.current_round}/${row.max_rounds}). STOP working and wait for human_intervene (extend, approve, or close).`,
        { current_round: row.current_round, max_rounds: row.max_rounds, status: row.status }
      );
    }
    if (row.status === 'ESCALATED_TO_HUMAN') {
      throw new BoardGuardError(
        'ESCALATED_TO_HUMAN',
        `Topic '${row.id}' is ESCALATED_TO_HUMAN (${row.human_paused_reason || `consecutive_rejects=${row.consecutive_rejects}/${row.max_stalled_rounds}`}). STOP working and wait for human_intervene.`,
        { status: row.status, consecutive_rejects: row.consecutive_rejects }
      );
    }
    if (row.status === 'SCOPING') {
      throw new BoardGuardError(
        'SCOPING_IN_PROGRESS',
        `Topic '${row.id}' is still in Phase-0 SCOPING. Submit and confirm scope before agent execution turns.`,
        { status: row.status }
      );
    }
    if (row.status === 'WAITING_SCOPE_CONFIRM') {
      throw new BoardGuardError(
        'WAITING_SCOPE_CONFIRM',
        `Topic '${row.id}' is waiting for human confirmation of the frozen scope/contract before coding starts.`,
        { status: row.status }
      );
    }
    if (row.status === 'APPROVED' || row.status === 'CLOSED') {
      throw new BoardGuardError(
        'TOPIC_TERMINAL',
        `Topic '${row.id}' is already '${row.status}'. No further agent turns allowed unless human reopens it.`,
        { status: row.status }
      );
    }
    if (row.current_round >= row.max_rounds) {
      throw new BoardGuardError(
        'MAX_ROUNDS_REACHED',
        `Topic '${row.id}' already consumed ${row.current_round}/${row.max_rounds} rounds. Wait for human_intervene.`,
        { current_round: row.current_round, max_rounds: row.max_rounds }
      );
    }
  }

  _insertMessage({
    topic_id,
    round,
    sender_role,
    sender_id = '',
    msg_type,
    summary,
    body = '',
    structured = {},
    artifacts = [],
  }) {
    const ts = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO messages
         (topic_id, round, sender_role, sender_id, msg_type, summary, body, structured_json, artifacts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        topic_id,
        round,
        sender_role,
        sender_id,
        msg_type,
        summary,
        body,
        JSON.stringify(structured),
        JSON.stringify(artifacts),
        ts
      );
    return Number(res.lastInsertRowid);
  }

  _insertDecision(topic_id, kind, content, created_by) {
    const trimmed = String(content || '').trim();
    if (!trimmed) return null;
    const existing = this.db
      .prepare('SELECT id FROM decisions_log WHERE topic_id = ? AND kind = ? AND content = ?')
      .get(topic_id, kind, trimmed);
    if (existing) return existing.id;
    const res = this.db
      .prepare(
        `INSERT INTO decisions_log (topic_id, kind, content, created_by, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(topic_id, kind, trimmed, created_by, nowIso());
    return Number(res.lastInsertRowid);
  }

  // ---------- Multi-host role bindings (PocketAgents sessions) ----------

  bindRoleSession({
    workspace_key = 'default',
    role,
    host_id,
    host_name = '',
    agent_id,
    session_title = '',
    harness = '',
    cwd = '',
  }) {
    const cleanRole = String(role || '').trim().toLowerCase();
    if (!['pm', 'builder', 'verifier', 'gatekeeper'].includes(cleanRole)) {
      throw new BoardGuardError(
        'INVALID_ROLE',
        "role must be 'pm', 'builder', 'verifier', or 'gatekeeper'."
      );
    }
    if (!host_id || !agent_id) {
      throw new BoardGuardError('INVALID_INPUT', 'host_id and agent_id are required.');
    }
    const ws = String(workspace_key || 'default').trim().toLowerCase() || 'default';
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO role_bindings
         (workspace_key, role, host_id, host_name, agent_id, session_title, harness, cwd, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_key, role) DO UPDATE SET
           host_id = excluded.host_id,
           host_name = excluded.host_name,
           agent_id = excluded.agent_id,
           session_title = excluded.session_title,
           harness = excluded.harness,
           cwd = excluded.cwd,
           updated_at = excluded.updated_at`
      )
      .run(ws, cleanRole, host_id, host_name, agent_id, session_title, harness, cwd, ts);

    return this.getRoleBindings(ws);
  }

  getRoleBindings(workspace_key = 'default') {
    const ws = String(workspace_key || 'default').trim().toLowerCase() || 'default';
    const rows = this.db
      .prepare('SELECT * FROM role_bindings WHERE workspace_key = ? ORDER BY role ASC')
      .all(ws);
    const map = {};
    for (const r of rows) {
      map[r.role] = {
        workspace_key: r.workspace_key,
        role: r.role,
        host_id: r.host_id,
        host_name: r.host_name,
        agent_id: r.agent_id,
        session_title: r.session_title,
        harness: r.harness,
        cwd: r.cwd,
        updated_at: r.updated_at,
      };
    }
    return map;
  }

  getAllRoleBindings() {
    const rows = this.db
      .prepare('SELECT * FROM role_bindings ORDER BY workspace_key ASC, role ASC')
      .all();
    const byWs = {};
    for (const r of rows) {
      if (!byWs[r.workspace_key]) byWs[r.workspace_key] = {};
      byWs[r.workspace_key][r.role] = {
        workspace_key: r.workspace_key,
        role: r.role,
        host_id: r.host_id,
        host_name: r.host_name,
        agent_id: r.agent_id,
        session_title: r.session_title,
        harness: r.harness,
        cwd: r.cwd,
        updated_at: r.updated_at,
      };
    }
    return byWs;
  }

  findRoleBySession(host_id, agent_id, workspace_key = '') {
    if (!host_id || !agent_id) return null;
    const rows = workspace_key
      ? this.db
          .prepare(
            'SELECT * FROM role_bindings WHERE workspace_key = ? AND host_id = ? AND agent_id = ?'
          )
          .all(String(workspace_key).trim().toLowerCase(), host_id, agent_id)
      : this.db
          .prepare('SELECT * FROM role_bindings WHERE host_id = ? AND agent_id = ?')
          .all(host_id, agent_id);
    if (rows.length > 0) return rows[0];
    // Suffix match for bare UUID agentIds vs prefixed agentIds
    const all = workspace_key
      ? this.db
          .prepare('SELECT * FROM role_bindings WHERE workspace_key = ? AND host_id = ?')
          .all(String(workspace_key).trim().toLowerCase(), host_id)
      : this.db.prepare('SELECT * FROM role_bindings WHERE host_id = ?').all(host_id);
    return (
      all.find(
        (r) =>
          r.agent_id === agent_id ||
          r.agent_id.endsWith(`:${agent_id}`) ||
          String(agent_id).endsWith(`:${r.agent_id}`)
      ) || null
    );
  }

  // ---------- Topics & Phase 0 Scoping ----------

  listTopics(statusFilter = null, workspaceKey = '') {
    const ws = String(workspaceKey || '').trim().toLowerCase();
    if (statusFilter && ws) {
      return this.db
        .prepare(
          'SELECT * FROM topics WHERE status = ? AND workspace_key = ? ORDER BY updated_at DESC'
        )
        .all(statusFilter, ws)
        .map((r) => this._formatTopic(r));
    }
    if (ws) {
      return this.db
        .prepare('SELECT * FROM topics WHERE workspace_key = ? ORDER BY updated_at DESC')
        .all(ws)
        .map((r) => this._formatTopic(r));
    }
    const rows = statusFilter
      ? this.db
          .prepare('SELECT * FROM topics WHERE status = ? ORDER BY updated_at DESC')
          .all(statusFilter)
      : this.db.prepare('SELECT * FROM topics ORDER BY updated_at DESC').all();
    return rows.map((r) => this._formatTopic(r));
  }

  getLatestActiveTopic(workspaceKey = '') {
    const ws = String(workspaceKey || '').trim().toLowerCase();
    const row = ws
      ? this.db
          .prepare(
            `SELECT * FROM topics
             WHERE workspace_key = ? AND status NOT IN ('CLOSED')
             ORDER BY
               CASE status
                 WHEN 'ACTIVE' THEN 0
                 WHEN 'SCOPING' THEN 1
                 WHEN 'WAITING_SCOPE_CONFIRM' THEN 2
                 WHEN 'ESCALATED_TO_HUMAN' THEN 3
                 WHEN 'PAUSED_MAX_ROUNDS' THEN 4
                 ELSE 5
               END ASC,
               updated_at DESC,
               rowid DESC
             LIMIT 1`
          )
          .get(ws)
      : this.db
          .prepare(
            `SELECT * FROM topics
             WHERE status NOT IN ('CLOSED')
             ORDER BY
               CASE status
                 WHEN 'ACTIVE' THEN 0
                 WHEN 'SCOPING' THEN 1
                 WHEN 'WAITING_SCOPE_CONFIRM' THEN 2
                 WHEN 'ESCALATED_TO_HUMAN' THEN 3
                 WHEN 'PAUSED_MAX_ROUNDS' THEN 4
                 ELSE 5
               END ASC,
               updated_at DESC,
               rowid DESC
             LIMIT 1`
          )
          .get();
    return row ? this._formatTopic(row) : null;
  }

  getLatestOpenTopic(workspaceKey = '') {
    const ws = String(workspaceKey || '').trim().toLowerCase();
    const row = ws
      ? this.db
          .prepare(
            `SELECT * FROM topics
             WHERE workspace_key = ? AND status NOT IN ('CLOSED', 'APPROVED')
             ORDER BY
               CASE status
                 WHEN 'ACTIVE' THEN 0
                 WHEN 'SCOPING' THEN 1
                 WHEN 'WAITING_SCOPE_CONFIRM' THEN 2
                 WHEN 'ESCALATED_TO_HUMAN' THEN 3
                 WHEN 'PAUSED_MAX_ROUNDS' THEN 4
                 ELSE 5
               END ASC,
               updated_at DESC,
               rowid DESC
             LIMIT 1`
          )
          .get(ws)
      : this.db
          .prepare(
            `SELECT * FROM topics
             WHERE status NOT IN ('CLOSED', 'APPROVED')
             ORDER BY
               CASE status
                 WHEN 'ACTIVE' THEN 0
                 WHEN 'SCOPING' THEN 1
                 WHEN 'WAITING_SCOPE_CONFIRM' THEN 2
                 WHEN 'ESCALATED_TO_HUMAN' THEN 3
                 WHEN 'PAUSED_MAX_ROUNDS' THEN 4
                 ELSE 5
               END ASC,
               updated_at DESC,
               rowid DESC
             LIMIT 1`
          )
          .get();
    return row ? this._formatTopic(row) : null;
  }

  createScopingTopic({
    topic_id,
    title,
    repo = '',
    workspace_key = 'default',
    goal,
    max_rounds = 10,
    max_stalled_rounds = 3,
    created_by = 'human',
  }) {
    if (!goal || !String(goal).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'goal is required.');
    }
    const cleanTitle = String(title || goal).trim().slice(0, 64);
    const id = topic_id ? validateTopicId(topic_id) : slugify(cleanTitle);
    const safeMaxRounds = clampInt(max_rounds, 1, 50, 10);
    const safeMaxStalled = clampInt(max_stalled_rounds, 1, 20, 3);
    const ws = String(workspace_key || 'default').trim().toLowerCase() || 'default';
    const branch = validateGitBranch(`agent/${id}`);
    const emptyContract = { acceptance_criteria: [], non_goals: [], aesthetic_anchor: '' };

    return this._tx(() => {
      const exists = this.db.prepare('SELECT id FROM topics WHERE id = ?').get(id);
      if (exists) {
        throw new BoardGuardError('TOPIC_EXISTS', `Topic '${id}' already exists.`);
      }
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO topics
           (id, title, repo, goal, contract_json, status, max_rounds, current_round, max_stalled_rounds,
            consecutive_rejects, next_turn_role, git_branch, auto_relay, workspace_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'SCOPING', ?, 0, ?, 0, 'pm', ?, 1, ?, ?, ?)`
        )
        .run(
          id,
          cleanTitle,
          repo.trim(),
          goal.trim(),
          JSON.stringify(emptyContract),
          safeMaxRounds,
          safeMaxStalled,
          branch,
          ws,
          ts,
          ts
        );

      const msgId = this._insertMessage({
        topic_id: id,
        round: 0,
        sender_role: created_by,
        sender_id: created_by,
        msg_type: 'note',
        summary: `New fuzzy goal queued for Phase-0 scoping (max ${safeMaxRounds} rounds)`,
        body: goal.trim(),
      });

      return { topic: this._formatTopic(this._getTopicRow(id)), message_id: msgId };
    });
  }

  submitScopeProposal({
    topic_id,
    sender_id = 'pm',
    title,
    summary,
    acceptance_criteria = [],
    non_goals = [],
    aesthetic_anchor = '',
    git_branch = '',
    body = '',
    auto_confirm = false,
  }) {
    const criteria = (acceptance_criteria || []).map((s) => String(s).trim()).filter(Boolean);
    if (criteria.length === 0) {
      throw new BoardGuardError(
        'CONTRACT_REQUIRED',
        'Scope proposal must include at least 1 concrete, verifiable acceptance criterion.'
      );
    }
    const nonGoals = (non_goals || []).map((s) => String(s).trim()).filter(Boolean);
    if (nonGoals.length === 0) {
      throw new BoardGuardError(
        'NON_GOALS_REQUIRED',
        'Scope proposal must include at least 1 explicit non_goal to bound scope creep.'
      );
    }

    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      if (row.status !== 'SCOPING') {
        throw new BoardGuardError(
          'INVALID_STATE',
          `Cannot submit scope proposal when topic '${topic_id}' is '${row.status}' (must be 'SCOPING').`
        );
      }
      const contract = {
        acceptance_criteria: criteria,
        non_goals: nonGoals,
        aesthetic_anchor: String(aesthetic_anchor || '').trim(),
      };
      const nextStatus = auto_confirm ? 'ACTIVE' : 'WAITING_SCOPE_CONFIRM';
      const nextTurn = auto_confirm ? 'builder' : 'human';
      const branch = validateGitBranch(git_branch, row.git_branch || `agent/${row.id}`);
      const nextTitle = title ? String(title).trim().slice(0, 80) : row.title;

      const msgId = this._insertMessage({
        topic_id,
        round: 0,
        sender_role: 'pm',
        sender_id: String(sender_id || 'pm'),
        msg_type: 'contract',
        summary:
          String(summary || '').trim() ||
          `Proposed contract (${criteria.length} criteria, ${nonGoals.length} non-goals)`,
        body: String(body || '').trim(),
        structured: contract,
      });

      for (const ng of nonGoals) {
        this._insertDecision(topic_id, 'scope_boundary', `NON-GOAL: ${ng}`, sender_id);
      }

      this.db
        .prepare(
          `UPDATE topics
           SET title = ?, contract_json = ?, status = ?, next_turn_role = ?, git_branch = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextTitle, JSON.stringify(contract), nextStatus, nextTurn, branch, nowIso(), topic_id);

      return {
        message_id: msgId,
        notice: auto_confirm
          ? `Contract frozen and topic is ACTIVE. Next turn: builder.`
          : `Scope proposal recorded. Waiting for 1-tap human confirmation before Round 1 starts.`,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }

  confirmScope({ topic_id, message = '', add_non_goals = [], add_criteria = [] }) {
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      if (row.status !== 'WAITING_SCOPE_CONFIRM') {
        throw new BoardGuardError(
          'INVALID_STATE',
          `Cannot confirm scope when topic '${topic_id}' is '${row.status}' (must be 'WAITING_SCOPE_CONFIRM').`
        );
      }
      const contract = safeJsonParse(row.contract_json, {
        acceptance_criteria: [],
        non_goals: [],
        aesthetic_anchor: '',
      });
      for (const ng of add_non_goals || []) {
        const clean = String(ng).trim();
        if (clean && !contract.non_goals.includes(clean)) {
          contract.non_goals.push(clean);
          this._insertDecision(topic_id, 'scope_boundary', `NON-GOAL (human): ${clean}`, 'human');
        }
      }
      for (const ac of add_criteria || []) {
        const clean = String(ac).trim();
        if (clean && !contract.acceptance_criteria.includes(clean)) {
          contract.acceptance_criteria.push(clean);
        }
      }
      if (contract.acceptance_criteria.length === 0) {
        throw new BoardGuardError(
          'CONTRACT_REQUIRED',
          'Cannot confirm scope with 0 acceptance criteria.'
        );
      }
      const msgId = this._insertMessage({
        topic_id,
        round: row.current_round,
        sender_role: 'human',
        sender_id: 'human',
        msg_type: 'decision',
        summary: `Human confirmed frozen scope — starting up to ${row.max_rounds} rounds`,
        body: String(message || '').trim(),
        structured: { action: 'confirm_scope', contract },
      });

      this.db
        .prepare(
          `UPDATE topics
           SET contract_json = ?, status = 'ACTIVE', next_turn_role = 'builder',
               auto_relay = 1, human_paused_reason = '', updated_at = ?
           WHERE id = ?`
        )
        .run(JSON.stringify(contract), nowIso(), topic_id);

      return {
        message_id: msgId,
        notice: `Scope confirmed. Topic '${topic_id}' is ACTIVE (0/${row.max_rounds}). Next turn: builder.`,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }

  createTopic({
    topic_id,
    title,
    repo = '',
    workspace_key = 'default',
    goal,
    acceptance_criteria = [],
    non_goals = [],
    aesthetic_anchor = '',
    git_branch = '',
    max_rounds = 10,
    max_stalled_rounds = 3,
    created_by = 'human',
  }) {
    if (!title || !String(title).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'title is required.');
    }
    if (!goal || !String(goal).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'goal is required.');
    }
    const criteria = (acceptance_criteria || []).map((s) => String(s).trim()).filter(Boolean);
    if (criteria.length === 0) {
      throw new BoardGuardError(
        'CONTRACT_REQUIRED',
        'At least 1 concrete item in acceptance_criteria is required to freeze a contract.'
      );
    }
    const nonGoals = (non_goals || []).map((s) => String(s).trim()).filter(Boolean);
    const id = topic_id ? validateTopicId(topic_id) : slugify(title);
    const safeMaxRounds = clampInt(max_rounds, 1, 50, 10);
    const safeMaxStalled = clampInt(max_stalled_rounds, 1, 20, 3);
    const ws = String(workspace_key || 'default').trim().toLowerCase() || 'default';
    const branch = validateGitBranch(git_branch, `agent/${id}`);
    const contract = {
      acceptance_criteria: criteria,
      non_goals: nonGoals,
      aesthetic_anchor: String(aesthetic_anchor || '').trim(),
    };

    return this._tx(() => {
      const exists = this.db.prepare('SELECT id FROM topics WHERE id = ?').get(id);
      if (exists) {
        throw new BoardGuardError('TOPIC_EXISTS', `Topic '${id}' already exists.`);
      }
      const ts = nowIso();
      this.db
        .prepare(
          `INSERT INTO topics
           (id, title, repo, goal, contract_json, status, max_rounds, current_round, max_stalled_rounds,
            consecutive_rejects, next_turn_role, git_branch, auto_relay, workspace_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, 0, ?, 0, 'builder', ?, 1, ?, ?, ?)`
        )
        .run(
          id,
          title.trim(),
          repo.trim(),
          goal.trim(),
          JSON.stringify(contract),
          safeMaxRounds,
          safeMaxStalled,
          branch,
          ws,
          ts,
          ts
        );

      const msgId = this._insertMessage({
        topic_id: id,
        round: 0,
        sender_role: created_by,
        sender_id: created_by,
        msg_type: 'contract',
        summary: `Frozen contract (${criteria.length} criteria, ${nonGoals.length} non-goals, max ${safeMaxRounds} rounds)`,
        body: goal.trim(),
        structured: contract,
      });

      for (const ng of nonGoals) {
        this._insertDecision(id, 'scope_boundary', `NON-GOAL: ${ng}`, created_by);
      }

      return {
        topic: this._formatTopic(this._getTopicRow(id)),
        message_id: msgId,
      };
    });
  }

  readBoard({ topic_id, since_id = 0, limit = 30, workspace_key = '' } = {}) {
    if (!topic_id) {
      return { topics: this.listTopics(null, workspace_key) };
    }
    const row = this._getTopicRow(topic_id);
    const safeLimit = clampInt(limit, 1, 200, 30);
    const safeSince = Math.max(0, Number.parseInt(since_id, 10) || 0);

    const msgRows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE topic_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(topic_id, safeSince, safeLimit);

    const decisions = this.db
      .prepare('SELECT * FROM decisions_log WHERE topic_id = ? ORDER BY id ASC')
      .all(topic_id);

    return {
      topic: this._formatTopic(row),
      decisions,
      messages: msgRows.map((m) => this._formatMessage(m)),
    };
  }

  setAutoRelay({ topic_id, enabled, reason = '' }) {
    return this._tx(() => {
      this._getTopicRow(topic_id);
      this.db
        .prepare(
          `UPDATE topics SET auto_relay = ?, human_paused_reason = ?, updated_at = ? WHERE id = ?`
        )
        .run(enabled ? 1 : 0, enabled ? '' : String(reason || '').trim(), nowIso(), topic_id);
      return this._formatTopic(this._getTopicRow(topic_id));
    });
  }

  acquireLease({ topic_id, holder, paths = [], ttl_minutes = 20, force = false }) {
    if (!holder || !String(holder).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'holder is required.');
    }
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      const leaseActive =
        row.locked_by && row.lock_expires_at && new Date(row.lock_expires_at).getTime() > Date.now();
      if (leaseActive && row.locked_by !== holder && !force) {
        throw new BoardGuardError(
          'LEASE_CONFLICT',
          `Topic '${topic_id}' edit lease is currently held by '${row.locked_by}' until ${row.lock_expires_at}. Wait for release or handoff.`,
          {
            locked_by: row.locked_by,
            lock_paths: safeJsonParse(row.lock_paths_json, []),
            lock_expires_at: row.lock_expires_at,
          }
        );
      }
      const ttl = clampInt(ttl_minutes, 1, 120, 20);
      const expiresAt = new Date(Date.now() + ttl * 60 * 1000).toISOString();
      this.db
        .prepare(
          `UPDATE topics
           SET locked_by = ?, lock_paths_json = ?, lock_expires_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(holder.trim(), JSON.stringify(paths || []), expiresAt, nowIso(), topic_id);

      return this._formatTopic(this._getTopicRow(topic_id));
    });
  }

  releaseLease({ topic_id, holder = '', force = false }) {
    const cleanHolder = String(holder || '').trim();
    if (!force && !cleanHolder) {
      throw new BoardGuardError(
        'INVALID_INPUT',
        'holder is required to release an edit lease.'
      );
    }
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      if (row.locked_by && row.locked_by !== cleanHolder && !force) {
        throw new BoardGuardError(
          'LEASE_NOT_OWNER',
          `Cannot release lease owned by '${row.locked_by}' as '${cleanHolder}'.`
        );
      }
      this.db
        .prepare(
          `UPDATE topics
           SET locked_by = NULL, lock_paths_json = '[]', lock_expires_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nowIso(), topic_id);
      return this._formatTopic(this._getTopicRow(topic_id));
    });
  }

  submitHandoff({
    topic_id,
    sender_id = 'builder',
    summary,
    body = '',
    changed_files = [],
    commit_sha = '',
    git_branch = '',
    verification_hint = '',
    build_status = 'unknown',
    artifacts = [],
    enforce_code_delta = false,
  }) {
    if (!summary || !String(summary).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'summary is required for submit_handoff.');
    }
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      this._assertAgentCanAdvance(row);
      if (row.next_turn_role && row.next_turn_role !== 'builder') {
        throw new BoardGuardError(
          'WRONG_TURN_ROLE',
          `Cannot submit_handoff when next_turn_role is '${row.next_turn_role}'. Wait for '${row.next_turn_role}' to finish.`
        );
      }

      const cleanFiles = (changed_files || []).map((f) => String(f).trim()).filter(Boolean);
      const cleanCommit = String(commit_sha || '').trim();
      const cleanBranch = validateGitBranch(git_branch, row.git_branch || '');

      // Anti-spin check: detect talk-only or duplicate-commit handoffs
      const sameCommit = Boolean(cleanCommit && row.last_commit_sha && cleanCommit === row.last_commit_sha);
      const noFiles = cleanFiles.length === 0;
      const isNoProgress = sameCommit || (enforce_code_delta && noFiles && !cleanCommit);

      const nextRound = row.current_round + 1;
      const nextNoProgressStreak = isNoProgress ? (row.no_progress_streak || 0) + 1 : 0;
      const hitLimit = nextRound >= row.max_rounds;
      const hitNoProgressBreaker = nextNoProgressStreak >= 2;

      let nextStatus = 'ACTIVE';
      let nextTurnRole = 'verifier';
      let pausedReason = '';
      let notice = `Handoff recorded at round ${nextRound}/${row.max_rounds}. Next turn: verifier.`;

      if (hitLimit) {
        nextStatus = 'PAUSED_MAX_ROUNDS';
        nextTurnRole = 'human';
        pausedReason = `Reached hard limit (${nextRound}/${row.max_rounds})`;
        notice = `Handoff recorded, and topic hit hard limit (${nextRound}/${row.max_rounds}). Status -> PAUSED_MAX_ROUNDS.`;
      } else if (hitNoProgressBreaker) {
        nextStatus = 'ESCALATED_TO_HUMAN';
        nextTurnRole = 'human';
        pausedReason = sameCommit
          ? `Builder repeated identical commit ${cleanCommit} twice without new changes`
          : 'Builder submitted 2 consecutive handoffs with zero code delta';
        notice = `Anti-spin breaker triggered: ${pausedReason}. Status -> ESCALATED_TO_HUMAN.`;
      } else if (isNoProgress) {
        notice = `Warning: no new commit/files detected (no_progress_streak=1/2). Next turn: verifier (next empty handoff will escalate to human).`;
      }

      const msgId = this._insertMessage({
        topic_id,
        round: nextRound,
        sender_role: 'builder',
        sender_id: String(sender_id || 'builder'),
        msg_type: 'handoff',
        summary: summary.trim(),
        body: String(body || '').trim(),
        structured: {
          changed_files: cleanFiles,
          commit_sha: cleanCommit,
          git_branch: cleanBranch,
          verification_hint: String(verification_hint || '').trim(),
          build_status: String(build_status || 'unknown'),
          no_progress_detected: isNoProgress,
        },
        artifacts: artifacts || [],
      });

      this.db
        .prepare(
          `UPDATE topics
           SET current_round = ?, status = ?, next_turn_role = ?,
               git_branch = ?, last_commit_sha = ?, no_progress_streak = ?,
               human_paused_reason = ?,
               locked_by = NULL, lock_paths_json = '[]', lock_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextRound,
          nextStatus,
          nextTurnRole,
          cleanBranch,
          cleanCommit || row.last_commit_sha || '',
          nextNoProgressStreak,
          pausedReason,
          nowIso(),
          topic_id
        );

      return {
        message_id: msgId,
        notice,
        no_progress_detected: isNoProgress,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }

  submitReview({
    topic_id,
    sender_id = 'verifier',
    verdict,
    summary,
    body = '',
    issues = [],
    screenshots = [],
    passed_items = [],
    enable_plateau_breaker = false,
  }) {
    if (!['approve', 'request_changes'].includes(verdict)) {
      throw new BoardGuardError('INVALID_VERDICT', "verdict must be 'approve' or 'request_changes'.");
    }
    if (!summary || !String(summary).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'summary is required for submit_review.');
    }

    const normalizedIssues = (issues || []).map((iss, idx) => {
      const sev = String(iss.severity || '').toUpperCase();
      if (!['P0', 'P1', 'P2'].includes(sev)) {
        throw new BoardGuardError(
          'INVALID_SEVERITY',
          `Issue #${idx + 1} must have severity 'P0', 'P1', or 'P2'.`
        );
      }
      const title = String(iss.title || '').trim();
      if (!title) {
        throw new BoardGuardError('INVALID_ISSUE', `Issue #${idx + 1} is missing a title.`);
      }
      const evidence = String(iss.evidence || '').trim();
      if ((sev === 'P0' || sev === 'P1') && evidence.length < 8) {
        throw new BoardGuardError(
          'EVIDENCE_REQUIRED',
          `Issue #${idx + 1} (${sev}: "${title}") is missing concrete evidence (>= 8 chars: repro steps, screenshot path, console error, or failing test output). Hand-wavy feedback is rejected by protocol.`
        );
      }
      return {
        severity: sev,
        title,
        evidence,
        contract_ref: String(iss.contract_ref || '').trim(),
        location: String(iss.location || '').trim(),
      };
    });

    const p0Count = normalizedIssues.filter((i) => i.severity === 'P0').length;
    const p1Count = normalizedIssues.filter((i) => i.severity === 'P1').length;
    const p2Count = normalizedIssues.filter((i) => i.severity === 'P2').length;
    const blockingIssues = normalizedIssues.filter((i) => i.severity === 'P0' || i.severity === 'P1');
    const blockingCount = blockingIssues.length;

    if (verdict === 'request_changes' && blockingCount === 0) {
      throw new BoardGuardError(
        'P2_CANNOT_BLOCK',
        `Protocol violation: verdict='request_changes' is NOT allowed with 0 P0 and 0 P1 issues (found ${p2Count} P2 nits). P2 items are non-blocking — submit verdict='approve' with P2 notes, or provide an evidence-backed P0/P1 contract violation.`
      );
    }

    if (verdict === 'approve' && p0Count > 0) {
      throw new BoardGuardError(
        'P0_BLOCKS_APPROVAL',
        `Cannot approve while ${p0Count} P0 blocker(s) are listed. Use verdict='request_changes' instead.`
      );
    }

    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      this._assertAgentCanAdvance(row);
      if (row.next_turn_role && row.next_turn_role !== 'verifier') {
        throw new BoardGuardError(
          'WRONG_TURN_ROLE',
          `Cannot submit_review when next_turn_role is '${row.next_turn_role}'. Builder cannot self-review or self-approve.`
        );
      }

      const nextRound = row.current_round + 1;
      const lockedIds = [];
      for (const item of passed_items || []) {
        const id = this._insertDecision(topic_id, 'locked_pass', item, sender_id);
        if (id) lockedIds.push(id);
      }

      const currentFps = blockingIssues.map((i) => normalizeFingerprint(i.title, i.location));
      const prevFps = safeJsonParse(row.last_issue_fps_json, []);
      const prevBlockingCount = row.last_blocking_count ?? -1;

      const repeatedFps = currentFps.filter((fp) => prevFps.includes(fp));
      const didNotConverge =
        prevBlockingCount >= 0 &&
        blockingCount >= prevBlockingCount &&
        (repeatedFps.length > 0 || blockingCount > prevBlockingCount);

      const msgId = this._insertMessage({
        topic_id,
        round: nextRound,
        sender_role: 'verifier',
        sender_id: String(sender_id || 'verifier'),
        msg_type: 'review',
        summary: summary.trim(),
        body: String(body || '').trim(),
        structured: {
          verdict,
          counts: { P0: p0Count, P1: p1Count, P2: p2Count },
          issues: normalizedIssues,
          passed_items: passed_items || [],
          repeated_issues: repeatedFps,
          delta_from_prev: prevBlockingCount >= 0 ? blockingCount - prevBlockingCount : null,
        },
        artifacts: screenshots || [],
      });

      let nextStatus = 'ACTIVE';
      let nextTurnRole = 'builder';
      let nextConsecutiveRejects = row.consecutive_rejects;
      let nextPlateauStreak = row.plateau_streak || 0;
      let pausedReason = '';
      let notice = '';

      if (verdict === 'approve') {
        nextStatus = 'APPROVED';
        nextTurnRole = 'human';
        nextConsecutiveRejects = 0;
        nextPlateauStreak = 0;
        notice = `Approved at round ${nextRound}/${row.max_rounds} (${p2Count} non-blocking P2 notes logged). Ready for human final check.`;
      } else {
        const isHealthyConvergence =
          enable_plateau_breaker && prevBlockingCount > 0 && blockingCount < prevBlockingCount && repeatedFps.length === 0;
        // When plateau breaker is enabled and blocking issues are strictly decreasing without repeating,
        // avoid falsely tripping consecutive_rejects on healthy multi-round convergence (e.g. 5 -> 3 -> 1).
        nextConsecutiveRejects = isHealthyConvergence ? 1 : row.consecutive_rejects + 1;
        nextPlateauStreak = didNotConverge ? nextPlateauStreak + 1 : 0;

        if (nextRound >= row.max_rounds) {
          nextStatus = 'PAUSED_MAX_ROUNDS';
          nextTurnRole = 'human';
          pausedReason = `Reached hard round limit (${nextRound}/${row.max_rounds})`;
          notice = `Changes requested (${p0Count} P0, ${p1Count} P1), and hard round limit reached (${nextRound}/${row.max_rounds}). Status -> PAUSED_MAX_ROUNDS.`;
        } else if (enable_plateau_breaker && nextPlateauStreak >= 2) {
          nextStatus = 'ESCALATED_TO_HUMAN';
          nextTurnRole = 'human';
          pausedReason = `Zero-progress plateau detected: blocking issues (${blockingCount}) failed to decrease across consecutive rounds${repeatedFps.length ? ` (repeated: ${repeatedFps[0]})` : ''}`;
          notice = `Early plateau breaker triggered: ${pausedReason}. Status -> ESCALATED_TO_HUMAN.`;
        } else if (nextConsecutiveRejects >= row.max_stalled_rounds) {
          nextStatus = 'ESCALATED_TO_HUMAN';
          nextTurnRole = 'human';
          pausedReason = `${nextConsecutiveRejects} consecutive rejections reached limit (${row.max_stalled_rounds})`;
          notice = `Stall circuit breaker triggered: ${pausedReason}. Status -> ESCALATED_TO_HUMAN.`;
        } else {
          nextStatus = 'ACTIVE';
          nextTurnRole = 'builder';
          notice = `Changes requested at round ${nextRound}/${row.max_rounds} (${p0Count} P0, ${p1Count} P1, ${p2Count} P2). Consecutive rejects: ${nextConsecutiveRejects}/${row.max_stalled_rounds}. Next turn: builder.`;
        }
      }

      this.db
        .prepare(
          `UPDATE topics
           SET current_round = ?, status = ?, consecutive_rejects = ?, next_turn_role = ?,
               last_blocking_count = ?, last_issue_fps_json = ?, plateau_streak = ?,
               human_paused_reason = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextRound,
          nextStatus,
          nextConsecutiveRejects,
          nextTurnRole,
          verdict === 'approve' ? 0 : blockingCount,
          JSON.stringify(verdict === 'approve' ? [] : currentFps),
          nextPlateauStreak,
          pausedReason,
          nowIso(),
          topic_id
        );

      return {
        message_id: msgId,
        locked_decision_ids: lockedIds,
        repeated_issues: repeatedFps,
        notice,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }

  postRuling({
    topic_id,
    sender_id = 'gatekeeper',
    summary,
    body = '',
    next_turn_role = 'builder',
    dismissed_issues = [],
    approved_scope_notes = [],
    reset_stall_counter = false,
  }) {
    if (!summary || !String(summary).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'summary is required for post_ruling.');
    }
    if (!['builder', 'verifier', 'human'].includes(next_turn_role)) {
      throw new BoardGuardError('INVALID_ROLE', "next_turn_role must be 'builder', 'verifier', or 'human'.");
    }
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      this._assertAgentCanAdvance(row);

      const nextRound = row.current_round + 1;
      const hitLimit = nextRound >= row.max_rounds;
      const nextStatus =
        next_turn_role === 'human'
          ? 'ESCALATED_TO_HUMAN'
          : hitLimit
            ? 'PAUSED_MAX_ROUNDS'
            : 'ACTIVE';
      const effectiveNextRole = hitLimit ? 'human' : next_turn_role;
      const nextRejects = reset_stall_counter ? 0 : row.consecutive_rejects;

      for (const note of approved_scope_notes || []) {
        this._insertDecision(topic_id, 'scope_boundary', note, sender_id);
      }

      const msgId = this._insertMessage({
        topic_id,
        round: nextRound,
        sender_role: 'gatekeeper',
        sender_id: String(sender_id || 'gatekeeper'),
        msg_type: 'ruling',
        summary: summary.trim(),
        body: String(body || '').trim(),
        structured: {
          dismissed_issues: dismissed_issues || [],
          approved_scope_notes: approved_scope_notes || [],
          next_turn_role: effectiveNextRole,
        },
      });

      this.db
        .prepare(
          `UPDATE topics
           SET current_round = ?, status = ?, consecutive_rejects = ?, next_turn_role = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextRound, nextStatus, nextRejects, effectiveNextRole, nowIso(), topic_id);

      return {
        message_id: msgId,
        notice: hitLimit
          ? `Ruling recorded and hard round limit reached (${nextRound}/${row.max_rounds}). Status -> PAUSED_MAX_ROUNDS.`
          : `Ruling recorded at round ${nextRound}/${row.max_rounds}. Next turn: ${effectiveNextRole}.`,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }

  lockDecision({ topic_id, kind = 'lesson', content, created_by = 'agent' }) {
    if (!['locked_pass', 'scope_boundary', 'lesson'].includes(kind)) {
      throw new BoardGuardError(
        'INVALID_KIND',
        "kind must be 'locked_pass', 'scope_boundary', or 'lesson'."
      );
    }
    if (!content || !String(content).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'content is required.');
    }
    return this._tx(() => {
      this._getTopicRow(topic_id);
      const id = this._insertDecision(topic_id, kind, content, created_by);
      return { decision_id: id, topic_id, kind, content: content.trim() };
    });
  }

  escalateToHuman({ topic_id, sender_role = 'agent', sender_id = '', reason, options = [] }) {
    if (!reason || !String(reason).trim()) {
      throw new BoardGuardError('INVALID_INPUT', 'reason is required for escalate_to_human.');
    }
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      if (row.status === 'APPROVED' || row.status === 'CLOSED') {
        throw new BoardGuardError(
          'TOPIC_TERMINAL',
          `Topic '${row.id}' is already '${row.status}' and cannot be escalated.`
        );
      }
      const msgId = this._insertMessage({
        topic_id,
        round: row.current_round,
        sender_role,
        sender_id: sender_id || sender_role,
        msg_type: 'blocker',
        summary: `Escalated to human: ${reason.trim().slice(0, 120)}`,
        body: reason.trim(),
        structured: { options: options || [] },
      });

      this.db
        .prepare(
          `UPDATE topics
           SET status = 'ESCALATED_TO_HUMAN', next_turn_role = 'human',
               human_paused_reason = ?,
               locked_by = NULL, lock_paths_json = '[]', lock_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        )
        .run(reason.trim().slice(0, 200), nowIso(), topic_id);

      return {
        message_id: msgId,
        notice: `Topic '${topic_id}' paused and escalated to human. Wait for human_intervene.`,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }

  humanIntervene({
    topic_id,
    action,
    message = '',
    extra_rounds = 0,
    next_turn_role = 'builder',
    add_non_goals = [],
    add_criteria = [],
  }) {
    if (!['extend', 'redirect', 'approve', 'close'].includes(action)) {
      throw new BoardGuardError(
        'INVALID_ACTION',
        "action must be 'extend', 'redirect', 'approve', or 'close'."
      );
    }
    return this._tx(() => {
      const row = this._getTopicRow(topic_id);
      const contract = safeJsonParse(row.contract_json, {
        acceptance_criteria: [],
        non_goals: [],
        aesthetic_anchor: '',
      });

      for (const ng of add_non_goals || []) {
        const clean = String(ng).trim();
        if (clean && !contract.non_goals.includes(clean)) {
          contract.non_goals.push(clean);
          this._insertDecision(topic_id, 'scope_boundary', `NON-GOAL (human): ${clean}`, 'human');
        }
      }
      for (const ac of add_criteria || []) {
        const clean = String(ac).trim();
        if (clean && !contract.acceptance_criteria.includes(clean)) {
          contract.acceptance_criteria.push(clean);
        }
      }

      let newMaxRounds = row.max_rounds;
      let newStatus = row.status;
      let newNextRole = row.next_turn_role;
      let newConsecutiveRejects = row.consecutive_rejects;
      let newNoProgress = row.no_progress_streak || 0;
      let newPlateau = row.plateau_streak || 0;
      let newAutoRelay = row.auto_relay ?? 1;

      if (action === 'extend') {
        const add = clampInt(extra_rounds || 4, 1, 20, 4);
        newMaxRounds = Math.min(100, row.max_rounds + add);
        newStatus = 'ACTIVE';
        newConsecutiveRejects = 0;
        newNoProgress = 0;
        newPlateau = 0;
        newAutoRelay = 1;
        newNextRole = ['builder', 'verifier', 'gatekeeper', 'pm'].includes(next_turn_role)
          ? next_turn_role
          : 'builder';
      } else if (action === 'redirect') {
        if (extra_rounds > 0) {
          newMaxRounds = Math.min(100, row.max_rounds + clampInt(extra_rounds, 1, 20, 0));
        } else if (row.current_round >= row.max_rounds) {
          newMaxRounds = Math.min(100, row.max_rounds + 2);
        }
        newStatus = 'ACTIVE';
        newConsecutiveRejects = 0;
        newNoProgress = 0;
        newPlateau = 0;
        newAutoRelay = 1;
        newNextRole = ['builder', 'verifier', 'gatekeeper', 'pm'].includes(next_turn_role)
          ? next_turn_role
          : 'builder';
      } else if (action === 'approve') {
        newStatus = 'APPROVED';
        newConsecutiveRejects = 0;
        newNoProgress = 0;
        newPlateau = 0;
        newNextRole = 'human';
      } else if (action === 'close') {
        newStatus = 'CLOSED';
        newNextRole = 'human';
      }

      const msgId = this._insertMessage({
        topic_id,
        round: row.current_round,
        sender_role: 'human',
        sender_id: 'human',
        msg_type: 'decision',
        summary: `Human ${action}${extra_rounds ? ` (+${newMaxRounds - row.max_rounds} rounds)` : ''}: ${String(message || '(no note)').slice(0, 120)}`,
        body: String(message || '').trim(),
        structured: {
          action,
          new_max_rounds: newMaxRounds,
          next_turn_role: newNextRole,
          add_non_goals,
          add_criteria,
        },
      });

      this.db
        .prepare(
          `UPDATE topics
           SET contract_json = ?, max_rounds = ?, status = ?, consecutive_rejects = ?, next_turn_role = ?,
               no_progress_streak = ?, plateau_streak = ?, auto_relay = ?, human_paused_reason = '',
               locked_by = NULL, lock_paths_json = '[]', lock_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          JSON.stringify(contract),
          newMaxRounds,
          newStatus,
          newConsecutiveRejects,
          newNextRole,
          newNoProgress,
          newPlateau,
          newAutoRelay,
          nowIso(),
          topic_id
        );

      return {
        message_id: msgId,
        notice: `Human action '${action}' applied. Status=${newStatus}, rounds=${row.current_round}/${newMaxRounds}, next_turn=${newNextRole}.`,
        topic: this._formatTopic(this._getTopicRow(topic_id)),
      };
    });
  }
}
