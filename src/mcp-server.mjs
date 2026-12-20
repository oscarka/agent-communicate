#!/usr/bin/env node
/**
 * Zero-dependency MCP Stdio Server (JSON-RPC 2.0, pure Node >=22).
 * Works immediately after GitHub clone with zero `npm install` required.
 */
import readline from 'node:readline';
import { BlackboardStore, BoardGuardError, DEFAULT_DB_PATH, DEFAULT_MEDIA_DIR } from './store.mjs';
import { recordUiSession } from './verify-recorder.mjs';

const SERVER_INFO = {
  name: 'pocketagents-plugin-relay',
  version: '0.4.1',
};

const store = new BlackboardStore(DEFAULT_DB_PATH);

function decorateMcpResult(toolName, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const topicObj = raw.topic && typeof raw.topic === 'object' ? raw.topic : null;
  const firstTopic = Array.isArray(raw.topics) && raw.topics.length > 0 ? raw.topics[0] : null;
  const status =
    (typeof raw.status === 'string' && raw.status) ||
    (topicObj && typeof topicObj.status === 'string' && topicObj.status) ||
    (raw.video?.ok ? 'recorded' : Array.isArray(raw.topics) ? `${raw.topics.length}_topics` : 'ok');
  const taskId =
    (typeof raw.task_id === 'string' && raw.task_id) ||
    (topicObj && typeof topicObj.id === 'string' && topicObj.id) ||
    (typeof raw.topic_id === 'string' && raw.topic_id) ||
    (firstTopic && typeof firstTopic.id === 'string' && firstTopic.id) ||
    '';
  const nextAction =
    (typeof raw.next_action === 'string' && raw.next_action) ||
    (topicObj && typeof topicObj.next_turn_role === 'string' && `next_turn:${topicObj.next_turn_role}`) ||
    (typeof raw.notice === 'string' && raw.notice.slice(0, 180)) ||
    (raw.video?.ok ? 'inspect_recording_mp4' : '');

  return {
    tool: toolName,
    status,
    ...(taskId ? { task_id: taskId } : {}),
    ...(nextAction ? { next_action: nextAction } : {}),
    ...raw,
  };
}

function ok(payload, toolName = '') {
  const decorated = toolName ? decorateMcpResult(toolName, payload) : payload;
  return {
    content: [{ type: 'text', text: JSON.stringify(decorated, null, 2) }],
  };
}

