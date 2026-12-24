import * as Data from './data.js';
import * as Globe from './globe.js';
import * as Passes from './passes.js';
import { getStationMetadata } from './station-metadata.js';

const REFRESH_MS = 1000;
const PASSES_REFRESH_MS = 60000;
const MAX_SEARCH_RESULTS = 20;
const PASSES_PREVIEW = 5;

const statusEl = document.getElementById('status');
const objectDetailEl = document.getElementById('objectDetail');
const loaderEl = document.getElementById('loader');
const debrisEventsEl = document.getElementById('debrisEvents');
const obsLatInput = document.getElementById('obsLat');
const obsLonInput = document.getElementById('obsLon');
const obsGeolocateBtn = document.getElementById('obsGeolocate');
const obsStatusEl = document.getElementById('obsStatus');
const passesSectionEl = document.getElementById('passesSection');
const passesTableBodyEl = document.getElementById('passesTableBody');
const passesToggleBtn = document.getElementById('passesToggle');
const searchInput = document.getElementById('searchInput');
const searchResultsEl = document.getElementById('searchResults');
const searchBoxEl = document.getElementById('searchBox');
const conjunctionsBtn = document.getElementById('conjunctionsBtn');
const conjunctionsModal = document.getElementById('conjunctionsModal');
const conjunctionsClose = document.getElementById('conjunctionsClose');
const conjunctionsBody = document.getElementById('conjunctionsBody');
const briefingBtn = document.getElementById('briefingBtn');
const briefingModal = document.getElementById('briefingModal');
const briefingClose = document.getElementById('briefingClose');
const briefingBody = document.getElementById('briefingBody');

const state = {
  satellites: [],
  selectedNoradId: null,
  fetchedAtByGroup: {},
  filters: {
    active: true,
    stations: true,
    debris: true,
    debrisEvents: new Set(debrisEventOptions()),
  },
  observer: null, // { latDeg, lonDeg }
};

init();

// true une fois le globe Cesium prêt (viewer créé + premières tuiles
// rendues). Sert à savoir, dans loadSatelliteData et le .then ci-dessous,
// lequel des deux (globe ou données) termine en dernier — celui-là seul
// masque le loader et lance le premier tick (Globe.updatePositions ferait
// planter avant que les collections de points/labels ne soient créées).
let globeReady = false;

async function init() {
  buildFilterPanel();
  wireFilterEvents();
  wireObserverEvents();
  wirePassesToggle();
  wireSearchEvents();
  wireConjunctionsModal();
  wireBriefingModal();

  // Le rendu du globe (Cesium + chargement des tuiles) et le fetch des
  // données satellite sont indépendants — les lancer en parallèle plutôt
  // qu'en séquence économise plusieurs secondes au chargement initial
  // (mesuré : ~9s d'attente du globe avant même le premier fetch TLE).
  const globeInit = Globe.initGlobe('cesiumContainer', onSelect).then(() => {
    globeReady = true;
    if (state.satellites.length > 0) {
      loaderEl.style.display = 'none';
      tick();
    }
  });

  await Promise.all([globeInit, loadSatelliteData()]);

  setInterval(tick, REFRESH_MS);
  setInterval(recomputePasses, PASSES_REFRESH_MS);
}

// Chargement (et rechargement) des données satellites. Séparé de l'init du
// globe pour être réessayable : si tout échoue, on affiche une erreur avec un
// bouton plutôt que de laisser l'app bloquée à vie sur « Chargement… ».
async function loadSatelliteData() {
  setLoader('<div class="spinner"></div><p>Chargement des données…</p>');
  loaderEl.style.display = '';

  let tleData;
  try {
    tleData = await Data.fetchAllGroups();
  } catch (err) {
    showLoadError();
    return;
  }

  if (tleData.satellites.length === 0) {
    showLoadError();
    return;
  }

  state.satellites = tleData.satellites;
  state.fetchedAtByGroup = tleData.fetchedAtByGroup;
  if (tleData.failedGroups.length > 0) {
    console.warn('Groupes en échec:', tleData.failedGroups);
  }
  selectDefault();
  if (globeReady) {
    loaderEl.style.display = 'none';
    tick();
  }
}

