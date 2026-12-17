#!/usr/bin/env node
// Agregador de estado. Sin dependencias (Node >= 20).
// Uso: node scripts/aggregate.mjs <probe.tsv>
// Entorno opcional: STATUS_ROOT (def. "status"; en CI apunta al checkout de la rama de datos),
// STATUS_NOW (ISO, tests), STATUS_CACHE_DIR (estado/histórico acumulados entre pasadas sin commit),
// STATUS_DECISION_FILE (recibe "commit <motivo>" o "skip" para que publish.sh decida si commitea).
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.env.STATUS_ROOT || 'status';
const V1 = path.join(ROOT, 'v1');
const STATE_FILE = path.join(ROOT, 'internal', 'state.json');
const CACHE_DIR = process.env.STATUS_CACHE_DIR || '';
const NOW = process.env.STATUS_NOW ? new Date(process.env.STATUS_NOW) : new Date();

// Umbrales (documentados en docs/SCHEMA.md)
const DOWN_AFTER = 3; // fallos consecutivos -> outage
const DEGRADED_AFTER = 3; // respuestas degradadas consecutivas -> degraded
const RECOVER_AFTER = 2; // OK consecutivos para cerrar
const REOPEN_MINUTES = 30; // recaída dentro de esta ventana reabre el mismo incidente
const HISTORY_DAYS = 90;
const COMMIT_EVERY_MIN = 15; // sin cambio material, commit como mínimo cada 15 min...
const COMMIT_SLACK_MIN = 3; // ...con holgura para el jitter del cron (pasadas cada 5 min)

const SERVICES = [
  { id: 'api', group: 'platform', name: { en: 'API', es: 'API', ca: 'API', fr: 'API' } },
  {
    id: 'realtime',
    group: 'platform',
    name: { en: 'Real-time and chat', es: 'Tiempo real y chat', ca: 'Temps real i xat', fr: 'Temps réel et chat' },
  },
  {
    id: 'cdn',
    group: 'platform',
    name: { en: 'Images and content', es: 'Imágenes y contenido', ca: 'Imatges i contingut', fr: 'Images et contenu' },
  },
  { id: 'web', group: 'web', name: { en: 'Web', es: 'Web', ca: 'Web', fr: 'Web' } },
];
const GROUPS = ['platform', 'web'];
const LANGS = ['en', 'es', 'ca', 'fr'];

const TEXT = {
  title: {
    en: 'Availability issues: {name}',
    es: 'Problemas de disponibilidad: {name}',
    ca: 'Problemes de disponibilitat: {name}',
    fr: 'Problèmes de disponibilité : {name}',
  },
  open: {
    en: 'We are detecting availability issues with {name}. We are investigating.',
    es: 'Estamos detectando problemas de disponibilidad en {name}. Lo estamos investigando.',
    ca: 'Estem detectant problemes de disponibilitat a {name}. Ho estem investigant.',
    fr: 'Nous détectons des problèmes de disponibilité sur {name}. Nous enquêtons.',
  },
  reopen: {
    en: 'Availability issues with {name} have reappeared. We are still investigating.',
    es: 'Los problemas de disponibilidad en {name} han reaparecido. Seguimos investigando.',
    ca: 'Els problemes de disponibilitat a {name} han reaparegut. Seguim investigant.',
    fr: 'Les problèmes de disponibilité sur {name} sont réapparus. Nous poursuivons l’enquête.',
  },
  resolved: {
    en: '{name} has recovered. Approximate duration: {min} min.',
    es: '{name} se ha recuperado. Duración aproximada: {min} min.',
    ca: '{name} s’ha recuperat. Durada aproximada: {min} min.',
    fr: '{name} est rétabli. Durée approximative : {min} min.',
  },
  noData: {
    en: 'There is no monitoring data for this service; incident closed automatically.',
    es: 'Sin datos de monitorización para este servicio; incidente cerrado automáticamente.',
    ca: 'Sense dades de monitoratge per a aquest servei; incident tancat automàticament.',
    fr: 'Aucune donnée de supervision pour ce service ; incident clôturé automatiquement.',
  },
};

const RANK = { operational: 0, maintenance: 1, degraded: 2, outage: 3 };

