#!/usr/bin/env node
/**
 * verify-recorder.mjs — Unattended Headless Chrome Operation Video (.mp4) +
 * Keyframe Screenshot (.png) + DOM/Console/Network Telemetry Recorder.
 *
 * Zero third-party npm dependencies: uses Node 22 built-in WebSocket, local
 * Chrome `--headless=new` via CDP (`Page.startScreencast`), and `ffmpeg` to
 * produce smooth, real-time H.264 MP4 videos playable in Antigravity `read_file`
 * and PocketAgents mobile streaming.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MEDIA_DIR } from './store.mjs';

const BLOCKED_HOSTS = new Set(['169.254.169.254', 'metadata.google.internal', 'metadata.goog']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function validateRecorderUrl(rawUrl, extraAllowedHosts = []) {
  const input = String(rawUrl || '').trim();
  if (!input) throw new Error('url is required');
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid URL: ${input.slice(0, 120)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked URL protocol '${parsed.protocol}'. Only http: and https: are allowed.`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host)) {
    throw new Error(`Blocked target host '${host}'.`);
  }
  const envHosts = String(process.env.AGENT_VERIFY_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const allowedSet = new Set([
    ...LOOPBACK_HOSTS,
    ...envHosts,
    ...(extraAllowedHosts || []).map((h) => String(h || '').trim().toLowerCase()).filter(Boolean),
  ]);
  if (!allowedSet.has(host)) {
    throw new Error(
      `Host '${host}' is not allowed by verify-recorder. Only localhost/127.0.0.1/::1 (or AGENT_VERIFY_ALLOWED_HOSTS) may be recorded.`
    );
  }
  return parsed.toString();
}

export function resolveSafeOutDir(rawOutDir, allowedRoot = DEFAULT_MEDIA_DIR) {
  const rootPath = path.resolve(allowedRoot || DEFAULT_MEDIA_DIR);
  fs.mkdirSync(rootPath, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(rootPath);

  let candidate;
  if (!rawOutDir || !String(rawOutDir).trim()) {
    candidate = path.join(realRoot, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  } else {
    const trimmed = String(rawOutDir).trim();
    candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(realRoot, trimmed);
  }

  // Verify the nearest existing ancestor does not escape realRoot via symlinks
  let probe = candidate;
  const trailingParts = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    trailingParts.unshift(path.basename(probe));
    probe = parent;
  }
  const realAncestor = fs.realpathSync(probe);
  const resolvedTarget = path.resolve(realAncestor, ...trailingParts);
  const rel = path.relative(realRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Blocked outDir '${candidate}': recordings must stay inside '${realRoot}'.`
    );
  }
  if (fs.existsSync(resolvedTarget)) {
    const st = fs.lstatSync(resolvedTarget);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Blocked outDir '${resolvedTarget}': must be a regular directory (not a symlink).`);
    }
  }
  fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 });
  return fs.realpathSync(resolvedTarget);
}

const DEFAULT_CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export function findChromeBinary() {
  for (const bin of DEFAULT_CHROME_CANDIDATES) {
    if (fs.existsSync(bin)) return bin;
  }
  const which = spawnSync('which', ['google-chrome', 'chromium', 'chromium-browser'], {
    encoding: 'utf8',
  });
  const first = String(which.stdout || '')
    .split('\n')
    .map((s) => s.trim())
    .find(Boolean);
  return first || '';
}

export function findFfmpegBinary() {
  if (process.env.FFMPEG_BIN && fs.existsSync(process.env.FFMPEG_BIN)) {
    return process.env.FFMPEG_BIN;
  }
  const which = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' });
  return String(which.stdout || '').trim().split('\n')[0] || '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sanitizeLabel(text, fallback = 'step') {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || fallback;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), 15000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message || 'connection failed'}`));
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) {
            rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result || {});
          }
          return;
        }
        if (msg.method) {
          const handlers = this.listeners.get(msg.method) || [];
          for (const h of handlers) {
            try {
              h(msg.params || {}, msg.sessionId);
            } catch {
              // keep event loop resilient
            }
          }
        }
      });
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout: ${method}`));
      }, 20000);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function launchHeadlessChrome(chromeBin, width, height) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-chrome-'));
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-gpu',
    `--window-size=${width},${height}`,
    '--hide-scrollbars',
    'about:blank',
  ];

  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  const cleanup = async () => {
    const exited = new Promise((resolve) => {
      if (proc.exitCode !== null || proc.killed) return resolve();
      proc.once('exit', () => resolve());
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    await Promise.race([exited, sleep(350)]);
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      await Promise.race([exited, sleep(150)]);
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  let wsUrl;
  try {
    wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for Chrome DevTools endpoint. stderr:\n${stderrBuf}`));
      }, 15000);

      proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited prematurely (code ${code}). stderr:\n${stderrBuf}`));
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  } catch (err) {
    await cleanup();
    throw err;
  }

  return { proc, wsUrl, userDataDir, cleanup };
}

function encodeFramesToMp4({ ffmpegBin, frames, outMp4Path, workDir }) {
  if (!ffmpegBin) {
    return { ok: false, reason: 'ffmpeg not found on PATH' };
  }
  if (!frames || frames.length === 0) {
    return { ok: false, reason: 'No screencast frames captured' };
  }
  const realWorkDir = fs.realpathSync(workDir);
  const concatFile = path.join(realWorkDir, 'concat.txt');
  const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]+$/;
  const lines = [];
  const safeNames = [];

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const rawFile = String(f.file || '');
    if (/[\r\n\0]/.test(rawFile)) {
      throw new Error('Blocked frame path containing control characters');
    }
    const realFrame = fs.realpathSync(rawFile);
    const rel = path.relative(realWorkDir, realFrame);
    if (rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep) || !SAFE_BASENAME_RE.test(rel)) {
      throw new Error(`Blocked frame file outside work directory: ${rel}`);
    }
    safeNames.push(rel);
    let durSec = 0.8;
    if (i < frames.length - 1) {
      const deltaMs = frames[i + 1].ts - f.ts;
      durSec = Math.max(0.06, Math.min(2.0, deltaMs / 1000));
    } else {
      durSec = 1.2; // Hold final frame briefly so reviewers can read end state clearly
    }
    lines.push(`file '${rel}'`);
    lines.push(`duration ${durSec.toFixed(3)}`);
  }
  // FFmpeg concat demuxer requires repeating the final file without duration
  lines.push(`file '${safeNames[safeNames.length - 1]}'`);
  fs.writeFileSync(concatFile, `${lines.join('\n')}\n`, 'utf8');

  const res = spawnSync(
    ffmpegBin,
    [
      '-y',
      '-f',
      'concat',
      '-i',
      'concat.txt',
      '-vf',
      'fps=15,scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'fast',
      '-crf',
      '23',
      '-movflags',
      '+faststart',
      outMp4Path,
    ],
    { cwd: realWorkDir, encoding: 'utf8', timeout: 60000 }
  );

  if (res.status !== 0) {
    return {
      ok: false,
      reason: `ffmpeg exited ${res.status}: ${(res.stderr || '').slice(-400)}`,
    };
  }
  const stat = fs.statSync(outMp4Path);
  return { ok: true, path: outMp4Path, bytes: stat.size, frameCount: frames.length };
}

/**
 * Record an interactive UI verification session and produce:
 * - recording.mp4 (H.264 real-time video of all clicks, inputs, scrolls & transitions)
 * - 01-<name>.png ... (crisp keyframe PNG screenshots)
 * - report.json (DOM overflow, small touch targets, console/JS/HTTP errors, step timings)
 */