function setLoader(html) {
  loaderEl.innerHTML = html;
}

function showLoadError() {
  loaderEl.style.display = '';
  setLoader(
    '<p>Impossible de charger les données pour le moment.<br>Le service de données est peut-être momentanément indisponible.</p>' +
      '<button id="retryLoadBtn" type="button">Réessayer</button>'
  );
  document.getElementById('retryLoadBtn').addEventListener('click', loadSatelliteData);
}

function debrisEventOptions() {
  return [...new Set(Data.GROUPS.filter((g) => g.category === 'debris').map((g) => g.originEvent))];
}

function buildFilterPanel() {
  debrisEventsEl.innerHTML = debrisEventOptions()
    .map(
      (ev) => `<label class="sub"><input type="checkbox" data-event="${escapeHtml(ev)}" checked> ${escapeHtml(ev)}</label>`
    )
    .join('');
}

function wireFilterEvents() {
  // Bouton visible uniquement sur petit écran (cf. style.css) : le panneau y
  // est replié par défaut pour ne pas masquer le globe.
  const filterToggle = document.getElementById('filterToggle');
  filterToggle.addEventListener('click', () => {
    const open = document.getElementById('filterPanel').classList.toggle('open');
    filterToggle.setAttribute('aria-expanded', String(open));
  });
  document.getElementById('filter-active').addEventListener('change', (e) => {
    state.filters.active = e.target.checked;
  });
  document.getElementById('filter-stations').addEventListener('change', (e) => {
    state.filters.stations = e.target.checked;
  });
  document.getElementById('filter-debris').addEventListener('change', (e) => {
    state.filters.debris = e.target.checked;
  });
  debrisEventsEl.addEventListener('change', (e) => {
    const event = e.target.dataset.event;
    if (!event) return;
    if (e.target.checked) {
      state.filters.debrisEvents.add(event);
    } else {
      state.filters.debrisEvents.delete(event);
    }
  });
}

function isVisible(sat) {
  if (sat.category === 'active') return state.filters.active;
  if (sat.category === 'stations') return state.filters.stations;
  if (sat.category === 'debris') return state.filters.debris && state.filters.debrisEvents.has(sat.originEvent);
  return true;
}

function selectDefault() {
  const iss = state.satellites.find((s) => s.noradId === 25544);
  state.selectedNoradId = iss ? iss.noradId : (state.satellites[0]?.noradId ?? null);
}

function onSelect(noradId) {
  state.selectedNoradId = noradId;
  updateDetail(new Date());
  recomputePasses();
}

const MODAL_CLOSE_TRANSITION_MS = 220;

function openModal(modalEl) {
  modalEl.hidden = false;
  // Un frame pour laisser le navigateur peindre l'état initial avant de
  // déclencher la transition vers .open (sinon pas de transition du tout).
  requestAnimationFrame(() => modalEl.classList.add('open'));
}

function closeModal(modalEl) {
  modalEl.classList.remove('open');
  setTimeout(() => {
    modalEl.hidden = true;
  }, MODAL_CLOSE_TRANSITION_MS);
}

function wireConjunctionsModal() {
  conjunctionsBtn.addEventListener('click', async () => {
    openModal(conjunctionsModal);
    await loadConjunctions();
  });
  conjunctionsClose.addEventListener('click', () => closeModal(conjunctionsModal));
  conjunctionsModal.addEventListener('click', (e) => {
    if (e.target === conjunctionsModal) closeModal(conjunctionsModal);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !conjunctionsModal.hidden) closeModal(conjunctionsModal);
  });
}

function wireBriefingModal() {
  briefingBtn.addEventListener('click', async () => {
    openModal(briefingModal);
    await loadBriefing();
  });
  briefingClose.addEventListener('click', () => closeModal(briefingModal));
  briefingModal.addEventListener('click', (e) => {
    if (e.target === briefingModal) closeModal(briefingModal);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !briefingModal.hidden) closeModal(briefingModal);
  });
}