const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const nowIso = iso(NOW);
const today = nowIso.slice(0, 10);

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // No sobrescribir un fichero corrupto (p. ej. edición manual rota).
    console.error(`aggregate: invalid JSON in ${path.basename(file)}`);
    process.exit(1);
  }
}

// Lectura tolerante (caché): si falta o está corrupta se ignora y se degrada a la rama de datos.
function tryJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function fill(map, vars) {
  const out = {};
  for (const l of LANGS) {
    out[l] = map[l].replace(/\{(\w+)\}/g, (_, k) => (k === 'name' ? vars.name[l] : String(vars[k])));
  }
  return out;
}

function p95(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
}

// ---- entrada ----
const tsvPath = process.argv[2];
if (!tsvPath) {
  console.error('usage: aggregate.mjs <probe.tsv>');
  process.exit(2);
}
const results = {};
for (const line of fs.readFileSync(tsvPath, 'utf8').split('\n')) {
  const [id, state, ms] = line.split('\t');
  if (id && ['ok', 'degraded', 'down', 'unknown'].includes(state)) results[id] = { state, ms: Number(ms) || 0 };
}

let state = readJson(STATE_FILE, { schemaVersion: 1, services: {} });
let history = readJson(path.join(V1, 'history.json'), { schemaVersion: 1, days: HISTORY_DAYS, services: {} });
// Las pasadas sin commit dejan estado e histórico solo en la caché. Si la caché es más reciente
// que la rama de datos se usa; si falta, expiró o está corrupta, se parte de la rama (se pierden
// como mucho las muestras de las últimas pasadas sin commit; nunca se abre/cierra mal un incidente
// porque todo cambio de incidente se commitea al momento).
if (CACHE_DIR) {
  const cs = tryJson(path.join(CACHE_DIR, 'internal', 'state.json'));
  const ch = tryJson(path.join(CACHE_DIR, 'v1', 'history.json'));
  const valid = cs && ch && cs.schemaVersion === 1 && cs.services && typeof cs.updatedAt === 'string' && ch.services;
  if (valid && !(typeof state.updatedAt === 'string' && state.updatedAt >= cs.updatedAt)) {
    state = cs;
    history = ch;
  }
}
const incidentsDoc = readJson(path.join(V1, 'incidents.json'), { schemaVersion: 1, incidents: [] });
const overridesDoc = readJson(path.join(V1, 'overrides.json'), { schemaVersion: 1, overrides: [] });
const incidents = incidentsDoc.incidents;

// ---- overrides activos (solo maintenance|degraded, con until obligatorio) ----
function activeOverride(id) {
  let found = null;
  for (const o of overridesDoc.overrides || []) {
    if (!['maintenance', 'degraded'].includes(o.status)) continue;
    if (!Array.isArray(o.services) || !o.services.includes(id)) continue;
    const until = Date.parse(o.until);
    if (!Number.isFinite(until) || NOW.getTime() >= until) continue;
    if (o.from && NOW.getTime() < Date.parse(o.from)) continue;
    if (o.status === 'maintenance') return 'maintenance';
    found = 'degraded';
  }
  return found;
}

// ---- máquina de estados por servicio ----
function advance(s, r) {
  if (r === 'unknown') {
    s.down = s.deg = s.ok = s.up = 0;
    s.auto = 'unknown';
    return;
  }
  if (r === 'ok') { s.ok++; s.up++; s.down = 0; s.deg = 0; }
  else if (r === 'degraded') { s.deg++; s.up++; s.down = 0; s.ok = 0; }
  else { s.down++; s.up = 0; s.deg = 0; s.ok = 0; }

  if (s.down >= DOWN_AFTER) s.auto = 'outage';
  else if (s.auto === 'outage') {
    if (s.up >= RECOVER_AFTER) s.auto = r === 'ok' ? 'operational' : 'degraded';
  } else if (s.deg >= DEGRADED_AFTER) s.auto = 'degraded';
  else if (s.auto === 'degraded') {
    if (s.ok >= RECOVER_AFTER) s.auto = 'operational';
  } else if (s.auto === 'unknown' && s.ok >= 1) s.auto = 'operational';
}

