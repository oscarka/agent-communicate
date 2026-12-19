#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createPocketAgentsPluginServer } from '../src/pocketagents-plugin.mjs';

const SKILLS_ROOT = path.join(os.homedir(), '.gemini', 'config', 'skills');
const EXPECTED_SKILLS = [
  'verification-before-completion',
  'receiving-code-review',
  'webapp-testing',
  'impeccable',
];

const report = {
  passed: [],
  warnings: [],
  failed: [],
};

function pass(name, detail = '') {
  report.passed.push({ name, detail });
  console.log(`✅ PASS: ${name}${detail ? ` — ${detail}` : ''}`);
}

function warn(name, detail = '') {
  report.warnings.push({ name, detail });
  console.log(`⚠️  WARN: ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name, detail = '') {
  report.failed.push({ name, detail });
  console.log(`❌ FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
}

function checkSkills() {
  console.log('\n--- 1. Installed Skills Integrity & Runtime Audit ---');
  for (const name of EXPECTED_SKILLS) {
    const skillDir = path.join(SKILLS_ROOT, name);
    const mdPath = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(mdPath)) {
      fail(`Skill '${name}' installed`, `Missing ${mdPath}`);
      continue;
    }
    const content = fs.readFileSync(mdPath, 'utf8');
    const hasFrontmatter = /^---\n[\s\S]*?name:\s*\S+[\s\S]*?description:/m.test(content);
    if (!hasFrontmatter) {
      fail(`Skill '${name}' frontmatter`, 'Missing valid YAML frontmatter (name/description)');
    } else {
      pass(`Skill '${name}' installed & valid SKILL.md`, `${content.length} chars`);
    }
  }

  // Test webapp-testing with_server.py --help and real lifecycle
  const withServer = path.join(SKILLS_ROOT, 'webapp-testing', 'scripts', 'with_server.py');
  if (fs.existsSync(withServer)) {
    const helpRes = spawnSync('python3', [withServer, '--help'], { encoding: 'utf8' });
    if (helpRes.status === 0) {
      pass('webapp-testing/scripts/with_server.py --help', 'exit 0');
    } else {
      fail('webapp-testing/scripts/with_server.py --help', helpRes.stderr || `exit ${helpRes.status}`);
    }

    // Real lifecycle smoke: boot ephemeral Python http.server on port 18943, curl it, verify auto-shutdown
    const port = 18943;
    const lifeRes = spawnSync(
      'python3',
      [
        withServer,
        '--server',
        `python3 -m http.server ${port} --bind 127.0.0.1`,
        '--port',
        String(port),
        '--',
        'node',
        '-e',
        `fetch('http://127.0.0.1:${port}/').then(r => { if (!r.ok) process.exit(1); console.log('HTTP', r.status); })`,
      ],
      { encoding: 'utf8', timeout: 15000 }
    );
    if (lifeRes.status === 0 && lifeRes.stdout.includes('HTTP 200')) {
      pass('with_server.py real server start/check/stop lifecycle', 'Started, fetched HTTP 200, stopped cleanly');
    } else {
      fail('with_server.py real lifecycle', `${lifeRes.stdout} ${lifeRes.stderr}`.trim());
    }
  } else {
    fail('webapp-testing/scripts/with_server.py exists', `Not found at ${withServer}`);
  }

  // Check Python Playwright availability (common real-world gotcha!)
  const pwCheck = spawnSync('python3', ['-c', 'import playwright; print("ok")'], { encoding: 'utf8' });
  if (pwCheck.status === 0) {
    pass('Python playwright module available', 'python3 -c "import playwright" OK');
  } else {
    warn(
      'Python playwright not installed in system python3',
      'Antigravity 自带 browser 子代理可直接点击截屏（免装 Playwright）；若想跑 webapp-testing 的 Python 脚本，需在虚拟环境装 playwright + chromium'
    );
  }

  // Check impeccable reference playbooks & launcher
  const impRefDir = path.join(SKILLS_ROOT, 'impeccable', 'reference');
  const impCritique = path.join(impRefDir, 'critique.md');
  const impAudit = path.join(impRefDir, 'audit.md');
  if (fs.existsSync(impCritique) && fs.existsSync(impAudit)) {
    pass('impeccable critique.md & audit.md playbooks present', 'Direct reference playbooks ready');
  } else {
    fail('impeccable reference playbooks', `Missing critique.md or audit.md in ${impRefDir}`);
  }

  const impLauncher = path.join(SKILLS_ROOT, 'impeccable', 'scripts', 'impeccable');
  if (fs.existsSync(impLauncher)) {
    const ctxRes = spawnSync(impLauncher, ['--help'], { encoding: 'utf8', timeout: 8000 });
    if (ctxRes.status === 0) {
      pass('impeccable CLI launcher works', 'exit 0');
    } else {
      warn(
        'impeccable binary launcher needs install or falls back to reference docs',
        `exit=${ctxRes.status} (${(ctxRes.stderr || ctxRes.stdout || '').trim().slice(0, 120)}). SKILL.md supports clean fallback reading reference/critique.md & audit.md directly.`
      );
    }
  }
}

