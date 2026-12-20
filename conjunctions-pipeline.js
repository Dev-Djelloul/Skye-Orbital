// Orchestration Cloudflare (KV/D1/Queue) du screening de conjonctions.
// Toute la logique orbitale/algorithmique vit dans conjunctions.js (pure,
// testable en Node) — ce fichier ne fait que la plomberie entre étapes.
import * as satellite from 'satellite.js';
import * as Conj from './conjunctions.js';

// conjunctions.js dépend du global `satellite` (même convention que le
// frontend, où satellite.js est chargé via <script> — ici on l'expose
// nous-mêmes puisqu'un Worker n'a pas d'équivalent).
globalThis.satellite = satellite;

const GROUPS_FOR_SCREENING = [
  'stations',
  'starlink',
  'cosmos-1408-debris',
  'fengyun-1c-debris',
  'iridium-33-debris',
  'cosmos-2251-debris',
];

// CONJ_KV ne contient que des données intermédiaires d'un run (les résultats
// vont dans D1) : sans expiration elles s'accumulent et sont facturées.
const CONJ_KV_TTL = { expirationTtl: 3 * 24 * 60 * 60 };

function todayRunId() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function nowIso() {
  return new Date().toISOString();
}

// --- Étape 1 : kickoff (cron quotidien) ------------------------------------

export async function kickoff(env, getCachedOrFetchTle) {
  const runId = todayRunId();

  const existing = await env.DB.prepare('SELECT run_id FROM conjunction_runs WHERE run_id = ?')
    .bind(runId)
    .first();
  if (existing) return { skipped: true, runId };

  const groupResults = await Promise.all(GROUPS_FOR_SCREENING.map((g) => getCachedOrFetchTle(env, g)));

  const rawObjects = [];
  GROUPS_FOR_SCREENING.forEach((group, i) => {
    for (const obj of groupResults[i].objects) rawObjects.push({ ...obj, group });
  });

  await env.CONJ_KV.put(`conj:${runId}:raw`, JSON.stringify(rawObjects), CONJ_KV_TTL);

  const parseChunks = Conj.chunkArray(rawObjects, Conj.PARSE_CHUNK_SIZE);

  await env.DB.prepare(
    `INSERT INTO conjunction_runs (run_id, stage, parse_total, started_at, updated_at)
     VALUES (?, 'parsing', ?, ?, ?)`
  )
    .bind(runId, parseChunks.length, nowIso(), nowIso())
    .run();

  for (let i = 0; i < parseChunks.length; i++) {
    const startIdx = i * Conj.PARSE_CHUNK_SIZE;
    await env.CONJ_QUEUE.send({
      type: 'parse-chunk',
      runId,
      startIdx,
      endIdx: Math.min(startIdx + Conj.PARSE_CHUNK_SIZE, rawObjects.length),
    });
  }

  return { runId, totalObjects: rawObjects.length, parseChunks: parseChunks.length };
}

// --- Étape 2 : parse-chunk --------------------------------------------------

export async function parseChunk(env, message) {
  const { runId, startIdx, endIdx } = message;
  const raw = JSON.parse(await env.CONJ_KV.get(`conj:${runId}:raw`));
  const slice = raw.slice(startIdx, endIdx);
  const records = slice.map((o) => Conj.buildRecord(o, o.group)).filter(Boolean);

  await env.CONJ_KV.put(`conj:${runId}:records:${startIdx}`, JSON.stringify(records), CONJ_KV_TTL);

  const result = await env.DB.prepare(
    `UPDATE conjunction_runs SET parse_done = parse_done + 1, updated_at = ?
     WHERE run_id = ? RETURNING parse_done, parse_total`
  )
    .bind(nowIso(), runId)
    .first();

  if (result.parse_done === result.parse_total) {
    await env.CONJ_QUEUE.send({ type: 'bin-and-dispatch', runId });
  }
}

// --- Étape 3 : bin-and-dispatch (message unique) ---------------------------

