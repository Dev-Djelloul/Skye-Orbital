// Logique pure du screening de conjonctions (Module C / Phase 5).
// Aucune dépendance Cloudflare ici — testable indépendamment en Node.
// Dépend du global `satellite` (satellite.js), fourni par l'environnement
// d'exécution (Worker ou script de test), comme le reste du projet.

export const MU_EARTH = 398600.4418; // km^3/s^2, paramètre gravitationnel terrestre
export const EARTH_RADIUS_KM = 6378.137;

export const ALT_MARGIN_KM = 10;
export const INCL_MARGIN_DEG = 2;
export const COARSE_STEP_SECONDS = 60; // pas du balayage ; la distance est interpolée entre deux pas
export const WINDOW_HOURS = 72;
export const WINDOW_COUNT = 12; // tranches de 6h, un message Queue par tranche
// Seuil du balayage avant affinage. L'interpolation linéaire entre deux pas de
// 60s se trompe au plus d'environ 8 km en orbite basse : 5 km + 10 km de marge.
export const PREFILTER_KM = 15;
export const DANGER_THRESHOLD_KM = 5; // seuil de rapprochement retenu (cf. spec)
export const PARSE_CHUNK_SIZE = 200;

export function parseNoradId(line1) {
  return Number.parseInt(line1.substring(2, 7), 10);
}

export function parseTleEpochDate(line1) {
  const yy = Number.parseInt(line1.substring(18, 20), 10);
  const dayFrac = Number.parseFloat(line1.substring(20, 32));
  const year = yy < 57 ? 2000 + yy : 1900 + yy;
  const startOfYear = Date.UTC(year, 0, 1);
  return new Date(startOfYear + (dayFrac - 1) * 86400000);
}

export function computeOrbitalElements(satrec) {
  const meanMotionRadPerSec = satrec.no / 60;
  const semiMajorAxisKm = Math.cbrt(MU_EARTH / (meanMotionRadPerSec * meanMotionRadPerSec));
  const e = satrec.ecco;
  return {
    perigeeAlt: semiMajorAxisKm * (1 - e) - EARTH_RADIUS_KM,
    apogeeAlt: semiMajorAxisKm * (1 + e) - EARTH_RADIUS_KM,
    inclDeg: (satrec.inclo * 180) / Math.PI,
  };
}

// Construit un enregistrement catalogue à partir d'un TLE brut {name, line1, line2}.
// Retourne null si le TLE est invalide (satrec.error !== 0).
export function buildRecord(obj, group) {
  const satrec = satellite.twoline2satrec(obj.line1, obj.line2);
  if (satrec.error !== 0) return null;
  const { perigeeAlt, apogeeAlt, inclDeg } = computeOrbitalElements(satrec);
  return {
    noradId: parseNoradId(obj.line1),
    name: obj.name,
    group,
    line1: obj.line1,
    line2: obj.line2,
    perigeeAlt,
    apogeeAlt,
    inclDeg,
  };
}

export function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function altitudeOverlap(a, b) {
  return a.perigeeAlt <= b.apogeeAlt + ALT_MARGIN_KM && b.perigeeAlt <= a.apogeeAlt + ALT_MARGIN_KM;
}

function inclinationClose(a, b) {
  return Math.abs(a.inclDeg - b.inclDeg) <= INCL_MARGIN_DEG;
}

// Une paire n'est candidate que si les objets viennent de groupes différents
// (exclusion des paires intra-nuage de débris / intra-constellation — le
// point chaud identifié empiriquement) et que leurs bandes orbitales se
// chevauchent (filtre grossier, cf. spec "filtre sur la géométrie orbitale").
export function isCandidatePair(a, b) {
  if (a.group === b.group) return false;
  return altitudeOverlap(a, b) && inclinationClose(a, b);
}

export function distanceKm(p1, p2) {
  return Math.hypot(p1.x - p2.x, p1.y - p2.y, p1.z - p2.z);
}

// Énumère toutes les paires candidates : objets triés par périgée, chacun
// comparé à ceux dont le périgée reste sous son apogée. Couvre aussi les
// orbites elliptiques, dont la plage d'altitude dépasse largement le périgée.
export function collectCandidatePairs(records) {
  const sorted = [...records].sort((a, b) => a.perigeeAlt - b.perigeeAlt);
  const pairs = [];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const ceiling = a.apogeeAlt + ALT_MARGIN_KM;
    for (let j = i + 1; j < sorted.length && sorted[j].perigeeAlt <= ceiling; j++) {
      if (isCandidatePair(a, sorted[j])) pairs.push([a.noradId, sorted[j].noradId]);
    }
  }
  return pairs;
}