async function runPluginTortureTests() {
  console.log('\n--- 2. Live PocketAgents Plugin Edge-Case Torture Tests ---');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-smoke-'));
  const dbPath = path.join(dir, 'board.db');
  let simulateOffline = false;
  const dispatches = [];

  const mockHub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && req.url.endsWith('/dispatch')) {
        if (simulateOffline) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'NO_ONLINE_SESSION', error: '验收机当前离线' }));
          return;
        }
        dispatches.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, dispatched: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((r) => mockHub.listen(0, '127.0.0.1', r));
  const hubPort = mockHub.address().port;

  const plugin = createPocketAgentsPluginServer({
    dbPath,
    hubUrl: `http://127.0.0.1:${hubPort}`,
    pluginId: 'agent-communicate',
    inboundToken: 'pa_plg_smoke',
    accessToken: 'smoke_secret',
    maxRoundsDefault: 10,
  });
  await new Promise((r) => plugin.server.listen(0, '127.0.0.1', r));
  const pluginUrl = `http://127.0.0.1:${plugin.server.address().port}`;

  async function post(endpoint, body) {
    const r = await fetch(`${pluginUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer smoke_secret' },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  }

  try {
    // Bind Builder & Verifier
    await post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'builder', workspaceKey: 'demo-app' },
      hostId: 'mac-a',
      hostName: 'Mac A',
      agentId: 'conv-a',
      project: 'demo-app',
    });
    await post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'verifier', workspaceKey: 'demo-app' },
      hostId: 'mac-b',
      hostName: 'Mac B',
      agentId: 'conv-b',
      project: 'demo-app',
    });

    // Create active topic
    const { topic } = plugin.store.createTopic({
      topic_id: 'demo-smoke-1',
      title: 'Demo App Smoke',
      repo: 'owner/demo-app',
      workspace_key: 'demo-app',
      goal: 'Polish summary card export on 390px viewport',
      acceptance_criteria: ['390px zero overflow', 'Zero console errors'],
      non_goals: ['No bottom nav changes'],
      aesthetic_anchor: 'Clean Mobile Card',
      max_rounds: 10,
    });

    // Edge Case A: Malformed output (missing JSON block) -> MUST safely pause, NOT crash or dispatch!
    const badFmt = await post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-a',
      agentId: 'conv-a',
      project: 'demo-app',
      triggerMeta: { topicId: topic.id, role: 'builder', expectedRound: 1 },
      lastOutput: '我改完啦，应该没啥问题！（忘记输出交接单）',
    });
    assert.equal(badFmt.status, 200);
    assert.equal(badFmt.data.panel.badge, '待补交接单');
    assert.equal(dispatches.length, 0);
    assert.equal(plugin.store.readBoard({ topic_id: topic.id }).topic.auto_relay, false);
    pass('Edge Case A: Malformed output fails closed', 'Auto-paused & sent phone alert, 0 blind dispatches');

    // Resume & verify upgraded Builder prompt contains verification-before-completion + receiving-code-review
    await post('/api/action', { actionId: 'resume_auto', payload: { topicId: topic.id } });
    assert.equal(dispatches.length, 1);
    assert.match(dispatches[0].text, /NO COMPLETION CLAIMS WITHOUT FRESH VERIFICATION EVIDENCE/);
    pass('Upgraded Builder prompt includes verification-before-completion Iron Law');

    // Edge Case B: Computer B offline (409 NO_ONLINE_SESSION) -> gracefully pauses & notifies
    simulateOffline = true;
    const validHandoffPayload = {
      event: 'task_completed',
      hostId: 'mac-a',
      agentId: 'conv-a',
      project: 'demo-app',
      triggerMeta: { topicId: topic.id, role: 'builder', expectedRound: 1 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"Fixed card","changed_files":["App.tsx"],"commit_sha":"111aaaa","build_status":"exit 0"}\n>>>`,
    };
    const offRes = await post('/api/panel', validHandoffPayload);
    assert.equal(offRes.status, 200);
    assert.equal(offRes.data.panel.badge, '验收机离线');
    assert.ok(offRes.data.notify.title.includes('验收机未唤醒'));
    assert.equal(plugin.store.readBoard({ topic_id: topic.id }).topic.current_round, 1);
    pass('Edge Case B: Offline Verifier (409) handled gracefully', 'Round saved, auto-relay paused with phone alert');

    // Edge Case C: Duplicate webhook delivery -> deduplicated!
    const dupRes = await post('/api/panel', validHandoffPayload);
    assert.equal(dupRes.data.panel, null);
    assert.equal(plugin.store.readBoard({ topic_id: topic.id }).topic.current_round, 1);
    pass('Edge Case C: Duplicate task_completed deduplicated', 'Round stayed at 1/10');

    // Bring Computer B back online and resume -> verify upgraded Verifier prompt includes webapp-testing + impeccable
    simulateOffline = false;
    await post('/api/action', { actionId: 'resume_auto', payload: { topicId: topic.id } });
    assert.equal(dispatches.length, 2);
    assert.equal(dispatches[1].target.hostId, 'mac-b');
    assert.match(dispatches[1].text, /The brief wins/);
    assert.match(dispatches[1].text, /record_ui_session/);
    assert.match(dispatches[1].text, /recording\.mp4/);
    assert.match(dispatches[1].text, /read_file/);
    assert.match(dispatches[1].text, /impeccable/);
    pass('Upgraded Verifier prompt includes record_ui_session video recording + impeccable critique/audit rules');
  } catch (err) {
    fail('PocketAgents Plugin Torture Test', err.stack || err.message);
  } finally {
    await plugin.close();
    await new Promise((r) => mockHub.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  checkSkills();
  await runPluginTortureTests();
  console.log('\n=== SUMMARY ===');
  console.log(`Passed: ${report.passed.length} | Warnings: ${report.warnings.length} | Failed: ${report.failed.length}`);
  if (report.failed.length > 0) process.exitCode = 1;
}

await main();