export async function binAndDispatch(env, message) {
  const { runId } = message;
  const raw = JSON.parse(await env.CONJ_KV.get(`conj:${runId}:raw`));
  const parseChunks = Conj.chunkArray(raw, Conj.PARSE_CHUNK_SIZE);

  let records = [];
  for (let i = 0; i < parseChunks.length; i++) {
    const startIdx = i * Conj.PARSE_CHUNK_SIZE;
    const chunkRecords = JSON.parse(await env.CONJ_KV.get(`conj:${runId}:records:${startIdx}`));
    records = records.concat(chunkRecords);
  }

  const pairs = Conj.collectCandidatePairs(records);
  const uniqueIds = [...Conj.collectUniqueNoradIds(pairs)];
  const recordsByNorad = new Map(records.map((r) => [r.noradId, r]));
  const indexByNorad = new Map(uniqueIds.map((id, i) => [id, i]));

  await env.CONJ_KV.put(
    `conj:${runId}:screen`,
    JSON.stringify({
      objects: uniqueIds.map((id) => {
        const { noradId, name, line1, line2 } = recordsByNorad.get(id);
        return { noradId, name, line1, line2 };
      }),
      pairs: pairs.map(([a, b]) => [indexByNorad.get(a), indexByNorad.get(b)]),
    }),
    CONJ_KV_TTL
  );

  await env.DB.prepare(
    `UPDATE conjunction_runs
     SET stage = 'scanning', scan_total = ?, scan_done = 0, candidate_pairs = ?, updated_at = ?
     WHERE run_id = ?`
  )
    .bind(Conj.WINDOW_COUNT, pairs.length, nowIso(), runId)
    .run();

  // Une seule heure de départ pour tout le run, transmise de tranche en tranche.
  await env.CONJ_QUEUE.send({ type: 'scan-window', runId, startMs: Date.now(), windowIndex: 0, hits: [] });

  return { pairs: pairs.length, uniqueIds: uniqueIds.length };
}

// --- Étape 4 : scan-window ---------------------------------------------------

// Les tranches s'enchaînent une par une et chaque message transporte les
// rapprochements déjà repérés : pas de compteur ni de lecture KV concurrente.
export async function scanWindow(env, message) {
  const { runId, startMs, windowIndex } = message;
  const { objects, pairs } = JSON.parse(await env.CONJ_KV.get(`conj:${runId}:screen`));
  const satrecs = objects.map((o) => satellite.twoline2satrec(o.line1, o.line2));

  const windowMs = (Conj.WINDOW_HOURS * 3600000) / Conj.WINDOW_COUNT;
  const fromMs = startMs + windowIndex * windowMs;
  const hits = message.hits.concat(Conj.screenWindow(satrecs, pairs, fromMs, fromMs + windowMs));

  await env.DB.prepare('UPDATE conjunction_runs SET scan_done = ?, updated_at = ? WHERE run_id = ?')
    .bind(windowIndex + 1, nowIso(), runId)
    .run();

  if (windowIndex + 1 < Conj.WINDOW_COUNT) {
    await env.CONJ_QUEUE.send({ type: 'scan-window', runId, startMs, windowIndex: windowIndex + 1, hits });
    return;
  }

  await storeConjunctions(env, runId, { objects, pairs, satrecs, hits });
}

// --- Étape 5 : affinage et écriture -----------------------------------------

async function storeConjunctions(env, runId, { objects, pairs, satrecs, hits }) {
  // Une ligne par paire : son passage le plus proche sur les 72h.
  const closest = new Map();
  for (const [k, ms] of hits) {
    const [a, b] = pairs[k];
    const refined = Conj.refineTca(satrecs[a], satrecs[b], new Date(ms));
    if (refined.distanceKm >= Conj.DANGER_THRESHOLD_KM) continue;
    if (!closest.has(k) || refined.distanceKm < closest.get(k).distanceKm) closest.set(k, refined);
  }

  const run = await env.DB.prepare('SELECT started_at FROM conjunction_runs WHERE run_id = ?').bind(runId).first();
  const computedAt = run.started_at;

  // La suppression préalable rend un message rejoué sans effet de doublon.
  const statements = [env.DB.prepare('DELETE FROM conjunctions WHERE computed_at = ?').bind(computedAt)];

  for (const [k, refined] of closest) {
    const [a, b] = pairs[k].map((i) => objects[i]);
    const tleAgeHours =
      (Date.now() - Conj.parseTleEpochDate(a.line1).getTime() + (Date.now() - Conj.parseTleEpochDate(b.line1).getTime())) /
      2 /
      3600000;

    statements.push(
      env.DB.prepare(
        `INSERT INTO conjunctions
           (object_a, object_b, object_a_name, object_b_name, tca, min_distance, rel_velocity, computed_at, tle_age_hours)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        a.noradId,
        b.noradId,
        a.name,
        b.name,
        refined.date.toISOString(),
        refined.distanceKm,
        refined.relVelocityKmS,
        computedAt,
        tleAgeHours
      )
    );
  }

  await env.DB.batch(statements);
  await env.DB.prepare(`UPDATE conjunction_runs SET stage = 'done', updated_at = ? WHERE run_id = ?`)
    .bind(nowIso(), runId)
    .run();
}
