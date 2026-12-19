import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/mcp-server.mjs');

function createStdioMcpClient(dbPath) {
  const proc = spawn(process.execPath, ['--no-warnings', SERVER_PATH], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AGENT_BOARD_DB: dbPath },
  });
  let nextId = 1;
  const pending = new Map();
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  return {
    async connect() {
      const init = await request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'e2e-zero-dep-client', version: '0.3.0' },
      });
      notify('notifications/initialized', {});
      return init;
    },
    listTools: () => request('tools/list'),
    callTool: ({ name, arguments: args }) => request('tools/call', { name, arguments: args }),
    async close() {
      rl.close();
      proc.stdin.end();
      await new Promise((r) => proc.once('exit', r));
    },
  };
}

test('MCP stdio server lists tools and enforces round limit + P2 rule over JSON-RPC (zero-dep)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-e2e-'));
  const dbPath = path.join(dir, 'board.db');
  const client = createStdioMcpClient(dbPath);

  try {
    const init = await client.connect();
    assert.equal(init.serverInfo.name, 'pocketagents-plugin-relay');

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'acquire_lease',
      'create_topic',
      'escalate_to_human',
      'lock_decision',
      'post_ruling',
      'read_board',
      'record_ui_session',
      'release_lease',
      'submit_handoff',
      'submit_review',
    ]);
    assert.equal(names.includes('human_intervene'), false, 'human_intervene must not be exposed to AI over MCP');

    // Calling removed human_intervene over MCP MUST fail
    await assert.rejects(
      () =>
        client.callTool({
          name: 'human_intervene',
          arguments: { topic_id: 'demo-e2e', action: 'approve' },
        }),
      /Unknown tool/
    );

    // 1. Create a 2-round topic to test hard limit over MCP
    const createRes = await client.callTool({
      name: 'create_topic',
      arguments: {
        topic_id: 'demo-e2e',
        title: 'Demo App E2E Smoke',
        repo: 'owner/demo-app',
        goal: 'Test MCP blackboard flow over stdio.',
        acceptance_criteria: ['Build passes with zero errors'],
        non_goals: ['Do not change auth logic'],
        max_rounds: 2,
      },
    });
    assert.equal(createRes.isError, undefined);
    const createPayload = JSON.parse(createRes.content[0].text);
    assert.equal(createPayload.tool, 'create_topic');
    assert.equal(createPayload.status, 'ACTIVE');
    assert.equal(createPayload.task_id, 'demo-e2e');
    assert.equal(createPayload.next_action, 'next_turn:builder');

    // Verify MCP acquire_lease / release_lease CANNOT force-break another agent's lease
    const leaseOk = await client.callTool({
      name: 'acquire_lease',
      arguments: { topic_id: 'demo-e2e', holder: 'builder-1', paths: ['src/App.tsx'] },
    });
    assert.equal(leaseOk.isError, undefined);
    const leaseBreakAttempt = await client.callTool({
      name: 'acquire_lease',
      arguments: { topic_id: 'demo-e2e', holder: 'intruder', force: true },
    });
    assert.equal(leaseBreakAttempt.isError, true);
    assert.match(leaseBreakAttempt.content[0].text, /LEASE_CONFLICT/);
    const releaseBreakAttempt = await client.callTool({
      name: 'release_lease',
      arguments: { topic_id: 'demo-e2e', holder: 'intruder', force: true },
    });
    assert.equal(releaseBreakAttempt.isError, true);
    assert.match(releaseBreakAttempt.content[0].text, /LEASE_NOT_OWNER/);
    const releaseMissingHolder = await client.callTool({
      name: 'release_lease',
      arguments: { topic_id: 'demo-e2e' },
    });
    assert.equal(releaseMissingHolder.isError, true);
    assert.match(releaseMissingHolder.content[0].text, /INVALID_INPUT/);

    // 2. Round 1: Builder handoff
    const h1 = await client.callTool({
      name: 'submit_handoff',
      arguments: {
        topic_id: 'demo-e2e',
        summary: 'Adjusted card spacing',
        changed_files: ['src/App.tsx'],
        build_status: 'build passed',
      },
    });
    assert.equal(h1.isError, undefined);

    // 3. Verifier tries P2-only block -> MUST return isError: true
    const badReview = await client.callTool({
      name: 'submit_review',
      arguments: {
        topic_id: 'demo-e2e',
        verdict: 'request_changes',
        summary: 'Nitpick only',
        issues: [{ severity: 'P2', title: 'Prefer camelCase', evidence: '' }],
      },
    });
    assert.equal(badReview.isError, true);
    assert.match(badReview.content[0].text, /P2_CANNOT_BLOCK/);

    // 4. Round 2: Verifier valid P1 rejection -> hits max_rounds=2 -> PAUSED_MAX_ROUNDS
    const r2 = await client.callTool({
      name: 'submit_review',
      arguments: {
        topic_id: 'demo-e2e',
        verdict: 'request_changes',
        summary: 'Overflow on 390px viewport',
        issues: [
          {
            severity: 'P1',
            title: 'Horizontal scrollbar at 390px',
            evidence: 'Screenshot /tmp/demo-390.png shows 24px horizontal overflow on Home card',
            contract_ref: 'AC-1',
          },
        ],
      },
    });
    assert.equal(r2.isError, undefined);
    const r2Data = JSON.parse(r2.content[0].text);
    assert.equal(r2Data.topic.status, 'PAUSED_MAX_ROUNDS');

    // 5. Round 3 attempt MUST be blocked by server
    const blocked = await client.callTool({
      name: 'submit_handoff',
      arguments: {
        topic_id: 'demo-e2e',
        summary: 'Should be blocked',
      },
    });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /MAX_ROUNDS_REACHED/);

    // 6. record_ui_session MUST block file:// URLs and eval steps over MCP
    const blockedFileUrl = await client.callTool({
      name: 'record_ui_session',
      arguments: {
        url: 'file:///etc/hosts',
      },
    });
    assert.equal(blockedFileUrl.isError, true);
    assert.match(blockedFileUrl.content[0].text, /Blocked URL protocol/);

    const blockedEval = await client.callTool({
      name: 'record_ui_session',
      arguments: {
        url: 'http://127.0.0.1:9999/',
        steps: [{ action: 'eval', expression: 'document.cookie' }],
      },
    });
    assert.equal(blockedEval.isError, true);
    assert.match(blockedEval.content[0].text, /eval.*disabled/i);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