export async function recordUiSession({
  url,
  outDir,
  allowedOutRoot = DEFAULT_MEDIA_DIR,
  allowedHosts = [],
  viewport = { width: 390, height: 844, deviceScaleFactor: 2 },
  steps = [],
  recordVideo = true,
  stepDelayMs = 350,
} = {}) {
  const safeUrl = validateRecorderUrl(url, allowedHosts);
  for (const step of steps || []) {
    const act = String(step?.action || '').toLowerCase();
    if (act === 'eval') {
      throw new Error("Step action 'eval' is disabled for security.");
    }
    if (act === 'goto') {
      validateRecorderUrl(step.url, allowedHosts);
    }
  }
  const safeOutDir = resolveSafeOutDir(outDir, allowedOutRoot);

  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    throw new Error('Google Chrome / Chromium binary not found. Set CHROME_BIN to proceed.');
  }
  const ffmpegBin = findFfmpegBinary();

  const framesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-frames-'));

  const width = Number(viewport.width || 390);
  const height = Number(viewport.height || 844);
  const dpr = Number(viewport.deviceScaleFactor || 2);

  let chrome = null;
  let client = null;

  const consoleErrors = [];
  const consoleWarnings = [];
  const exceptions = [];
  const httpErrors = [];
  const failedRequests = [];
  const blockedRequests = [];
  const frames = [];
  const screenshots = [];
  const stepResults = [];
  let pendingRequests = 0;

  // Build pinned loopback port allowlist from initial URL, goto steps, and explicit host:port entries
  const allowedLoopbackPorts = new Set();
  const addPinnedPort = (uStr) => {
    try {
      const parsed = new URL(uStr);
      const h = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (LOOPBACK_HOSTS.has(h) || LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        const effPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
        allowedLoopbackPorts.add(effPort);
      }
    } catch {
      // ignore
    }
  };
  addPinnedPort(safeUrl);
  for (const step of steps || []) {
    if (String(step?.action || '').toLowerCase() === 'goto' && step.url) {
      addPinnedPort(step.url);
    }
  }
  const hostPortEntries = [
    ...String(process.env.AGENT_VERIFY_ALLOWED_HOSTS || '').split(','),
    ...(allowedHosts || []),
  ]
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  const cleanExtraHosts = [];
  for (const entry of hostPortEntries) {
    const colonIdx = entry.lastIndexOf(':');
    if (colonIdx > 0 && !entry.endsWith(']')) {
      const hPart = entry.slice(0, colonIdx).replace(/^\[|\]$/g, '');
      const pPart = entry.slice(colonIdx + 1);
      if (hPart) cleanExtraHosts.push(hPart);
      if (/^\d+$/.test(pPart) && LOOPBACK_HOSTS.has(hPart)) {
        allowedLoopbackPorts.add(pPart);
      }
    } else {
      cleanExtraHosts.push(entry.replace(/^\[|\]$/g, ''));
    }
  }

  let chromeDebugPort = '';

  function isSubrequestAllowed(reqUrl, resourceType = '') {
    if (!reqUrl) return { ok: false, reason: 'Empty URL' };
    if (reqUrl === 'about:blank') return { ok: true };
    if ((reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) && resourceType !== 'Document') {
      return { ok: true };
    }
    let validated;
    try {
      validated = new URL(validateRecorderUrl(reqUrl, cleanExtraHosts));
    } catch (err) {
      return { ok: false, reason: err.message };
    }
    const h = validated.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (LOOPBACK_HOSTS.has(h) || LOOPBACK_HOSTS.has(validated.hostname.toLowerCase())) {
      const effPort = validated.port || (validated.protocol === 'https:' ? '443' : '80');
      if (chromeDebugPort && effPort === chromeDebugPort) {
        return { ok: false, reason: `Blocked request to Chrome DevTools port ${effPort}` };
      }
      // Fail-closed: remote pages have empty allowedLoopbackPorts and are blocked from ALL loopback ports!
      if (!allowedLoopbackPorts.has(effPort)) {
        return {
          ok: false,
          reason: `Blocked cross-port loopback request to ${h}:${effPort} (pinned ports: ${[...allowedLoopbackPorts].join(',') || 'none'})`,
        };
      }
    }
    return { ok: true };
  }

  try {
    chrome = await launchHeadlessChrome(chromeBin, width, height);
    try {
      chromeDebugPort = new URL(chrome.wsUrl).port || '';
    } catch {
      chromeDebugPort = '';
    }
    client = new CdpClient(chrome.wsUrl);
    await client.connect();
    const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await client.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    const attachedSessions = new Set([sessionId]);

    const send = (method, params = {}) => client.send(method, params, sessionId);

    // Intercept ALL network requests across the main page AND attached child workers/OOP iframes
    client.on('Fetch.requestPaused', (params, sid) => {
      const targetSid = sid || sessionId;
      if (!attachedSessions.has(targetSid)) return;
      const reqUrl = String(params.request?.url || '');
      const resourceType = String(params.resourceType || '');
      const verdict = isSubrequestAllowed(reqUrl, resourceType);
      if (!verdict.ok) {
        blockedRequests.push({
          ts: Date.now(),
          url: reqUrl,
          resourceType,
          reason: verdict.reason,
        });
        void client
          .send(
            'Fetch.failRequest',
            { requestId: params.requestId, errorReason: 'BlockedByClient' },
            targetSid
          )
          .catch(() => {});
        return;
      }
      void client
        .send('Fetch.continueRequest', { requestId: params.requestId }, targetSid)
        .catch(() => {});
    });

    // Pause newly created popups, OOP iframes, and Web Workers BEFORE they execute a single request
    client.on('Target.attachedToTarget', (params) => {
      const childSid = params?.sessionId;
      const info = params?.targetInfo;
      if (!childSid || !info || info.targetId === targetId) return;
      if (info.type === 'page') {
        blockedRequests.push({
          ts: Date.now(),
          url: String(info.url || 'popup'),
          resourceType: 'PopupTarget',
          reason: 'Blocked popup / new tab target before startup',
        });
        void client.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
        return;
      }
      attachedSessions.add(childSid);
      void (async () => {
        try {
          await client.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, childSid);
        } catch {
          // target types without Fetch domain still resume safely below
        }
        try {
          await client.send('Runtime.runIfWaitingForDebugger', {}, childSid);
        } catch {
          // ignore if target already closed
        }
      })();
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: width <= 540,
    });

    // Telemetry listeners
    client.on('Runtime.consoleAPICalled', (params, sid) => {
      if (sid !== sessionId) return;
      const text = (params.args || [])
        .map((a) => a.value ?? a.description ?? '')
        .filter(Boolean)
        .join(' ');
      if (params.type === 'error') consoleErrors.push({ ts: Date.now(), text });
      if (params.type === 'warning') consoleWarnings.push({ ts: Date.now(), text });
    });

    client.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      const d = params.exceptionDetails || {};
      exceptions.push({
        ts: Date.now(),
        text: d.exception?.description || d.text || 'Uncaught exception',
        line: d.lineNumber,
      });
    });

    client.on('Log.entryAdded', (params, sid) => {
      if (sid !== sessionId) return;
      if (params.entry?.level === 'error') {
        const entryUrl = params.entry.url || '';
        if (entryUrl.endsWith('/favicon.ico')) return;
        consoleErrors.push({
          ts: Date.now(),
          source: params.entry.source,
          text: params.entry.text,
          url: entryUrl,
        });
      }
    });

    client.on('Network.requestWillBeSent', (_p, sid) => {
      if (sid === sessionId) pendingRequests += 1;
    });
    client.on('Network.loadingFinished', (_p, sid) => {
      if (sid === sessionId) pendingRequests = Math.max(0, pendingRequests - 1);
    });
    client.on('Network.loadingFailed', (params, sid) => {
      if (sid !== sessionId) return;
      pendingRequests = Math.max(0, pendingRequests - 1);
      failedRequests.push({
        ts: Date.now(),
        errorText: params.errorText,
        type: params.type,
      });
    });
    client.on('Network.responseReceived', (params, sid) => {
      if (sid !== sessionId) return;
      const status = params.response?.status || 0;
      const respUrl = params.response?.url || '';
      if (status >= 400 && !respUrl.endsWith('/favicon.ico')) {
        httpErrors.push({
          ts: Date.now(),
          status,
          url: respUrl,
        });
      }
    });

    // Screencast frame receiver
    let frameIndex = 0;
    client.on('Page.screencastFrame', (params, sid) => {
      if (sid !== sessionId) return;
      void send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      const idx = ++frameIndex;
      const file = path.join(framesDir, `frame-${String(idx).padStart(5, '0')}.jpg`);
      fs.writeFileSync(file, Buffer.from(params.data, 'base64'));
      frames.push({ file, ts: Date.now() });
    });

    async function waitNetworkIdle(idleMs = 400, timeoutMs = 8000) {
      const start = Date.now();
      let idleSince = pendingRequests === 0 ? Date.now() : 0;
      while (Date.now() - start < timeoutMs) {
        if (pendingRequests === 0) {
          if (!idleSince) idleSince = Date.now();
          if (Date.now() - idleSince >= idleMs) return;
        } else {
          idleSince = 0;
        }
        await sleep(60);
      }
    }

    async function evalJs(expression) {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval error'
        );
      }
      return res.result?.value;
    }

    async function injectTapRingHelper() {
      await evalJs(`(() => {
        if (window.__vrTap) return;
        window.__vrTap = (el) => {
          if (!el || !el.getBoundingClientRect) return;
          const r = el.getBoundingClientRect();
          const dot = document.createElement('div');
          dot.style.cssText = [
            'position:fixed',
            'pointer-events:none',
            'z-index:2147483647',
            'width:28px',
            'height:28px',
            'margin-left:-14px',
            'margin-top:-14px',
            'border-radius:999px',
            'border:3px solid rgba(13,148,136,0.9)',
            'background:rgba(13,148,136,0.22)',
            'left:' + (r.left + r.width / 2) + 'px',
            'top:' + (r.top + r.height / 2) + 'px',
            'transition:transform 260ms ease-out,opacity 260ms ease-out',
            'transform:scale(0.65)',
            'opacity:1'
          ].join(';');
          document.body.appendChild(dot);
          requestAnimationFrame(() => {
            dot.style.transform = 'scale(1.45)';
            dot.style.opacity = '0';
          });
          setTimeout(() => dot.remove(), 300);
        };
      })()`);
    }

    async function collectDomAudit() {
      return evalJs(`(() => {
        const docW = document.documentElement.scrollWidth;
        const winW = window.innerWidth;
        const smallTargets = [];
        const interactive = document.querySelectorAll('button, a[href], input, select, textarea, [role="button"]');
        for (const el of interactive) {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.height < 43.5) {
            smallTargets.push({
              tag: el.tagName.toLowerCase(),
              id: el.id || '',
              text: (el.innerText || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 30),
              height: Number(r.height.toFixed(1)),
              width: Number(r.width.toFixed(1))
            });
          }
        }
        return {
          title: document.title,
          targetWidth: ${width},
          scrollWidth: docW,
          innerWidth: winW,
          viewportZoomedOut: winW > ${width},
          overflowX: Math.max(0, docW - winW, docW - ${width}),
          scrollHeight: document.documentElement.scrollHeight,
          scrollY: Math.round(window.scrollY),
          smallTargets
        };
      })()`);
    }

    async function captureScreenshot(label, fullPage = false) {
      const idx = String(screenshots.length + 1).padStart(2, '0');
      const filename = `${idx}-${sanitizeLabel(label)}.png`;
      const outPath = path.join(safeOutDir, filename);
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: Boolean(fullPage),
      });
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      const audit = await collectDomAudit();
      const entry = { label, path: outPath, fullPage: Boolean(fullPage), audit };
      screenshots.push(entry);
      return entry;
    }

    // Start screencast BEFORE navigation so initial load & first paint are captured in video
    if (recordVideo) {
      await send('Page.startScreencast', {
        format: 'jpeg',
        quality: 88,
        maxWidth: Math.min(1280, Math.round(width * dpr)),
        maxHeight: Math.min(1800, Math.round(height * dpr)),
        everyNthFrame: 1,
      });
    }

    const startedAt = Date.now();
    await send('Page.navigate', { url: safeUrl });
    await waitNetworkIdle(450, 10000);
    await injectTapRingHelper();
    await sleep(300);

    // Always capture an initial keyframe screenshot unless user steps immediately start with one
    if (steps.length === 0 || steps[0].action !== 'screenshot') {
      await captureScreenshot('initial', false);
    }

    // Execute user-defined interaction script
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const action = String(step.action || '').toLowerCase();
      const stepStart = Date.now();
      let detail = '';

      try {
        if (action === 'goto') {
          const nextUrl = validateRecorderUrl(step.url, allowedHosts);
          await send('Page.navigate', { url: nextUrl });
          await waitNetworkIdle(450, 10000);
          await injectTapRingHelper();
          detail = `navigated to ${nextUrl}`;
        } else if (action === 'wait') {
          await sleep(Number(step.ms || 400));
          detail = `waited ${step.ms || 400}ms`;
        } else if (action === 'click') {
          const sel = JSON.stringify(step.selector || 'button, a, [role="button"]');
          const matchText = JSON.stringify(step.text || '');
          const found = await evalJs(`(() => {
            const list = Array.from(document.querySelectorAll(${sel}));
            const targetText = ${matchText};
            const el = targetText
              ? list.find((n) => (n.innerText || n.textContent || '').includes(targetText))
              : list[0];
            if (!el) return false;
            el.scrollIntoView({ behavior: 'instant', block: 'center' });
            if (window.__vrTap) window.__vrTap(el);
            el.click();
            return true;
          })()`);
          if (!found) {
            throw new Error(
              `Element not found for click: selector=${step.selector || '(default)'}${step.text ? ` text=${step.text}` : ''}`
            );
          }
          await waitNetworkIdle(250, 5000);
          await sleep(step.delayMs ?? stepDelayMs);
          detail = `clicked ${step.selector || ''}${step.text ? ` [text~="${step.text}"]` : ''}`.trim();
        } else if (action === 'fill') {
          const sel = JSON.stringify(step.selector);
          const val = JSON.stringify(String(step.value ?? ''));
          const found = await evalJs(`(() => {
            const el = document.querySelector(${sel});
            if (!el) return false;
            el.scrollIntoView({ behavior: 'instant', block: 'center' });
            el.focus();
            const proto = el.tagName === 'TEXTAREA'
              ? HTMLTextAreaElement.prototype
              : el.tagName === 'SELECT'
                ? HTMLSelectElement.prototype
                : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, ${val});
            else el.value = ${val};
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          })()`);
          if (!found) throw new Error(`Selector not found for fill: ${step.selector}`);
          await sleep(step.delayMs ?? Math.min(250, stepDelayMs));
          detail = `filled ${step.selector}`;
        } else if (action === 'scroll') {
          const containerSel = step.selector ? JSON.stringify(step.selector) : '';
          if (containerSel) {
            const targetExpr =
              step.to === 'bottom'
                ? 'el.scrollHeight'
                : step.to === 'top'
                  ? '0'
                  : Number(step.y || 300);
            const found = await evalJs(`(() => {
              const el = document.querySelector(${containerSel});
              if (!el) return false;
              el.scrollTo({ top: ${targetExpr}, behavior: 'smooth' });
              return true;
            })()`);
            if (!found) throw new Error(`Selector not found for scroll: ${step.selector}`);
          } else {
            const targetY =
              step.to === 'bottom'
                ? 'document.documentElement.scrollHeight'
                : step.to === 'top'
                  ? '0'
                  : Number(step.y || 300);
            await evalJs(`(() => { window.scrollTo({ top: ${targetY}, behavior: 'smooth' }); })()`);
          }
          await sleep(step.delayMs ?? 550);
          detail = `scrolled ${step.selector || 'window'} to ${step.to ?? step.y ?? 300}`;
        } else if (action === 'screenshot') {
          const shot = await captureScreenshot(step.name || `step-${i + 1}`, Boolean(step.fullPage));
          detail = `saved ${path.basename(shot.path)} (overflowX=${shot.audit.overflowX})`;
        } else {
          throw new Error(`Unsupported step action: ${action}`);
        }

        stepResults.push({
          index: i + 1,
          action,
          label: step.name || step.selector || action,
          ok: true,
          durationMs: Date.now() - stepStart,
          detail,
        });
      } catch (err) {
        // Auto-capture error screenshot so reviewer sees exact broken state!
        let errShotPath = '';
        try {
          const shot = await captureScreenshot(`error-step-${i + 1}`, false);
          errShotPath = shot.path;
        } catch {
          // ignore
        }
        stepResults.push({
          index: i + 1,
          action,
          label: step.name || step.selector || action,
          ok: false,
          durationMs: Date.now() - stepStart,
          error: err.message,
          errorScreenshot: errShotPath,
        });
        if (step.stopOnError !== false) break;
      }
    }

    // Ensure at least a final screenshot if none captured on the last step
    if (steps.length > 0 && steps[steps.length - 1].action !== 'screenshot') {
      await captureScreenshot('final', false);
    }

    // Force one subtle frame capture before stopping screencast so video always has end state
    await sleep(350);
    if (recordVideo) {
      await send('Page.stopScreencast').catch(() => {});
    }

    // If page was completely static and screencast emitted 0 frames, copy viewport PNGs into framesDir
    if (recordVideo && frames.length === 0 && screenshots.length > 0) {
      const viewportShots = screenshots.filter((s) => !s.fullPage);
      const source = viewportShots.length > 0 ? viewportShots : [screenshots[0]];
      for (let i = 0; i < source.length; i += 1) {
        const s = source[i];
        const copyPath = path.join(framesDir, `fallback-${String(i + 1).padStart(5, '0')}.png`);
        fs.copyFileSync(s.path, copyPath);
        frames.push({ file: copyPath, ts: Date.now() });
      }
    }

    const finalAudit = await collectDomAudit();
    const mp4Path = path.join(safeOutDir, 'recording.mp4');
    const videoResult = recordVideo
      ? encodeFramesToMp4({ ffmpegBin, frames, outMp4Path: mp4Path, workDir: framesDir })
      : { ok: false, reason: 'recordVideo=false' };

    const report = {
      url: safeUrl,
      viewport: { width, height, deviceScaleFactor: dpr },
      durationMs: Date.now() - startedAt,
      video: videoResult,
      screenshots,
      steps: stepResults,
      finalAudit,
      telemetry: {
        consoleErrorCount: consoleErrors.length,
        consoleWarningCount: consoleWarnings.length,
        exceptionCount: exceptions.length,
        httpErrorCount: httpErrors.length,
        failedRequestCount: failedRequests.length,
        blockedRequestCount: blockedRequests.length,
        maxOverflowX: Math.max(
          finalAudit.overflowX || 0,
          ...screenshots.map((s) => s.audit?.overflowX || 0)
        ),
        smallTouchTargets: finalAudit.smallTargets || [],
      },
      consoleErrors,
      consoleWarnings,
      exceptions,
      httpErrors,
      failedRequests,
      blockedRequests,
    };

    const reportPath = path.join(safeOutDir, 'report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
    return { reportPath, report };
  } finally {
    client?.close();
    if (chrome) await chrome.cleanup();
    try {
      fs.rmSync(framesDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

// CLI entry: node src/verify-recorder.mjs <scenario.json>
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const scenarioFile = process.argv[2];
  if (!scenarioFile) {
    console.error('Usage: node --no-warnings src/verify-recorder.mjs <scenario.json>');
    process.exit(1);
  }
  const rawSpec = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  // Strictly whitelist user-facing scenario fields; NEVER let scenario.json override allowedOutRoot or allowedHosts!
  const { reportPath, report } = await recordUiSession({
    url: rawSpec.url,
    outDir: rawSpec.outDir,
    viewport: rawSpec.viewport,
    steps: rawSpec.steps,
    recordVideo: rawSpec.recordVideo,
    stepDelayMs: rawSpec.stepDelayMs,
  });
  console.log(
    JSON.stringify(
      {
        reportPath,
        video: report.video,
        screenshotCount: report.screenshots.length,
        screenshots: report.screenshots.map((s) => s.path),
        telemetry: report.telemetry,
      },
      null,
      2
    )
  );
  if (report.steps.some((s) => !s.ok)) process.exitCode = 1;
}
