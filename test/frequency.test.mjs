// Frecuencia de commits: ante cambio material o cada 15 min, sin perder muestras entre pasadas.
// Cada pasada simula un runner nuevo: la "rama" (lo commiteado) se copia a un directorio limpio y
// solo la caché persiste entre pasadas.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.resolve('scripts/aggregate.mjs');
const IDS = ['api', 'realtime', 'cdn', 'web'];

function sim() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'freq-'));
  const branch = path.join(base, 'branch');
  const cache = path.join(base, 'cache');
  fs.mkdirSync(branch);
  let t = Date.parse('2026-12-01T10:00:00Z');
  const rd = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const api = {
    cache,
    branch,
    // Devuelve la decisión ("commit material" | "skip" ...).
    run(r = {}, advanceMin = 5) {
      t += advanceMin * 60000;
      const data = path.join(base, 'data');
      fs.rmSync(data, { recursive: true, force: true });
      fs.cpSync(branch, data, { recursive: true });
      const tsv = path.join(base, 'p.tsv');
      fs.writeFileSync(tsv, IDS.map((id) => `${id}\t${r[id] || 'ok'}\t${r[id] === 'down' ? 0 : 100}`).join('\n') + '\n');
      const dec = path.join(base, 'decision');
      const p = spawnSync('node', [SCRIPT, tsv], {
        env: { ...process.env, STATUS_ROOT: data, STATUS_NOW: new Date(t).toISOString(), STATUS_CACHE_DIR: cache, STATUS_DECISION_FILE: dec },
        encoding: 'utf8',
      });
      assert.equal(p.status, 0, p.stderr);
      const decision = fs.readFileSync(dec, 'utf8').trim();
      // publish.sh: tras acabar bien, caché siempre; rama solo si hay commit.
      fs.rmSync(cache, { recursive: true, force: true });
      fs.mkdirSync(path.join(cache, 'internal'), { recursive: true });
      fs.mkdirSync(path.join(cache, 'v1'), { recursive: true });
      fs.copyFileSync(path.join(data, 'internal/state.json'), path.join(cache, 'internal/state.json'));
      fs.copyFileSync(path.join(data, 'v1/history.json'), path.join(cache, 'v1/history.json'));
      if (decision.startsWith('commit')) {
        fs.rmSync(branch, { recursive: true, force: true });
        fs.cpSync(data, branch, { recursive: true });
      }
      return decision;
    },
    lostCache: () => fs.rmSync(cache, { recursive: true, force: true }),
    pub: (f) => rd(branch, f),
    day: (id) => rd(branch, 'v1/history.json').services[id].find((d) => d.date === '2026-12-01'),
  };
  return api;
}

test('sin cambio: commit inicial, nada a los 5 y 10 min, commit a los 15', () => {
  const s = sim();
  assert.equal(s.run(), 'commit first');
  assert.equal(s.run(), 'skip');
  assert.equal(s.run(), 'skip');
  assert.equal(s.run(), 'commit due');
  assert.equal(s.run(), 'skip');
});

test('en 24 h normales hay como mucho 96 commits y generatedAt nunca supera 20 min', () => {
  const s = sim();
  let commits = 0;
  let last = Date.parse('2026-12-01T10:00:00Z');
  let maxGap = 0;
  for (let i = 1; i <= 288; i++) {
    const d = s.run();
    const now = Date.parse('2026-12-01T10:00:00Z') + i * 5 * 60000;
    if (d.startsWith('commit')) { commits++; maxGap = Math.max(maxGap, (now - last) / 60000); last = now; }
  }
  assert.ok(commits <= 97, `commits=${commits}`);
  assert.ok(commits >= 90, `commits=${commits}`);
  assert.ok(maxGap <= 20, `maxGap=${maxGap}`);
});