export function collectUniqueNoradIds(pairs) {
  const ids = new Set();
  for (const [a, b] of pairs) {
    ids.add(a);
    ids.add(b);
  }
  return ids;
}

// Balaie une tranche de temps pour toutes les paires à la fois : chaque objet
// n'est propagé qu'une fois par pas, et tous au même instant. Entre deux pas,
// le mouvement relatif est supposé rectiligne, ce qui donne la distance
// minimale même quand les objets se croisent à plus de 10 km/s.
// `pairs` contient des index dans `satrecs`. Retourne un instant par épisode de
// rapprochement sous PREFILTER_KM : [index de paire, instant en ms].
export function screenWindow(satrecs, pairs, startMs, endMs, stepSeconds = COARSE_STEP_SECONDS) {
  const stepMs = stepSeconds * 1000;
  const steps = Math.ceil((endMs - startMs) / stepMs);
  const count = satrecs.length;
  let previous = new Float64Array(count * 3);
  let current = new Float64Array(count * 3);

  const propagateAll = (target, ms) => {
    const date = new Date(ms);
    for (let i = 0; i < count; i++) {
      const position = satellite.propagate(satrecs[i], date)?.position;
      // NaN (objet retombé, TLE inexploitable) ne passe aucun seuil.
      target[3 * i] = position ? position.x : NaN;
      target[3 * i + 1] = position ? position.y : NaN;
      target[3 * i + 2] = position ? position.z : NaN;
    }
  };

  const hits = [];
  const episodes = new Map(); // index de paire -> { distance, ms }
  propagateAll(previous, startMs);

  for (let step = 1; step <= steps; step++) {
    propagateAll(current, startMs + step * stepMs);

    for (let k = 0; k < pairs.length; k++) {
      const a = 3 * pairs[k][0];
      const b = 3 * pairs[k][1];
      const x = previous[a] - previous[b];
      const y = previous[a + 1] - previous[b + 1];
      const z = previous[a + 2] - previous[b + 2];
      const dx = current[a] - current[b] - x;
      const dy = current[a + 1] - current[b + 1] - y;
      const dz = current[a + 2] - current[b + 2] - z;
      const lengthSq = dx * dx + dy * dy + dz * dz;
      let u = lengthSq ? -(x * dx + y * dy + z * dz) / lengthSq : 0;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const cx = x + u * dx;
      const cy = y + u * dy;
      const cz = z + u * dz;
      const distance = Math.sqrt(cx * cx + cy * cy + cz * cz);

      const episode = episodes.get(k);
      if (distance < PREFILTER_KM) {
        const ms = Math.round(startMs + (step - 1 + u) * stepMs);
        if (!episode) episodes.set(k, { distance, ms });
        else if (distance < episode.distance) Object.assign(episode, { distance, ms });
      } else if (episode) {
        hits.push([k, episode.ms]);
        episodes.delete(k);
      }
    }
    [previous, current] = [current, previous];
  }

  for (const [k, episode] of episodes) hits.push([k, episode.ms]);
  return hits;
}

// Affine le TCA autour d'un instant approximatif par resserrement successif
// de la fenêtre de recherche (quelques centaines de propagations, réservé
// aux paires qui ont déjà passé le filtre grossier).
export function refineTca(satrecA, satrecB, approxDate, initialHalfWindowMinutes = COARSE_STEP_SECONDS / 60) {
  const ROUNDS = 4;
  const SAMPLES_PER_ROUND = 20;

  let center = approxDate.getTime();
  let halfWindowMs = initialHalfWindowMinutes * 60000;
  let bestDist = Number.POSITIVE_INFINITY;
  let bestTime = center;

  for (let round = 0; round < ROUNDS; round++) {
    for (let i = 0; i <= SAMPLES_PER_ROUND; i++) {
      const t = center - halfWindowMs + (2 * halfWindowMs * i) / SAMPLES_PER_ROUND;
      const date = new Date(t);
      const pvA = satellite.propagate(satrecA, date);
      const pvB = satellite.propagate(satrecB, date);
      if (!pvA?.position || !pvB?.position) continue;
      const d = distanceKm(pvA.position, pvB.position);
      if (d < bestDist) {
        bestDist = d;
        bestTime = t;
      }
    }
    center = bestTime;
    halfWindowMs /= 4;
  }

  const finalDate = new Date(bestTime);
  const pvA = satellite.propagate(satrecA, finalDate);
  const pvB = satellite.propagate(satrecB, finalDate);
  const relVelocityKmS =
    pvA?.velocity && pvB?.velocity ? distanceKm(pvA.velocity, pvB.velocity) : null;

  return { date: finalDate, distanceKm: bestDist, relVelocityKmS };
}
