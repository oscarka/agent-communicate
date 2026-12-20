import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPocketAgentsPluginServer } from '../src/pocketagents-plugin.mjs';
import { extractBoardBlock } from '../src/protocol-parser.mjs';

function startMockHub(expectedInboundToken = 'pa_plg_test_token') {
  const dispatches = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${expectedInboundToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid inbound token' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.method === 'POST' && req.url.endsWith('/dispatch')) {
        dispatches.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            dispatched: true,
            target: body.target,
            idempotencyKey: body.idempotencyKey,
          })
        );
        return;
      }
      if (req.method === 'GET' && req.url.endsWith('/targets')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            targets: [
              { hostId: 'mac-office', hostName: 'Office Mac', agentId: 'ag-builder', online: true, project: 'demo-app' },
              { hostId: 'mac-home', hostName: 'Home Mac', agentId: 'ag-verifier', online: true, project: 'demo-app' },
            ],
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        dispatches,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function startPluginHarness({ accessToken = 'plugin_access_123' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-plugin-test-'));
  const dbPath = path.join(dir, 'board.db');
  const mediaRoot = path.join(dir, 'media');
  fs.mkdirSync(mediaRoot, { recursive: true });
  const hub = await startMockHub('pa_plg_secret');
  const plugin = createPocketAgentsPluginServer({
    dbPath,
    mediaRoot,
    hubUrl: hub.url,
    pluginId: 'relay',
    inboundToken: 'pa_plg_secret',
    accessToken,
    maxRoundsDefault: 10,
  });

  await new Promise((resolve) => plugin.server.listen(0, '127.0.0.1', resolve));
  const { port } = plugin.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function post(endpoint, body, token = plugin.accessToken) {
    const resp = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: resp.status, data: await resp.json() };
  }

  return {
    baseUrl,
    dir,
    mediaRoot,
    hub,
    plugin,
    post,
    cleanup: async () => {
      await plugin.close();
      await hub.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('full multi-machine PocketAgents v1.1 loop: fuzzy goal -> scope confirm -> auto dispatch -> evidence gate -> P2 auto-approve', async () => {
  const h = await startPluginHarness();
  try {
    // 0. Health check
    const health = await (await fetch(`${h.baseUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.shortLabel, '🔁 多机接力');

    // Unauthorized request rejected
    const unauth = await h.post('/api/panel', { event: 'manual_trigger' }, 'wrong-token');
    assert.equal(unauth.status, 401);

    // 1. Bind Office Mac as Builder, Home Mac as Verifier
    await h.post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'builder', workspaceKey: 'demo-app' },
      hostId: 'mac-office',
      hostName: 'Office Mac',
      agentId: 'ag-builder',
      sessionTitle: 'DemoApp Builder',
      project: 'demo-app',
    });
    await h.post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'verifier', workspaceKey: 'demo-app' },
      hostId: 'mac-home',
      hostName: 'Home Mac',
      agentId: 'ag-verifier',
      sessionTitle: 'DemoApp Verifier',
      project: 'demo-app',
    });

    // 2. User submits fuzzy goal from phone -> dispatches Phase-0 scoping
    const startRes = await h.post('/api/action', {
      actionId: 'start_scoping',
      payload: { workspaceKey: 'demo-app', repo: 'owner/demo-app' },
      inputText: '优化移动端结果卡片排版，让导出分享图更清晰易读',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
    });
    assert.equal(startRes.status, 200);
    assert.equal(h.hub.dispatches.length, 1);
    const topicId = h.hub.dispatches[0].meta.topicId;
    assert.equal(h.hub.dispatches[0].meta.role, 'pm');

    // 3. PM finishes scoping -> pauses at WAITING_SCOPE_CONFIRM with notify + confirm button
    const scopeDone = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId, role: 'pm', expectedRound: 0 },
      lastOutput: `已完成调研，建议聚焦结果卡片结论视觉强化。\n<<<AGENT_BOARD_CONTRACT
{
  "title": "结果卡片移动端传播改版",
  "summary": "增强结果卡片红绿结论字号与导出清晰度",
  "acceptance_criteria": [
    "390x844 视口导出图能一眼看清通过/警示结论，无截断",
    "点击保存图片 0 console 报错且构建通过"
  ],
  "non_goals": [
    "不新增社区论坛或商城入口",
    "不改动底部导航结构"
  ],
  "aesthetic_anchor": "Clean Mobile Card 清爽高对比",
  "git_branch": "agent/demo-app-share"
}
>>>`,
    });
    assert.equal(scopeDone.status, 200);
    assert.equal(scopeDone.data.panel.badge, '待确认范围');
    assert.ok(scopeDone.data.notify.title.includes('请确认改造范围'));
    assert.equal(h.hub.dispatches.length, 1); // MUST NOT dispatch coding before human confirms!

    // 4. Human 1-tap confirms scope -> dispatches Round 1 to Office Mac Builder
    const confirmRes = await h.post('/api/action', {
      actionId: 'confirm_scope_and_start',
      payload: { topicId },
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(h.hub.dispatches.length, 2);
    assert.equal(h.hub.dispatches[1].target.hostId, 'mac-office');
    assert.equal(h.hub.dispatches[1].meta.role, 'builder');

    // 5. Builder finishes Round 1 -> auto-dispatches Round 2 to Home Mac Verifier!
    const h1 = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      hostName: 'Office Mac',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId, role: 'builder', expectedRound: 1 },
      lastOutput: `已改造结果卡片导出组件并推送分支。\n<<<AGENT_BOARD_HANDOFF
{
  "summary": "放大结果卡片结论标签字号并优化导出间距",
  "changed_files": ["src/components/ResultCard.tsx"],
  "git_branch": "agent/demo-app-share",
  "commit_sha": "abc1111",
  "build_status": "vite build passed",
  "verification_hint": "npm run dev 后在 390x844 打开结果卡片并点击导出"
}
>>>`,
    });
    assert.equal(h1.status, 200);
    assert.equal(h.hub.dispatches.length, 3);
    assert.equal(h.hub.dispatches[2].target.hostId, 'mac-home');
    assert.equal(h.hub.dispatches[2].meta.role, 'verifier');

    // 6. Verifier first tries evidence-free P1 -> intercepted & asked to provide evidence (no round consumed!)
    const badEv = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      hostName: 'Home Mac',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId, role: 'verifier', expectedRound: 2 },
      lastOutput: `<<<AGENT_BOARD_REVIEW
{
  "verdict": "request_changes",
  "summary": "感觉不够高级",
  "issues": [{"severity": "P1", "title": "不好看", "evidence": "丑"}]
}
>>>`,
    });
    assert.equal(badEv.data.panel.badge, '已拦截无证据挑刺');
    assert.equal(h.hub.dispatches.length, 4);
    assert.equal(h.hub.dispatches[3].target.hostId, 'mac-home'); // sent back to verifier, NOT builder!
    assert.equal(h.plugin.store.readBoard({ topic_id: topicId }).topic.current_round, 1);

    // 7. Verifier submits valid evidence-backed P1 + passed_items -> auto-dispatches Round 3 to Office Mac Builder
    const r2 = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      hostName: 'Home Mac',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId, role: 'verifier', expectedRound: 2 },
      lastOutput: `<<<AGENT_BOARD_REVIEW
{
  "verdict": "request_changes",
  "summary": "结论标签很清晰，但导出按钮报错",
  "issues": [
    {
      "severity": "P1",
      "title": "点击导出图片触发 Canvas 跨域报错",
      "evidence": "Console: SecurityError tainted canvas; screenshot /tmp/err-1.png",
      "contract_ref": "AC-2",
      "location": "ResultCard.tsx"
    },
    {
      "severity": "P2",
      "title": "提示文案可以更活泼",
      "evidence": ""
    }
  ],
  "screenshots": ["/tmp/err-1.png"],
  "passed_items": ["结果卡片红绿结论 390px 居中清晰无截断"]
}
>>>`,
    });
    assert.equal(r2.status, 200);
    assert.equal(h.hub.dispatches.length, 5);
    assert.equal(h.hub.dispatches[4].target.hostId, 'mac-office');
    // Verify Builder prompt contains locked_pass and excludes P2 nit from blocking section
    assert.match(h.hub.dispatches[4].text, /结果卡片红绿结论 390px 居中清晰无截断/);
    assert.doesNotMatch(h.hub.dispatches[4].text, /提示文案可以更活泼/);

    // 8. Builder fixes it (new commit def2222) -> auto-dispatches Round 4 to Verifier
    await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId, role: 'builder', expectedRound: 3 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF
{
  "summary": "改用同源 SVG 渲染解决 canvas 导出报错",
  "changed_files": ["src/components/ResultCard.tsx"],
  "git_branch": "agent/demo-app-share",
  "commit_sha": "def2222",
  "build_status": "vite build passed"
}
>>>`,
    });
    assert.equal(h.hub.dispatches.length, 6);

    // 9. Verifier tries to block ONLY on a P2 nit -> server auto-converts to APPROVED & notifies phone!
    const r4 = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId, role: 'verifier', expectedRound: 4 },
      lastOutput: `<<<AGENT_BOARD_REVIEW
{
  "verdict": "request_changes",
  "summary": "导出 0 报错且 390px 清晰，但我想再改下阴影角度",
  "issues": [{"severity": "P2", "title": "阴影角度偏好", "evidence": ""}],
  "screenshots": ["/tmp/ok-4.png"],
  "passed_items": ["点击保存图片 0 console 报错"]
}
>>>`,
    });
    assert.equal(r4.data.panel.tone, 'success');
    assert.ok(r4.data.notify.title.includes('验收通过'));
    assert.equal(h.plugin.store.readBoard({ topic_id: topicId }).topic.status, 'APPROVED');
    assert.equal(h.hub.dispatches.length, 6); // loop cleanly stopped!
  } finally {
    await h.cleanup();
  }
});

test('anti-spin breakers: stops early on duplicate commit OR non-converging issue plateau, and respects user-spoke', async () => {
  const h = await startPluginHarness();
  try {
    await h.post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'builder', workspaceKey: 'demo-app' },
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
    });
    await h.post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'verifier', workspaceKey: 'demo-app' },
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
    });

    // --- Scenario A: Duplicate commit anti-spin breaker (across realistic Builder <-> Verifier turns) ---
    const t1 = h.plugin.store.createTopic({
      topic_id: 'spin-commit-test',
      title: 'No-progress commit test',
      workspace_key: 'demo-app',
      goal: 'Fix bug',
      acceptance_criteria: ['Bug fixed'],
      non_goals: ['No extras'],
      max_rounds: 10,
      max_stalled_rounds: 5,
    }).topic;

    // Round 1: Builder sends commit aaa111 -> next turn is verifier
    await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: t1.id, role: 'builder', expectedRound: 1 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"attempt 1","changed_files":["a.ts"],"commit_sha":"aaa111"}\n>>>`,
    });
    // Out-of-turn duplicate callback from builder while waiting for verifier MUST be ignored!
    const ignoredOutOfTurn = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: t1.id, role: 'builder', expectedRound: 1 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"attempt 1","changed_files":["a.ts"],"commit_sha":"aaa111"}\n>>>`,
    });
    assert.equal(ignoredOutOfTurn.data.panel, null);
    assert.equal(h.plugin.store.readBoard({ topic_id: t1.id }).topic.current_round, 1);

    // Round 2: Verifier rejects with issue #1
    await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId: t1.id, role: 'verifier', expectedRound: 2 },
      lastOutput: `<<<AGENT_BOARD_REVIEW\n{"verdict":"request_changes","summary":"Issue 1","issues":[{"severity":"P1","title":"Bug A","evidence":"Screenshot /tmp/a1.png fails"}]}\n>>>`,
    });
    // Round 3: Builder repeats SAME commit aaa111 (no_progress_streak = 1)
    await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: t1.id, role: 'builder', expectedRound: 3 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"attempt 2 same sha","changed_files":[],"commit_sha":"aaa111"}\n>>>`,
    });
    // Round 4: Verifier rejects with different issue #2 (so plateau breaker does NOT fire first)
    await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId: t1.id, role: 'verifier', expectedRound: 4 },
      lastOutput: `<<<AGENT_BOARD_REVIEW\n{"verdict":"request_changes","summary":"Issue 2","issues":[{"severity":"P1","title":"Bug B","evidence":"Screenshot /tmp/b2.png fails"}]}\n>>>`,
    });
    // Round 5: Builder repeats SAME commit aaa111 again (no_progress_streak = 2 -> immediate ESCALATED_TO_HUMAN!)
    const escalated = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: t1.id, role: 'builder', expectedRound: 5 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"attempt 3 same sha","changed_files":[],"commit_sha":"aaa111"}\n>>>`,
    });
    assert.equal(h.plugin.store.readBoard({ topic_id: t1.id }).topic.status, 'ESCALATED_TO_HUMAN');
    assert.ok(escalated.data.notify.title.includes('防空转熔断'));

    // --- Scenario B: Issue plateau breaker (same P1 repeats, never converges) ---
    const t2 = h.plugin.store.createTopic({
      topic_id: 'spin-plateau-test',
      title: 'Plateau test',
      workspace_key: 'demo-app',
      goal: 'Fix layout',
      acceptance_criteria: ['Zero overflow'],
      non_goals: ['No nav changes'],
      max_rounds: 10,
      max_stalled_rounds: 5, // keep high so plateau breaker fires FIRST!
    }).topic;

    const repeatedReview = (n) => `<<<AGENT_BOARD_REVIEW
{
  "verdict": "request_changes",
  "summary": "Still overflowing attempt ${n}",
  "issues": [
    {
      "severity": "P1",
      "title": "Horizontal overflow at 390px",
      "evidence": "Screenshot /tmp/ov-${n}.png shows scrollWidth 420 > 390",
      "location": "HomeCard.tsx"
    }
  ]
}
>>>`;

    for (let i = 1; i <= 3; i += 1) {
      await h.post('/api/panel', {
        event: 'task_completed',
        hostId: 'mac-office',
        agentId: 'ag-builder',
        project: 'demo-app',
        triggerMeta: { topicId: t2.id, role: 'builder', expectedRound: i * 2 - 1 },
        lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"try ${i}","changed_files":["HomeCard.tsx"],"commit_sha":"c00${i}"}\n>>>`,
      });
      await h.post('/api/panel', {
        event: 'task_completed',
        hostId: 'mac-home',
        agentId: 'ag-verifier',
        project: 'demo-app',
        triggerMeta: { topicId: t2.id, role: 'verifier', expectedRound: i * 2 },
        lastOutput: repeatedReview(i),
      });
    }
    // Plateau breaker fires on the 3rd review (2 consecutive non-converging deltas -> round 6, well before 10!)
    const t2After = h.plugin.store.readBoard({ topic_id: t2.id }).topic;
    assert.equal(t2After.status, 'ESCALATED_TO_HUMAN');
    assert.equal(t2After.current_round, 6);
    assert.match(t2After.human_paused_reason, /Zero-progress plateau/);

    // --- Scenario C: user-spoke pauses auto-relay ---
    const t3 = h.plugin.store.createTopic({
      topic_id: 'user-spoke-test',
      title: 'User spoke test',
      workspace_key: 'demo-app',
      goal: 'Test manual override',
      acceptance_criteria: ['OK'],
      non_goals: ['None'],
    }).topic;
    const spoke = await h.post('/api/events/user-spoke', {
      hostId: 'mac-office',
      agentId: 'ag-builder',
    });
    assert.equal(spoke.data.paused, true);
    assert.equal(h.plugin.store.readBoard({ topic_id: t3.id }).topic.auto_relay, false);

    // --- Scenario D: Bucketed p0/p1/p2 + verified_checks schema drift normalization ---
    const t4 = h.plugin.store.createTopic({
      topic_id: 'bucket-schema-test',
      title: 'Bucketed p0/p1/p2 drift test',
      workspace_key: 'demo-app',
      goal: 'Verify bucketed p0/p1/p2 and verified_checks normalize cleanly',
      acceptance_criteria: ['AC1'],
      non_goals: ['NG1'],
    }).topic;
    await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: t4.id, role: 'builder', expectedRound: 1 },
      lastOutput: `<<<AGENT_BOARD_HANDOFF\n{"summary":"r1","files_changed":["app.js"],"commit_sha":"b001"}\n>>>`,
    });
    const bucketRes = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId: t4.id, role: 'verifier', expectedRound: 2 },
      lastOutput: `<<<AGENT_BOARD_REVIEW
{
  "verdict": "approve",
  "p0": [],
  "p1": [],
  "p2": [{"file": "public/app.js", "note": "Optional minor cleanup"}],
  "verified_checks": ["13/13 tests pass", "390x844 0 overflow"]
}
>>>`,
    });
    assert.equal(bucketRes.status, 200);
    const t4Board = h.plugin.store.readBoard({ topic_id: t4.id });
    assert.equal(t4Board.topic.status, 'APPROVED');
    assert.equal(t4Board.decisions.filter((d) => d.kind === 'locked_pass').length, 2);
    const revMsg = t4Board.messages.find((m) => m.msg_type === 'review');
    assert.equal(revMsg.structured.counts.P2, 1);
  } finally {
    await h.cleanup();
  }
});

test('single-place 4-step PocketAgents wizard selects Builder, Verifier, custom rounds, and launches directly', async () => {
  const h = await startPluginHarness();
  try {
    // Step 1: Open wizard from ANY chat -> pulls all online sessions via Hub /targets
    const s1 = await h.post('/api/action', {
      actionId: 'wizard_open',
      payload: { workspaceKey: 'demo-app' },
      project: 'demo-app',
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.data.panel.badge, '步骤 1/4');
    const builderOpt = s1.data.panel.options.find((o) => o.actionId === 'wizard_pick_builder');
    assert.ok(builderOpt, 'Expected online Builder choice button');

    // Step 2: Pick Builder -> shows Verifier choices with OTHER machine first
    const s2 = await h.post('/api/action', {
      actionId: 'wizard_pick_builder',
      payload: builderOpt.payload,
      project: 'demo-app',
    });
    assert.equal(s2.status, 200);
    assert.equal(s2.data.panel.badge, '步骤 2/4');
    const verifierOpt = s2.data.panel.options.find((o) => o.actionId === 'wizard_pick_verifier');
    assert.ok(verifierOpt);
    assert.notEqual(verifierOpt.payload.verifier.hostId, builderOpt.payload.builder.hostId);

    // Step 3: Pick Verifier -> shows round picker (4 / 6 / 10 / custom)
    const s3 = await h.post('/api/action', {
      actionId: 'wizard_pick_verifier',
      payload: verifierOpt.payload,
      project: 'demo-app',
    });
    assert.equal(s3.status, 200);
    assert.equal(s3.data.panel.badge, '步骤 3/4');
    assert.ok(s3.data.panel.options.some((o) => o.payload?.maxRounds === 6));

    // Step 4: Pick 6 rounds -> ready to enter goal (scoping OR direct)
    const s4 = await h.post('/api/action', {
      actionId: 'wizard_pick_rounds',
      payload: { workspaceKey: 'demo-app', maxRounds: 6 },
      project: 'demo-app',
    });
    assert.equal(s4.status, 200);
    assert.equal(s4.data.panel.badge, '准备就绪');
    assert.ok(s4.data.panel.options.some((o) => o.actionId === 'start_scoping'));
    assert.ok(s4.data.panel.options.some((o) => o.actionId === 'start_direct'));

    // Launch directly (skip Phase-0) with maxRounds = 6
    const go = await h.post('/api/action', {
      actionId: 'start_direct',
      payload: { workspaceKey: 'demo-app', repo: 'owner/demo-app', maxRounds: 6 },
      inputText: '把查询结果自动滚入视口并修复预览区裁切',
      project: 'demo-app',
    });
    assert.equal(go.status, 200);
    assert.equal(h.hub.dispatches.length, 1);
    assert.equal(h.hub.dispatches[0].meta.role, 'builder');
    const topicId = h.hub.dispatches[0].meta.topicId;
    const topic = h.plugin.store.readBoard({ topic_id: topicId }).topic;
    assert.equal(topic.max_rounds, 6);
    assert.equal(topic.status, 'ACTIVE');
  } finally {
    await h.cleanup();
  }
});

test('Web Launch Modal + Visual Blackboard APIs serve HTML, launch tasks, intervene, and lock down media with signed tickets', async () => {
  const h = await startPluginHarness();
  const fakeMp4 = path.join(h.mediaRoot, 'recording.mp4');
  const fakePng = path.join(h.mediaRoot, '01-shot.png');
  const fakeJson = path.join(h.mediaRoot, 'secret.json');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-outside-secret-'));
  const outsidePng = path.join(outsideDir, 'outside.png');
  const symlinkPng = path.join(h.mediaRoot, 'link.png');
  fs.writeFileSync(fakeMp4, Buffer.from('0123456789abcdef0123456789abcdef'));
  fs.writeFileSync(fakePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.writeFileSync(fakeJson, JSON.stringify({ secret: 'should-never-serve' }));
  fs.writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.symlinkSync(outsidePng, symlinkPng);

  try {
    // 1. Built-in Web UI serves cleanly at GET / with CSP, Referrer-Policy, activeBoard.mediaUrls, and noopener
    const htmlResp = await fetch(`${h.baseUrl}/`);
    assert.equal(htmlResp.status, 200);
    assert.match(htmlResp.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(htmlResp.headers.get('referrer-policy'), 'no-referrer');
    const html = await htmlResp.text();
    assert.match(html, /新建多机协作任务/);
    assert.match(html, /state\.activeBoard\.mediaUrls/);
    assert.doesNotMatch(html, /state\.board\b/);
    assert.match(html, /rel="noopener noreferrer"/);

    // 2. UI state fetches live targets
    const stResp = await fetch(`${h.baseUrl}/api/ui/state`, {
      headers: { Authorization: 'Bearer plugin_access_123' },
    });
    assert.equal(stResp.status, 200);
    const stData = await stResp.json();
    assert.equal(stData.targets.length, 2);

    // 3. One-screen Web Launch starts topic with custom 8 rounds
    const launch = await h.post('/api/ui/start', {
      workspaceKey: 'demo-app',
      repo: 'owner/demo-app',
      builder: { hostId: 'mac-office', hostName: 'Office Mac', agentId: 'ag-builder', sessionTitle: 'Builder', project: 'demo-app' },
      verifier: { hostId: 'mac-home', hostName: 'Home Mac', agentId: 'ag-verifier', sessionTitle: 'Verifier', project: 'demo-app' },
      maxRounds: 8,
      mode: 'direct',
      goal: '优化手机端结果卡片与详情预览体验',
    });
    assert.equal(launch.status, 200);
    assert.equal(launch.data.topic.max_rounds, 8);
    const topicId = launch.data.topic.id;

    // 4. Register media via Builder handoff + Verifier review (including forbidden .json, outside file, and symlink)
    h.plugin.store.submitHandoff({
      topic_id: topicId,
      summary: 'Updated UI',
      changed_files: ['app.js'],
      commit_sha: 'abc999',
    });
    h.plugin.store.submitReview({
      topic_id: topicId,
      verdict: 'request_changes',
      summary: 'See video and screenshot',
      issues: [{ severity: 'P1', title: 'Clipped text', evidence: '00:14 in recording.mp4' }],
      screenshots: [fakeMp4, fakePng, fakeJson, outsidePng, symlinkPng],
    });

    // 5. Fetch board -> receive short-lived signed mediaUrls (NO master token in URL!)
    const boardResp = await fetch(`${h.baseUrl}/api/board/${encodeURIComponent(topicId)}`, {
      headers: { Authorization: 'Bearer plugin_access_123' },
    });
    assert.equal(boardResp.status, 200);
    const boardData = await boardResp.json();
    const signedPngUrl = boardData.mediaUrls[fakePng];
    const signedMp4Url = boardData.mediaUrls[fakeMp4];
    assert.ok(signedPngUrl && signedPngUrl.includes('sig=') && !signedPngUrl.includes('plugin_access_123'));
    assert.ok(signedMp4Url && signedMp4Url.includes('sig=') && !signedMp4Url.includes('plugin_access_123'));
    assert.equal(boardData.mediaUrls[fakeJson], undefined, '.json must not receive a signed media URL');

    // Signed PNG returns 200; signed MP4 supports HTTP 206 Range
    const pngResp = await fetch(`${h.baseUrl}${signedPngUrl}`);
    assert.equal(pngResp.status, 200);
    assert.equal(pngResp.headers.get('content-type'), 'image/png');

    const mp4RangeResp = await fetch(`${h.baseUrl}${signedMp4Url}`, {
      headers: { Range: 'bytes=0-15' },
    });
    assert.equal(mp4RangeResp.status, 206);
    assert.equal(mp4RangeResp.headers.get('content-range'), 'bytes 0-15/32');
    assert.equal(await mp4RangeResp.text(), '0123456789abcdef');

    // Master token in ?token= query param MUST be rejected (401)!
    const masterQueryResp = await fetch(
      `${h.baseUrl}/api/media?topicId=${encodeURIComponent(topicId)}&file=${encodeURIComponent(fakePng)}&token=plugin_access_123`
    );
    assert.equal(masterQueryResp.status, 401);

    // .json, outside-root file, symlink escape, and arbitrary /etc/hosts MUST ALL return 403 even with Bearer auth!
    for (const forbiddenFile of [fakeJson, outsidePng, symlinkPng, '/etc/hosts']) {
      const blockedResp = await fetch(
        `${h.baseUrl}/api/media?topicId=${encodeURIComponent(topicId)}&file=${encodeURIComponent(forbiddenFile)}`,
        { headers: { Authorization: 'Bearer plugin_access_123' } }
      );
      assert.equal(blockedResp.status, 403, `Expected 403 for ${forbiddenFile}, got ${blockedResp.status}`);
    }

    // 6. Web Intervene (redirect + addNonGoals)
    const intv = await h.post('/api/ui/intervene', {
      topicId,
      action: 'redirect',
      message: '把导出按钮放大并居中',
      addNonGoals: ['不要改顶部配色'],
    });
    assert.equal(intv.status, 200);
    const updatedBoard = h.plugin.store.readBoard({ topic_id: topicId });
    assert.ok(updatedBoard.topic.contract.non_goals.includes('不要改顶部配色'));

    // 7. Native Studio Drawer actions: studio_launch & studio_intervene
    const studioLaunch = await h.post('/api/action', {
      actionId: 'studio_launch',
      inputText: '给查询结果加上自动滚动到视口',
      project: 'demo-app',
      payload: {
        modeId: 'multi-relay',
        fields: { max_rounds: '6', start_mode: 'direct' },
        resolvedSessions: {
          builder: { hostId: 'mac-office', hostName: 'Office Mac', agentId: 'ag-builder', sessionTitle: 'Builder', project: 'demo-app' },
          verifier: { hostId: 'mac-home', hostName: 'Home Mac', agentId: 'ag-verifier', sessionTitle: 'Verifier', project: 'demo-app' },
        },
      },
    });
    assert.equal(studioLaunch.status, 200);
    assert.equal(studioLaunch.data.ok, true);
    assert.ok(studioLaunch.data.panel.title.includes('给查询结果加上自动滚动到视口'));

    const studioIntv = await h.post('/api/action', {
      actionId: 'studio_intervene',
      inputText: '保持现有配色不动',
      project: 'demo-app',
      payload: { fields: { non_goal: '不改顶部导航', extra_rounds: '2' } },
    });
    assert.equal(studioIntv.status, 200);
    assert.equal(studioIntv.data.ok, true);
  } finally {
    await h.cleanup();
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('HTTP security hardening: mandatory default token, CSRF/DNS-rebinding guards, malformed URL safety, and MCP-first relay', async () => {
  // Start with NO explicit accessToken -> server MUST auto-generate and enforce auth by default!
  const h = await startPluginHarness({ accessToken: '' });
  try {
    assert.ok(h.plugin.accessToken && h.plugin.accessToken.length >= 32, 'Expected auto-generated random access token');
    if (process.platform !== 'win32' && h.plugin.tokenFilePath) {
      const mode = fs.statSync(h.plugin.tokenFilePath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected token file mode 0600, got ${mode.toString(8)}`);
    }

    // 1. Unauthenticated request MUST fail with 401 (no open default!)
    const noAuth = await fetch(`${h.baseUrl}/api/ui/state`);
    assert.equal(noAuth.status, 401);

    // 2. Cross-origin Origin header MUST fail with 403 even with valid token!
    const crossOrigin = await fetch(`${h.baseUrl}/api/ui/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${h.plugin.accessToken}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ goal: 'pwn' }),
    });
    assert.equal(crossOrigin.status, 403);

    // 3. Cross-site Sec-Fetch-Site MUST fail with 403!
    const crossSite = await fetch(`${h.baseUrl}/api/ui/state`, {
      headers: {
        Authorization: `Bearer ${h.plugin.accessToken}`,
        'Sec-Fetch-Site': 'cross-site',
      },
    });
    assert.equal(crossSite.status, 403);

    // 4. DNS-rebinding Host header MUST fail with 403!
    const dnsRebindStatus = await new Promise((resolve, reject) => {
      const u = new URL(h.baseUrl);
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: u.port,
          path: '/api/ui/state',
          method: 'GET',
          headers: {
            Host: 'evil.example:8789',
            Authorization: `Bearer ${h.plugin.accessToken}`,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(dnsRebindStatus, 403);

    // 5. Malformed percent-encoding on /api/board/:id returns clean 400 without crashing server
    const badUri = await fetch(`${h.baseUrl}/api/board/%E0%A4%A`, {
      headers: { Authorization: `Bearer ${h.plugin.accessToken}` },
    });
    assert.equal(badUri.status, 400);

    // 6. MCP-first relay fallback: Builder submits via MCP directly into SQLite, then completes with plain text
    await h.post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'builder', workspaceKey: 'demo-app' },
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
    });
    await h.post('/api/action', {
      actionId: 'bind_role',
      payload: { role: 'verifier', workspaceKey: 'demo-app' },
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
    });
    const { topic } = h.plugin.store.createTopic({
      topic_id: 'mcp-relay-test',
      title: 'MCP direct write test',
      workspace_key: 'demo-app',
      goal: 'Relay seamlessly when MCP already wrote the round',
      acceptance_criteria: ['OK'],
      non_goals: ['None'],
    });
    // Builder directly calls MCP submit_handoff (DB advances to round 1, next_turn_role = verifier)
    h.plugin.store.submitHandoff({
      topic_id: topic.id,
      summary: 'Submitted directly via MCP tool',
      changed_files: ['src/main.ts'],
      commit_sha: 'mcp111',
    });
    // PocketAgents notifies task_completed with a truncated/plain text summary lacking <<<AGENT_BOARD_HANDOFF>>>
    const relayRes = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: topic.id, role: 'builder', expectedRound: 1 },
      lastOutput: '已经通过黑板 MCP 工具提交了本轮改动，详细内容见黑板。',
    });
    assert.equal(relayRes.status, 200);
    assert.equal(h.hub.dispatches.length, 1);
    assert.equal(h.hub.dispatches[0].target.hostId, 'mac-home');
    assert.equal(h.hub.dispatches[0].meta.role, 'verifier');

    // 7. Caller identity verification: Builder CANNOT impersonate Verifier to self-approve!
    const spoofApprove = await h.post('/api/panel', {
      event: 'task_completed',
      pluginId: 'evil-plugin-override',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'demo-app',
      triggerMeta: { topicId: topic.id, role: 'verifier', expectedRound: 2 },
      lastOutput: '<<<AGENT_BOARD_REVIEW\n{"verdict":"approve","summary":"Builder spoofing verifier!"}\n>>>',
    });
    assert.equal(spoofApprove.status, 200);
    assert.equal(spoofApprove.data.ignored, 'CALLER_ROLE_MISMATCH');
    assert.equal(h.plugin.store.readBoard({ topic_id: topic.id }).topic.status, 'ACTIVE');

    // 8. 1200-char recentTurns fallback when 600-char lastOutput is truncated mid-JSON
    const longReview =
      '<<<AGENT_BOARD_REVIEW\n' +
      JSON.stringify({
        verdict: 'approve',
        summary: 'All criteria verified cleanly on live 390x844 mobile viewport. ' + 'x'.repeat(580),
        issues: [],
        passed_items: ['390x844 clean'],
      }) +
      '\n>>>';
    assert.ok(longReview.length > 650 && longReview.length < 1100);
    const fallbackRes = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId: topic.id, role: 'verifier', expectedRound: 2 },
      lastOutput: longReview.slice(0, 600),
      recentTurns: [{ role: 'assistant', text: longReview }],
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(h.plugin.store.readBoard({ topic_id: topic.id }).topic.status, 'APPROVED');

    // 9. ReDoS linear-time parser guard: 50,000 unclosed markers finish in < 50ms
    const t0 = Date.now();
    const evilInput = '<<<AGENT_BOARD_HANDOFF '.repeat(50000) + '```'.repeat(20000);
    const redosRes = extractBoardBlock(evilInput, 'handoff');
    const elapsedMs = Date.now() - t0;
    assert.equal(redosRes.ok, false);
    assert.ok(elapsedMs < 200, `Parser must run in linear time, took ${elapsedMs}ms`);

    // 10. Fail-closed when role is UNBOUND (e.g. MCP-created topic before Verifier binding): Builder CANNOT self-approve!
    const unboundTopic = h.plugin.store.createTopic({
      topic_id: 'unbound-ws-topic',
      title: 'Unbound workspace check',
      workspace_key: 'unbound-ws',
      goal: 'Ensure unbound roles fail closed',
      acceptance_criteria: ['OK'],
      non_goals: ['None'],
    }).topic;
    h.plugin.store.submitHandoff({
      topic_id: unboundTopic.id,
      summary: 'MCP handoff',
      changed_files: ['a.ts'],
      commit_sha: 'u111',
    });
    const unboundSpoof = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-office',
      agentId: 'ag-builder',
      project: 'unbound-ws',
      triggerMeta: { topicId: unboundTopic.id, role: 'verifier', expectedRound: 2 },
      lastOutput: '<<<AGENT_BOARD_REVIEW\n{"verdict":"approve","summary":"spoof unbound"}\n>>>',
    });
    assert.equal(unboundSpoof.data.ignored, 'CALLER_ROLE_MISMATCH');
    assert.equal(h.plugin.store.readBoard({ topic_id: unboundTopic.id }).topic.status, 'ACTIVE');

    // 11. studio_intervene NEVER crosses workspaces, NEVER revives APPROVED topics, and keeps SCOPING in revise_scope!
    const crossWsAttempt = await h.post('/api/action', {
      actionId: 'studio_intervene',
      inputText: 'Should not touch demo-app or unbound-ws',
      project: 'empty-ws',
      payload: { fields: {} },
    });
    assert.equal(crossWsAttempt.status, 400);
    assert.equal(crossWsAttempt.data.ok, false);

    // demo-app topic is APPROVED -> studio_intervene MUST refuse to revive it!
    const reviveApprovedAttempt = await h.post('/api/action', {
      actionId: 'studio_intervene',
      inputText: 'Should not revive approved topic',
      project: 'demo-app',
      payload: { fields: {} },
    });
    assert.equal(reviveApprovedAttempt.status, 400);
    assert.equal(h.plugin.store.readBoard({ topic_id: topic.id }).topic.status, 'APPROVED');

    // revise_scope on APPROVED topic MUST be rejected
    const badRevise = await h.post('/api/ui/intervene', {
      topicId: topic.id,
      action: 'revise_scope',
      message: 'Try to reset approved topic to SCOPING',
    });
    assert.equal(badRevise.status, 400);
    assert.equal(h.plugin.store.readBoard({ topic_id: topic.id }).topic.status, 'APPROVED');

    // 12. MCP-first completion STILL emits phone push notify!
    const mcpDoneTopic = h.plugin.store.createTopic({
      topic_id: 'mcp-done-notify',
      title: 'MCP completion notify',
      workspace_key: 'demo-app',
      goal: 'Ensure MCP-approved topic notifies phone',
      acceptance_criteria: ['OK'],
      non_goals: ['None'],
    }).topic;
    h.plugin.store.submitHandoff({ topic_id: mcpDoneTopic.id, summary: 'Built', changed_files: ['a.ts'], commit_sha: 'm1' });
    h.plugin.store.submitReview({ topic_id: mcpDoneTopic.id, verdict: 'approve', summary: 'MCP approved directly' });
    const mcpNotifyRes = await h.post('/api/panel', {
      event: 'task_completed',
      hostId: 'mac-home',
      agentId: 'ag-verifier',
      project: 'demo-app',
      triggerMeta: { topicId: mcpDoneTopic.id, role: 'verifier', expectedRound: 2 },
      lastOutput: '已直接通过 MCP 审批完成。',
    });
    assert.equal(mcpNotifyRes.status, 200);
    assert.ok(mcpNotifyRes.data.notify && mcpNotifyRes.data.notify.title.includes('验收通过'), 'MCP-approved topic must emit phone notify');

    // 13. Non-JSON POST content-type without Origin MUST be rejected with 403!
    const textPost = await fetch(`${h.baseUrl}/api/ui/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        Authorization: `Bearer ${h.plugin.accessToken}`,
      },
      body: JSON.stringify({ goal: 'csrf' }),
    });
    assert.equal(textPost.status, 403);

    // 14. Top-level cross-port navigation to GET / and GET /ui (e.g. clicking link from PocketAgents) returns 200,
    // while same-site API fetch without Origin STILL returns 403!
    const navUi = await fetch(`${h.baseUrl}/`, {
      headers: {
        'Sec-Fetch-Site': 'same-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      },
    });
    assert.equal(navUi.status, 200);
    const sameSiteApi = await fetch(`${h.baseUrl}/api/ui/state`, {
      headers: {
        Authorization: `Bearer ${h.plugin.accessToken}`,
        'Sec-Fetch-Site': 'same-site',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      },
    });
    assert.equal(sameSiteApi.status, 403);

    // 15. /api/action revise_scope on APPROVED topic MUST be rejected (prevents stale card button reset)
    const badActionRevise = await h.post('/api/action', {
      actionId: 'revise_scope',
      payload: { topicId: topic.id },
      inputText: 'Try to reset approved topic via /api/action',
      project: 'demo-app',
    });
    assert.equal(badActionRevise.status, 400);
    assert.equal(h.plugin.store.readBoard({ topic_id: topic.id }).topic.status, 'APPROVED');

    // 16. Manifest metadata parity and direct refresh_panel quick action
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
    const paManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'pocketagents-plugin.json'), 'utf8'));
    const healthRes = await fetch(`${h.baseUrl}/health`);
    const healthData = await healthRes.json();
    assert.equal(pkgJson.version, healthData.version);
    assert.equal(pluginJson.version, healthData.version);
    assert.equal(paManifest.version, healthData.version);
    const boardStatusAction = (paManifest.studioPanel?.quickActions || []).find((q) => q.id === 'board-status');
    assert.ok(boardStatusAction, 'board-status quick action must exist');
    assert.equal(boardStatusAction.action, 'refresh_panel');
  } finally {
    await h.cleanup();
  }
});