function published(auto, ov) {
  if (ov === 'maintenance') return 'maintenance';
  if (ov === 'degraded' && (auto === 'operational' || auto === 'unknown')) return 'degraded';
  return auto;
}

// ---- incidentes automáticos ----
// Propiedad: el agregador solo escribe en incidentes con source:"auto". Campos que gestiona:
// status, impact, resolvedAt, durationMinutes y updates con source:"auto". Todo lo demás
// (title, updates sin source:"auto", cause, etc.) es editable a mano y se conserva.
// Cambiar source a "manual" (o resolverlo a mano) lo saca del control del agregador.
function handleIncident(svc, s, ov) {
  const name = svc.name;
  const bad = s.auto === 'outage' || s.auto === 'degraded';
  if (s.auto === 'operational') s.ack = false;

  let open = s.incidentId ? incidents.find((i) => i.id === s.incidentId) : null;
  if (s.incidentId && (!open || open.status === 'resolved' || open.source !== 'auto')) {
    s.incidentId = null; // cerrado o adoptado a mano
    s.ack = bad; // no reabrir para esta misma caída
    open = null;
  }

  if (open && s.auto === 'outage' && open.impact === 'degraded') open.impact = 'outage';

  if (bad && !s.incidentId && !s.ack && ov !== 'maintenance') {
    const last = s.lastIncident && incidents.find((i) => i.id === s.lastIncident.id);
    const impact = s.auto;
    if (
      last && last.source === 'auto' && last.status === 'resolved' && last.resolvedAt &&
      (NOW.getTime() - Date.parse(last.resolvedAt)) / 60000 < REOPEN_MINUTES
    ) {
      last.status = 'investigating';
      last.impact = impact;
      last.resolvedAt = null;
      last.durationMinutes = null;
      last.updates.push({ at: nowIso, status: 'investigating', source: 'auto', body: fill(TEXT.reopen, { name }) });
      s.incidentId = last.id;
    } else {
      const id = `auto-${svc.id}-${nowIso.replace(/[-:]/g, '').slice(0, 13)}Z`;
      incidents.unshift({
        id,
        source: 'auto',
        title: fill(TEXT.title, { name }),
        status: 'investigating',
        impact,
        services: [svc.id],
        startedAt: nowIso,
        resolvedAt: null,
        durationMinutes: null,
        updates: [{ at: nowIso, status: 'investigating', source: 'auto', body: fill(TEXT.open, { name }) }],
      });
      s.incidentId = id;
    }
    s.lastIncident = null;
  } else if (open && s.auto === 'operational') {
    const min = Math.max(0, Math.round((NOW.getTime() - Date.parse(open.startedAt)) / 60000));
    open.status = 'resolved';
    open.resolvedAt = nowIso;
    open.durationMinutes = min;
    open.updates.push({ at: nowIso, status: 'resolved', source: 'auto', body: fill(TEXT.resolved, { name, min }) });
    s.lastIncident = { id: open.id, resolvedAt: nowIso };
    s.incidentId = null;
  } else if (open && s.auto === 'unknown') {
    // Sonda sin configurar o sin datos: no se puede confirmar recuperación, pero tampoco dejar el
    // incidente abierto para siempre. Se cierra con texto fijo y NO cuenta para la reapertura (<30 min):
    // si luego vuelve a fallar, se abre uno nuevo al cruzar el umbral.
    const min = Math.max(0, Math.round((NOW.getTime() - Date.parse(open.startedAt)) / 60000));
    open.status = 'resolved';
    open.resolvedAt = nowIso;
    open.durationMinutes = min;
    open.updates.push({ at: nowIso, status: 'resolved', source: 'auto', body: fill(TEXT.noData, { name }) });
    s.lastIncident = null;
    s.incidentId = null;
  }
}

// ---- proceso ----
const cutoff = iso(new Date(NOW.getTime() - (HISTORY_DAYS - 1) * 86400000)).slice(0, 10);
history.schemaVersion = 1;
history.days = HISTORY_DAYS;
history.services = history.services || {};