async function loadBriefing() {
  briefingBody.innerHTML = '<p class="hint">Chargement…</p>';
  try {
    const res = await fetch(`${Data.API_BASE}/briefing`);
    if (!res.ok) throw new Error(`Erreur API (${res.status})`);
    const data = await res.json();
    renderBriefing(data.briefing);
  } catch (err) {
    briefingBody.innerHTML = `<p class="hint">Erreur de chargement : ${escapeHtml(err.message)}</p>`;
  }
}

function renderBriefing(briefing) {
  if (!briefing) {
    briefingBody.innerHTML = '<p class="hint">Aucun briefing généré pour l\'instant — le premier sera disponible après le prochain cycle quotidien.</p>';
    return;
  }

  briefingBody.innerHTML = `
    <div class="briefing-content">${renderMarkdownLite(briefing.content)}</div>
    <p id="briefingMeta">Généré le ${new Date(briefing.generated_at).toLocaleString('fr-FR')} · modèle : ${escapeHtml(briefing.model_used)}</p>
  `;
}

// Convertisseur minimal pour le texte généré par le modèle IA (gras, listes
// à puces, paragraphes) — pas un parseur markdown complet, juste ce que le
// prompt du briefing produit réellement. Échappe d'abord tout le texte brut
// (escapeHtml) donc aucune balise du contenu du modèle ne peut s'injecter ;
// seules les balises ajoutées ici (strong/ul/li/p) sont fiables.
function renderMarkdownLite(text) {
  const inlineBold = (line) => escapeHtml(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
      const isList = lines.every((l) => /^[*-]\s+/.test(l));
      if (isList) {
        const items = lines.map((l) => `<li>${inlineBold(l.replace(/^[*-]\s+/, ''))}</li>`).join('');
        return `<ul>${items}</ul>`;
      }
      return `<p>${lines.map(inlineBold).join('<br>')}</p>`;
    })
    .join('');
}

async function loadConjunctions() {
  conjunctionsBody.innerHTML = '<p class="hint">Chargement…</p>';
  try {
    const res = await fetch(`${Data.API_BASE}/conjunctions`);
    if (!res.ok) throw new Error(`Erreur API (${res.status})`);
    const data = await res.json();
    renderConjunctions(data.conjunctions);
  } catch (err) {
    conjunctionsBody.innerHTML = `<p class="hint">Erreur de chargement : ${escapeHtml(err.message)}</p>`;
  }
}

function renderConjunctions(conjunctions) {
  if (!conjunctions || conjunctions.length === 0) {
    conjunctionsBody.innerHTML = '<p class="hint">Aucun rapprochement significatif détecté actuellement.</p>';
    return;
  }

  const rows = conjunctions
    .map(
      (c) => `
        <tr>
          <td data-label="Objet A">${escapeHtml(c.object_a_name ?? String(c.object_a))} (${c.object_a})</td>
          <td data-label="Objet B">${escapeHtml(c.object_b_name ?? String(c.object_b))} (${c.object_b})</td>
          <td data-label="Rapprochement max.">${new Date(c.tca).toLocaleString('fr-FR')}</td>
          <td data-label="Distance min.">${c.min_distance.toFixed(2)} km</td>
          <td data-label="Vitesse relative">${c.rel_velocity != null ? c.rel_velocity.toFixed(2) + ' km/s' : '—'}</td>
          <td data-label="Âge TLE moyen">${c.tle_age_hours != null ? c.tle_age_hours.toFixed(1) + ' h' : '—'}</td>
        </tr>
      `
    )
    .join('');

  conjunctionsBody.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Objet A</th>
          <th>Objet B</th>
          <th>TCA (rapprochement max.)</th>
          <th>Distance min.</th>
          <th>Vitesse relative</th>
          <th>Âge TLE moyen</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function wireSearchEvents() {
  searchInput.addEventListener('input', () => {
    const query = searchInput.value.trim().toLowerCase();
    if (!query) {
      renderStarterResults();
      return;
    }
    const matches = state.satellites
      .filter((sat) => sat.name.toLowerCase().includes(query) || String(sat.noradId).includes(query))
      .slice(0, MAX_SEARCH_RESULTS);
    renderSearchResults(matches);
  });

  // 'focus' seul ne suffit pas : si le champ est déjà focus (ex. l'utilisateur
  // avait cliqué ailleurs pour fermer la liste sans perdre le focus du champ),
  // un second clic ne redéclenche pas d'événement 'focus' — on écoute donc
  // aussi 'click' pour rouvrir la liste dans ce cas.
  const openStarterIfEmpty = () => {
    if (!searchInput.value.trim() && searchResultsEl.hidden) renderStarterResults();
  };
  searchInput.addEventListener('focus', openStarterIfEmpty);
  searchInput.addEventListener('click', openStarterIfEmpty);

  searchResultsEl.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-norad-id]');
    if (!li) return;
    selectFromSearch(Number.parseInt(li.dataset.noradId, 10));
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideSearchResults();
  });

  document.addEventListener('click', (e) => {
    if (!searchBoxEl.contains(e.target)) hideSearchResults();
  });
}

