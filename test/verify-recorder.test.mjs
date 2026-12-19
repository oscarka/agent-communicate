import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { recordUiSession, findChromeBinary, findFfmpegBinary } from '../src/verify-recorder.mjs';

const CLEAN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Recorder Clean Fixture</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, sans-serif; background: #f8fafc; color: #0f172a; padding: 16px; }
  .card { background: #fff; border-radius: 16px; padding: 16px; margin-bottom: 16px; box-shadow: 0 2px 10px rgba(0,0,0,0.06); }
  button, input { min-height: 46px; font-size: 16px; border-radius: 12px; width: 100%; }
  button { background: #0d9488; color: #fff; border: none; margin-top: 10px; cursor: pointer; }
  input { border: 1px solid #cbd5e1; padding: 10px 12px; }
  .spacer { height: 700px; display: flex; align-items: flex-end; color: #475569; }
</style>
</head>
<body>
  <div class="card">
    <h1 id="heading">Clean Page</h1>
    <input id="noteInput" placeholder="输入备注" />
    <button id="saveBtn">保存记录</button>
    <p id="statusText">等待操作</p>
  </div>
  <div class="card spacer"><div id="bottomMark">已滚动到底部</div></div>
  <script>
    document.getElementById('saveBtn').addEventListener('click', () => {
      const val = document.getElementById('noteInput').value || '空';
      document.getElementById('statusText').textContent = '已保存：' + val;
    });
  </script>
</body>
</html>`;

const BUGGY_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Recorder Buggy Fixture</title>
<style>
  body { margin: 0; font-family: -apple-system, sans-serif; padding: 12px; }
  .wide { width: 520px; background: #fee2e2; padding: 12px; }
  #tinyBtn { height: 26px; font-size: 12px; margin-top: 12px; }
</style>
</head>
<body>
  <div class="wide">这个卡片故意超宽，触发 390px 视口横向溢出</div>
  <button id="tinyBtn">触发报错</button>
  <script>
    document.getElementById('tinyBtn').addEventListener('click', async () => {
      console.error('Simulated UI runtime error');
      await fetch('/api/nonexistent-404');
    });
  </script>
</body>
</html>`;

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/clean') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CLEAN_HTML);
      return;
    }
    if (req.url === '/buggy') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(BUGGY_HTML);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('verify-recorder captures valid H.264 MP4 video, crisp PNG keyframes, and clean telemetry', async (t) => {
  if (!findChromeBinary() || !findFfmpegBinary()) {
    t.skip('Chrome or ffmpeg not installed');
    return;
  }

  const { server, baseUrl } = await startFixtureServer();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-clean-'));

  try {
    const { reportPath, report } = await recordUiSession({
      url: `${baseUrl}/clean`,
      outDir,
      allowedOutRoot: outDir,
      viewport: { width: 390, height: 844, deviceScaleFactor: 2 },
      steps: [
        { action: 'fill', selector: '#noteInput', value: '每日记录已更新' },
        { action: 'click', selector: 'button', text: '保存记录' },
        { action: 'screenshot', name: 'after-save' },
        { action: 'scroll', to: 'bottom' },
        { action: 'screenshot', name: 'scrolled-bottom' },
      ],
    });

    assert.equal(fs.existsSync(reportPath), true);
    assert.equal(report.steps.every((s) => s.ok), true, JSON.stringify(report.steps));

    // Check MP4 video exists and decodes cleanly via ffmpeg
    assert.equal(report.video.ok, true, JSON.stringify(report.video));
    assert.equal(fs.existsSync(report.video.path), true);
    assert.ok(report.video.bytes > 1000, `Expected MP4 > 1KB, got ${report.video.bytes}`);
    const probe = spawnSync(findFfmpegBinary(), ['-v', 'error', '-i', report.video.path, '-f', 'null', '-'], {
      encoding: 'utf8',
    });
    assert.equal(probe.status, 0, `ffmpeg decode check failed: ${probe.stderr}`);

    // Check PNG keyframes (initial + after-save + scrolled-bottom)
    assert.equal(report.screenshots.length, 3);
    for (const shot of report.screenshots) {
      const buf = fs.readFileSync(shot.path);
      assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], `Invalid PNG: ${shot.path}`);
    }

    // Check clean telemetry
    assert.equal(report.telemetry.consoleErrorCount, 0);
    assert.equal(report.telemetry.exceptionCount, 0);
    assert.equal(report.telemetry.httpErrorCount, 0);
    assert.equal(report.telemetry.maxOverflowX, 0);
    assert.equal(report.telemetry.smallTouchTargets.length, 0);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('verify-recorder accurately flags overflowX, undersized touch targets, console errors, and HTTP 404s', async (t) => {
  if (!findChromeBinary()) {
    t.skip('Chrome not installed');
    return;
  }

  const { server, baseUrl } = await startFixtureServer();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-buggy-'));

  try {
    const { report } = await recordUiSession({
      url: `${baseUrl}/buggy`,
      outDir,
      allowedOutRoot: outDir,
      viewport: { width: 390, height: 844, deviceScaleFactor: 2 },
      recordVideo: false,
      steps: [
        { action: 'click', selector: '#tinyBtn' },
        { action: 'wait', ms: 200 },
        { action: 'screenshot', name: 'after-bug' },
      ],
    });

    assert.ok(report.telemetry.maxOverflowX >= 100, `Expected overflowX >= 100, got ${report.telemetry.maxOverflowX}`);
    assert.ok(
      report.telemetry.smallTouchTargets.some((t) => t.id === 'tinyBtn' && t.height < 44),
      JSON.stringify(report.telemetry.smallTouchTargets)
    );
    assert.ok(report.telemetry.consoleErrorCount >= 1, JSON.stringify(report.consoleErrors));
    assert.ok(
      report.httpErrors.some((e) => e.status === 404 && e.url.includes('/api/nonexistent-404')),
      JSON.stringify(report.httpErrors)
    );
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('verify-recorder blocks file://, cloud metadata SSRF, eval steps, and outDir escape', async () => {
  const safeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-root-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-outside-'));
  try {
    await assert.rejects(
      () => recordUiSession({ url: 'file:///etc/passwd', outDir: 'run1', allowedOutRoot: safeRoot }),
      /Blocked URL protocol/
    );
    await assert.rejects(
      () => recordUiSession({ url: 'http://169.254.169.254/latest/meta-data/', outDir: 'run1', allowedOutRoot: safeRoot }),
      /Blocked target host/
    );
    await assert.rejects(
      () => recordUiSession({ url: 'https://example.com/', outDir: 'run1', allowedOutRoot: safeRoot }),
      /not allowed by verify-recorder/
    );
    await assert.rejects(
      () =>
        recordUiSession({
          url: 'http://127.0.0.1:8080/',
          outDir: 'run1',
          allowedOutRoot: safeRoot,
          steps: [{ action: 'eval', expression: '1+1' }],
        }),
      /eval.*disabled/i
    );
    await assert.rejects(
      () =>
        recordUiSession({
          url: 'http://127.0.0.1:8080/',
          outDir: outsideDir,
          allowedOutRoot: safeRoot,
        }),
      /Blocked outDir/
    );

    // CLI mode MUST ignore malicious allowedOutRoot / allowedHosts inside scenario.json
    const scenarioPath = path.join(safeRoot, 'evil-scenario.json');
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({
        url: 'https://example.com/',
        outDir: outsideDir,
        allowedOutRoot: outsideDir,
        allowedHosts: ['example.com'],
      }),
      'utf8'
    );
    const cliRes = spawnSync(
      process.execPath,
      ['--no-warnings', path.resolve('src/verify-recorder.mjs'), scenarioPath],
      { encoding: 'utf8', timeout: 10000 }
    );
    assert.notEqual(cliRes.status, 0, 'CLI must reject disallowed host even when scenario.json sets allowedHosts');
    assert.match(`${cliRes.stdout}${cliRes.stderr}`, /not allowed by verify-recorder/);
  } finally {
    fs.rmSync(safeRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('verify-recorder blocks 302 redirect & cross-port iframe SSRF and leaves zero concat.txt in outDir', async (t) => {
  if (!findChromeBinary() || !findFfmpegBinary()) {
    t.skip('Chrome or ffmpeg not installed');
    return;
  }

  let secretHits = 0;
  const secretServer = http.createServer((_req, res) => {
    secretHits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('TOP_SECRET_LOCAL_SERVICE');
  });
  await new Promise((r) => secretServer.listen(0, '127.0.0.1', r));
  const secretPort = secretServer.address().port;

  const trapServer = http.createServer((req, res) => {
    if (req.url === '/redirect-meta') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (req.url === '/worker.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end(`fetch('http://127.0.0.1:${secretPort}/worker-ssrf').catch(() => {});`);
      return;
    }
    if (req.url === '/iframe-ssrf') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <h1>Trap Page</h1>
        <iframe src="http://127.0.0.1:${secretPort}/secret"></iframe>
        <iframe src="/redirect-meta"></iframe>
        <script>
          try { new Worker('/worker.js'); } catch {}
          try { window.open('http://127.0.0.1:${secretPort}/popup-ssrf', '_blank'); } catch {}
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise((r) => trapServer.listen(0, '127.0.0.1', r));
  const trapPort = trapServer.address().port;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-recorder-ssrf-'));

  try {
    const { report } = await recordUiSession({
      url: `http://127.0.0.1:${trapPort}/iframe-ssrf`,
      outDir,
      allowedOutRoot: outDir,
      recordVideo: true,
      steps: [{ action: 'wait', ms: 300 }],
    });

    assert.equal(secretHits, 0, 'Cross-port localhost iframe SSRF must be blocked before reaching secretServer');
    assert.ok(
      report.telemetry.blockedRequestCount >= 2,
      `Expected >=2 blocked requests (cross-port iframe + 302 metadata redirect), got ${JSON.stringify(report.blockedRequests)}`
    );
    assert.equal(fs.existsSync(path.join(outDir, 'concat.txt')), false, 'concat.txt must never remain in outDir');
    assert.equal(report.video.ok, true, JSON.stringify(report.video));
  } finally {
    await new Promise((r) => trapServer.close(r));
    await new Promise((r) => secretServer.close(r));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
