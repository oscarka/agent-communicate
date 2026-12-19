#!/usr/bin/env node
/**
 * Local test harness helper allowing the Coordinator (acting as PocketAgents Hub)
 * to feed REAL subagent outputs into the REAL PocketAgents v1.1 plugin HTTP server
 * + SQLite blackboard (data/sandbox-board.db) and capture the exact dispatched
 * next-turn prompt, panel, and notify payloads.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPocketAgentsPluginServer } from '../src/pocketagents-plugin.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SANDBOX_DB = path.resolve(__dirname, '../data/sandbox-board.db');

async function withLivePlugin(dbPath, fn) {
  const dispatches = [];
  const mockHub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && req.url.endsWith('/dispatch')) {
        dispatches.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, dispatched: true, target: body.target }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((r) => mockHub.listen(0, '127.0.0.1', r));
  const hubUrl = `http://127.0.0.1:${mockHub.address().port}`;
  const plugin = createPocketAgentsPluginServer({
    dbPath,
    hubUrl,
    pluginId: 'agent-communicate',
    inboundToken: 'pa_sandbox_token',
    maxRoundsDefault: 6,
  });
  await new Promise((r) => plugin.server.listen(0, '127.0.0.1', r));
  const pluginUrl = `http://127.0.0.1:${plugin.server.address().port}`;

  async function post(endpoint, body) {
    const r = await fetch(`${pluginUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plugin.accessToken}`,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  }

  try {
    return await fn({ plugin, post, dispatches });
  } finally {
    await plugin.close();
    await new Promise((r) => mockHub.close(r));
  }
}

const cmd = process.argv[2];
const payloadPath = process.argv[3];
const dbPath = process.env.SANDBOX_BOARD_DB || DEFAULT_SANDBOX_DB;

if (!cmd) {
  console.error('Usage: relay-cli.mjs <init|task_completed|action|show> [payload.json]');
  process.exit(1);
}

const payload = payloadPath ? JSON.parse(fs.readFileSync(payloadPath, 'utf8')) : {};

const result = await withLivePlugin(dbPath, async ({ plugin, post, dispatches }) => {
  if (cmd === 'start_scoping') {
    const ws = payload.workspace_key;
    plugin.store.bindRoleSession({
      workspace_key: ws,
      role: 'pm',
      host_id: 'sim-mac-c',
      host_name: 'Simulated Mac C (PM)',
      agent_id: `pm-${ws}`,
      session_title: `${ws} PM`,
    });
    plugin.store.bindRoleSession({
      workspace_key: ws,
      role: 'builder',
      host_id: 'sim-mac-a',
      host_name: 'Simulated Mac A (Builder)',
      agent_id: `builder-${ws}`,
      session_title: `${ws} Builder`,
    });
    plugin.store.bindRoleSession({
      workspace_key: ws,
      role: 'verifier',
      host_id: 'sim-mac-b',
      host_name: 'Simulated Mac B (Verifier)',
      agent_id: `verifier-${ws}`,
      session_title: `${ws} Verifier`,
    });
    const resp = await post('/api/action', {
      actionId: 'start_scoping',
      payload: { workspaceKey: ws, repo: payload.repo || ws, maxRounds: payload.max_rounds || 6 },
      inputText: payload.goal,
      hostId: 'sim-mac-c',
      agentId: `pm-${ws}`,
      project: ws,
    });
    const topic = plugin.store.getLatestActiveTopic(ws);
    return { resp, topic, dispatches };
  }

  if (cmd === 'init') {
    const ws = payload.workspace_key;
    plugin.store.bindRoleSession({
      workspace_key: ws,
      role: 'builder',
      host_id: 'sim-mac-a',
      host_name: 'Simulated Mac A (Builder)',
      agent_id: `builder-${ws}`,
      session_title: `${ws} Builder`,
    });
    plugin.store.bindRoleSession({
      workspace_key: ws,
      role: 'verifier',
      host_id: 'sim-mac-b',
      host_name: 'Simulated Mac B (Verifier)',
      agent_id: `verifier-${ws}`,
      session_title: `${ws} Verifier`,
    });
    const created = plugin.store.createTopic({
      topic_id: payload.topic_id,
      title: payload.title,
      repo: payload.repo || ws,
      workspace_key: ws,
      goal: payload.goal,
      acceptance_criteria: payload.acceptance_criteria,
      non_goals: payload.non_goals,
      aesthetic_anchor: payload.aesthetic_anchor || '',
      max_rounds: payload.max_rounds || 6,
      max_stalled_rounds: payload.max_stalled_rounds || 3,
    });
    // Trigger initial dispatch to Builder via resume_auto!
    await post('/api/action', {
      actionId: 'resume_auto',
      payload: { topicId: created.topic.id, workspaceKey: ws },
      project: ws,
    });
    return { topic: created.topic, dispatches };
  }

  if (cmd === 'task_completed') {
    const resp = await post('/api/panel', {
      event: 'task_completed',
      ...payload,
    });
    const topic = payload.triggerMeta?.topicId
      ? plugin.store.readBoard({ topic_id: payload.triggerMeta.topicId, limit: 50 }).topic
      : null;
    return { resp, topic, dispatches };
  }

  if (cmd === 'action') {
    const resp = await post('/api/action', payload);
    return { resp, dispatches };
  }

  if (cmd === 'show') {
    return plugin.store.readBoard({ topic_id: payload.topic_id, limit: 100 });
  }

  throw new Error(`Unknown cmd: ${cmd}`);
});

console.log(JSON.stringify(result, null, 2));