const CATEGORY_LABELS = { stations: 'Station', active: 'Actif', debris: 'Débris' };

// Champ vide (ou juste focus) : pas de requête à filtrer sur 13 000+ objets
// dont la plupart n'ont qu'un numéro de catalogue — on propose plutôt les
// objets à noms reconnaissables (stations) pour que l'utilisateur découvre
// ce qui est disponible avant de taper quoi que ce soit.
function renderStarterResults() {
  const stations = state.satellites
    .filter((sat) => sat.category === 'stations')
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, MAX_SEARCH_RESULTS);
  renderSearchResults(stations, { hint: 'Stations en orbite — tapez un nom ou un NORAD ID pour chercher parmi tous les objets suivis' });
}

function renderSearchResults(matches, { hint } = {}) {
  const hintHtml = hint ? `<li class="hint-row">${escapeHtml(hint)}</li>` : '';
  if (matches.length === 0) {
    searchResultsEl.innerHTML = `${hintHtml}<li class="empty">Aucun résultat</li>`;
  } else {
    searchResultsEl.innerHTML =
      hintHtml +
      matches
        .map((sat) => {
          const hiddenNote = isVisible(sat)
            ? ''
            : '<span class="hidden-note">objet masqué par vos filtres actuels</span>';
          const categoryLabel = CATEGORY_LABELS[sat.category] ?? '';
          const badge = categoryLabel ? `<span class="category-badge cat-${sat.category}">${categoryLabel}</span>` : '';
          return `<li data-norad-id="${sat.noradId}"><span class="result-name">${badge}${escapeHtml(sat.name)} · ${sat.noradId}</span>${hiddenNote}</li>`;
        })
        .join('');
  }
  searchResultsEl.hidden = false;
}

function hideSearchResults() {
  searchResultsEl.hidden = true;
  searchResultsEl.innerHTML = '';
}

function selectFromSearch(noradId) {
  const sat = state.satellites.find((s) => s.noradId === noradId);
  if (!sat) return;

  state.selectedNoradId = noradId;
  const now = new Date();
  sat.current = Data.propagateGeodetic(sat.satrec, now);
  if (sat.current) {
    Globe.flyTo(sat.current.longitudeDeg, sat.current.latitudeDeg);
  }

  updateDetail(now);
  recomputePasses();

  searchInput.value = '';
  hideSearchResults();
}