test('cambio material (incidente abierto/cerrado, estado publicado) commitea al momento', () => {
  const s = sim();
  s.run();
  assert.equal(s.run({ api: 'down' }), 'skip'); // racha 1: nada publicado cambia
  assert.equal(s.run({ api: 'down' }), 'skip');
  assert.equal(s.run({ api: 'down' }), 'commit material'); // 3.º fallo: outage + incidente
  assert.equal(s.pub('v1/incidents.json').incidents.length, 1);
  assert.equal(s.run({ api: 'down' }), 'skip'); // sigue caído: nada nuevo
  assert.equal(s.run(), 'skip'); // 1 OK: aún outage
  assert.equal(s.run(), 'commit material'); // 2.º OK: cierre
  assert.equal(s.pub('v1/incidents.json').incidents[0].status, 'resolved');
});

test('efecto de un override cuenta como cambio material', () => {
  const s = sim();
  s.run();
  assert.equal(s.run(), 'skip');
  fs.mkdirSync(path.join(s.branch, 'v1'), { recursive: true });
  fs.writeFileSync(path.join(s.branch, 'v1/overrides.json'), JSON.stringify({ schemaVersion: 1, overrides: [{ services: ['web'], status: 'maintenance', until: '2026-12-01T12:00:00Z' }] }));
  assert.equal(s.run(), 'commit material');
  assert.equal(s.run(), 'skip');
});

test('las muestras de pasadas sin commit se conservan hasta el siguiente commit', () => {
  const s = sim();
  s.run(); // commit
  s.run(); s.run(); // skip, skip
  assert.equal(s.day('api').total, 1); // en la rama solo la primera
  assert.equal(s.run({ api: 'down' }), 'commit due');
  const d = s.day('api');
  assert.equal(d.total, 4);
  assert.equal(d.ok, 3);
  assert.equal(d.p95Ms, 100);
});

test('la racha de fallos sobrevive a pasadas sin commit y abre el incidente', () => {
  const s = sim();
  s.run();
  s.run({ web: 'down' }); s.run({ web: 'down' });
  assert.equal(s.pub('internal/state.json').services.web.down, 0); // la rama no vio los fallos
  assert.equal(s.run({ web: 'down' }), 'commit material');
  assert.equal(s.pub('v1/incidents.json').incidents[0].services[0], 'web');
});

test('pérdida de caché: se parte de la rama, nunca se abre un incidente de más', () => {
  const s = sim();
  s.run();
  s.run({ web: 'down' }); s.run({ web: 'down' }); // 2 fallos solo en caché
  s.lostCache();
  // el 3.er fallo ya no completa la racha (perdida): detección retrasada, no incidente falso
  assert.equal(s.run({ web: 'down' }), 'commit due');
  assert.equal(s.pub('v1/incidents.json').incidents.length, 0);
  s.run({ web: 'down' });
  assert.equal(s.run({ web: 'down' }), 'commit material');
  assert.equal(s.pub('v1/incidents.json').incidents.length, 1);
});

test('pérdida de caché con incidente abierto: no se duplica ni se cierra mal', () => {
  const s = sim();
  s.run();
  for (let i = 0; i < 3; i++) s.run({ cdn: 'down' }); // abierto y commiteado
  s.run({ cdn: 'down' }); // skip, solo en caché
  s.lostCache();
  s.run({ cdn: 'down' });
  assert.equal(s.pub('v1/incidents.json').incidents.length, 1);
  assert.equal(s.pub('v1/incidents.json').incidents[0].status, 'investigating');
  s.run(); // 1 OK
  assert.equal(s.run(), 'commit material');
  assert.equal(s.pub('v1/incidents.json').incidents[0].status, 'resolved');
});

test('caché corrupta o más antigua que la rama se ignora', () => {
  const s = sim();
  s.run();
  s.run(); s.run();
  fs.writeFileSync(path.join(s.cache, 'internal/state.json'), '{rota');
  assert.equal(s.run(), 'commit due'); // no aborta
  // caché antigua (updatedAt menor que la rama)
  const old = JSON.parse(fs.readFileSync(path.join(s.branch, 'internal/state.json'), 'utf8'));
  old.updatedAt = '2020-01-01T00:00:00Z';
  old.services.api.down = 2;
  fs.writeFileSync(path.join(s.cache, 'internal/state.json'), JSON.stringify(old));
  s.run({ api: 'down' });
  assert.equal(s.pub('v1/incidents.json').incidents.length, 0);
});
