import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = path.resolve('scripts/aggregate.mjs');

function env() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agg-'));
  let t = Date.parse('2026-12-01T10:00:00Z');
  const rd = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
  return {
    root,
    at(iso) { t = Date.parse(iso); },
    // r: { api:'ok', realtime:'down', ... } ; los no indicados -> ok
    run(r = {}, advanceMin = 5) {
      t += advanceMin * 60000;
      const tsv = path.join(root, 'p.tsv');
      const rows = ['api', 'realtime', 'cdn', 'web']
        .filter((id) => r[id] !== 'absent')
        .map((id) => `${id}\t${r[id] || 'ok'}\t${r[id] === 'down' ? 0 : 100}`);
      fs.writeFileSync(tsv, rows.join('\n') + '\n');
      const p = spawnSync('node', [SCRIPT, tsv], {
        env: { ...process.env, STATUS_ROOT: root, STATUS_NOW: new Date(t).toISOString() },
        encoding: 'utf8',
      });
      assert.equal(p.status, 0, p.stderr);
    },
    status: () => rd('v1/status.json'),
    svc: (id) => rd('v1/status.json').groups.flatMap((g) => g.services).find((s) => s.id === id),
    history: () => rd('v1/history.json'),
    incidents: () => rd('v1/incidents.json').incidents,
    write(f, data) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), JSON.stringify(data));
    },
  };
}

test('un fallo aislado no cambia el estado; 3 consecutivos abren incidente y marcan outage', () => {
  const e = env();
  e.run();
  assert.equal(e.svc('api').status, 'operational');
  e.run({ api: 'down' });
  e.run({ api: 'down' });
  assert.equal(e.svc('api').status, 'operational');
  assert.equal(e.incidents().length, 0);
  e.run({ api: 'down' });
  assert.equal(e.svc('api').status, 'outage');
  assert.equal(e.status().overall, 'outage');
  const inc = e.incidents();
  assert.equal(inc.length, 1);
  assert.equal(inc[0].source, 'auto');
  assert.equal(inc[0].status, 'investigating');
  assert.deepEqual(inc[0].services, ['api']);
  assert.deepEqual(Object.keys(inc[0].title).sort(), ['ca', 'en', 'es', 'fr']);
  assert.match(inc[0].updates[0].body.es, /Estamos detectando problemas de disponibilidad en API/);
});

test('fallo aislado intercalado con OK reinicia la racha', () => {
  const e = env();
  e.run();
  e.run({ api: 'down' }); e.run({ api: 'down' }); e.run(); e.run({ api: 'down' }); e.run({ api: 'down' });
  assert.equal(e.svc('api').status, 'operational');
  assert.equal(e.incidents().length, 0);
});

test('cierre tras 2 OK con duración', () => {
  const e = env();
  e.run();
  for (let i = 0; i < 3; i++) e.run({ realtime: 'down' });
  e.run();
  assert.equal(e.svc('realtime').status, 'outage');
  e.run();
  assert.equal(e.svc('realtime').status, 'operational');
  const [inc] = e.incidents();
  assert.equal(inc.status, 'resolved');
  assert.ok(inc.resolvedAt);
  assert.equal(inc.durationMinutes, 10);
  assert.match(inc.updates.at(-1).body.en, /Approximate duration: 10 min/);
});

test('recaída en < 30 min reabre el mismo incidente; en > 30 min abre uno nuevo', () => {
  const e = env();
  e.run();
  for (let i = 0; i < 3; i++) e.run({ cdn: 'down' });
  e.run(); e.run(); // resuelto
  const id = e.incidents()[0].id;
  for (let i = 0; i < 3; i++) e.run({ cdn: 'down' });
  let inc = e.incidents();
  assert.equal(inc.length, 1);
  assert.equal(inc[0].id, id);
  assert.equal(inc[0].status, 'investigating');
  assert.equal(inc[0].resolvedAt, null);
  assert.equal(inc[0].updates.length, 3);
  e.run(); e.run();
  assert.equal(e.incidents()[0].status, 'resolved');
  e.run({}, 40); // pasan >30 min
  for (let i = 0; i < 3; i++) e.run({ cdn: 'down' });
  inc = e.incidents();
  assert.equal(inc.length, 2);
  assert.notEqual(inc[0].id, id);
});