function wireObserverEvents() {
  const applyManualPosition = () => {
    const latDeg = Number.parseFloat(obsLatInput.value);
    const lonDeg = Number.parseFloat(obsLonInput.value);
    if (Number.isNaN(latDeg) || Number.isNaN(lonDeg)) {
      state.observer = null;
      obsStatusEl.textContent = '';
      recomputePasses();
      return;
    }
    state.observer = { latDeg, lonDeg };
    obsStatusEl.textContent = '';
    recomputePasses();
  };

  obsLatInput.addEventListener('change', applyManualPosition);
  obsLonInput.addEventListener('change', applyManualPosition);

  // Filet de secours quand navigator.geolocation échoue (permission refusée,
  // Services de localisation désactivés au niveau OS, timeout...) : position
  // approximative à l'échelle de la ville, déduite de l'IP par Cloudflare
  // côté Worker (voir /geoip dans orbital-api.js) — aucune permission requise.
  const useGeoipFallback = async () => {
    obsStatusEl.textContent = 'Géolocalisation précise indisponible, position approximative (IP) en cours…';
    try {
      const res = await fetch(`${Data.API_BASE}/geoip`);
      if (!res.ok) throw new Error(`API a répondu ${res.status}`);
      const { latDeg, lonDeg, city } = await res.json();
      obsLatInput.value = latDeg.toFixed(4);
      obsLonInput.value = lonDeg.toFixed(4);
      state.observer = { latDeg, lonDeg };
      obsStatusEl.textContent = `Position approximative${city ? ` (${city})` : ''} — basée sur votre IP, précision à l'échelle de la ville.`;
      recomputePasses();
    } catch {
      obsStatusEl.textContent = 'Géolocalisation indisponible — vérifie les autorisations de localisation de ton navigateur/système, ou saisis ta position manuellement ci-dessus.';
    }
  };

  // Délai de secours indépendant du `timeout` natif de l'API. Sur macOS,
  // quand les Services de localisation système sont désactivés pour le
  // navigateur, Chrome n'appelle NI le callback de succès NI celui d'erreur
  // et ignore l'option `timeout` — sans ce filet, le bouton reste bloqué sur
  // « Localisation en cours… » indéfiniment (observé en prod, cf. rapport
  // utilisateur du 2026-09-14). On bascule nous-mêmes sur l'IP passé ce
  // délai, sans empêcher un succès natif tardif de mettre à jour la position
  // ensuite (elle est plus précise que le fallback IP).
  const GEOLOCATION_WATCHDOG_MS = 8000;

  obsGeolocateBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      useGeoipFallback();
      return;
    }

    obsStatusEl.textContent = 'Localisation en cours…';

    let fallbackDone = false;
    const runFallbackOnce = () => {
      if (fallbackDone) return;
      fallbackDone = true;
      useGeoipFallback();
    };
    const watchdog = setTimeout(runFallbackOnce, GEOLOCATION_WATCHDOG_MS);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        clearTimeout(watchdog);
        fallbackDone = true;
        const latDeg = pos.coords.latitude;
        const lonDeg = pos.coords.longitude;
        obsLatInput.value = latDeg.toFixed(4);
        obsLonInput.value = lonDeg.toFixed(4);
        state.observer = { latDeg, lonDeg };
        obsStatusEl.textContent = '';
        recomputePasses();
      },
      () => {
        clearTimeout(watchdog);
        runFallbackOnce();
      },
      { timeout: 20000, maximumAge: 60000 }
    );
  });
}

function recomputePasses() {
  const sat = state.satellites.find((s) => s.noradId === state.selectedNoradId);
  if (!state.observer || !sat) {
    passesSectionEl.hidden = true;
    return;
  }

  const passes = Passes.findPasses(sat.satrec, state.observer);
  renderPasses(passes);
}

// Dernière liste calculée + état « déplié ». L'état survit au recalcul
// périodique (PASSES_REFRESH_MS) mais repart replié quand on change d'objet.
let currentPasses = [];
let passesExpanded = false;
let passesNoradId = null;

function wirePassesToggle() {
  passesToggleBtn.addEventListener('click', () => {
    passesExpanded = !passesExpanded;
    drawPasses();
    // Au repli, la liste raccourcit : on ramène la section sous les yeux.
    if (!passesExpanded) passesSectionEl.scrollIntoView({ block: 'nearest' });
  });
}

function renderPasses(passes) {
  passesSectionEl.hidden = false;
  currentPasses = passes;
  if (passesNoradId !== state.selectedNoradId) {
    passesNoradId = state.selectedNoradId;
    passesExpanded = false;
  }
  drawPasses();
}