const out = [];
for (const svc of SERVICES) {
  const s = (state.services[svc.id] ||= {
    auto: 'unknown', published: 'unknown', since: nowIso, down: 0, deg: 0, ok: 0, up: 0,
    incidentId: null, ack: false, lastIncident: null, day: { date: today, ms: [] },
  });
  const r = results[svc.id] || { state: 'unknown', ms: 0 };
  advance(s, r.state);
  const ov = activeOverride(svc.id);
  const pub = published(s.auto, ov);
  if (pub !== s.published) { s.published = pub; s.since = nowIso; }
  handleIncident(svc, s, ov);

  // histórico
  const list = (history.services[svc.id] ||= []);
  if (!s.day || s.day.date !== today) s.day = { date: today, ms: [] };
  if (r.state !== 'unknown') {
    let e = list.find((x) => x.date === today);
    if (!e) { e = { date: today, ok: 0, total: 0, p95Ms: null, worst: 'operational' }; list.push(e); }
    if (pub !== 'maintenance') {
      e.total++;
      if (r.state === 'ok') e.ok++;
      if (r.state !== 'down' && r.ms > 0) s.day.ms.push(r.ms);
      e.p95Ms = p95(s.day.ms);
    }
    if (pub !== 'unknown' && RANK[pub] > RANK[e.worst]) e.worst = pub;
  }
  history.services[svc.id] = list.filter((x) => x.date >= cutoff).sort((a, b) => a.date.localeCompare(b.date));
  out.push({ id: svc.id, group: svc.group, status: s.published, since: s.since });
}

// poda de incidentes automáticos resueltos con más de 90 días
incidentsDoc.incidents = incidents.filter(
  (i) => !(i.source === 'auto' && i.status === 'resolved' && i.resolvedAt && i.resolvedAt.slice(0, 10) < cutoff),
);

const statuses = out.map((x) => x.status);
let overall = 'operational';
if (statuses.includes('outage')) overall = 'outage';
else if (statuses.includes('degraded')) overall = 'degraded';
else if (statuses.includes('maintenance')) overall = 'maintenance';
else if (statuses.includes('unknown')) overall = 'unknown';

// ---- decisión de commit ----
// Material = cambia lo que ve el público: overall, estado publicado de algún servicio o cualquier
// incidente (abierto, actualizado, resuelto). Sin cambio material, commit cada ~15 min.
const fingerprint = JSON.stringify({
  overall,
  services: out.map((x) => [x.id, x.status]),
  incidents: incidentsDoc.incidents.map((i) => [i.id, i.status, i.impact, i.resolvedAt || null, (i.updates || []).length]),
});
const committed = state.committed;
let decision = 'skip';
if (!committed || !committed.at) decision = 'commit first';
else if (committed.fingerprint !== fingerprint) decision = 'commit material';
else if ((NOW.getTime() - Date.parse(committed.at)) / 60000 >= COMMIT_EVERY_MIN - COMMIT_SLACK_MIN) decision = 'commit due';
if (decision !== 'skip') state.committed = { at: nowIso, fingerprint };
state.updatedAt = nowIso;
if (process.env.STATUS_DECISION_FILE) fs.writeFileSync(process.env.STATUS_DECISION_FILE, decision + '\n');

writeJson(path.join(V1, 'status.json'), {
  schemaVersion: 1,
  generatedAt: nowIso,
  overall,
  groups: GROUPS.map((g) => ({
    id: g,
    services: out.filter((x) => x.group === g).map(({ id, status, since }) => ({ id, status, since })),
  })),
});
writeJson(path.join(V1, 'history.json'), history);
writeJson(path.join(V1, 'incidents.json'), incidentsDoc);
if (!fs.existsSync(path.join(V1, 'overrides.json'))) writeJson(path.join(V1, 'overrides.json'), overridesDoc);
// Estado interno compacto: una línea por servicio (el array de latencias del día es largo).
fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
const stateLines = Object.entries(state.services).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
fs.writeFileSync(STATE_FILE, `{\n  "schemaVersion": 1,\n  "updatedAt": ${JSON.stringify(state.updatedAt)},\n  "committed": ${JSON.stringify(state.committed || null)},\n  "services": {\n${stateLines.join(',\n')}\n  }\n}\n`);

console.log('aggregate: ' + out.map((x) => `${x.id}=${x.status}`).join(' ') + ` overall=${overall} decision=${decision}`);
