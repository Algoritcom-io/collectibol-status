// publish.sh contra un remoto bare local: bootstrap de la rama huérfana, frecuencia y carrera.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PUBLISH = path.resolve('scripts/publish.sh');

const git = (cwd, ...args) => {
  const p = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
};

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-'));
  const remote = path.join(base, 'remote.git');
  const work = path.join(base, 'work');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(base, 'clone', '-q', remote, work);
  git(work, 'config', 'user.name', 't');
  git(work, 'config', 'user.email', 't@example.invalid');
  fs.writeFileSync(path.join(work, 'README.md'), 'code\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  let t = Date.parse('2026-12-01T10:00:00Z');
  const tsv = path.join(base, 'p.tsv');
  const api = {
    base, remote, work,
    run(r = {}, advanceMin = 5) {
      t += advanceMin * 60000;
      fs.writeFileSync(tsv, ['api', 'realtime', 'cdn', 'web'].map((id) => `${id}\t${r[id] || 'ok'}\t${r[id] === 'down' ? 0 : 100}`).join('\n') + '\n');
      const p = spawnSync('bash', [PUBLISH, tsv], {
        cwd: work,
        env: { ...process.env, STATUS_NOW: new Date(t).toISOString(), PUBLISH_BACKOFF: '0' },
        encoding: 'utf8',
      });
      assert.equal(p.status, 0, p.stdout + p.stderr);
      return p.stdout.trim();
    },
    count: () => Number(git(remote, 'rev-list', '--count', 'status-data')),
    show: (f) => JSON.parse(git(remote, 'show', `status-data:${f}`)),
  };
  return api;
}

test('bootstrap: crea status-data huérfana con los ficheros iniciales y no toca main', () => {
  const s = setup();
  const mainBefore = git(s.remote, 'rev-parse', 'main');
  assert.match(s.run(), /published/);
  assert.equal(git(s.remote, 'rev-parse', 'main'), mainBefore);
  assert.equal(s.count(), 1);
  assert.equal(git(s.remote, 'log', '-1', '--format=%s', 'status-data'), 'chore(status): bootstrap data branch');
  assert.equal(git(s.remote, 'rev-list', '--max-parents=0', 'status-data'), git(s.remote, 'rev-parse', 'status-data')); // sin padre
  const files = git(s.remote, 'ls-tree', '-r', '--name-only', 'status-data').split('\n').sort();
  assert.deepEqual(files, ['status/internal/state.json', 'status/v1/history.json', 'status/v1/incidents.json', 'status/v1/overrides.json', 'status/v1/status.json']);
  assert.ok(!files.includes('README.md'));
  assert.equal(s.show('status/v1/status.json').overall, 'operational');
  assert.deepEqual(s.show('status/v1/overrides.json').overrides, []);
});

test('sin cambio no commitea hasta los 15 min; el cambio material commitea al momento', () => {
  const s = setup();
  s.run();
  assert.match(s.run(), /no commit/);
  assert.match(s.run(), /no commit/);
  assert.equal(s.count(), 1);
  assert.match(s.run(), /published \(commit due\)/);
  assert.equal(s.count(), 2);
  s.run({ api: 'down' }); s.run({ api: 'down' });
  assert.equal(s.count(), 2);
  assert.match(s.run({ api: 'down' }), /published \(commit material\)/);
  assert.equal(s.count(), 3);
  assert.equal(s.show('status/v1/status.json').overall, 'outage');
  assert.equal(s.show('status/v1/incidents.json').incidents.length, 1);
  assert.equal(git(s.remote, 'log', '-1', '--format=%s', 'status-data'), 'chore(status): update');
});

test('las muestras de pasadas sin commit llegan a la rama en el siguiente commit (caché local)', () => {
  const s = setup();
  s.run(); s.run(); s.run(); s.run();
  const d = s.show('status/v1/history.json').services.api[0];
  assert.equal(d.total, 4);
});

test('pérdida de caché: la siguiente pasada parte de la rama y publica igualmente', () => {
  const s = setup();
  s.run(); s.run();
  fs.rmSync(path.join(s.work, '.status-cache'), { recursive: true, force: true });
  s.run();
  assert.match(s.run(), /published \(commit due\)/);
  assert.equal(s.show('status/v1/history.json').services.api[0].total, 3); // solo se pierde la 2.ª muestra (sin commit y sin caché)
});

test('carrera: otro push a status-data durante la publicación se integra sin pisarlo', () => {
  const s = setup();
  s.run();
  // El hook pre-push cuela, solo la primera vez, un commit ajeno (p. ej. override manual por PR).
  const other = path.join(s.base, 'other');
  git(s.base, 'clone', '-q', '-b', 'status-data', s.remote, other);
  git(other, 'config', 'user.name', 'h');
  git(other, 'config', 'user.email', 'h@example.invalid');
  const flag = path.join(s.base, 'armed');
  fs.writeFileSync(flag, '');
  const hook = path.join(s.work, '.git/hooks/pre-push');
  fs.writeFileSync(hook, `#!/bin/sh
[ -f "${flag}" ] || exit 0
rm -f "${flag}"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
cd "${other}"
printf '%s' '{"schemaVersion":1,"overrides":[{"services":["web"],"status":"maintenance","until":"2999-01-01T00:00:00Z"}]}' > status/v1/overrides.json
git add -A && git commit -q -m "chore(status): manual override" && git push -q origin HEAD:status-data
exit 0
`);
  fs.chmodSync(hook, 0o755);
  const before = s.count();
  const out = s.run({}, 15); // pasada "due": hay que commitear
  assert.match(out, /push rejected \(attempt 1\)/);
  assert.match(out, /published/);
  assert.equal(s.count(), before + 2); // el commit ajeno + el nuestro, sin merges ni pérdidas
  assert.equal(s.show('status/v1/overrides.json').overrides[0].services[0], 'web');
  assert.equal(s.show('status/v1/status.json').groups[1].services[0].status, 'maintenance'); // se aplicó el override ajeno
});