function drawPasses() {
  const hiddenCount = currentPasses.length - PASSES_PREVIEW;
  passesToggleBtn.hidden = hiddenCount <= 0;
  passesToggleBtn.setAttribute('aria-expanded', String(passesExpanded));
  passesToggleBtn.textContent = passesExpanded
    ? 'Voir moins'
    : `Voir plus (${hiddenCount} passage${hiddenCount > 1 ? 's' : ''})`;

  if (currentPasses.length === 0) {
    passesTableBodyEl.innerHTML = '<tr><td colspan="7">Aucun passage sur les 72 prochaines heures.</td></tr>';
    return;
  }

  const shown = passesExpanded ? currentPasses : currentPasses.slice(0, PASSES_PREVIEW);
  passesTableBodyEl.innerHTML = shown
    .map(
      (p) => `
        <tr>
          <td data-label="Lever">${formatTime(p.riseDate)}</td>
          <td data-label="az.">${p.riseAzimuthDeg.toFixed(0)}°</td>
          <td data-label="Culmination">${formatTime(p.maxElevationDate)}</td>
          <td data-label="él.">${p.maxElevationDeg.toFixed(1)}°</td>
          <td data-label="az.">${p.maxElevationAzimuthDeg.toFixed(0)}°</td>
          <td data-label="Coucher">${formatTime(p.setDate)}</td>
          <td data-label="az.">${p.setAzimuthDeg.toFixed(0)}°</td>
        </tr>
      `
    )
    .join('');
}

// La date est dans son propre <span> : les cartes ne l'affichent que sur la
// ligne « Lever » (cf. style.css).
function formatTime(date) {
  const day = date.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
  const time = date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return `<span class="pass-date">${day} </span>${time}`;
}

function tick() {
  if (state.satellites.length === 0) return;
  const now = new Date();
  const visible = [];

  for (const sat of state.satellites) {
    const visibleNow = isVisible(sat);
    // L'objet sélectionné garde une position à jour même masqué par les
    // filtres (fiche détail + recherche doivent rester utilisables), mais
    // n'est pas ajouté à `visible` donc pas rendu comme point sur le globe.
    if (!visibleNow && sat.noradId !== state.selectedNoradId) {
      sat.current = null;
      continue;
    }
    sat.current = Data.propagateGeodetic(sat.satrec, now);
    if (visibleNow) visible.push(sat);
  }

  Globe.updatePositions(visible, state.selectedNoradId);

  const selected = state.satellites.find((s) => s.noradId === state.selectedNoradId);
  if (selected?.current) {
    Globe.updateGroundTrack(Data.sampleGroundTrack(selected.satrec, now));
  } else {
    Globe.updateGroundTrack([]);
  }

  updateStatus(now, visible.length);
  updateDetail(now);
}

function updateStatus(now, visibleCount) {
  const ages = Object.values(state.fetchedAtByGroup).map((iso) => now - new Date(iso));
  const oldestAgeMs = ages.length > 0 ? Math.max(...ages) : null;
  const ageText = oldestAgeMs !== null ? Data.formatDuration(oldestAgeMs) : '?';
  // Découpé en <span> pour que le CSS puisse masquer les détails secondaires
  // sur petit écran. Uniquement des nombres et des textes générés ici.
  statusEl.innerHTML =
    `${visibleCount}/${state.satellites.length} objets<span class="status-extra"> affichés</span>` +
    ` · <span class="status-extra">lot le plus ancien </span><span class="status-age">il y a ${ageText}</span>` +
    `<span class="status-extra"> · ${now.toISOString()}</span>`;
}

let lastRenderedNoradId;

function triggerFadeSwap() {
  objectDetailEl.classList.remove('fade-swap');
  // eslint-disable-next-line no-unused-expressions
  objectDetailEl.offsetWidth; // lecture forçant un reflow, pour pouvoir rejouer l'animation
  objectDetailEl.classList.add('fade-swap');
}

function renderAgencyBadge(agency) {
  const label = escapeHtml(agency.name);
  const inner = agency.icon
    ? `<img src="${escapeHtml(agency.icon)}" alt="${label}" />`
    : `<span class="agency-badge-text">${label}</span>`;
  return `<a class="agency-badge" href="${escapeHtml(agency.url)}" target="_blank" rel="noopener noreferrer" title="${label}">${inner}</a>`;
}

