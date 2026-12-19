import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlackboardStore, BoardGuardError } from '../src/store.mjs';

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-test-'));
  const dbPath = path.join(dir, 'board.db');
  const store = new BlackboardStore(dbPath);
  return {
    store,
    dbPath,
    cleanup: () => {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('enforces hard 10-round limit and requires human_intervene to continue', () => {
  const { store, cleanup } = createTempStore();
  try {
    const { topic } = store.createTopic({
      topic_id: 'demo-limit-test',
      title: 'Demo 10-round cap test',
      repo: 'owner/demo-app',
      goal: 'Verify strict 10-round cap.',
      acceptance_criteria: ['Mobile card spacing clean on 390px viewport'],
      non_goals: ['Do not redesign bottom navigation'],
      max_rounds: 10,
      max_stalled_rounds: 10, // disable stall breaker to isolate 10-round cap
    });

    assert.equal(topic.max_rounds, 10);
    assert.equal(topic.current_round, 0);

    // 5 full builder + verifier cycles = 10 rounds
    for (let cycle = 1; cycle <= 5; cycle += 1) {
      const h = store.submitHandoff({
        topic_id: topic.id,
        summary: `Builder iteration ${cycle}`,
        changed_files: ['src/App.tsx'],
      });
      assert.equal(h.topic.current_round, cycle * 2 - 1);

      const r = store.submitReview({
        topic_id: topic.id,
        verdict: 'request_changes',
        summary: `Verifier cycle ${cycle} found alignment bug`,
        issues: [
          {
            severity: 'P1',
            title: `Card overlap #${cycle}`,
            evidence: `Screenshot /tmp/shot-${cycle}.png shows 12px overlap at 390x844`,
            contract_ref: 'AC-1',
          },
        ],
      });
      assert.equal(r.topic.current_round, cycle * 2);
      if (cycle < 5) {
        assert.equal(r.topic.status, 'ACTIVE');
      } else {
        assert.equal(r.topic.status, 'PAUSED_MAX_ROUNDS');
        assert.equal(r.topic.next_turn_role, 'human');
      }
    }

    // Round 11 MUST be hard-blocked
    assert.throws(
      () =>
        store.submitHandoff({
          topic_id: topic.id,
          summary: 'Sneaky round 11 attempt',
        }),
      (err) => err instanceof BoardGuardError && err.code === 'MAX_ROUNDS_REACHED'
    );

    // Human grants +2 extra rounds
    const resumed = store.humanIntervene({
      topic_id: topic.id,
      action: 'extend',
      extra_rounds: 2,
      message: 'Fix just the card padding and verify once more.',
      next_turn_role: 'builder',
    });
    assert.equal(resumed.topic.status, 'ACTIVE');
    assert.equal(resumed.topic.max_rounds, 12);

    const h11 = store.submitHandoff({ topic_id: topic.id, summary: 'Fixed card padding' });
    assert.equal(h11.topic.current_round, 11);

    const r12 = store.submitReview({
      topic_id: topic.id,
      verdict: 'approve',
      summary: 'Verified clean at 390x844',
      passed_items: ['Home glass orb spacing verified at 390x844'],
    });
    assert.equal(r12.topic.status, 'APPROVED');
    assert.equal(r12.topic.current_round, 12);
  } finally {
    cleanup();
  }
});

test('blocks P2-only rejections and evidence-free P0/P1 feedback (anti-nitpicking)', () => {
  const { store, cleanup } = createTempStore();
  try {
    const { topic } = store.createTopic({
      topic_id: 'demo-anti-nit',
      title: 'Anti-nitpicking test',
      goal: 'Ensure P2 cannot block and P0/P1 require evidence.',
      acceptance_criteria: ['Validation catches all invalid inputs'],
    });
    store.submitHandoff({ topic_id: topic.id, summary: 'Implemented input validator' });

    // P2-only request_changes MUST fail
    assert.throws(
      () =>
        store.submitReview({
          topic_id: topic.id,
          verdict: 'request_changes',
          summary: 'Rename a helper variable',
          issues: [{ severity: 'P2', title: 'Variable naming preference', evidence: '' }],
        }),
      (err) => err instanceof BoardGuardError && err.code === 'P2_CANNOT_BLOCK'
    );

    // P1 without real evidence MUST fail
    assert.throws(
      () =>
        store.submitReview({
          topic_id: topic.id,
          verdict: 'request_changes',
          summary: 'Looks off',
          issues: [{ severity: 'P1', title: 'UI feels weird', evidence: 'ugly' }],
        }),
      (err) => err instanceof BoardGuardError && err.code === 'EVIDENCE_REQUIRED'
    );

    // Approve with P2 note succeeds and preserves P2 log
    const approved = store.submitReview({
      topic_id: topic.id,
      verdict: 'approve',
      summary: 'All validation checks passed on live test; 1 P2 note logged',
      issues: [{ severity: 'P2', title: 'Could extract helper later', evidence: '' }],
      passed_items: ['Input validation rules passed'],
    });
    assert.equal(approved.topic.status, 'APPROVED');
    const board = store.readBoard({ topic_id: topic.id });
    assert.ok(board.decisions.some((d) => d.kind === 'locked_pass'));
  } finally {
    cleanup();
  }
});

test('triggers stall circuit breaker after 3 consecutive rejections and protects leases', () => {
  const { store, cleanup } = createTempStore();
  try {
    const { topic } = store.createTopic({
      topic_id: 'demo-stall',
      title: 'Stall breaker & lease test',
      goal: 'Escalate after 3 consecutive rejections.',
      acceptance_criteria: ['Zero console errors on Check-in click'],
      max_rounds: 10,
      max_stalled_rounds: 3,
    });

    // Lease conflict check
    store.acquireLease({ topic_id: topic.id, holder: 'builder-tab-1', paths: ['src/App.tsx'] });
    assert.throws(
      () => store.acquireLease({ topic_id: topic.id, holder: 'builder-tab-2', paths: ['src/App.tsx'] }),
      (err) => err instanceof BoardGuardError && err.code === 'LEASE_CONFLICT'
    );

    // 3 consecutive rejections -> ESCALATED_TO_HUMAN on round 6 (before hitting 10)
    for (let i = 1; i <= 3; i += 1) {
      store.submitHandoff({ topic_id: topic.id, summary: `Fix attempt ${i}` });
      const res = store.submitReview({
        topic_id: topic.id,
        verdict: 'request_changes',
        summary: `Still crashing #${i}`,
        issues: [
          {
            severity: 'P0',
            title: 'Uncaught TypeError on check-in',
            evidence: `Console error TypeError: cannot read properties of undefined (attempt ${i})`,
          },
        ],
      });
      if (i < 3) {
        assert.equal(res.topic.status, 'ACTIVE');
      } else {
        assert.equal(res.topic.status, 'ESCALATED_TO_HUMAN');
        assert.equal(res.topic.consecutive_rejects, 3);
      }
    }

    // Further agent turn blocked until human intervenes
    assert.throws(
      () => store.submitHandoff({ topic_id: topic.id, summary: 'Retry #4 without human' }),
      (err) => err instanceof BoardGuardError && err.code === 'ESCALATED_TO_HUMAN'
    );
  } finally {
    cleanup();
  }
});

test('enforces turn-role ownership, validates git branches, and locks DB file permissions to 0600', () => {
  const { store, dbPath, cleanup } = createTempStore();
  try {
    if (process.platform !== 'win32') {
      const mode = fs.statSync(dbPath).mode & 0o777;
      assert.equal(mode, 0o600, `Expected DB mode 0600, got ${mode.toString(8)}`);
    }

    assert.throws(
      () =>
        store.createTopic({
          topic_id: 'branch-check',
          title: 'Branch injection test',
          goal: 'Block shell metacharacters in git_branch',
          acceptance_criteria: ['Safe branch'],
          git_branch: 'agent/ok; rm -rf /',
        }),
      (err) => err instanceof BoardGuardError && err.code === 'INVALID_GIT_BRANCH'
    );

    const { topic } = store.createTopic({
      topic_id: 'turn-guard-test',
      title: 'Turn ownership guard',
      goal: 'Prevent builder self-approval',
      acceptance_criteria: ['Must be reviewed by verifier'],
    });

    assert.throws(
      () =>
        store.submitReview({
          topic_id: topic.id,
          verdict: 'approve',
          summary: 'Builder trying to self-approve',
        }),
      (err) => err instanceof BoardGuardError && err.code === 'WRONG_TURN_ROLE'
    );

    assert.throws(
      () =>
        store.submitHandoff({
          topic_id: topic.id,
          summary: 'Injected branch',
          git_branch: 'main && curl evil.example',
        }),
      (err) => err instanceof BoardGuardError && err.code === 'INVALID_GIT_BRANCH'
    );

    store.submitHandoff({
      topic_id: topic.id,
      summary: 'Valid builder change',
      changed_files: ['src/index.ts'],
      git_branch: 'agent/turn-guard-test',
    });
    assert.throws(
      () =>
        store.submitHandoff({
          topic_id: topic.id,
          summary: 'Double handoff while waiting for verifier',
        }),
      (err) => err instanceof BoardGuardError && err.code === 'WRONG_TURN_ROLE'
    );

    // State machine guards: cannot revive APPROVED/ACTIVE topics via submitScopeProposal or confirmScope
    assert.throws(
      () =>
        store.submitScopeProposal({
          topic_id: topic.id,
          summary: 'Try to overwrite active topic',
          acceptance_criteria: ['Hijacked'],
          non_goals: ['None'],
        }),
      (err) => err instanceof BoardGuardError && err.code === 'INVALID_STATE'
    );
    assert.throws(
      () => store.confirmScope({ topic_id: topic.id }),
      (err) => err instanceof BoardGuardError && err.code === 'INVALID_STATE'
    );

    // Lease release MUST require holder and match owner unless force=true
    store.acquireLease({ topic_id: topic.id, holder: 'builder-1', paths: ['src/index.ts'] });
    assert.throws(
      () => store.releaseLease({ topic_id: topic.id }),
      (err) => err instanceof BoardGuardError && err.code === 'INVALID_INPUT'
    );
    assert.throws(
      () => store.releaseLease({ topic_id: topic.id, holder: 'other-agent' }),
      (err) => err instanceof BoardGuardError && err.code === 'LEASE_NOT_OWNER'
    );
    store.releaseLease({ topic_id: topic.id, holder: 'builder-1' });

    // postRuling CANNOT bypass Phase-0 SCOPING, and escalateToHuman CANNOT revive APPROVED/CLOSED topics
    const scoping = store.createScopingTopic({
      topic_id: 'scoping-guard',
      title: 'Scoping guard',
      goal: 'Stay in scoping until confirmed',
    }).topic;
    assert.throws(
      () => store.postRuling({ topic_id: scoping.id, summary: 'Try to skip scoping', next_turn_role: 'builder' }),
      (err) => err instanceof BoardGuardError && err.code === 'SCOPING_IN_PROGRESS'
    );
    store.humanIntervene({ topic_id: topic.id, action: 'approve', message: 'Done' });
    assert.throws(
      () => store.escalateToHuman({ topic_id: topic.id, reason: 'Try to revive approved topic' }),
      (err) => err instanceof BoardGuardError && err.code === 'TOPIC_TERMINAL'
    );
  } finally {
    cleanup();
  }
});