function fail(err) {
  const payload =
    err instanceof BoardGuardError
      ? { error: err.code, message: err.message, details: err.details }
      : { error: 'INTERNAL_ERROR', message: err?.message || String(err) };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

const TOOLS = [
  {
    name: 'create_topic',
    description:
      'Create a new multi-agent collaboration topic with a frozen contract (acceptance_criteria + non_goals) and a hard round limit (default 10).',
    inputSchema: {
      type: 'object',
      required: ['title', 'goal', 'acceptance_criteria'],
      properties: {
        topic_id: { type: 'string', description: 'Optional custom slug ID (auto-generated if omitted).' },
        title: { type: 'string', minLength: 1, description: 'Short topic title.' },
        repo: { type: 'string', description: 'Target repo, e.g. owner/my-app.' },
        goal: { type: 'string', minLength: 1, description: 'Concrete goal of this collaboration topic.' },
        acceptance_criteria: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: 'Measurable acceptance criteria. Verifier can only block on these.',
        },
        non_goals: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit out-of-scope items to prevent scope creep.',
        },
        aesthetic_anchor: {
          type: 'string',
          description: 'Optional visual/UX style reference anchor for UI evaluation.',
        },
        max_rounds: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: 'Hard cap on total agent turns (handoff/review/ruling). Default 10.',
        },
        max_stalled_rounds: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          default: 3,
          description: 'Auto-escalate to human after this many consecutive rejections. Default 3.',
        },
        created_by: { type: 'string', default: 'human' },
      },
    },
    handler: (args) => store.createTopic(args || {}),
  },
  {
    name: 'read_board',
    description:
      'Read the blackboard state. Omit topic_id to list all topics; pass topic_id to inspect contract, round counter (X/max_rounds), next_turn_role, locked decisions, active lease, and messages.',
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'string', description: 'Topic ID to inspect. Omit to list all topics.' },
        since_id: { type: 'integer', minimum: 0, default: 0, description: 'Only return messages with id > since_id.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 30 },
      },
    },
    handler: (args) => store.readBoard(args || {}),
  },
  {
    name: 'acquire_lease',
    description:
      'Acquire an advisory edit lease on a topic before modifying repository files, preventing concurrent conversations from overwriting each other.',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'holder'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        holder: { type: 'string', minLength: 1, description: 'Agent/conversation identifier, e.g. builder-tab-1.' },
        paths: { type: 'array', items: { type: 'string' }, default: [], description: 'Files or directories you plan to edit.' },
        ttl_minutes: { type: 'integer', minimum: 1, maximum: 120, default: 20 },
      },
    },
    handler: (args) => store.acquireLease({ ...(args || {}), force: false }),
  },
  {
    name: 'release_lease',
    description: 'Release an advisory edit lease owned by your holder ID on a topic.',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'holder'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        holder: { type: 'string', minLength: 1, description: 'Must match the current lease holder.' },
      },
    },
    handler: (args) => store.releaseLease({ ...(args || {}), force: false }),
  },
  {
    name: 'submit_handoff',
    description:
      'Builder submits completed work for independent verification. Consumes 1 round, releases edit lease, and flips next_turn_role to verifier (or PAUSED_MAX_ROUNDS at limit).',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'summary'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        sender_id: { type: 'string', default: 'builder' },
        summary: { type: 'string', minLength: 1, description: '1-2 sentence summary of what changed.' },
        body: { type: 'string', default: '', description: 'Details, tradeoffs, and verification notes.' },
        changed_files: { type: 'array', items: { type: 'string' }, default: [] },
        verification_hint: {
          type: 'string',
          default: '',
          description: 'Exact command, URL, or steps for Verifier to test live.',
        },
        build_status: { type: 'string', default: 'unknown', description: 'e.g. build passed / tests 12/12 passed.' },
        artifacts: { type: 'array', items: { type: 'string' }, default: [], description: 'Commit SHAs, screenshots, or log file paths.' },
      },
    },
    handler: (args) => store.submitHandoff(args || {}),
  },
  {
    name: 'submit_review',
    description:
      'Verifier submits an independent, evidence-backed review. Consumes 1 round. Server ENFORCES: P0/P1 issues require concrete evidence; P2 nits CANNOT block approval; consecutive rejections auto-escalate.',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'verdict', 'summary'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        sender_id: { type: 'string', default: 'verifier' },
        verdict: { type: 'string', enum: ['approve', 'request_changes'] },
        summary: { type: 'string', minLength: 1, description: 'Concise verification verdict summary.' },
        body: { type: 'string', default: '' },
        issues: {
          type: 'array',
          default: [],
          items: {
            type: 'object',
            required: ['severity', 'title'],
            properties: {
              severity: { type: 'string', enum: ['P0', 'P1', 'P2'] },
              title: { type: 'string', minLength: 1 },
              evidence: {
                type: 'string',
                default: '',
                description: 'Mandatory concrete evidence for P0/P1: screenshot path, console error, repro steps, or test output.',
              },
              contract_ref: { type: 'string', default: '', description: 'Which acceptance criterion this relates to.' },
              location: { type: 'string', default: '', description: 'Page/route/component/file location.' },
            },
          },
        },
        screenshots: { type: 'array', items: { type: 'string' }, default: [], description: 'Paths to captured screenshots or video evidence files.' },
        passed_items: {
          type: 'array',
          items: { type: 'string' },
          default: [],
          description: 'Aspects that already passed and should be locked against regression in future rounds.',
        },
      },
    },
    handler: (args) => store.submitReview(args || {}),
  },
  {
    name: 'post_ruling',
    description:
      'Gatekeeper resolves scope disputes, dismisses out-of-scope review issues, or routes next_turn_role. Consumes 1 round.',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'summary'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        sender_id: { type: 'string', default: 'gatekeeper' },
        summary: { type: 'string', minLength: 1 },
        body: { type: 'string', default: '' },
        next_turn_role: { type: 'string', enum: ['builder', 'verifier', 'human'], default: 'builder' },
        dismissed_issues: { type: 'array', items: { type: 'string' }, default: [] },
        approved_scope_notes: { type: 'array', items: { type: 'string' }, default: [] },
        reset_stall_counter: { type: 'boolean', default: false },
      },
    },
    handler: (args) => store.postRuling(args || {}),
  },
  {
    name: 'lock_decision',
    description:
      'Record a locked passing check, scope boundary, or team lesson so future rounds do not regress or repeat mistakes.',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'content'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        kind: { type: 'string', enum: ['locked_pass', 'scope_boundary', 'lesson'], default: 'lesson' },
        content: { type: 'string', minLength: 1 },
        created_by: { type: 'string', default: 'agent' },
      },
    },
    handler: (args) => store.lockDecision(args || {}),
  },
  {
    name: 'escalate_to_human',
    description:
      'Immediately pause the topic (ESCALATED_TO_HUMAN) when stuck, ambiguous, or needing a product/aesthetic call from the human.',
    inputSchema: {
      type: 'object',
      required: ['topic_id', 'reason'],
      properties: {
        topic_id: { type: 'string', minLength: 1 },
        sender_role: { type: 'string', default: 'agent' },
        sender_id: { type: 'string', default: '' },
        reason: { type: 'string', minLength: 1 },
        options: { type: 'array', items: { type: 'string' }, default: [], description: 'Concrete options for the human to pick from.' },
      },
    },
    handler: (args) => store.escalateToHuman(args || {}),
  },
  {
    name: 'record_ui_session',
    description:
      'Run an unattended Headless Chrome interaction script against a localhost/allowlisted HTTP(S) URL to capture an H.264 operation video (recording.mp4), numbered keyframe PNG screenshots, and a DOM/console/network telemetry report (report.json) inside the managed media directory. Verifier should then inspect recording.mp4 and keyframe PNGs via read_file before submitting a review.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'Starting http(s)://localhost (or allowlisted) URL of the live app to inspect.' },
        out_dir: { type: 'string', description: 'Optional subdirectory name inside the managed media directory (auto-generated if omitted).' },
        viewport: {
          type: 'object',
          properties: {
            width: { type: 'integer', minimum: 280, maximum: 2560, default: 390 },
            height: { type: 'integer', minimum: 400, maximum: 2560, default: 844 },
            deviceScaleFactor: { type: 'number', minimum: 1, maximum: 3, default: 2 },
          },
          description: 'Viewport dimensions. Defaults to mobile 390x844 @2x.',
        },
        steps: {
          type: 'array',
          default: [],
          description: 'Ordered user interaction steps to record.',
          items: {
            type: 'object',
            required: ['action'],
            properties: {
              action: { type: 'string', enum: ['goto', 'wait', 'click', 'fill', 'scroll', 'screenshot'] },
              selector: { type: 'string' },
              text: { type: 'string' },
              value: { type: 'string' },
              url: { type: 'string' },
              ms: { type: 'integer' },
              y: { type: 'number' },
              to: { type: 'string', enum: ['top', 'bottom'] },
              name: { type: 'string' },
              fullPage: { type: 'boolean' },
              delayMs: { type: 'integer' },
              stopOnError: { type: 'boolean' },
            },
          },
        },
        record_video: { type: 'boolean', default: true, description: 'Encode screencast frames into recording.mp4 via ffmpeg.' },
        step_delay_ms: { type: 'integer', minimum: 50, maximum: 5000, default: 350 },
      },
    },
    handler: async (args = {}) => {
      const { reportPath, report } = await recordUiSession({
        url: args.url,
        outDir: args.out_dir,
        allowedOutRoot: DEFAULT_MEDIA_DIR,
        viewport: args.viewport,
        steps: args.steps || [],
        recordVideo: args.record_video !== false,
        stepDelayMs: args.step_delay_ms ?? 350,
      });
      return {
        reportPath,
        video: report.video,
        screenshots: report.screenshots.map((s) => ({
          label: s.label,
          path: s.path,
          overflowX: s.audit?.overflowX ?? 0,
        })),
        telemetry: report.telemetry,
        stepCount: report.steps.length,
        failedSteps: report.steps.filter((s) => !s.ok),
      };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  const { id, method, params } = req || {};
  const hasId = id !== undefined && id !== null;

  // Notifications have no id and must NOT produce a response
  if (!hasId) {
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVersion = typeof params?.protocolVersion === 'string' && params.protocolVersion
        ? params.protocolVersion
        : '2024-11-05';
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOLS.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = String(params?.name || '');
      const tool = TOOL_MAP.get(toolName);
      if (!tool) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        });
        return;
      }
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      let result;
      try {
        result = ok(await tool.handler(args), toolName);
      } catch (err) {
        result = fail(err);
      }
      writeMessage({ jsonrpc: '2.0', id, result });
      return;
    }

    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    writeMessage({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err?.message || 'Internal error' },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleRequest(parsed);
});

rl.on('close', () => {
  try {
    store.close();
  } catch {
    // ignore
  }
  process.exit(0);
});