function renderStationCard(meta) {
  return `
    <div class="station-card">
      <img class="station-photo" src="${escapeHtml(meta.photo)}" alt="" loading="lazy" />
      <p class="station-description">${escapeHtml(meta.description)}</p>
      <div class="agency-badges">${meta.agencies.map(renderAgencyBadge).join('')}</div>
      <div class="station-actions">
        ${meta.site ? `<a href="${escapeHtml(meta.site)}" target="_blank" rel="noopener noreferrer">Site officiel ↗</a>` : ''}
        ${meta.virtualTour ? `<a href="${escapeHtml(meta.virtualTour)}" target="_blank" rel="noopener noreferrer">Visite virtuelle ↗</a>` : ''}
        <a href="${escapeHtml(meta.wikipedia)}" target="_blank" rel="noopener noreferrer">Wikipédia ↗</a>
      </div>
      <p class="station-credit">Photo : ${escapeHtml(meta.photoCredit)}</p>
    </div>
  `;
}

function updateDetail(now) {
  const sat = state.satellites.find((s) => s.noradId === state.selectedNoradId);
  const currentId = sat?.current ? sat.noradId : null;
  const selectionChanged = currentId !== lastRenderedNoradId;
  if (selectionChanged) {
    triggerFadeSwap();
    lastRenderedNoradId = currentId;
  }

  if (!sat?.current) {
    objectDetailEl.innerHTML = '<p class="hint">Clique sur un objet pour afficher sa fiche.</p>';
    return;
  }

  // Ne reconstruit le squelette (dont la photo <img>) que lors d'un changement
  // de sélection — un innerHTML rebuild à chaque tick (1s) interromprait
  // indéfiniment le chargement de l'image avant qu'elle n'ait le temps d'arriver.
  if (selectionChanged) {
    const meta = getStationMetadata(sat.name);
    objectDetailEl.innerHTML = `
      <h2><span class="selection-dot"></span>${escapeHtml(sat.name)}</h2>
      ${meta ? renderStationCard(meta) : ''}
      <dl>
        <dt>NORAD ID</dt><dd>${sat.noradId}</dd>
        <dt>Désignation intl.</dt><dd>${sat.intlDesignator}</dd>
        ${sat.originEvent ? `<dt>Événement d'origine</dt><dd>${escapeHtml(sat.originEvent)}</dd>` : ''}
        <dt>Latitude</dt><dd data-field="lat"></dd>
        <dt>Longitude</dt><dd data-field="lon"></dd>
        <dt>Altitude</dt><dd data-field="alt"></dd>
        <dt>Inclinaison</dt><dd data-field="incl"></dd>
        <dt>Période orbitale</dt><dd data-field="period"></dd>
        <dt>Époque du TLE</dt><dd data-field="epoch"></dd>
        <dt>Âge du TLE</dt><dd data-field="age"></dd>
      </dl>
      <p class="warn">Position calculée par propagation SGP4 à partir d'un TLE public. Précision de l'ordre du km, se dégrade avec l'âge du TLE — ne pas utiliser pour une décision opérationnelle.</p>
    `;
  }

  const periodMin = Data.orbitalPeriodMinutes(sat.satrec);
  const incl = Data.inclinationDeg(sat.satrec);
  const tleAgeMs = now - sat.epochDate;

  objectDetailEl.querySelector('[data-field="lat"]').textContent = `${sat.current.latitudeDeg.toFixed(3)}°`;
  objectDetailEl.querySelector('[data-field="lon"]').textContent = `${sat.current.longitudeDeg.toFixed(3)}°`;
  objectDetailEl.querySelector('[data-field="alt"]').textContent = `${sat.current.altitudeKm.toFixed(1)} km`;
  objectDetailEl.querySelector('[data-field="incl"]').textContent = `${incl.toFixed(2)}°`;
  objectDetailEl.querySelector('[data-field="period"]').textContent = `${periodMin.toFixed(1)} min`;
  objectDetailEl.querySelector('[data-field="epoch"]').textContent = sat.epochDate.toISOString();
  objectDetailEl.querySelector('[data-field="age"]').textContent = Data.formatDuration(tleAgeMs);
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