test('mantenimiento silencia la apertura, se publica como maintenance y no cuenta en uptime', () => {
  const e = env();
  e.run();
  e.write('v1/overrides.json', { schemaVersion: 1, overrides: [{ services: ['api'], status: 'maintenance', until: '2026-12-01T12:00:00Z' }] });
  for (let i = 0; i < 4; i++) e.run({ api: 'down' });
  assert.equal(e.svc('api').status, 'maintenance');
  assert.equal(e.incidents().length, 0);
  const day = e.history().services.api.find((d) => d.date === '2026-12-01');
  assert.equal(day.total, 1); // solo la muestra previa
  assert.equal(day.worst, 'maintenance');
  // caduca: sigue caído -> abre incidente en la siguiente pasada
  e.at('2026-12-01T12:00:00Z');
  e.run({ api: 'down' }, 0);
  assert.equal(e.svc('api').status, 'outage');
  assert.equal(e.incidents().length, 1);
});

test('override degraded fuerza degraded pero nunca baja un outage', () => {
  const e = env();
  e.write('v1/overrides.json', { schemaVersion: 1, overrides: [{ services: ['web'], status: 'degraded', until: '2026-12-01T23:00:00Z' }] });
  e.run();
  assert.equal(e.svc('web').status, 'degraded');
  for (let i = 0; i < 3; i++) e.run({ web: 'down' });
  assert.equal(e.svc('web').status, 'outage');
});

test('override sin until o con status operational se ignora', () => {
  const e = env();
  e.write('v1/overrides.json', { schemaVersion: 1, overrides: [
    { services: ['web'], status: 'maintenance' },
    { services: ['api'], status: 'operational', until: '2027-01-01T00:00:00Z' },
  ] });
  e.run();
  assert.equal(e.svc('web').status, 'operational');
  assert.equal(e.svc('api').status, 'operational');
});

test('secret ausente -> unknown, sin racha ni incidente', () => {
  const e = env();
  e.run({ api: 'unknown' });
  for (let i = 0; i < 4; i++) e.run({ api: 'unknown' });
  assert.equal(e.svc('api').status, 'unknown');
  assert.equal(e.svc('web').status, 'operational');
  assert.equal(e.status().overall, 'unknown');
  assert.equal(e.incidents().length, 0);
  assert.equal(e.history().services.api.length, 0);
});

test('incidente auto abierto + secret ausente -> se cierra sin datos; si vuelve a fallar, incidente nuevo', () => {
  const e = env();
  for (let i = 0; i < 3; i++) e.run({ api: 'down' });
  assert.equal(e.incidents()[0].status, 'investigating');
  const firstId = e.incidents()[0].id;
  e.run({ api: 'unknown' });
  const inc = e.incidents().find((i) => i.id === firstId);
  assert.equal(inc.status, 'resolved');
  assert.ok(inc.resolvedAt);
  assert.equal(typeof inc.durationMinutes, 'number');
  const last = inc.updates.at(-1);
  assert.equal(last.source, 'auto');
  assert.match(last.body.es, /Sin datos de monitorización/);
  for (const l of ['en', 'es', 'ca', 'fr']) assert.ok(last.body[l]);
  assert.equal(e.svc('api').status, 'unknown');
  // vuelve con fallos (dentro de 30 min): no reabre el cerrado, abre uno nuevo al cruzar el umbral
  for (let i = 0; i < 3; i++) e.run({ api: 'down' });
  const list = e.incidents();
  assert.equal(list.length, 2);
  assert.notEqual(list[0].id, firstId);
  assert.equal(list[0].status, 'investigating');
  assert.equal(list.find((i) => i.id === firstId).status, 'resolved');
});

test('incidente manual no se toca al pasar a unknown', () => {
  const e = env();
  for (let i = 0; i < 3; i++) e.run({ api: 'down' });
  const inc = e.incidents()[0];
  inc.source = 'manual';
  e.write('v1/incidents.json', { schemaVersion: 1, incidents: [inc] });
  e.run({ api: 'unknown' });
  assert.equal(e.incidents()[0].status, 'investigating');
});

test('503 sostenido -> degraded tras 3; vuelve a operational tras 2 OK', () => {
  const e = env();
  e.run();
  e.run({ api: 'degraded' }); e.run({ api: 'degraded' });
  assert.equal(e.svc('api').status, 'operational');
  e.run({ api: 'degraded' });
  assert.equal(e.svc('api').status, 'degraded');
  assert.equal(e.incidents()[0].impact, 'degraded');
  e.run(); e.run();
  assert.equal(e.svc('api').status, 'operational');
  assert.equal(e.incidents()[0].status, 'resolved');
});

