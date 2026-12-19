#!/usr/bin/env node
import { BlackboardStore, DEFAULT_DB_PATH } from './store.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        if (key in flags) {
          flags[key] = Array.isArray(flags[key]) ? [...flags[key], next] : [flags[key], next];
        } else {
          flags[key] = next;
        }
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function asArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function statusBadge(status) {
  const map = {
    ACTIVE: '[ACTIVE]',
    PAUSED_MAX_ROUNDS: '[PAUSED: MAX ROUNDS]',
    ESCALATED_TO_HUMAN: '[NEEDS HUMAN]',
    APPROVED: '[APPROVED]',
    CLOSED: '[CLOSED]',
  };
  return map[status] || `[${status}]`;
}

function printHelp() {
  console.log(`agent-board CLI (DB: ${DEFAULT_DB_PATH})

Usage:
  npm run board -- list
  npm run board -- create --title "..." --repo "owner/my-app" --goal "..." --criteria "c1" --criteria "c2" [--non-goal "ng1"] [--aesthetic "..."] [--max-rounds 10]
  npm run board -- show <topic_id>
  npm run board -- intervene <topic_id> --action extend|redirect|approve|close [--message "..."] [--extra-rounds 4] [--next builder|verifier|gatekeeper] [--non-goal "..."]
`);
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.help) {
    printHelp();
    return;
  }

  const store = new BlackboardStore(flags.db || DEFAULT_DB_PATH);
  try {
    if (cmd === 'list') {
      const topics = store.listTopics(flags.status || null);
      if (topics.length === 0) {
        console.log('No topics yet. Create one with `npm run board -- create ...` or via MCP `create_topic`.');
        return;
      }
      for (const t of topics) {
        console.log(
          `${statusBadge(t.status)} ${t.id} | ${t.title} | round ${t.current_round}/${t.max_rounds} | next: ${t.next_turn_role}${t.repo ? ` | ${t.repo}` : ''}`
        );
      }
      return;
    }

    if (cmd === 'create') {
      const res = store.createTopic({
        topic_id: flags.id,
        title: flags.title,
        repo: flags.repo || '',
        goal: flags.goal,
        acceptance_criteria: asArray(flags.criteria),
        non_goals: asArray(flags['non-goal']),
        aesthetic_anchor: flags.aesthetic || '',
        max_rounds: flags['max-rounds'] ? Number(flags['max-rounds']) : 10,
        max_stalled_rounds: flags['max-stalled'] ? Number(flags['max-stalled']) : 3,
      });
      console.log(`Created topic: ${res.topic.id}`);
      console.log(`Status: ${res.topic.status} | Rounds: 0/${res.topic.max_rounds} | Next turn: ${res.topic.next_turn_role}`);
      return;
    }

    if (cmd === 'show') {
      const topicId = positional[1];
      if (!topicId) {
        console.error('Usage: npm run board -- show <topic_id>');
        process.exitCode = 1;
        return;
      }
      const data = store.readBoard({ topic_id: topicId, limit: 100 });
      const t = data.topic;
      console.log(`=== ${t.title} (${t.id}) ===`);
      console.log(
        `Status: ${statusBadge(t.status)} | Rounds: ${t.current_round}/${t.max_rounds} | Stalled rejects: ${t.consecutive_rejects}/${t.max_stalled_rounds} | Next turn: ${t.next_turn_role}`
      );
      if (t.repo) console.log(`Repo: ${t.repo}`);
      if (t.active_lease) {
        console.log(`Active Lease: ${t.active_lease.holder} (until ${t.active_lease.expires_at}) paths=${JSON.stringify(t.active_lease.paths)}`);
      }
      console.log(`\nGoal:\n  ${t.goal}`);
      console.log('\nAcceptance Criteria:');
      t.contract.acceptance_criteria.forEach((c, idx) => console.log(`  [${idx + 1}] ${c}`));
      if (t.contract.non_goals.length > 0) {
        console.log('\nNon-Goals (Strictly Out of Scope):');
        t.contract.non_goals.forEach((ng) => console.log(`  - ${ng}`));
      }
      if (t.contract.aesthetic_anchor) {
        console.log(`\nAesthetic Anchor:\n  ${t.contract.aesthetic_anchor}`);
      }
      if (data.decisions.length > 0) {
        console.log('\nLocked Decisions & Scope Log:');
        for (const d of data.decisions) {
          console.log(`  - (${d.kind}) ${d.content} [by ${d.created_by}]`);
        }
      }
      console.log('\nTimeline:');
      for (const m of data.messages) {
        console.log(`  #${m.id} [R${m.round}] (${m.sender_role}/${m.msg_type}) ${m.summary}`);
        if (m.body && m.body !== m.summary) {
          console.log(`     ${m.body.replace(/\n/g, '\n     ')}`);
        }
        if (m.structured?.issues?.length) {
          for (const iss of m.structured.issues) {
            console.log(`     * [${iss.severity}] ${iss.title} | evidence: ${iss.evidence}${iss.location ? ` @ ${iss.location}` : ''}`);
          }
        }
        if (m.artifacts?.length) {
          console.log(`     artifacts: ${m.artifacts.join(', ')}`);
        }
      }
      return;
    }

    if (cmd === 'intervene') {
      const topicId = positional[1];
      if (!topicId || !flags.action) {
        console.error('Usage: npm run board -- intervene <topic_id> --action extend|redirect|approve|close [--message "..."] [--extra-rounds 4]');
        process.exitCode = 1;
        return;
      }
      const res = store.humanIntervene({
        topic_id: topicId,
        action: flags.action,
        message: flags.message || '',
        extra_rounds: flags['extra-rounds'] ? Number(flags['extra-rounds']) : 0,
        next_turn_role: flags.next || 'builder',
        add_non_goals: asArray(flags['non-goal']),
        add_criteria: asArray(flags.criteria),
      });
      console.log(res.notice);
      return;
    }

    console.error(`Unknown command: ${cmd}`);
    printHelp();
    process.exitCode = 1;
  } catch (err) {
    console.error(`Error [${err.code || 'UNKNOWN'}]: ${err.message}`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}

main();
