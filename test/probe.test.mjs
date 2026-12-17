import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

function run(env) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')), 'p.tsv');
  return new Promise((resolve) => {
    const p = spawn('bash', ['scripts/probe.sh', out], {
      env: { PATH: process.env.PATH, PROBE_TIMEOUT: '1', PROBE_PAUSE: '0', ...env },
    });
    let log = '';
    p.stdout.on('data', (d) => (log += d));
    p.stderr.on('data', (d) => (log += d));
    p.on('close', () => {
      const rows = Object.fromEntries(
        fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => l.split('\t')).map(([id, s, ms]) => [id, { s, ms: Number(ms) }]),
      );
      resolve({ rows, log });
    });
  });
}

test('sondas contra mock: 200/503/500/timeout, secret ausente, sin fugas en el log', async () => {
  const hits = { cdn: [] };
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/ok')) { res.end('{"secretbody":1}'); }
    else if (req.url.startsWith('/deg')) { res.statusCode = 503; res.end('{"status":"degraded","components":{"db":"degraded"}}'); }
    else if (req.url.startsWith('/err')) { res.statusCode = 500; res.end('boom'); }
    else if (req.url.startsWith('/cdn')) { hits.cdn.push([req.method, req.url]); res.end(); }
    else { /* cuelga */ }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const a = await run({ API_HEALTH_URL: `${base}/ok`, WS_HEALTH_URL: `${base}/deg`, CDN_PROBE_URL: `${base}/cdn/x.png?v=1`, WEB_URL: `${base}/ok` });
    assert.equal(a.rows.api.s, 'ok');
    assert.equal(a.rows.realtime.s, 'degraded');
    assert.equal(a.rows.cdn.s, 'ok');
    assert.equal(a.rows.web.s, 'ok');
    assert.equal(hits.cdn[0][0], 'HEAD');
    assert.match(hits.cdn[0][1], /\?v=1&cb=\d+$/);
    assert.doesNotMatch(a.log, /127\.0\.0\.1|secretbody|components|http/);
    assert.match(a.log, /api: 200 · \d+ ms/);
    assert.match(a.log, /realtime: 503 · \d+ ms/);

    const b = await run({ API_HEALTH_URL: `${base}/err`, WS_HEALTH_URL: `${base}/hang`, CDN_PROBE_URL: 'http://127.0.0.1:1/x' });
    assert.equal(b.rows.api.s, 'down');
    assert.equal(b.rows.realtime.s, 'down');
    assert.equal(b.rows.cdn.s, 'down');
    assert.equal(b.rows.web.s, 'unknown'); // WEB_URL ausente
    assert.match(b.log, /api: 500 · 0 ms/);
    assert.match(b.log, /realtime: FAIL/);
    assert.match(b.log, /cdn: FAIL/);
    assert.match(b.log, /web: unset/);
    assert.doesNotMatch(b.log, /127\.0\.0\.1|boom|curl/);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});