test('edición manual: updates/causa se conservan; resolver a mano no reabre; source manual se respeta', () => {
  const e = env();
  e.run();
  for (let i = 0; i < 3; i++) e.run({ api: 'down' });
  const f = path.join(e.root, 'v1/incidents.json');
  let doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  doc.incidents[0].cause = { es: 'Causa X' };
  doc.incidents[0].updates.push({ at: '2026-12-01T10:20:00Z', status: 'identified', body: { es: 'Identificado', en: 'Identified' } });
  fs.writeFileSync(f, JSON.stringify(doc));
  e.run({ api: 'down' });
  e.run(); e.run();
  const [inc] = e.incidents();
  assert.deepEqual(inc.cause, { es: 'Causa X' });
  assert.equal(inc.updates.filter((u) => !u.source).length, 1);
  assert.equal(inc.status, 'resolved');

  // resuelto a mano mientras sigue caído: no se reabre
  const e2 = env();
  e2.run();
  for (let i = 0; i < 3; i++) e2.run({ web: 'down' });
  const f2 = path.join(e2.root, 'v1/incidents.json');
  doc = JSON.parse(fs.readFileSync(f2, 'utf8'));
  doc.incidents[0].status = 'resolved'; doc.incidents[0].resolvedAt = '2026-12-01T10:30:00Z';
  fs.writeFileSync(f2, JSON.stringify(doc));
  e2.run({ web: 'down' }); e2.run({ web: 'down' });
  assert.equal(e2.incidents().length, 1);

  // adoptado (source manual): el agregador no lo toca al recuperar
  const e3 = env();
  e3.run();
  for (let i = 0; i < 3; i++) e3.run({ web: 'down' });
  const f3 = path.join(e3.root, 'v1/incidents.json');
  doc = JSON.parse(fs.readFileSync(f3, 'utf8'));
  doc.incidents[0].source = 'manual';
  fs.writeFileSync(f3, JSON.stringify(doc));
  e3.run(); e3.run(); e3.run();
  assert.equal(e3.incidents()[0].status, 'investigating');
  assert.equal(e3.incidents().length, 1);
});

test('poda de histórico a 90 días y de incidentes auto antiguos', () => {
  const e = env();
  e.write('v1/history.json', { schemaVersion: 1, days: 90, services: { api: [
    { date: '2026-08-01', ok: 1, total: 1, p95Ms: 1, worst: 'operational' },
    { date: '2026-09-03', ok: 1, total: 1, p95Ms: 1, worst: 'operational' },
    { date: '2026-09-02', ok: 1, total: 1, p95Ms: 1, worst: 'operational' },
  ] } });
  e.write('v1/incidents.json', { schemaVersion: 1, incidents: [
    { id: 'auto-old', source: 'auto', status: 'resolved', resolvedAt: '2026-08-02T00:00:00Z', startedAt: '2026-08-02T00:00:00Z', updates: [] },
    { id: 'manual-old', source: 'manual', status: 'resolved', resolvedAt: '2026-08-02T00:00:00Z', startedAt: '2026-08-02T00:00:00Z', updates: [] },
  ] });
  e.run(); // 2026-12-01 + 5 min; cutoff = 2026-09-03
  const dates = e.history().services.api.map((d) => d.date);
  assert.deepEqual(dates, ['2026-09-03', '2026-12-01']);
  assert.deepEqual(e.incidents().map((i) => i.id), ['manual-old']);
});

test('histórico acumula ok/total y p95', () => {
  const e = env();
  e.run(); e.run({ api: 'down' }); e.run();
  const d = e.history().services.api[0];
  assert.equal(d.total, 3);
  assert.equal(d.ok, 2);
  assert.equal(d.p95Ms, 100);
});

test('JSON de incidentes corrupto aborta sin sobrescribir', () => {
  const e = env();
  fs.mkdirSync(path.join(e.root, 'v1'), { recursive: true });
  fs.writeFileSync(path.join(e.root, 'v1/incidents.json'), '{rota');
  const tsv = path.join(e.root, 'p.tsv');
  fs.writeFileSync(tsv, 'api\tok\t1\n');
  const p = spawnSync('node', [SCRIPT, tsv], { env: { ...process.env, STATUS_ROOT: e.root }, encoding: 'utf8' });
  assert.equal(p.status, 1);
  assert.equal(fs.readFileSync(path.join(e.root, 'v1/incidents.json'), 'utf8'), '{rota');
});
