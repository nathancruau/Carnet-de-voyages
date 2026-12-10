/* ============================================================
   CARNET DE VOYAGES — Home / Library Screen
   ============================================================ */

import {
  getTrips, getTrip, getState, addTrip, updateTrip, deleteTrip,
  TRIP_TYPES, COMP_COLORS, uid,
  getSettings, updateSettings,
  getEventTypes,
  getLanguage, isTripShared, APP_VERSION, wipeLocalData,
} from './store.js';
import {
  notify, showModal, closeModal,
  fmtDate, fmtDateShort,
  dpInit, dpGetDates,
  generateDays, isoToDate, dateToIso,
  reverseGeocodeCountry, fmtFlag, compressPhotoDataUrl,
} from './utils.js';
// navigateToTrip accessed via window global (set by app.js) to avoid circular import
// import.js / export.js / gpx.js are dynamically imported at their few call sites below —
// most sessions never touch import/export or upload a GPX track from a sortie,
// so none of them should be in the boot bundle.
import { getCurrentUser, logout, syncToFirestore, cleanupDuplicatePhotos } from './auth.js';
import { requestNotificationPermission, notificationPermissionGranted } from './notifications.js';
import * as _push from './push.js';
import { appLogoHtml, availableLogos, currentLogoId, setAppLogo, logoSvg, syncLogoCache } from './logos.js';
import { collectMapPins, attachHomeMap, setHomeMapPadding, flyToPin, createPickerMap } from './homemap.js';
import { openShareModal, leaveSharedTrip, deleteOwnerSharedTrip, removeSharedTripMember, isCurrentUserObserver, getSharedDocData, addObserverReaction, addObserverComment, deleteObserverComment, handlePendingInvite } from './share.js';

// ── Module state ───────────────────────────────────────────────────────────────

let _currentFilter    = 'all';
let _currentTab       = 'trips';   // 'trips' | 'stats'
let _statsTypeFilter  = 'all';     // 'all' | 'voyage' | 'weekend' | 'sortie'
let _homeLibTab       = 'mine';    // 'mine' | 'observing' | 'live'
let _listenerAttached = false;
let _statsLastFiltered = [];       // cache for world-map re-render on expand

// ── Globe (stats world view) state ──────────────────────────────────────────────
let _globeFeaturesCache  = null;               // parsed GeoJSON country features (fetched once)
let _globeCentroidsCache = null;               // Map<ISO-2, {lon,lat}> (derived once from features)
let _globeData           = null;               // { visitedMap, centroids } used by the current draw/redraw
let _globeRotation        = { lambda: 10, phi: 15 };  // current view center (persists across re-renders)
let _globeZoom             = 1;                // current zoom factor (persists across re-renders)
let _globeTarget          = null;              // { lambda, phi } animation target when focusing a country
let _globeAnimId          = null;              // requestAnimationFrame id for focus animation
const _globeBoundCanvases = new WeakSet();     // avoid re-binding pointer listeners on the same canvas node
const _globeMarkerEls     = new Map();         // ISO-2 -> marker <button>, reused across redraws
let _globeMarkersContainer = null;             // the .globe-markers node the cache above belongs to

// Companion list being edited in the open modal
let _modalComps  = [];
let _modalColor  = '#0d9488';
let _modalType   = 'voyage';
let _modalStatus = 'planning';
let _editingId   = null;

// Photo file mode state
let _photoMode   = 'url';   // 'url' | 'file'
let _photoBase64 = null;

// ── Sortie modal state ─────────────────────────────────────────────────────────
let _sortieModalMap    = null;   // { setPoint, destroy } — createPickerMap (homemap.js)
let _sortieLat         = null;
let _sortieLng         = null;
let _sortieWeather     = null;
let _sortiePinType     = 'visit';
let _sortiePhotoMode   = 'url';
let _sortiePhotoBase64 = null;
let _sortieExtraPhotos = []; // [{url: base64|url}, ...] — additional carousel photos
let _sortieComps       = []; // companions being edited in the sortie modal
let _sortieGpxTrack   = null;   // GPX track uploaded in the current sortie modal session
let _sortieGpxStats   = null;   // computed stats for that track
let _sortieGpxDeleted = false;  // true when user removes an existing GPX during edit

const WEATHER_EMOJIS = ['☀️','🌤️','⛅','🌦️','🌧️','⛈️','🌨️','❄️','🌫️','💨','🌈'];

let _openTripMenuEl = null;

// ── Helpers ────────────────────────────────────────────────────────────────────

function _compColor(index) {
  return COMP_COLORS[index % COMP_COLORS.length];
}

/** Unique companion names across every trip, most-travelled-with first. */
function _knownCompanions() {
  const byLower = new Map(); // lowercase name -> { name, count }
  for (const trip of getTrips()) {
    // Companions of trips we merely observe aren't ours to suggest — they're
    // other travelers' data, not people we've actually traveled with.
    if (isCurrentUserObserver(trip.id)) continue;
    for (const c of (trip.companions || [])) {
      const name = (c.name || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      const entry = byLower.get(key);
      if (entry) entry.count++;
      else byLower.set(key, { name, count: 1 });
    }
  }
  return [...byLower.values()].sort((a, b) => b.count - a.count);
}

/**
 * Suggestion chips for companions not already added to the given list.
 * With no query: the most frequent travel companions (quick pick). Once the
 * user starts typing, switches to a live filter over every known companion —
 * not just the frequent ones — so anyone can still be found by name.
 */
function _compSuggestChipsHtml(currentComps, query = '') {
  const already = new Set(currentComps.map(c => (c.name || '').trim().toLowerCase()));
  const q = query.trim().toLowerCase();
  let suggestions = _knownCompanions().filter(c => !already.has(c.name.toLowerCase()));
  suggestions = q ? suggestions.filter(c => c.name.toLowerCase().includes(q)) : suggestions;
  suggestions = suggestions.slice(0, 8);
  if (!suggestions.length) return '';
  return `
    <div class="comp-suggest-row">
      ${suggestions.map(c => `<button type="button" class="comp-suggest-chip" data-action="add-suggested-comp" data-name="${_esc(c.name)}">+ ${_esc(c.name)}</button>`).join('')}
    </div>`;
}

function _initials(name) {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return parts[0].slice(0, 2).toUpperCase();
}

function _esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ── ISO numeric → alpha-2 lookup (topojson world-atlas uses numeric IDs) ────────
const _ISO_N_A2 = {
  4:'AF',8:'AL',12:'DZ',20:'AD',24:'AO',28:'AG',32:'AR',36:'AU',40:'AT',
  44:'BS',48:'BH',50:'BD',52:'BB',56:'BE',64:'BT',68:'BO',70:'BA',72:'BW',
  76:'BR',96:'BN',100:'BG',104:'MM',108:'BI',116:'KH',120:'CM',124:'CA',
  132:'CV',140:'CF',144:'LK',148:'TD',152:'CL',156:'CN',170:'CO',174:'KM',
  178:'CG',180:'CD',188:'CR',191:'HR',192:'CU',196:'CY',203:'CZ',204:'BJ',
  208:'DK',214:'DO',218:'EC',222:'SV',226:'GQ',231:'ET',232:'ER',246:'FI',
  250:'FR',262:'DJ',266:'GA',268:'GE',270:'GM',276:'DE',288:'GH',300:'GR',
  320:'GT',324:'GN',328:'GY',332:'HT',340:'HN',348:'HU',356:'IN',360:'ID',
  364:'IR',368:'IQ',372:'IE',376:'IL',380:'IT',384:'CI',388:'JM',392:'JP',
  398:'KZ',400:'JO',404:'KE',408:'KP',410:'KR',414:'KW',417:'KG',418:'LA',
  422:'LB',426:'LS',430:'LR',434:'LY',440:'LT',442:'LU',450:'MG',454:'MW',
  458:'MY',462:'MV',466:'ML',484:'MX',496:'MN',499:'ME',504:'MA',508:'MZ',
  512:'OM',516:'NA',524:'NP',528:'NL',554:'NZ',558:'NI',562:'NE',566:'NG',
  578:'NO',586:'PK',591:'PA',598:'PG',600:'PY',604:'PE',608:'PH',616:'PL',
  620:'PT',634:'QA',642:'RO',643:'RU',646:'RW',682:'SA',686:'SN',688:'RS',
  694:'SL',703:'SK',704:'VN',705:'SI',706:'SO',710:'ZA',716:'ZW',724:'ES',
  729:'SD',740:'SR',752:'SE',756:'CH',760:'SY',762:'TJ',764:'TH',788:'TN',
  792:'TR',795:'TM',800:'UG',804:'UA',807:'MK',818:'EG',826:'GB',840:'US',
  858:'UY',860:'UZ',862:'VE',887:'YE',894:'ZM',275:'PS',51:'AM',31:'AZ',
  84:'BZ',60:'BM',854:'BF',702:'SG',158:'TW',784:'AE',233:'EE',428:'LV',
  470:'MT',388:'JM',630:'PR',192:'CU',352:'IS',533:'AW',690:'SC',748:'SZ',
};

// ── Destination text → alpha-2 (French names first) ────────────────────────────
const _DEST_TO_A2 = {
  'france':'FR','espagne':'ES','spain':'ES','italie':'IT','italia':'IT','italy':'IT',
  'allemagne':'DE','germany':'DE','portugal':'PT','belgique':'BE','belgium':'BE',
  'pays-bas':'NL','netherlands':'NL','hollande':'NL','grèce':'GR','grece':'GR','greece':'GR',
  'royaume-uni':'GB','uk':'GB','angleterre':'GB','england':'GB','écosse':'GB','scotland':'GB',
  'états-unis':'US','etats-unis':'US','usa':'US','united states':'US','amérique':'US',
  'canada':'CA','mexique':'MX','mexico':'MX','japon':'JP','japan':'JP',
  'chine':'CN','china':'CN','australie':'AU','australia':'AU',
  'brésil':'BR','bresil':'BR','brazil':'BR','argentine':'AR','argentina':'AR',
  'maroc':'MA','morocco':'MA','tunisie':'TN','tunisia':'TN','turquie':'TR','turkey':'TR',
  'égypte':'EG','egypte':'EG','egypt':'EG','thaïlande':'TH','tailande':'TH','thailand':'TH',
  'inde':'IN','india':'IN','vietnam':'VN','cambodge':'KH','cambodia':'KH',
  'suisse':'CH','switzerland':'CH','autriche':'AT','austria':'AT',
  'croatie':'HR','croatia':'HR','pologne':'PL','poland':'PL',
  'hongrie':'HU','hungary':'HU','roumanie':'RO','romania':'RO',
  'suède':'SE','sweden':'SE','norvège':'NO','norway':'NO',
  'danemark':'DK','denmark':'DK','finlande':'FI','finland':'FI',
  'irlande':'IE','ireland':'IE','islande':'IS','iceland':'IS',
  'nouvelle-zélande':'NZ','new zealand':'NZ','afrique du sud':'ZA','south africa':'ZA',
  'kenya':'KE','pérou':'PE','peru':'PE','chili':'CL','chile':'CL',
  'colombie':'CO','colombia':'CO','singapour':'SG','singapore':'SG',
  'malaisie':'MY','malaysia':'MY','israël':'IL','israel':'IL',
  'jordanie':'JO','jordan':'JO','russie':'RU','russia':'RU','ukraine':'UA',
  'slovénie':'SI','slovenia':'SI','luxembourg':'LU','malte':'MT','malta':'MT',
  'chypre':'CY','cyprus':'CY','albanie':'AL','albania':'AL','serbie':'RS','serbia':'RS',
  'bulgarie':'BG','bulgaria':'BG','lituanie':'LT','lithuania':'LT',
  'lettonie':'LV','latvia':'LV','estonie':'EE','estonia':'EE',
  'slovaquie':'SK','slovakia':'SK','tchéquie':'CZ','czech republic':'CZ',
  'corée du sud':'KR','south korea':'KR','taïwan':'TW','taiwan':'TW',
  'philippines':'PH','indonésie':'ID','indonesia':'ID',
  'algérie':'DZ','algeria':'DZ','sénégal':'SN','senegal':'SN',
  'émirats':'AE','dubai':'AE','doha':'QA','qatar':'QA',
  'arabie saoudite':'SA','saudi arabia':'SA','koweït':'KW','kuwait':'KW',
  'iran':'IR','liban':'LB','lebanon':'LB','géorgie':'GE','georgia':'GE',
  'arménie':'AM','armenia':'AM','kazakhtan':'KZ','kazakhstan':'KZ',
  'tanzanie':'TZ','tanzania':'TZ','ghana':'GH','nigeria':'NG',
  'cameroun':'CM','cameroon':'CM','mozambique':'MZ','angola':'AO',
  'sri lanka':'LK','bangladesh':'BD','pakistan':'PK','népal':'NP','nepal':'NP',
  'myanmar':'MM','birmanie':'MM','laos':'LA','mongolie':'MN','mongolia':'MN',
  'équateur':'EC','ecuador':'EC','bolivie':'BO','bolivia':'BO','uruguay':'UY',
  'venezuela':'VE','paraguay':'PY','salvador':'SV',
};

// Country name lookup (French) for map tooltips
const _A2_NAME = {
  FR:'France',ES:'Espagne',IT:'Italie',DE:'Allemagne',PT:'Portugal',GB:'Royaume-Uni',
  NL:'Pays-Bas',BE:'Belgique',CH:'Suisse',AT:'Autriche',GR:'Grèce',HR:'Croatie',
  PL:'Pologne',CZ:'Tchéquie',HU:'Hongrie',RO:'Roumanie',SE:'Suède',NO:'Norvège',
  DK:'Danemark',FI:'Finlande',IE:'Irlande',IS:'Islande',LU:'Luxembourg',MT:'Malte',
  CY:'Chypre',AL:'Albanie',RS:'Serbie',SI:'Slovénie',SK:'Slovaquie',BG:'Bulgarie',
  LT:'Lituanie',LV:'Lettonie',EE:'Estonie',MK:'Macédoine',BA:'Bosnie',ME:'Monténégro',
  UA:'Ukraine',RU:'Russie',TR:'Turquie',
  MA:'Maroc',TN:'Tunisie',EG:'Égypte',ZA:'Afrique du Sud',KE:'Kenya',SN:'Sénégal',
  NG:'Nigéria',TZ:'Tanzanie',GH:'Ghana',CM:'Cameroun',MZ:'Mozambique',AO:'Angola',
  DZ:'Algérie',LY:'Libye',ET:'Éthiopie',
  US:'États-Unis',CA:'Canada',MX:'Mexique',BR:'Brésil',AR:'Argentine',CL:'Chili',
  CO:'Colombie',PE:'Pérou',BO:'Bolivie',UY:'Uruguay',EC:'Équateur',VE:'Venezuela',
  PY:'Paraguay',CR:'Costa Rica',CU:'Cuba',
  JP:'Japon',CN:'Chine',KR:'Corée du Sud',TH:'Thaïlande',VN:'Vietnam',ID:'Indonésie',
  MY:'Malaisie',SG:'Singapour',PH:'Philippines',IN:'Inde',NP:'Népal',LK:'Sri Lanka',
  BD:'Bangladesh',PK:'Pakistan',TW:'Taïwan',KH:'Cambodge',LA:'Laos',MM:'Myanmar',
  MN:'Mongolie',KZ:'Kazakhstan',GE:'Géorgie',AM:'Arménie',AZ:'Azerbaïdjan',
  IL:'Israël',JO:'Jordanie',LB:'Liban',AE:'Émirats arabes unis',SA:'Arabie Saoudite',
  QA:'Qatar',KW:'Koweït',IR:'Iran',AU:'Australie',NZ:'Nouvelle-Zélande',
};

// Continent lookup for stats breakdown
const _A2_CONTINENT = {
  FR:'EU',ES:'EU',IT:'EU',DE:'EU',PT:'EU',GB:'EU',NL:'EU',BE:'EU',CH:'EU',AT:'EU',
  GR:'EU',HR:'EU',PL:'EU',CZ:'EU',HU:'EU',RO:'EU',SE:'EU',NO:'EU',DK:'EU',FI:'EU',
  IE:'EU',IS:'EU',LU:'EU',MT:'EU',CY:'EU',AL:'EU',RS:'EU',SI:'EU',SK:'EU',BG:'EU',
  LT:'EU',LV:'EU',EE:'EU',MK:'EU',BA:'EU',ME:'EU',UA:'EU',RU:'EU',TR:'EU',MD:'EU',
  MA:'AF',TN:'AF',EG:'AF',ZA:'AF',KE:'AF',SN:'AF',NG:'AF',TZ:'AF',GH:'AF',CM:'AF',
  MZ:'AF',AO:'AF',DZ:'AF',LY:'AF',ET:'AF',CI:'AF',SD:'AF',CD:'AF',
  US:'AM',CA:'AM',MX:'AM',BR:'AM',AR:'AM',CL:'AM',CO:'AM',PE:'AM',BO:'AM',UY:'AM',
  EC:'AM',VE:'AM',PY:'AM',CR:'AM',CU:'AM',DO:'AM',
  JP:'AS',CN:'AS',KR:'AS',TH:'AS',VN:'AS',ID:'AS',MY:'AS',SG:'AS',PH:'AS',IN:'AS',
  NP:'AS',LK:'AS',BD:'AS',PK:'AS',TW:'AS',KH:'AS',LA:'AS',MM:'AS',MN:'AS',KZ:'AS',
  GE:'AS',AM:'AS',AZ:'AS',IL:'AS',JO:'AS',LB:'AS',AE:'AS',SA:'AS',QA:'AS',KW:'AS',
  IR:'AS',IQ:'AS',SY:'AS',BN:'AS',
  AU:'OC',NZ:'OC',PG:'OC',
};
const _CONTINENT_LABEL = { EU:'Europe',AF:'Afrique',AM:'Amériques',AS:'Asie',OC:'Océanie' };
const _CONTINENT_COLOR = { EU:'#0d9488',AF:'#d97706',AM:'#7c3aed',AS:'#0891b2',OC:'#16a34a' };

function _tripIsoCodes(trip) {
  const codes = new Set();
  const tripIso = fmtFlag(trip.flag, true);
  if (tripIso) codes.add(tripIso);
  for (const day of (trip.days || [])) {
    if (day.flag) { const iso = fmtFlag(day.flag, true); if (iso) codes.add(iso); }
  }
  if (trip.countryCode) { codes.add(trip.countryCode.toUpperCase()); return codes; }
  const dest = (trip.destination || '').toLowerCase().trim();
  if (!dest) return codes;
  if (_DEST_TO_A2[dest]) { codes.add(_DEST_TO_A2[dest]); return codes; }
  const parts = dest.split(/[,\/·\-–]/);
  let found = false;
  for (const part of [...parts].reverse()) {
    const p = part.trim();
    if (_DEST_TO_A2[p]) { codes.add(_DEST_TO_A2[p]); found = true; break; }
  }
  if (!found) {
    for (const [name, code] of Object.entries(_DEST_TO_A2)) {
      if (dest.includes(name)) { codes.add(code); break; }
    }
  }
  return codes;
}

// Returns Map<ISO-2, tripCount> — used for intensity coloring
function _getVisitedMap(trips) {
  const counts = new Map();
  for (const trip of trips) {
    for (const code of _tripIsoCodes(trip)) {
      counts.set(code, (counts.get(code) || 0) + 1);
    }
  }
  return counts;
}

// ISO-2 → flag emoji
function _isoToFlag(iso) {
  if (!iso || iso.length !== 2) return '🌍';
  return String.fromCodePoint(iso.charCodeAt(0) - 65 + 0x1F1E6, iso.charCodeAt(1) - 65 + 0x1F1E6);
}

// Round flag badge fill: a real cropped flag image (so the circle is filled edge-to-
// edge with the flag's colors, not a small emoji glyph floating in a plain circle).
// Falls back to the flag emoji, underneath, if the image can't load (offline etc).
function _flagImgHtml(iso) {
  const code = (iso || '').toLowerCase();
  return `<span class="flag-emoji-fallback">${_isoToFlag(iso)}</span>
          <img class="flag-img" src="https://flagcdn.com/w80/${code}.png" alt="" loading="lazy" decoding="async" onerror="this.remove()">`;
}

// Count trips per travel season
function _calcSeasons(trips) {
  const s = { spring: 0, summer: 0, autumn: 0, winter: 0 };
  for (const trip of trips) {
    if (!trip.startDate) continue;
    const m = parseInt(trip.startDate.slice(5, 7), 10);
    if (m >= 3 && m <= 5) s.spring++;
    else if (m >= 6 && m <= 8) s.summer++;
    else if (m >= 9 && m <= 11) s.autumn++;
    else s.winter++;
  }
  return s;
}

// ── Globe (stats world view) ────────────────────────────────────────────────────

const _DEG2RAD = Math.PI / 180;

/** Average lon/lat of a country's largest ring — same naive-average simplification
 *  as before (breaks slightly for antimeridian-straddling countries like Russia/Fiji,
 *  acceptable for a small flag marker's placement). */
function _countryCentroidsLonLat(features) {
  const map = new Map();
  for (const feat of features) {
    const code = _ISO_N_A2[Number(feat.id)] || '';
    if (!code) continue;
    const geom = feat.geometry;
    if (!geom) continue;
    const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
    let bestRingSize = 0, lon = 0, lat = 0;
    for (const poly of polys) {
      const ring = poly[0];
      let sumLon = 0, sumLat = 0;
      for (const [lo, la] of ring) { sumLon += lo; sumLat += la; }
      if (ring.length > bestRingSize) {
        bestRingSize = ring.length;
        lon = sumLon / ring.length;
        lat = sumLat / ring.length;
      }
    }
    if (bestRingSize > 0) map.set(code, { lon, lat });
  }
  return map;
}

/** Orthographic projection of a (lon,lat) point given the current view center. */
function _globeProject(lon, lat, lambda0, phi0) {
  const λ    = (lon - lambda0) * _DEG2RAD;
  const φ    = lat * _DEG2RAD;
  const φ1   = phi0 * _DEG2RAD;
  const cosφ = Math.cos(φ),  sinφ  = Math.sin(φ);
  const cosφ1= Math.cos(φ1), sinφ1 = Math.sin(φ1);
  const cosλ = Math.cos(λ),  sinλ  = Math.sin(λ);
  const cosC = sinφ1 * sinφ + cosφ1 * cosφ * cosλ;
  return {
    x: cosφ * sinλ,
    y: cosφ1 * sinφ - sinφ1 * cosφ * cosλ,
    visible: cosC > 0.03,
  };
}

async function _initGlobe(trips) {
  const canvas = document.getElementById('globe-canvas');
  if (!canvas) return;
  try {
    if (!_globeFeaturesCache) {
      // 50m resolution, not 110m: at 110m, Natural Earth drops small
      // countries entirely below a land-area threshold (Singapore, Malta,
      // Bahrain…) — those never appeared as a feature at all, so the globe
      // never colored them and clicking their "Drapeaux collectés" badge
      // found no centroid to focus on (_focusGlobeOnCountry bailed out
      // before even showing the name). 50m is a larger download but still
      // reasonable for this lazy-loaded stats-only fetch.
      const [topoMod, worldData] = await Promise.all([
        import('https://cdn.jsdelivr.net/npm/topojson-client@3/+esm'),
        fetch('https://cdn.jsdelivr.net/npm/world-atlas@2/countries-50m.json').then(r => r.json()),
      ]);
      _globeFeaturesCache  = topoMod.feature(worldData, worldData.objects.countries).features;
      _globeCentroidsCache = _countryCentroidsLonLat(_globeFeaturesCache);
    }
    const visitedMap = _getVisitedMap(trips);
    _globeData = { visitedMap, centroids: _globeCentroidsCache };

    _drawGlobe(canvas);
    if (!_globeBoundCanvases.has(canvas)) {
      _globeBoundCanvases.add(canvas);
      _attachGlobeInteraction(canvas);
    }
  } catch (err) {
    console.warn('[stats] globe failed:', err.message);
    const wrap = document.getElementById('world-map-wrap');
    if (wrap) wrap.style.display = 'none';
  }
}

function _drawGlobe(canvas) {
  if (!canvas || !_globeData) return;
  const dpr = window.devicePixelRatio || 1;
  const W   = canvas.clientWidth || 320;
  const H   = W; // circular — keep the canvas square
  // Resizing canvas.width/height clears + reallocates the bitmap — skip it when
  // unchanged so drag-driven redraws (many per second) don't pay for that each frame.
  const pxW = Math.round(W * dpr), pxH = Math.round(H * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width  = pxW;
    canvas.height = pxH;
    canvas.style.height = H + 'px';
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const isDark = document.documentElement.dataset.theme === 'dark';
  const cx = W / 2, cy = H / 2, R = W / 2 * 0.94 * _globeZoom;
  const { lambda, phi } = _globeRotation;
  const { visitedMap } = _globeData;

  // Ocean sphere
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fillStyle = isDark ? '#1c3a3f' : '#cdeef2';
  ctx.fill();

  // Graticule (lightweight — every 30°)
  ctx.strokeStyle = isDark ? 'rgba(255,255,255,.08)' : 'rgba(0,0,0,.07)';
  ctx.lineWidth = 0.6;
  for (let lon = -180; lon < 180; lon += 30) {
    ctx.beginPath();
    let started = false;
    for (let lat = -90; lat <= 90; lat += 3) {
      const p = _globeProject(lon, lat, lambda, phi);
      if (!p.visible) { started = false; continue; }
      const x = cx + p.x * R, y = cy - p.y * R;
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    ctx.beginPath();
    let started = false;
    for (let lon = -180; lon <= 180; lon += 3) {
      const p = _globeProject(lon, lat, lambda, phi);
      if (!p.visible) { started = false; continue; }
      const x = cx + p.x * R, y = cy - p.y * R;
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  const LAND_UNVISITED = isDark ? '#3a3834' : '#e0dcd4';

  for (const feat of _globeFeaturesCache) {
    const code = _ISO_N_A2[Number(feat.id)] || '';
    const cont = _A2_CONTINENT[code];
    const visited = code && visitedMap.get(code) > 0;
    ctx.fillStyle   = visited ? (_CONTINENT_COLOR[cont] || '#0d9488') : LAND_UNVISITED;
    ctx.strokeStyle = isDark ? '#141311' : '#faf7f2';
    ctx.lineWidth   = 0.5;

    const geom = feat.geometry;
    if (!geom) continue;
    const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;

    for (const poly of polys) {
      const ring = poly[0];
      // Skip rings entirely on the far side of the globe (backface cull, per-ring)
      let anyVisible = false;
      const pts = ring.map(([lon, lat]) => {
        const p = _globeProject(lon, lat, lambda, phi);
        if (p.visible) anyVisible = true;
        return p;
      });
      if (!anyVisible) continue;

      ctx.beginPath();
      let started = false;
      pts.forEach((p, i) => {
        if (!p.visible) { started = false; return; }
        const x = cx + p.x * R, y = cy - p.y * R;
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
  }

  // Globe outline
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.strokeStyle = isDark ? 'rgba(255,255,255,.15)' : 'rgba(0,0,0,.12)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Flag markers are real HTML elements overlaid on the canvas (not canvas-drawn
  // text) so the flag emoji render at full native quality/color, same as the
  // "Drapeaux collectés" badges, and are natively clickable.
  _renderGlobeMarkers(canvas, W, H, cx, cy, R);
}

function _renderGlobeMarkers(canvas, W, H, cx, cy, R) {
  const container = canvas.parentElement?.querySelector('.globe-markers');
  if (!container || !_globeData) return;

  // Reuse existing marker elements across redraws instead of rebuilding innerHTML
  // every frame — recreating <img> nodes on every drag/zoom tick interrupted their
  // load and made them flash back to the emoji fallback.
  if (container !== _globeMarkersContainer) {
    _globeMarkersContainer = container;
    _globeMarkerEls.clear();
    container.innerHTML = '';
  }

  const { visitedMap, centroids } = _globeData;
  const { lambda, phi } = _globeRotation;
  // Marker size stays constant regardless of zoom (like a map pin, not part of the
  // zoomed sphere itself) — otherwise at high zoom the badges balloon and cover the map.
  const baseR = W / 2 * 0.94;
  const size  = Math.max(20, Math.round(baseR * 0.22));

  const seen = new Set();
  for (const [code, count] of visitedMap) {
    if (!count) continue;
    const c = centroids.get(code);
    if (!c) continue;
    const p = _globeProject(c.lon, c.lat, lambda, phi);
    if (!p.visible) continue;
    const x = cx + p.x * R, y = cy - p.y * R;
    seen.add(code);

    let el = _globeMarkerEls.get(code);
    if (!el) {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'globe-marker';
      el.dataset.action = 'focus-country';
      el.dataset.code   = code;
      el.title = _A2_NAME[code] || code;
      el.innerHTML = _flagImgHtml(code);
      container.appendChild(el);
      _globeMarkerEls.set(code, el);
    }
    el.style.left     = x.toFixed(1) + 'px';
    el.style.top      = y.toFixed(1) + 'px';
    el.style.width    = size + 'px';
    el.style.height   = size + 'px';
    el.style.fontSize = Math.round(size * 0.55) + 'px';
  }

  // Drop markers that rotated out of view
  for (const [code, el] of _globeMarkerEls) {
    if (!seen.has(code)) { el.remove(); _globeMarkerEls.delete(code); }
  }
}

function _attachGlobeInteraction(canvas) {
  canvas.style.touchAction = 'none';
  let dragging = false;
  let lastX = 0, lastY = 0;
  const pointers  = new Map();   // pointerId -> {x,y}, tracks active touches for pinch-zoom
  let pinchDist   = 0;

  const clampZoom = z => Math.max(0.6, Math.min(6, z));
  const pinchPointerDist = () => {
    const pts = [...pointers.values()];
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  };

  const onDown = e => {
    // A focus animation in progress gets cancelled by manual interaction
    if (_globeAnimId) { cancelAnimationFrame(_globeAnimId); _globeAnimId = null; _globeTarget = null; }
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      dragging  = false;
      pinchDist = pinchPointerDist();
    } else {
      dragging = true;
      lastX = e.clientX; lastY = e.clientY;
    }
  };
  const onMove = e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size >= 2) {
      const d = pinchPointerDist();
      if (pinchDist > 0) _globeZoom = clampZoom(_globeZoom * (d / pinchDist));
      pinchDist = d;
      _drawGlobe(canvas);
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    // Natural "grab the sphere" feel: content follows the pointer. 0.4 is
    // calibrated for 1:1 tracking at zoom 1 — the sphere's on-screen radius
    // grows with zoom, so the same drag now covers more degrees of rotation
    // unless the sensitivity shrinks to match (otherwise it drags too fast
    // once zoomed in, spinning far more than the finger actually moved).
    const sens = 0.4 / _globeZoom;
    _globeRotation.lambda -= dx * sens;
    _globeRotation.phi     = Math.max(-85, Math.min(85, _globeRotation.phi + dy * sens));
    _drawGlobe(canvas);
  };
  const onUp = e => {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (pointers.size === 1) {
      const [[, p]] = pointers;
      dragging = true; lastX = p.x; lastY = p.y;
    } else if (pointers.size === 0) {
      dragging = false;
    }
  };

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onUp);
  canvas.addEventListener('pointerleave', onUp);

  // Desktop: mouse-wheel zoom
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    _globeZoom = clampZoom(_globeZoom + (e.deltaY > 0 ? -0.1 : 0.1));
    _drawGlobe(canvas);
  }, { passive: false });
}

/** Smoothly rotate the globe so the given ISO-2 country faces the viewer. */
function _focusGlobeOnCountry(code) {
  const canvas = document.getElementById('globe-canvas');
  if (!canvas) return;

  // Always show the name, even if this country has no polygon in the
  // topojson (still possible for a very small territory) — a missing
  // centroid should only skip the rotation animation below, not silently
  // drop the whole click as if it never happened.
  const label = document.getElementById('globe-country-label');
  if (label) {
    label.style.display = '';
    label.innerHTML = `${_isoToFlag(code)} <b>${_esc(_A2_NAME[code] || code)}</b>`;
  }

  const centroid = _globeCentroidsCache?.get(code);
  if (!centroid) return;

  _globeTarget = { lambda: centroid.lon, phi: centroid.lat };
  if (_globeAnimId) cancelAnimationFrame(_globeAnimId);

  const step = () => {
    if (!_globeTarget) return;
    let dLambda = ((_globeTarget.lambda - _globeRotation.lambda + 540) % 360) - 180;
    let dPhi    = _globeTarget.phi - _globeRotation.phi;
    _globeRotation.lambda += dLambda * 0.12;
    _globeRotation.phi    += dPhi * 0.12;
    _globeRotation.lambda  = ((_globeRotation.lambda + 180) % 360 + 360) % 360 - 180;
    _drawGlobe(canvas);
    if (Math.abs(dLambda) > 0.3 || Math.abs(dPhi) > 0.3) {
      _globeAnimId = requestAnimationFrame(step);
    } else {
      _globeAnimId = null;
      _globeTarget = null;
    }
  };
  _globeAnimId = requestAnimationFrame(step);
}

// ── Global search ─────────────────────────────────────────────────────────────

function _searchAll(query) {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  const results = [];
  for (const trip of getTrips()) {
    if ((trip.name || '').toLowerCase().includes(q) || (trip.destination || '').toLowerCase().includes(q)) {
      results.push({ icon: trip.flag || '🌍', title: trip.name || 'Voyage', sub: trip.destination || '', tripId: trip.id });
    }
    for (const day of (trip.days || [])) {
      if ((day.title || '').toLowerCase().includes(q) || (day.region || '').toLowerCase().includes(q)) {
        results.push({ icon: '📅', title: day.title || `Jour ${day.num}`, sub: trip.name + (day.region ? ' · ' + day.region : ''), tripId: trip.id });
      }
      for (const item of (day.items || [])) {
        if ((item.text || '').toLowerCase().includes(q) || (item.notes || '').toLowerCase().includes(q)) {
          results.push({ icon: item.emoji || '📍', title: item.text || 'Événement', sub: `${trip.name} · Jour ${day.num}`, tripId: trip.id });
        }
      }
    }
    for (const comp of (trip.companions || [])) {
      if ((comp.name || '').toLowerCase().includes(q)) {
        results.push({ icon: '👤', title: comp.name, sub: trip.name, tripId: trip.id });
      }
    }
    for (const exp of (trip.realExpenses || [])) {
      const catName = (trip.budgetCats || []).find(c => c.id === exp.catId)?.name || '';
      if ((exp.desc || '').toLowerCase().includes(q) || (exp.note || '').toLowerCase().includes(q) || catName.toLowerCase().includes(q)) {
        results.push({ icon: '💳', title: exp.desc || catName || 'Dépense', sub: `${trip.name} · ${exp.amount ? exp.amount + ' €' : ''}`, tripId: trip.id });
      }
    }
    if (results.length >= 30) break;
  }
  return results.slice(0, 25);
}

function _searchResultsHtml(results, query) {
  if (!results.length) return `<div style="text-align:center;padding:28px;color:var(--ink4)">
    <div style="font-size:28px;margin-bottom:6px">🔍</div>
    <div style="font-size:13px">Aucun résultat pour «&nbsp;${_esc(query)}&nbsp;»</div>
  </div>`;
  return results.map(r => `
    <div class="sr-item" data-action="open-trip" data-trip-id="${r.tripId}">
      <span class="sr-icon">${r.icon}</span>
      <div><div class="sr-title">${_esc(r.title)}</div><div class="sr-sub">${_esc(r.sub)}</div></div>
    </div>`).join('');
}

function _handleSearchInput(query) {
  const area      = document.getElementById('search-results-area');
  const grid      = document.getElementById('trips-grid');
  const statsView = document.getElementById('stats-view');
  if (!area) return;
  if (!query.trim()) {
    area.innerHTML = ''; area.style.display = 'none';
    if (grid)      grid.style.display = '';
    if (statsView) statsView.style.display = '';
    return;
  }
  area.style.display = '';
  area.innerHTML     = _searchResultsHtml(_searchAll(query), query);
  if (grid)      grid.style.display = 'none';
  if (statsView) statsView.style.display = 'none';
}

// ── Statistics ─────────────────────────────────────────────────────────────────

function _haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, p = Math.PI / 180;
  const a = 0.5 - Math.cos((lat2 - lat1) * p) / 2
    + Math.cos(lat1 * p) * Math.cos(lat2 * p) * (1 - Math.cos((lng2 - lng1) * p)) / 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const _ROAD_FACTOR = { car: 1.3, bus: 1.3, bike: 1.2, foot: 1.15, plane: 1.05, ferry: 1.1 };

function _calcKmByMode(trips) {
  const km = {};
  for (const trip of trips) {
    const wps = [];
    for (const day of (trip.days || [])) {
      const itemPins = (day.items || []).filter(it => it.lat != null && it.lng != null);
      if (itemPins.length > 0) {
        for (const item of itemPins) {
          let mode = item.routeMode || 'car';
          if (item.type === 'drive' && item.transport) mode = item.transport;
          wps.push({ lat: item.lat, lng: item.lng, mode });
        }
      } else if (day.lat != null && day.lng != null) {
        wps.push({ lat: day.lat, lng: day.lng, mode: day.routeMode || 'car' });
      }
    }
    for (let i = 0; i < wps.length - 1; i++) {
      const m = wps[i + 1].mode || 'car';
      const factor = _ROAD_FACTOR[m] || 1.2;
      km[m] = (km[m] || 0) + _haversineKm(wps[i].lat, wps[i].lng, wps[i + 1].lat, wps[i + 1].lng) * factor;
    }
  }
  return km;
}

function _calcSpendingByMonth(trips) {
  const by = {};
  for (const trip of trips) {
    for (const exp of (trip.realExpenses || [])) {
      if (exp.date && exp.type !== 'transfer') {
        const m = exp.date.slice(0, 7);
        by[m] = (by[m] || 0) + (Number(exp.amount) || 0);
      }
    }
  }
  return by;
}

function _calcStats(trips) {
  const voyageCount  = trips.filter(t => t.type === 'voyage').length;
  const weekendCount = trips.filter(t => t.type === 'weekend').length;
  const sortieCount  = trips.filter(t => t.type === 'sortie').length;

  let totalDays = 0;
  for (const t of trips) {
    if (t.startDate && t.endDate) {
      const diff = Math.round(
        (new Date(t.endDate + 'T12:00:00') - new Date(t.startDate + 'T12:00:00')) / 86400000
      ) + 1;
      if (diff > 0) totalDays += diff;
    }
  }

  const destinations = new Set(
    trips.map(t => (t.destination || '').trim().toLowerCase()).filter(Boolean)
  );

  let totalSpent = 0;
  for (const t of trips) {
    for (const exp of (t.realExpenses || [])) {
      if (exp.type !== 'transfer') totalSpent += Number(exp.amount) || 0;
    }
  }

  return { voyageCount, weekendCount, sortieCount, totalDays, countries: destinations.size, totalSpent };
}

// ── Stats view HTML ────────────────────────────────────────────────────────────

function _statsViewHtml(trips) {
  if (trips.length === 0) {
    return `<div class="hv2-empty"><div>📊</div>Aucun voyage réalisé pour calculer des statistiques.</div>`;
  }

  const s = _calcStats(trips);

  // Dates
  const tripsWithDates = trips.filter(t => t.startDate && t.endDate);
  let avgDays = 0;
  let longestTrip = null, longestDays = 0;
  if (tripsWithDates.length > 0) {
    let totalD = 0;
    for (const t of tripsWithDates) {
      const d = Math.round((new Date(t.endDate + 'T12:00:00') - new Date(t.startDate + 'T12:00:00')) / 86400000) + 1;
      totalD += d;
      if (d > longestDays) { longestDays = d; longestTrip = t; }
    }
    avgDays = Math.round(totalD / tripsWithDates.length);
  }

  // Countries
  const visitedMap   = _getVisitedMap(trips);
  const visitedCount = visitedMap.size;

  // Continent breakdown
  const continentCount = {};
  for (const code of visitedMap.keys()) {
    const cont = _A2_CONTINENT[code];
    if (cont) continentCount[cont] = (continentCount[cont] || 0) + 1;
  }

  // Continent pills
  const contPillsHtml = Object.entries(continentCount)
    .sort((a, b) => b[1] - a[1])
    .map(([cont, cnt]) => {
      const color = _CONTINENT_COLOR[cont] || '#0d9488';
      return `<span class="hs-pill" style="--pc:${color}">${_CONTINENT_LABEL[cont]} <b>${cnt}</b></span>`;
    }).join('');

  // Collected-flags badges — one per visited country (round icon, click to focus the globe)
  const visitedPct = Math.round((visitedCount / 195) * 100);
  const badgesHtml = [...visitedMap.keys()]
    .sort((a, b) => (_A2_NAME[a] || a).localeCompare(_A2_NAME[b] || b))
    .map(code => {
      const color = _CONTINENT_COLOR[_A2_CONTINENT[code]] || '#0d9488';
      const name  = _A2_NAME[code] || code;
      const count = visitedMap.get(code);
      return `<button type="button" class="globe-badge" data-action="focus-country" data-code="${code}"
                style="border-color:${color}66" title="${_esc(name)} · ${count} voyage${count > 1 ? 's' : ''}">
                ${_flagImgHtml(code)}
              </button>`;
    }).join('');

  // Km
  const kmByMode = _calcKmByMode(trips);
  const MODE_META = {
    car:'🚗 Voiture', bus:'🚌 Bus/Taxi', bike:'🚲 Vélo',
    foot:'🚶 À pied', plane:'✈️ Avion', ferry:'⛴️ Bateau',
  };
  const totalKm = Object.values(kmByMode).reduce((a, b) => a + b, 0);
  const kmRows = Object.entries(kmByMode).sort((a, b) => b[1] - a[1]).map(([mode, dist]) =>
    _hsBar(MODE_META[mode] || '🚌 ' + mode, Math.round(dist).toLocaleString('fr-FR') + ' km',
           totalKm > 0 ? (dist / totalKm) * 100 : 0)).join('');

  // Top destinations with bar
  const destCount = {};
  trips.forEach(t => { const d = (t.destination || '').trim(); if (d) destCount[d] = (destCount[d] || 0) + 1; });
  const topDests    = Object.entries(destCount).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const maxDestCnt  = topDests[0]?.[1] || 1;
  const topDestsHtml = topDests.length
    ? topDests.map(([dest, cnt]) => _hsBar(_esc(dest), cnt + '×', (cnt / maxDestCnt) * 100)).join('')
    : `<div class="hs-none">Aucune destination renseignée</div>`;

  // Per year bars
  const perYear = {};
  trips.forEach(t => { const y = (t.startDate || t.createdAt || '').slice(0, 4); if (y) perYear[y] = (perYear[y] || 0) + 1; });
  const years      = Object.keys(perYear).sort();
  const maxPerYear = Math.max(...Object.values(perYear), 1);
  const perYearBars = _hsCols(years.map(y => ({ label: y, value: perYear[y], txt: perYear[y] })), maxPerYear);

  // Seasons
  const seasons = _calcSeasons(trips);
  const maxSeason = Math.max(...Object.values(seasons), 1);
  const seasonData = [
    { key:'spring', label:'Printemps', emoji:'🌸', color:'#16a34a' },
    { key:'summer', label:'Été',       emoji:'☀️', color:'#d97706' },
    { key:'autumn', label:'Automne',   emoji:'🍂', color:'#ea580c' },
    { key:'winter', label:'Hiver',     emoji:'❄️', color:'#0891b2' },
  ];
  const seasonBars = _hsCols(seasonData.map(({ key, label, emoji, color }) =>
    ({ label: `${emoji}<br>${label}`, value: seasons[key], txt: seasons[key] || '—', color })), maxSeason);

  // Spending by month
  const spendByMonth = _calcSpendingByMonth(trips);
  const spendMonths  = Object.keys(spendByMonth).sort().slice(-12);
  const maxSpend     = Math.max(...spendMonths.map(m => spendByMonth[m]), 1);
  const avgSpendDay  = s.totalDays > 0 ? Math.round(s.totalSpent / s.totalDays) : 0;
  const spendBars = _hsCols(spendMonths.map(m => {
    const [yr, mo] = m.split('-');
    const label = new Date(Number(yr), Number(mo) - 1, 1).toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '') + `<br>'` + yr.slice(2);
    return { label, value: spendByMonth[m], txt: Math.round(spendByMonth[m]), color: '#d97706' };
  }), maxSpend);

  // Expenses by category (across all filtered trips)
  const catExpenses = {};
  for (const trip of trips) {
    const catMap = new Map((trip.budgetCats || []).map(c => [c.id, c]));
    for (const exp of (trip.realExpenses || [])) {
      if (exp.type === 'transfer') continue;
      const amt = Number(exp.amount) || 0;
      if (!amt) continue;
      const cat   = catMap.get(exp.catId);
      const name  = cat?.name  || 'Autre';
      const color = cat?.color || '#6b7280';
      const icon  = cat?.icon  || '💡';
      if (!catExpenses[name]) catExpenses[name] = { total: 0, color, icon };
      catExpenses[name].total += amt;
    }
  }
  const catTotal   = Object.values(catExpenses).reduce((s, v) => s + v.total, 0);
  const catEntries = Object.entries(catExpenses).sort((a, b) => b[1].total - a[1].total).slice(0, 8);

  // Companions statistics
  const compMap = {};
  for (const trip of trips) {
    const tripDays = trip.startDate && trip.endDate
      ? Math.round((new Date(trip.endDate + 'T12:00:00') - new Date(trip.startDate + 'T12:00:00')) / 86400000) + 1
      : 0;
    for (const comp of (trip.companions || [])) {
      const nm = comp.name || 'Inconnu';
      if (!compMap[nm]) compMap[nm] = { trips: 0, days: 0, color: comp.color || '#0d9488' };
      compMap[nm].trips++;
      compMap[nm].days += tripDays;
    }
  }
  const compEntries = Object.entries(compMap).sort((a, b) => b[1].trips - a[1].trips).slice(0, 8);

  const fmt = n => Math.round(n).toLocaleString('fr-FR');
  // Chiffres clés : 4 principaux en grand, les autres en petit
  const kpiMain = [
    { val: trips.length, lbl: trips.length > 1 ? 'voyages' : 'voyage' },
    { val: s.totalDays,  lbl: 'jours sur la route' },
    { val: visitedCount, lbl: 'pays visités' },
    totalKm > 0 ? { val: fmt(totalKm), lbl: 'km parcourus (est.)' }
                : { val: visitedPct + ' %', lbl: 'du monde' },
  ];
  const kpiMore = [
    s.totalSpent > 0 ? ['💶', fmt(s.totalSpent) + ' €', 'dépensés'] : null,
    avgSpendDay > 0  ? ['📊', avgSpendDay + ' €', 'par jour'] : null,
    avgDays > 0      ? ['⏱', avgDays + ' j', 'durée moyenne'] : null,
    longestTrip      ? ['🏆', longestDays + ' j', _esc(longestTrip.name || 'plus long voyage')] : null,
  ].filter(Boolean);

  const section = (title, body, extra = '') => `
      <section class="hs-card">
        <div class="hs-card-hd"><h3>${title}</h3>${extra}</div>
        ${body}
      </section>`;

  return `
    <div class="hs-kpis">
      ${kpiMain.map(k => `<div class="hs-kpi"><b>${k.val}</b><span>${k.lbl}</span></div>`).join('')}
    </div>
    ${kpiMore.length ? `<div class="hs-minis">${kpiMore.map(([ic, v, l]) =>
      `<div class="hs-mini"><i>${ic}</i><b>${v}</b><span>${l}</span></div>`).join('')}</div>` : ''}

    <section id="world-map-wrap" class="hs-card hs-globe-card">
      <div class="hs-card-hd">
        <h3>Pays visités</h3>
        <button id="wm-expand-btn" class="hs-icon-btn" title="Plein écran">⛶</button>
      </div>
      <div class="hs-globe-sum"><b>${visitedCount}</b> pays · <b>${visitedPct} %</b> du monde</div>
      ${contPillsHtml ? `<div class="hs-pills">${contPillsHtml}</div>` : ''}
      <div class="globe-wrap">
        <div class="globe-stage">
          <canvas id="globe-canvas" class="globe-canvas" aria-label="Globe des pays visités"></canvas>
          <div class="globe-markers"></div>
        </div>
      </div>
      <div class="hs-hint">glisser pour tourner · pincer pour zoomer</div>
      ${badgesHtml ? `
      <div class="hs-flags">
        <div class="hs-flags-hd"><span>Drapeaux collectés</span><div id="globe-country-label" class="globe-country-label" style="display:none"></div></div>
        <div class="globe-badges" id="globe-badges">${badgesHtml}</div>
      </div>` : ''}
    </section>

    <div class="hs-grid">
      ${section('Voyages par année', years.length ? perYearBars : '<div class="hs-none">Aucune date renseignée</div>')}
      ${section('Saisons', seasonBars)}
    </div>

    <div class="hs-grid">
      ${section('Destinations favorites', topDestsHtml)}
      ${totalKm > 0 ? section('Distances par mode', kmRows, `<small>${fmt(totalKm)} km</small>`) : ''}
    </div>

    ${spendMonths.length ? section('Dépenses par mois', spendBars,
        avgSpendDay > 0 ? `<small>moy. ${avgSpendDay} €/jour</small>` : '') : ''}

    <div class="hs-grid">
      ${catEntries.length ? section('Dépenses par catégorie',
          catEntries.map(([name, { total, color, icon }]) =>
            _hsBar(`${icon} ${_esc(name)}`, `${fmt(total)} €`, catTotal > 0 ? (total / catTotal) * 100 : 0, color)).join(''),
          `<small>${fmt(catTotal)} €</small>`) : ''}
      ${compEntries.length ? section('Compagnons de voyage', `<div class="hs-comps">${compEntries.map(([name, { trips: tc, days, color }]) => {
          const initials = name.trim().split(/\s+/).map(p => p[0] || '').slice(0, 2).join('').toUpperCase();
          return `<div class="hs-comp"><span style="background:${color}">${_esc(initials || '?')}</span>
            <div><b>${_esc(name)}</b><small>${tc} voyage${tc > 1 ? 's' : ''} · ${days} jour${days > 1 ? 's' : ''}</small></div></div>`;
        }).join('')}</div>`) : ''}
    </div>
  `;
}

/** Barre horizontale (libellé, valeur, % de remplissage). */
function _hsBar(label, value, pct, color) {
  return `<div class="hs-bar"><div class="hs-bar-top"><span>${label}</span><b>${value}</b></div>
    <div class="hs-bar-track"><i style="width:${Math.max(2, Math.round(pct))}%${color ? `;background:${_esc(color)}` : ''}"></i></div></div>`;
}

/** Histogramme en colonnes : items = [{ label, value, txt, color? }]. */
function _hsCols(items, max) {
  return `<div class="hs-cols">${items.map(it => {
    const h = it.value > 0 ? Math.max(6, Math.round((it.value / (max || 1)) * 96)) : 3;   // px (zone de 96 px)
    return `<div class="hs-col${it.value > 0 ? '' : ' hs-col-0'}"><small>${it.txt}</small>
      <i style="height:${h}px${it.color ? `;background:${_esc(it.color)}` : ''}"></i><span>${it.label}</span></div>`;
  }).join('')}</div>`;
}


// ── Live feed (En direct) ──────────────────────────────────────────────────────

function _lvLastSeenKey() {
  const u = getCurrentUser()?.uid;
  return u ? `_lvLastSeen_${u}` : '_lvLastSeen';
}
function _lvMarkSeen() {
  localStorage.setItem(_lvLastSeenKey(), new Date().toISOString());
}
function _lvUnreadCount(observingTrips) {
  const lastSeen = localStorage.getItem(_lvLastSeenKey());
  if (!lastSeen) return 0;
  let count = 0;
  for (const trip of observingTrips) {
    for (const day of (trip.days || [])) {
      for (const item of (day.items || [])) {
        const ts = item.journalData?.validatedAt;
        if (item.journalData?.validated && ts && ts > lastSeen) count++;
      }
    }
  }
  return count;
}

// sharedDoc → Map(itemId → comment[]) — see the identical helper in
// journal.js for why: observerComments is a flat map across the whole trip,
// so grouping it once per snapshot avoids an O(items × comments) scan when
// building the live feed's per-item comment counts.
const _commentsByItemCache = new WeakMap();

function _commentsForItem(sharedDoc, itemId) {
  let map = _commentsByItemCache.get(sharedDoc);
  if (!map) {
    map = new Map();
    for (const c of Object.values(sharedDoc.observerComments || {})) {
      if (!map.has(c.itemId)) map.set(c.itemId, []);
      map.get(c.itemId).push(c);
    }
    _commentsByItemCache.set(sharedDoc, map);
  }
  return map.get(itemId) || [];
}

// ── En direct (v243) ──────────────────────────────────────────────────────────
// Fil des publications des voyages suivis, façon réseau social : en-tête avec la
// personne (→ son profil = tous ses voyages qu'on suit) et le voyage (→ le voyage
// observé), photos et vidéos affichées entières (fond flou, jamais recadrées),
// ❤ / 💬 / « Voir le voyage ». En haut, une rangée des personnes suivies.

const _LV_COLORS = ['#0d9488', '#7c3aed', '#db2777', '#0284c7', '#d97706', '#16a34a', '#e85d3e', '#4f46e5'];
let _lvTrips = [];   // derniers voyages suivis rendus (pour la page profil)

function _lvColor(key) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return _LV_COLORS[Math.abs(h) % _LV_COLORS.length];
}

function _lvInitials(name) {
  return (name || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
}

/** Propriétaire d'un voyage suivi : { id, name, color } (id = uid Firebase, sinon le voyage). */
function _lvOwner(trip) {
  const doc = getSharedDocData(trip.id);
  const id = doc?.ownerId || 'trip:' + trip.id;
  const name = (doc?.ownerId && doc.members?.[doc.ownerId]?.companionName)
    || Object.values(doc?.members || {}).find(m => m.role === 'owner')?.companionName
    || 'Voyageur';
  return { id, name, color: _lvColor(id) };
}

function _lvAgo(ts) {
  if (!ts) return '';
  const d = new Date(ts), s = (Date.now() - d.getTime()) / 1000;
  if (isNaN(s)) return '';
  if (s < 60) return "à l'instant";
  if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
  if (s < 7 * 86400) return `il y a ${Math.floor(s / 86400)} j`;
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

function _lvPosts(trips) {
  const posts = [];
  for (const trip of trips) {
    const owner = _lvOwner(trip);
    for (const day of (trip.days || [])) {
      for (const item of (day.items || [])) {
        if (item.journalData?.validated) posts.push({ trip, day, item, owner, ts: item.journalData.validatedAt || '' });
      }
    }
  }
  return posts.sort((a, b) => (new Date(b.ts).getTime() || 0) - (new Date(a.ts).getTime() || 0));
}

function _lvMediaHtml(item) {
  const jd = item.journalData || {};
  const media = [...(jd.photos || []).filter(Boolean).map(src => ({ t: 'img', src })),
                 ...(jd.videos || []).filter(Boolean).map(src => ({ t: 'vid', src }))];
  if (!media.length) return '';
  const slides = media.map(m => m.t === 'img'
    ? `<div class="lv-slide"><img class="lv-bg" src="${_esc(m.src)}" alt="" aria-hidden="true" loading="lazy" decoding="async"><img class="lv-img" src="${_esc(m.src)}" alt="" loading="lazy" decoding="async" onclick="window._pho && window._pho(this.src)"></div>`
    : `<div class="lv-slide"><video class="lv-img" src="${_esc(m.src)}#t=0.1" controls playsinline preload="metadata"></video></div>`).join('');
  return `<div class="lv-media">${slides}</div>${media.length > 1 ? `<div class="lv-dots">${media.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div>` : ''}`;
}

function _lvPostHtml({ trip, day, item, owner, ts }) {
  const jd = item.journalData || {};
  const et = getEventTypes().find(t => t.key === item.type) || {};
  const doc = getSharedDocData(trip.id);
  const uid = getCurrentUser()?.uid || null;
  const reactions = (doc && item.id && doc.reactions?.[item.id]) || {};
  const likes = Object.values(reactions).filter(e => e === '❤️').length;
  const mine = !!(uid && reactions[uid] === '❤️');
  const comments = doc && item.id ? _commentsForItem(doc, item.id).length : 0;
  const flag = item.countryFlag || (trip.flag && trip.flag !== '🌍' ? trip.flag : '');
  const canReact = !!(doc && item.id);
  return `
    <article class="lv-post">
      <header class="lv-hd">
        <button class="lv-av" style="background:${_esc(owner.color)}" data-action="lv-profile" data-owner="${_esc(owner.id)}">${_esc(_lvInitials(owner.name))}</button>
        <div class="lv-who">
          <button class="lv-name" data-action="lv-profile" data-owner="${_esc(owner.id)}">${_esc(owner.name)}</button>
          <button class="lv-trip" data-action="open-trip" data-trip-id="${_esc(trip.id)}">${flag ? _esc(flag) + ' ' : ''}${_esc(trip.name || 'Voyage')} · Jour ${day.num}</button>
        </div>
        <span class="lv-time">${_esc(_lvAgo(ts))}</span>
      </header>
      ${_lvMediaHtml(item)}
      <div class="lv-body">
        <b>${et.emoji ? et.emoji + ' ' : ''}${_esc(item.text || 'Étape')}${jd.weather ? ' ' + _esc(jd.weather) : ''}</b>
        ${jd.notes ? `<p>${_esc(jd.notes).replace(/\n/g, '<br>')}</p>` : ''}
        ${item.gpxStats ? `<small class="lv-gpx">🥾 ${_esc(item.gpxStats.distanceM >= 1000 ? (item.gpxStats.distanceM / 1000).toFixed(1) + ' km' : item.gpxStats.distanceM + ' m')}${item.gpxStats.elevGain ? ` · +${_esc(item.gpxStats.elevGain)} m` : ''}</small>` : ''}
      </div>
      <footer class="lv-actions">
        ${canReact ? `<button class="lv-act${mine ? ' on' : ''}" data-action="lv-toggle-reaction" data-trip-id="${_esc(trip.id)}" data-item-id="${_esc(item.id)}">${mine ? '❤️' : '🤍'}${likes ? `<span>${likes}</span>` : ''}</button>
        <button class="lv-act" data-action="lv-open-comments" data-trip-id="${_esc(trip.id)}" data-item-id="${_esc(item.id)}" data-item-text="${_esc(item.text || '')}">💬${comments ? `<span>${comments}</span>` : ''}</button>` : ''}
        <button class="lv-open" data-action="open-trip" data-trip-id="${_esc(trip.id)}">Voir le voyage ›</button>
      </footer>
    </article>`;
}

function _buildLiveFeedHtml(observingTrips) {
  _lvTrips = observingTrips;
  const posts = _lvPosts(observingTrips);
  if (posts.length === 0) {
    return `<div class="hv2-empty"><div>📡</div>Aucune publication pour l'instant.<br>Les voyageurs publieront leurs aventures au fil du voyage.</div>`;
  }
  // Personnes suivies (la plus récemment active d'abord)
  const people = new Map();
  for (const p of posts) if (!people.has(p.owner.id)) people.set(p.owner.id, { ...p.owner, n: 0 });
  for (const p of posts) people.get(p.owner.id).n++;
  const strip = `<div class="lv-people">${[...people.values()].map(o => `
    <button class="lv-person" data-action="lv-profile" data-owner="${_esc(o.id)}">
      <span class="lv-av lv-av-l" style="background:${_esc(o.color)}">${_esc(_lvInitials(o.name))}</span>
      <small>${_esc((o.name || '').split(/\s+/)[0])}</small>
    </button>`).join('')}</div>`;
  return strip + posts.slice(0, 80).map(_lvPostHtml).join('');
}

// Points de pagination des photos d'une publication (défilement horizontal)
document.addEventListener('scroll', e => {
  const m = e.target;
  if (!m.classList?.contains('lv-media')) return;
  const dots = m.nextElementSibling?.classList.contains('lv-dots') ? m.nextElementSibling.children : null;
  if (!dots) return;
  const i = Math.round(m.scrollLeft / Math.max(1, m.clientWidth));
  [...dots].forEach((d, k) => d.classList.toggle('on', k === i));
}, { capture: true, passive: true });

/** Page « profil » d'une personne : tous ses voyages que l'on suit + ses dernières publications. */
function _openLiveProfile(ownerId) {
  const trips = _lvTrips.filter(t => _lvOwner(t).id === ownerId);
  if (!trips.length) return;
  const owner = _lvOwner(trips[0]);
  const posts = _lvPosts(trips);
  const countries = new Set();
  trips.forEach(t => (t.days || []).forEach(d => (d.items || []).forEach(it => { if (it.journalData?.validated && it.countryCode) countries.add(it.countryCode); })));
  const today = new Date().toISOString().slice(0, 10);
  const cards = trips.slice().sort((a, b) => (b.startDate || '').localeCompare(a.startDate || '')).map(t => {
    const n = posts.filter(p => p.trip.id === t.id).length;
    const cover = t.photo || posts.find(p => p.trip.id === t.id && (p.item.journalData.photos || [])[0])?.item.journalData.photos[0];
    const live = t.startDate && t.startDate <= today && (!t.endDate || today <= t.endDate);
    return `
      <button class="lvp-trip" data-trip-id="${_esc(t.id)}">
        <span class="lvp-cover" style="background:${_esc(t.color || owner.color)}">${cover ? `<img src="${_esc(cover)}" alt="" loading="lazy">` : ''}</span>
        <span class="lvp-txt"><b>${_esc(t.name || 'Voyage')}</b>
          <small>${t.startDate ? _esc(fmtDate(t.startDate)) : ''}${t.endDate && t.endDate !== t.startDate ? ' → ' + _esc(fmtDate(t.endDate)) : ''}</small>
          <small>${n} publication${n > 1 ? 's' : ''}${live ? ' · <em>● En cours</em>' : ''}</small></span>
        <i>›</i>
      </button>`;
  }).join('');
  const grid = posts.filter(p => (p.item.journalData.photos || [])[0]).slice(0, 12).map(p =>
    `<button class="lvp-ph" data-trip-id="${_esc(p.trip.id)}"><img src="${_esc(p.item.journalData.photos[0])}" alt="" loading="lazy"></button>`).join('');
  showModal(`
    <div class="hv2-modal-head"><h3>Profil</h3>
      <button class="hv2-round hv2-round-light" onclick="closeModal()" title="Fermer">✕</button></div>
    <div class="lvp-head">
      <span class="lv-av lv-av-xl" style="background:${_esc(owner.color)}">${_esc(_lvInitials(owner.name))}</span>
      <b>${_esc(owner.name)}</b>
      <div class="lvp-stats">
        <div><b>${trips.length}</b><span>voyage${trips.length > 1 ? 's' : ''}</span></div>
        <div><b>${posts.length}</b><span>publication${posts.length > 1 ? 's' : ''}</span></div>
        <div><b>${countries.size}</b><span>pays</span></div>
      </div>
    </div>
    <div class="hv2-fsec">Voyages</div>
    <div class="lvp-trips">${cards}</div>
    ${grid ? `<div class="hv2-fsec">Dernières photos</div><div class="lvp-grid">${grid}</div>` : ''}
    <p class="lvp-note">Seuls les voyages que ${_esc(owner.name.split(/\s+/)[0])} a partagés avec vous apparaissent ici.</p>`,
    { boxClass: 'hv2-modal', fullscreenMobile: true });
  const box = document.querySelector('.mbox');
  if (box?._lvpClick) box.removeEventListener('click', box._lvpClick);   // pas d'écouteur en double
  if (box) {
    box._lvpClick = e => {
      if (!box.querySelector('.lvp')) return;
      const b = e.target.closest('[data-trip-id]');
      if (!b) return;
      closeModal();
      window.navigateToTrip(b.dataset.tripId);
    };
    box.addEventListener('click', box._lvpClick);
  }
}

function _openLiveCommentsModal(tripId, itemId, itemText) {
  const sharedDoc    = getSharedDocData(tripId);
  if (!sharedDoc) return;
  const currentUid   = getCurrentUser()?.uid;
  const allComments  = sharedDoc.observerComments || {};
  const itemComments = Object.entries(allComments)
    .filter(([, c]) => c.itemId === itemId)
    .sort(([, a], [, b]) => (a.ts || '').localeCompare(b.ts || ''));

  function _buildList() {
    if (itemComments.length === 0) {
      return `<div style="font-size:12px;color:var(--ink4);padding:8px 0;text-align:center">Aucun commentaire pour le moment</div>`;
    }
    return itemComments.map(([cid, c]) => {
      const dateLabel = new Date(c.ts).toLocaleString('fr-FR', {
        day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
      });
      const myRole    = sharedDoc.members?.[currentUid]?.role;
      const canDelete = c.uid === currentUid || myRole === 'owner' || myRole === 'member';
      return `
        <div class="tl-comment-item">
          <div class="tl-comment-header">
            <span class="tl-comment-author">${_esc(c.name)}</span>
            <span class="tl-comment-date">${dateLabel}</span>
            ${canDelete ? `<button class="tl-comment-del" data-action="lv-delete-comment" data-trip-id="${_esc(tripId)}" data-cid="${_esc(cid)}" title="Supprimer">🗑</button>` : ''}
          </div>
          <div class="tl-comment-text">${_esc(c.text)}</div>
        </div>`;
    }).join('');
  }

  showModal(`
    <button class="mc" onclick="closeModal()">✕</button>
    <h3 style="font-family:var(--sf);font-size:15px;font-weight:700;margin-bottom:4px">💬 Commentaires</h3>
    <div style="font-size:12px;color:var(--ink3);margin-bottom:12px;padding:6px 10px;background:var(--c2);border-radius:7px;border:1px solid var(--c3)">${_esc(itemText || '—')}</div>
    <div id="lv-cmt-list" style="max-height:220px;overflow-y:auto;margin-bottom:4px">${_buildList()}</div>
    <div style="display:flex;gap:8px;margin-top:10px">
      <input type="text" id="lv-cmt-input" placeholder="Votre commentaire…"
             style="flex:1;padding:7px 10px;border:1.5px solid var(--c3);border-radius:7px;font-size:12px;background:var(--c);color:var(--ink)"
             maxlength="300">
      <button id="lv-cmt-send" class="bs" style="padding:7px 14px;font-size:12px;flex-shrink:0">Envoyer</button>
    </div>
    <div class="ma" style="margin-top:10px">
      <button class="bc" onclick="closeModal()">Fermer</button>
    </div>`);

  const sendBtn = document.getElementById('lv-cmt-send');
  const input   = document.getElementById('lv-cmt-input');

  async function _doSend() {
    const text = input?.value?.trim();
    if (!text) return;
    try {
      await addObserverComment(tripId, itemId, text);
      if (input) input.value = '';
      const list = document.getElementById('lv-cmt-list');
      const newList = document.createElement('div');
      newList.innerHTML = _buildList();
      if (list) list.replaceWith(newList);
      newList.id = 'lv-cmt-list';
    } catch (e) {
      notify('Erreur lors de l\'envoi', '⚠️');
    }
  }

  sendBtn?.addEventListener('click', _doSend);
  input?.addEventListener('keydown', e => { if (e.key === 'Enter') _doSend(); });

  document.getElementById('lv-cmt-list')?.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action="lv-delete-comment"]');
    if (!btn) return;
    const cid    = btn.dataset.cid;
    const tId    = btn.dataset.tripId;
    if (!cid || !tId) return;
    try {
      await deleteObserverComment(tId, cid);
      btn.closest('.tl-comment-item')?.remove();
    } catch (_) {}
  });
}

// ── Accueil v2 (refonte bêta) : globe plein écran + feuille profil ──────────────
//
// Mise en page : carte globe/plate (homemap.js) en fond, feuille « profil » glissable par-
// dessus (3 crans : peek / mid / full), barre d'onglets flottante en bas
// (Mes voyages / Mes observations / En direct). Sur desktop large, la feuille est
// un panneau fixe à gauche et le globe occupe le reste.

let _hv2Snap       = 'mid';    // 'peek' | 'mid' | 'full' — conservé entre les re-renders
let _hv2SearchOpen = false;
let _hv2PinType    = 'all';    // filtre carte : type de PIN (visite, nuit…)
let _hv2TripId     = 'all';    // filtre carte : un seul voyage
let _hv2Pins       = [];       // PINs (filtrés) actuellement sur la carte
let _hv2Translate  = null;     // translateY courant de la feuille (px)

const _HV2_WIDE = () => window.innerWidth > 900;

function _hv2DaysCount(trip) {
  if (!trip.startDate || !trip.endDate) return 0;
  const d = Math.round((new Date(trip.endDate + 'T12:00:00') - new Date(trip.startDate + 'T12:00:00')) / 86400000) + 1;
  return d > 0 ? d : 0;
}

function _hv2Spent(trip) {
  return (trip.realExpenses || []).reduce((s, e) => s + (e.type !== 'transfer' ? (Number(e.amount) || 0) : 0), 0);
}

/** Pays visités : codes déduits du voyage (drapeau/destination) + pays détectés par PIN (v206). */
function _hv2VisitedCodes(trips) {
  const codes = new Set();
  for (const t of trips) {
    if (t.status !== 'done') continue;
    for (const c of _tripIsoCodes(t)) codes.add(c);
    if (t.pin?.countryCode) codes.add(t.pin.countryCode.toUpperCase());
    for (const day of (t.days || [])) {
      for (const it of (day.items || [])) if (it.countryCode) codes.add(it.countryCode.toUpperCase());
    }
  }
  return codes;
}

function _hv2IsOngoing(trip) {
  if (!trip.startDate) return false;
  const today = new Date().toISOString().slice(0, 10);
  return trip.startDate <= today && today <= (trip.endDate || trip.startDate);
}

const _HV2_TYPE_WORD = { voyage: 'Voyage', weekend: 'Week-end', sortie: 'Sortie' };

function _hv2StatusPill(trip, { observed = false } = {}) {
  const word = _HV2_TYPE_WORD[trip.type] || 'Voyage';
  const e    = trip.type === 'sortie' ? 'e' : ''; // accord : « sortie réalisée »
  if (observed) return `<span class="hv2-pill"><i class="hv2-dot hv2-dot-obs"></i>${word} observé${e}</span>`;
  const ongoing = _hv2IsOngoing(trip);
  const done    = (trip.status || 'done') === 'done';
  const label   = ongoing && !done ? `${word} en cours` : done ? `${word} réalisé${e}` : `${word} programmé${e}`;
  const dot     = ongoing && !done ? 'hv2-dot-live' : done ? 'hv2-dot-done' : '';
  return `<button class="hv2-pill" data-action="toggle-status" data-trip-id="${trip.id}"
            title="Basculer réalisé / en planification"><i class="hv2-dot ${dot}"></i>${label}</button>`;
}

function _hv2CoverHtml(trip, fallbackEmoji) {
  const ph = `<div class="hv2-card-ph" style="--tc:${_esc(trip.color || '#0d9488')}"${trip.photo ? ' hidden' : ''}>${_esc(fallbackEmoji)}</div>`;
  if (!trip.photo) return ph;
  return `<img class="hv2-card-img" src="${_esc(trip.photo)}" alt="" loading="lazy" decoding="async"
            onerror="var p=this.parentElement,q=p&&p.querySelector('.hv2-card-ph');this.remove();if(q)q.hidden=false">${ph}`;
}

function _hv2CompsHtml(comps) {
  if (!comps?.length) return '';
  return `<div class="hv2-card-comps">${comps.slice(0, 3).map((c, i) =>
    `<span style="background:${_esc(c.color || _compColor(i))}" title="${_esc(c.name)}">${_esc(_initials(c.name))}</span>`).join('')}
    ${comps.length > 3 ? `<span class="hv2-comps-more">+${comps.length - 3}</span>` : ''}</div>`;
}

function _hv2Stat(value, label) {
  return `<div class="hv2-cs"><b>${value}</b><span>${label}</span></div>`;
}

function _hv2CardHtml(trip) {
  const isSortie = trip.type === 'sortie';
  const pin      = trip.pin || {};
  const et       = isSortie ? (getEventTypes().find(e => e.key === (pin.pinType || 'visit')) || getEventTypes()[0]) : null;
  const start    = isSortie ? (pin.date || trip.startDate) : trip.startDate;
  const stats    = [];
  if (start) {
    const d = new Date(start + 'T12:00:00');
    stats.push(isSortie
      ? _hv2Stat(d.getDate(), d.toLocaleDateString('fr-FR', { month: 'short', year: 'numeric' }))
      : _hv2Stat(d.getFullYear(), d.toLocaleDateString('fr-FR', { month: 'long' })));
  } else {
    stats.push(_hv2Stat('—', 'Dates à définir'));
  }
  if (isSortie) {
    if (et) stats.push(_hv2Stat(et.emoji, et.label || 'Sortie'));
  } else {
    const days = _hv2DaysCount(trip);
    if (days) stats.push(_hv2Stat(days, days > 1 ? 'jours' : 'jour'));
  }
  const spent = isSortie ? Number(pin.cost) || 0 : _hv2Spent(trip);
  if (spent > 0) stats.push(_hv2Stat(`${Math.round(spent).toLocaleString('fr-FR')} €`, 'dépensés'));

  return `
    <article class="hv2-card" data-action="open-trip" data-trip-id="${trip.id}">
      ${_hv2CoverHtml(trip, isSortie ? (et?.emoji || '📍') : (trip.flag || '🌍'))}
      <div class="hv2-card-shade"></div>
      <div class="hv2-card-top">
        ${_hv2StatusPill(trip)}
        <div class="hv2-card-acts">
          ${isSortie ? '' : `<button class="hv2-glass" data-action="share-trip" data-trip-id="${trip.id}" title="Partager">🔗</button>`}
          <button class="hv2-glass" data-action="edit-trip" data-trip-id="${trip.id}" title="Modifier">✎</button>
          <button class="hv2-glass" data-action="trip-menu" data-trip-id="${trip.id}" title="Plus d'options">⋯</button>
        </div>
      </div>
      <div class="hv2-card-bottom">
        <h3 class="hv2-card-title">${_esc(trip.name || (isSortie ? 'Sortie' : 'Sans titre'))}</h3>
        ${trip.destination && isSortie ? `<div class="hv2-card-sub">📍 ${_esc(trip.destination)}</div>` : ''}
        ${_hv2ObserversLine(trip)}
        <div class="hv2-card-stats">${stats.join('')}${_hv2CompsHtml(trip.companions)}</div>
      </div>
    </article>`;
}

// v244 : qui suit ce voyage (observateurs du voyage partagé)
function _hv2ObserversLine(trip) {
  if (!isTripShared(trip.id)) return '';
  const obs = Object.values(getSharedDocData(trip.id)?.members || {}).filter(m => m.role === 'observer')
    .map(m => { const n = (m.companionName || '').trim(); return n && n !== 'Observateur' ? n.split(/\s+/)[0] : 'Sans nom'; });
  if (!obs.length) return '';
  return `<div class="hv2-card-sub hv2-card-obs">👁 ${_esc(obs.length > 3 ? obs.slice(0, 3).join(', ') + ` +${obs.length - 3}` : obs.join(', '))}</div>`;
}

function _hv2ObservedCardHtml(trip) {
  let travelers = '';
  const sharedDoc = getSharedDocData(trip.id);
  if (sharedDoc?.members) {
    const names = Object.values(sharedDoc.members)
      .filter(m => m.role === 'owner' || m.role === 'member').map(m => m.companionName).filter(Boolean);
    if (names.length) travelers = names.length === 1 ? names[0] : names.slice(0, -1).join(', ') + ' et ' + names[names.length - 1];
  }
  const stats = [];
  if (trip.startDate) {
    const d = new Date(trip.startDate + 'T12:00:00');
    stats.push(_hv2Stat(d.getFullYear(), d.toLocaleDateString('fr-FR', { month: 'long' })));
  }
  const days = _hv2DaysCount(trip);
  if (days) stats.push(_hv2Stat(days, days > 1 ? 'jours' : 'jour'));
  return `
    <article class="hv2-card" data-action="open-trip" data-trip-id="${trip.id}">
      ${_hv2CoverHtml(trip, trip.flag || '🌍')}
      <div class="hv2-card-shade"></div>
      <div class="hv2-card-top">
        ${_hv2StatusPill(trip, { observed: true })}
        <div class="hv2-card-acts">
          <button class="hv2-glass hv2-glass-txt" data-action="leave-trip" data-trip-id="${trip.id}" title="Quitter ce voyage">Quitter</button>
        </div>
      </div>
      <div class="hv2-card-bottom">
        <h3 class="hv2-card-title">${_esc(trip.name || 'Voyage')}</h3>
        ${travelers ? `<div class="hv2-card-sub">✈️ ${_esc(travelers)}</div>` : ''}
        <div class="hv2-card-stats">${stats.join('')}</div>
      </div>
    </article>`;
}

function _hv2ProfileHtml(myTrips) {
  const user    = getCurrentUser();
  const name    = user?.displayName || user?.email || 'Mon carnet';
  const avatar  = user?.photoURL
    ? `<img src="${_esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">`
    : `<span>${_esc((name[0] || '✈').toUpperCase())}</span>`;
  const countries = _hv2VisitedCodes(myTrips).size;
  const totalDays = myTrips.reduce((s, t) => s + _hv2DaysCount(t), 0);
  return `
    <div class="hv2-profile">
      <div class="hv2-avatar">${avatar}</div>
      <div class="hv2-name">${_esc(name)}</div>
    </div>
    <div class="hv2-kpis">
      <div><b>${countries}</b><span>Pays</span></div>
      <div><b>${myTrips.length}</b><span>Voyages</span></div>
      <div><b>${totalDays}</b><span>Jours</span></div>
    </div>
    <div class="hv2-actions">
      <button class="hv2-btn hv2-btn-dark" data-action="hv2-add">＋ Ajouter un voyage</button>
      <button class="hv2-btn hv2-btn-line" data-action="show-stats">📈 Statistiques</button>
      <button class="hv2-btn hv2-btn-round" data-action="hv2-more" title="Plus">⋯</button>
    </div>`;
}

function _hv2MineHtml(myTrips, filter) {
  const chips = [['all', 'Tous'], ['voyage', '✈️ Voyages'], ['weekend', '🌿 Week-ends'], ['sortie', '📍 Sorties']]
    .map(([k, l]) => `<button class="hv2-chip${filter === k ? ' active' : ''}" data-action="filter" data-filter="${k}">${l}</button>`).join('');
  const shown    = filter === 'all' ? myTrips : myTrips.filter(t => t.type === filter);
  const upcoming = shown.filter(t => (t.status || 'done') !== 'done')
    .sort((a, b) => (a.startDate || '9999').localeCompare(b.startDate || '9999'));
  const past     = shown.filter(t => (t.status || 'done') === 'done');
  const section  = (title, list) => list.length
    ? `<h2 class="hv2-h2">${title}</h2><div class="hv2-list">${list.map(_hv2CardHtml).join('')}</div>` : '';
  return `
    ${_hv2ProfileHtml(myTrips)}
    <div class="hv2-search"${_hv2SearchOpen ? '' : ' hidden'}>
      <input id="global-search" type="search" placeholder="Rechercher un voyage, un lieu, une dépense…" autocomplete="off">
    </div>
    <div class="hv2-chips">${chips}</div>
    <div id="search-results-area" class="sr-area hv2-sr" style="display:none"></div>
    <div id="trips-grid">
      ${section('Voyages à venir', upcoming)}
      ${section('Voyages passés', past)}
      ${shown.length ? '' : `<div class="hv2-empty"><div>🧭</div>Aucun voyage pour l'instant</div>`}
      <button class="hv2-cta" data-action="hv2-add">＋ Ajouter un voyage</button>
    </div>`;
}

function _hv2ObservingHtml(observingTrips) {
  return `
    <h2 class="hv2-h2 hv2-h2-top">Mes observations</h2>
    ${observingTrips.length
      ? `<div class="hv2-list">${observingTrips.map(_hv2ObservedCardHtml).join('')}</div>`
      : `<div class="hv2-empty"><div>🔭</div>Aucun voyage suivi.<br>Collez un lien d'invitation ou scannez son QR code.</div>`}
    <button class="hv2-cta" data-action="hv2-join">＋ Rejoindre un voyage</button>`;
}

function _hv2LiveHtml(observingTrips) {
  return `
    <h2 class="hv2-h2 hv2-h2-top">En direct</h2>
    <div class="live-feed-wrap">${_buildLiveFeedHtml(observingTrips)}</div>`;
}

// ── Feuille glissable ──────────────────────────────────────────────────────────

function _hv2Metrics() {
  const H      = window.innerHeight;
  const sheetH = document.getElementById('hv2-sheet')?.offsetHeight || H;
  const navTop = document.querySelector('.hv2-nav')?.getBoundingClientRect().top || H - 80;
  return {
    H, sheetH,
    // translateY = position du haut de la feuille (elle fait toute la hauteur de .hv2,
    // qui va jusqu'au vrai bas de l'écran — 100lvh — même sous la barre Safari)
    snaps: {
      full: 0,                                      // la carte disparaît
      mid:  Math.round(H * 0.5),
      peek: Math.max(0, Math.round(navTop - 30)),   // seule la poignée dépasse de la barre d'onglets
    },
  };
}

/** @param updateMap false pendant un glissé : recadrer la carte (MapLibre) à chaque image
 *  monopolise le fil principal et fait « sauter » la feuille ; on recadre au relâcher.
 *
 *  Tout passe par transform/opacity en style en ligne (v233) : aucune mise en page ni
 *  variable CSS héritée, donc l'iPhone anime sur le compositeur même quand le fil
 *  principal est occupé. Avant, la hauteur de l'en-tête, la poignée et les coins
 *  changeaient à chaque image (toute la liste remise en page → saccades), et certains
 *  éléments sautaient d'un coup au début de l'animation (impression de téléportation). */
let _hv2ReleaseVel = 0;   // vitesse du doigt au relâcher (px/ms), consommée par _hv2ApplySheet
// La zone de carte dépasse de l'écran vers le haut (style.css : .hv2-map-slot top:-260px)
// pour pouvoir descendre avec la feuille sans laisser de vide en haut.
const _HV2_MAP_EXT = 260;
let _hv2FlatTimer = 0, _hv2AnimTimer = 0, _hv2SnapTimer = 0, _hv2Dragging = false;
function _hv2ApplySheet(translate, animate, updateMap = true) {
  const sheet = document.getElementById('hv2-sheet');
  if (!sheet) return;
  const from = _hv2Translate ?? translate;
  _hv2Translate = translate;
  const root   = document.getElementById('hv2');
  const scroll = document.getElementById('hv2-scroll');
  const head   = scroll?.querySelector('.hv2-sheet-head');
  const grab   = sheet.querySelector('.hv2-grab');
  const top    = document.getElementById('hv2-top');
  const dim    = root?.querySelector('.hv2-dim');
  // Progression mid → plein écran (0 → 1)
  const mid  = Math.max(1, Math.round(window.innerHeight * 0.5));
  const p    = Math.max(0, Math.min(1, 1 - translate / mid));
  // Animation au relâcher : elle démarre à la VITESSE DU DOIGT (pente initiale de la courbe
  // = vitesse normalisée) puis ralentit jusqu'au cran — pas d'à-coup. Doigt arrêté (ou
  // bouton) : départ en douceur. Durée selon la distance restante.
  const dist = Math.abs(translate - from);
  let v = (_hv2ReleaseVel || 0) * Math.sign(translate - from);   // px/ms vers la cible
  _hv2ReleaseVel = 0;
  let ms, curve;
  if (v > 0.05 && dist > 1) {
    // Décélération pure (ease-out quadratique) : durée choisie pour que la vitesse de départ
    // soit celle du doigt (v0 = 2·dist/durée), puis ralentissement régulier jusqu'au cran
    ms = Math.round(Math.max(260, Math.min(600, (2 * dist) / v)));
    const s0 = (v * ms) / dist;                       // pente initiale normalisée (≈ 2)
    curve = `cubic-bezier(.33,${Math.min(1, s0 * 0.33).toFixed(3)},.66,1)`;
  } else {
    ms = Math.round(Math.max(320, Math.min(560, 300 + dist * 0.45)));
    curve = 'cubic-bezier(.4,0,.2,1)';                // départ et arrivée en douceur
  }
  const ease = `${ms}ms ${curve}`;
  const trT  = animate ? `transform ${ease}` : 'none';
  const trO  = animate ? `opacity ${ease}` : 'none';
  // En vue carte, la liste remonte de (hauteur de l'en-tête − poignée) pour que le profil
  // commence juste sous la poignée ; en plein écran l'en-tête (⌄ ⚙️) apparaît au-dessus.
  if (!_hv2HeadH && head) _hv2HeadH = head.offsetHeight || null;   // 0 si écran encore masqué
  if (!_hv2HeadH && head && !_hv2HeadRetry) {
    // Écran pas encore affiché (1er rendu au démarrage) : on réapplique dès qu'il l'est,
    // sinon la liste resterait décalée (vide sous la poignée).
    _hv2HeadRetry = true;
    const retry = () => {
      if (!document.getElementById('hv2')) { _hv2HeadRetry = false; return; }
      const h = document.querySelector('.hv2-sheet-head')?.offsetHeight;
      if (!h) { requestAnimationFrame(retry); return; }
      _hv2HeadRetry = false;
      _hv2HeadH = h;
      _hv2ApplySheet(_hv2Translate, false, false);
    };
    requestAnimationFrame(retry);
  }
  const shift = (21 - (_hv2HeadH || 58)) * (1 - p);

  sheet.style.transition = trT;
  sheet.style.transform  = `translate3d(0,${translate}px,0)`;
  // La carte suit la feuille en direct : décalée de la moitié du déplacement, le globe reste
  // centré dans la zone visible au-dessus de la feuille. Simple transform (comme la feuille),
  // aucun recalcul MapLibre pendant le geste — sa marge reste celle du cran « mid ».
  const slot = root?.querySelector('.hv2-map-slot');
  if (slot) {
    slot.style.transition = trT;
    slot.style.transform  = `translate3d(0,${Math.min(_HV2_MAP_EXT - 10, (translate - mid) / 2)}px,0)`;
  }
  if (scroll) { scroll.style.transition = trT; scroll.style.transform = `translate3d(0,${shift}px,0)`; }
  if (head) { head.style.transition = trO; head.style.opacity = p; head.style.pointerEvents = p > 0.9 ? 'auto' : 'none'; }
  if (grab) { grab.style.transition = trO; grab.style.opacity = 1 - p; }
  if (top)  { top.style.transition  = trO; top.style.opacity  = 1 - p; }
  if (dim)  { dim.style.transition  = trO; dim.style.opacity  = (p * 0.8).toFixed(3); }
  root?.classList.toggle('hv2-is-full', p > 0.92);
  // Flous (barre d'onglets, pastilles) coupés tant que la feuille bouge : sur iPhone un
  // backdrop-filter au-dessus d'un contenu qui défile est recalculé à chaque image.
  clearTimeout(_hv2AnimTimer);
  if (animate) {
    root?.classList.add('hv2-anim');
    _hv2AnimTimer = setTimeout(() => { if (!_hv2Dragging) root?.classList.remove('hv2-anim'); }, ms + 40);
  } else if (!_hv2Dragging) root?.classList.remove('hv2-anim');
  // Coins carrés seulement une fois arrivée en haut (un seul rendu, pas à chaque image)
  clearTimeout(_hv2FlatTimer);
  if (p < 0.999) sheet.classList.remove('hv2-sheet-flat');
  else if (animate) _hv2FlatTimer = setTimeout(() => sheet.classList.add('hv2-sheet-flat'), ms);
  else sheet.classList.add('hv2-sheet-flat');
  if (updateMap) _hv2UpdateGlobeArea();
}
let _hv2HeadRetry = false;
let _hv2HeadH = null;   // hauteur de .hv2-sheet-head (dépend de la zone de sécurité), remesurée au redimensionnement
window.addEventListener('resize', () => { _hv2HeadH = null; });

function _hv2SetSnap(snap, animate = true) {
  _hv2Snap = snap;
  if (snap !== 'full') { _hv2NavCompact = false; document.querySelector('.hv2-nav')?.classList.remove('hv2-nav-compact'); }
  const root = document.getElementById('hv2');
  if (!root) return;
  // data-snap bascule le défilement de la liste (overflow) : appliqué en FIN d'animation,
  // sinon toute la liste est recalculée au moment précis où la feuille commence à bouger.
  clearTimeout(_hv2SnapTimer);
  if (animate && !_HV2_WIDE()) _hv2SnapTimer = setTimeout(() => { root.dataset.snap = snap; }, 500);
  else root.dataset.snap = snap;
  if (_HV2_WIDE()) {
    // Grand écran : panneau latéral fixe, on efface les styles posés par le mode feuille
    for (const el of [document.getElementById('hv2-top'), root.querySelector('.hv2-dim')]) if (el) el.style.opacity = '';
    const slot = root.querySelector('.hv2-map-slot');
    if (slot) slot.style.transform = '';
    _hv2LastPad = '';
    _hv2UpdateGlobeArea();
    return;
  }
  _hv2ApplySheet(_hv2Metrics().snaps[snap], animate);
}

/** Marges de la carte. Sur mobile elles sont FIXES (celles du cran « mid ») : c'est le
 *  décalage de .hv2-map-slot (transform, cf. _hv2ApplySheet) qui recentre le globe quand la
 *  feuille bouge. La zone de carte commençant _HV2_MAP_EXT px au-dessus de l'écran, la
 *  marge haute en tient compte. */
function _hv2MapPadding() {
  const H = window.innerHeight;
  const topH = document.getElementById('hv2-top')?.getBoundingClientRect().bottom || 70;
  if (_HV2_WIDE()) {
    const panelW = document.getElementById('hv2-sheet')?.offsetWidth || 400;
    return { top: topH, bottom: 20, left: panelW, right: 0 };
  }
  const mid = Math.round(H * 0.5);
  return { top: topH + _HV2_MAP_EXT, bottom: Math.max(0, H - mid), left: 0, right: 0 };
}

let _hv2LastPad = '';
function _hv2UpdateGlobeArea() {
  const padding = _hv2MapPadding();
  const key = JSON.stringify(padding);
  if (key === _hv2LastPad) return;   // inchangé (cas courant) : pas de rendu MapLibre
  _hv2LastPad = key;
  setHomeMapPadding(padding);
}

// ── Onglets du profil : ordre, glissé gauche/droite, défilement propre à chaque onglet ──
const _HV2_TABS = ['mine', 'observing', 'live'];
const _hv2TabScroll = {};        // onglet → scrollTop mémorisé (chaque onglet garde sa position)
let _hv2RenderedTab = null;      // onglet affiché par le dernier rendu
let _hv2PaneEnter   = 0;         // sens d'arrivée du nouvel onglet (1 = depuis la droite, -1 = gauche)

function _hv2TabNeighbor(dir) {
  return _HV2_TABS[_HV2_TABS.indexOf(_homeLibTab) + dir] || null;
}

function _hv2SwitchTab(tab, dir = 0) {
  if (!tab || tab === _homeLibTab) return;
  _hv2PaneEnter = dir || (_HV2_TABS.indexOf(tab) > _HV2_TABS.indexOf(_homeLibTab) ? 1 : -1);
  _homeLibTab = tab;
  if (tab === 'live') _lvMarkSeen();
  renderHome(_currentFilter);
}

/** Le geste commence-t-il dans un élément qui défile horizontalement (carrousel photos…) ? */
function _hv2InHScroller(el, stop) {
  for (; el && el !== stop && el.nodeType === 1; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 2) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}

function _hv2BindSheet() {
  const sheet  = document.getElementById('hv2-sheet');
  const scroll = document.getElementById('hv2-scroll');
  if (!sheet || !scroll) return;

  let startY = 0, startT = 0, mode = null, samples = [], suppressClick = false, raf = 0, pendingT = null;

  let snaps0 = null, startX = 0, lastX = 0, startTarget = null;
  const begin = (y, x = 0, target = null) => {
    suppressClick = false;   // nouveau contact : un vrai tap doit passer
    startY = y; startX = lastX = x; startTarget = target;
    startT = _hv2Translate ?? 0; mode = null; pendingT = null; snaps0 = null; samples = [{ y, x, t: performance.now() }];
  };
  // Vitesse sur les ~100 dernières ms seulement : si le doigt s'est arrêté avant de lâcher,
  // elle vaut 0 et la feuille va au cran le plus proche (avant, la vitesse du dernier
  // mouvement l'envoyait parfois au cran suivant).
  const velocity = () => {
    const now = performance.now();
    const recent = samples.filter(s => now - s.t <= 100);
    if (recent.length < 2) return 0;
    const a = recent[0], b = recent[recent.length - 1];
    return (b.y - a.y) / Math.max(16, b.t - a.t);
  };
  const move  = (y, e, x = 0) => {
    lastX = x;
    if (!mode) {
      const d0 = y - startY, dx0 = x - startX;
      if (Math.abs(d0) < 6 && Math.abs(dx0) < 6) return;
      // Glissé horizontal → changement d'onglet (sauf dans un carrousel qui défile déjà)
      if (Math.abs(dx0) > Math.abs(d0) * 1.2 && _hv2Snap !== 'peek' && !_hv2InHScroller(startTarget, scroll)) {
        mode = 'swipe';
      } else {
        if (Math.abs(d0) < 6) return;
        mode = (_hv2Snap !== 'full' || (scroll.scrollTop <= 0 && d0 > 0)) ? 'sheet' : 'scroll';
      }
      // La feuille part de là où est le doigt maintenant (pas de saut des 6 px du seuil)
      if (mode === 'sheet') {
        startY = y;
        _hv2Dragging = true;
        document.getElementById('hv2')?.classList.add('hv2-anim');
      }
    }
    if (mode === 'swipe') {
      e?.cancelable && e.preventDefault();
      samples.push({ y, x, t: performance.now() });
      if (samples.length > 12) samples.shift();
      const dx = x - startX;
      const pane = scroll.querySelector('.hv2-pane');
      // Résistance s'il n'y a pas d'onglet de ce côté
      const can = _hv2TabNeighbor(dx < 0 ? 1 : -1);
      if (pane) { pane.style.transition = 'none'; pane.style.transform = `translate3d(${can ? dx : dx * 0.25}px,0,0)`; }
      return;
    }
    if (mode !== 'sheet') return;
    const dy = y - startY;
    e?.cancelable && e.preventDefault();
    samples.push({ y, t: performance.now() });
    if (samples.length > 12) samples.shift();
    // Crans mesurés une fois par geste (une mesure à chaque touchmove forçait une mise en page)
    if (!snaps0) snaps0 = _hv2Metrics().snaps;
    // Une mise à jour par image au plus (les touchmove arrivent plus vite que l'affichage)
    pendingT = Math.max(0, Math.min(snaps0.peek + 20, startT + dy));
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (pendingT != null) _hv2ApplySheet(pendingT, false, false); });
  };
  const end = () => {
    if (mode === 'swipe') {
      mode = null;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 400);   // le clic de synthèse peut arriver tard ; levé au prochain contact
      const dx = lastX - startX;
      const now = performance.now();
      const recent = samples.filter(sm => now - sm.t <= 100);
      const vx = recent.length > 1 ? (recent[recent.length - 1].x - recent[0].x) / Math.max(16, recent[recent.length - 1].t - recent[0].t) : 0;
      const dir = dx < 0 ? 1 : -1;
      const next = _hv2TabNeighbor(dir);
      if (next && (Math.abs(dx) > 70 || (Math.abs(dx) > 30 && Math.abs(vx) > 0.35))) {
        _hv2SwitchTab(next, dir);
      } else {
        const pane = scroll.querySelector('.hv2-pane');
        if (pane) { pane.style.transition = 'transform .22s cubic-bezier(.22,.7,.25,1)'; pane.style.transform = 'translate3d(0,0,0)'; }
      }
      return;
    }
    if (mode !== 'sheet') { mode = null; return; }
    _hv2Dragging = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (pendingT != null) { _hv2ApplySheet(pendingT, false, false); pendingT = null; }
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 400);   // le clic de synthèse peut arriver tard ; levé au prochain contact
    const vel = velocity();
    const { snaps } = _hv2Metrics();
    const order = ['full', 'mid', 'peek'];           // de haut en bas (translate croissant)
    const t = _hv2Translate;
    // Sens du geste : celui du dernier mouvement s'il est net, sinon le déplacement total.
    // La feuille continue alors jusqu'au cran SUIVANT dans ce sens (jamais de retour en
    // arrière vers le cran le plus proche quand on lâche à mi-chemin).
    const moved = t - startT;
    const dir = Math.abs(vel) > 0.08 ? Math.sign(vel) : (Math.abs(moved) > 12 ? Math.sign(moved) : 0);
    let target;
    if (dir > 0)      target = order.find(sn => snaps[sn] > t + 4) || 'peek';
    else if (dir < 0) target = [...order].reverse().find(sn => snaps[sn] < t - 4) || 'full';
    else              target = order.reduce((best, sn) => Math.abs(snaps[sn] - t) < Math.abs(snaps[best] - t) ? sn : best, 'mid');
    mode = null;
    _hv2ReleaseVel = vel;
    _hv2SetSnap(target, true);
  };

  sheet.addEventListener('touchstart', e => { if (!_HV2_WIDE()) begin(e.touches[0].clientY, e.touches[0].clientX, e.target); }, { passive: true });
  sheet.addEventListener('touchmove',  e => { if (!_HV2_WIDE()) move(e.touches[0].clientY, e, e.touches[0].clientX); }, { passive: false });
  sheet.addEventListener('touchend',   () => { if (!_HV2_WIDE()) end(); });
  sheet.addEventListener('touchcancel',() => { if (!_HV2_WIDE()) end(); });

  // Souris (fenêtre étroite sur desktop) : glisser par la poignée
  const grab = sheet.querySelector('.hv2-grab');
  grab?.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || _HV2_WIDE()) return;
    begin(e.clientY);
    const mm = ev => move(ev.clientY, ev);
    const mu = () => { end(); window.removeEventListener('pointermove', mm); window.removeEventListener('pointerup', mu); };
    window.addEventListener('pointermove', mm);
    window.addEventListener('pointerup', mu);
  });
  // Tap sur la poignée : peek → mid → full → mid
  grab?.addEventListener('click', () => {
    if (_HV2_WIDE()) return;
    _hv2SetSnap(_hv2Snap === 'peek' ? 'mid' : _hv2Snap === 'mid' ? 'full' : 'mid');
  });

  // Un glissé de la feuille ne doit pas ouvrir la carte de voyage sous le doigt
  sheet.addEventListener('click', e => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } }, true);
}

/** Barre d'onglets : se rétracte (icônes seules, plus étroite) quand on fait défiler la
 *  liste vers le bas, reprend sa forme dès qu'on remonte. */
let _hv2NavCompact = false;
function _hv2BindNavCompact() {
  const sc  = document.getElementById('hv2-scroll');
  const nav = document.querySelector('.hv2-nav');
  if (!sc || !nav) return;
  nav.classList.toggle('hv2-nav-compact', _hv2NavCompact && _hv2Snap === 'full');
  let last = sc.scrollTop;
  sc.addEventListener('scroll', () => {
    const y = sc.scrollTop;
    if (y > last + 8 && y > 40)        _hv2NavCompact = true;
    else if (y < last - 8 || y <= 40)  _hv2NavCompact = false;
    else return;
    last = y;
    nav.classList.toggle('hv2-nav-compact', _hv2NavCompact);
  }, { passive: true });
}

// ── Popups / menus ─────────────────────────────────────────────────────────────

function _hv2ShowPinPop(pins) {
  const pop = document.getElementById('hv2-pin-pop');
  if (!pop) return;
  if (!pins.length) { pop.hidden = true; return; }
  const rows = pins.slice(0, 5).map(p => `
    <button class="hv2-pop-row" data-action="open-trip" data-trip-id="${p.tripId}">
      ${p.photo ? `<img src="${_esc(p.photo)}" alt="" loading="lazy">` : `<span class="hv2-pop-dot" style="background:${_esc(p.color)}"></span>`}
      <span class="hv2-pop-txt"><b>${_esc(p.title)}</b><small>${_esc(p.tripName)}${p.date ? ' · ' + fmtDateShort(p.date) : ''}</small></span>
      <span class="hv2-pop-go">›</span>
    </button>`).join('');
  pop.innerHTML = `<button class="hv2-pop-close" data-action="hv2-pop-close">✕</button>${rows}
    ${pins.length > 5 ? `<div class="hv2-pop-more">+ ${pins.length - 5} autres lieux</div>` : ''}`;
  pop.hidden = false;
}

function _hv2OpenAddMenu() {
  showModal(`
    <div class="hv2-modal-head"><h3>Ajouter</h3>
      <button class="hv2-round hv2-round-light" onclick="closeModal()" title="Fermer">✕</button></div>
    <div class="hv2-add-grid">
      <button data-type="voyage"><span>✈️</span><b>Voyage</b><small>Plusieurs jours, itinéraire</small></button>
      <button data-type="weekend"><span>🌿</span><b>Week-end</b><small>Court séjour</small></button>
      <button data-type="sortie"><span>📍</span><b>Sortie</b><small>Un lieu, une journée</small></button>
      <button data-join="1"><span>🔭</span><b>Rejoindre</b><small>Lien ou QR code</small></button>
    </div>`, { boxClass: 'hv2-modal' });
  document.querySelector('.hv2-add-grid')?.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.join) { _openJoinTripModal(); return; }
    openEditTripModal(null, b.dataset.type);
  });
}

function _hv2OpenMoreMenu() {
  const isStandalone = window.matchMedia('(display-mode:standalone)').matches || !!navigator.standalone;
  showModal(`
    <div class="hv2-modal-head"><h3>Mon carnet</h3>
      <button class="hv2-round hv2-round-light" onclick="closeModal()" title="Fermer">✕</button></div>
    <div class="hv2-card-group hv2-more-list">
      <button class="hv2-row hv2-row-btn" data-do="search"><span>🔍 Rechercher</span><i>›</i></button>
      <button class="hv2-row hv2-row-btn" data-do="import"><span>⬆ Importer</span><i>›</i></button>
      <button class="hv2-row hv2-row-btn" data-do="export"><span>⬇ Exporter</span><i>›</i></button>
      ${isStandalone ? '' : '<button class="hv2-row hv2-row-btn" data-do="install"><span>📲 Installer l\'application</span><i>›</i></button>'}
      ${getCurrentUser() ? '<button class="hv2-row hv2-row-btn hv2-row-danger" data-do="logout"><span>Déconnexion</span><i>›</i></button>' : ''}
    </div>
    <div class="hv2-version">Atlas v${APP_VERSION}</div>`, { boxClass: 'hv2-modal' });
  document.querySelector('.hv2-more-list')?.addEventListener('click', e => {
    const b = e.target.closest('button[data-do]');
    if (!b) return;
    const act = b.dataset.do;
    if (act !== 'import' && act !== 'export') closeModal();
    if (act === 'search')  _hv2OpenSearch();
    if (act === 'import')  _openImportModal();
    if (act === 'export')  _openExportModal();
    // Les actions suivantes réutilisent les cas existants du listener délégué
    if (act === 'install' || act === 'logout') {
      const fake = document.createElement('button');
      fake.dataset.action = act === 'install' ? 'pwa-install' : 'logout';
      fake.hidden = true;
      document.getElementById('home-wrap')?.appendChild(fake);
      fake.click();
      fake.remove();
    }
  });
}

function _hv2OpenSearch() {
  _hv2SearchOpen = true;
  if (_homeLibTab !== 'mine') { _homeLibTab = 'mine'; renderHome(_currentFilter); }
  const box = document.querySelector('.hv2-search');
  if (box) box.hidden = false;
  _hv2SetSnap('full');
  setTimeout(() => document.getElementById('global-search')?.focus(), 340);
}

// ── Rendu ──────────────────────────────────────────────────────────────────────

const _HV2_ICONS = {
  menu:   '<svg viewBox="0 0 24 24" width="19" height="19"><path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  gear:   '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6h.01A1.7 1.7 0 0 0 10 3.05V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.01a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z"/></svg>',
  down:   '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  back:   '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>',
  mine:   '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="4" y="7" width="16" height="13" rx="2.5"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7M4 12h16"/></svg>',
  obs:    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9" r="2.4"/><path d="M15.5 14.2A4.5 4.5 0 0 1 21 18.5"/></svg>',
  live:   '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="2.2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/></svg>',
};

/** PINs à afficher sur la carte selon les filtres (type de voyage, type de PIN, voyage). */
function _hv2FilteredPins(myTrips) {
  const pins = collectMapPins(myTrips, getEventTypes());
  return pins.filter(p =>
    (_currentFilter === 'all' || p.tripType === _currentFilter) &&
    (_hv2PinType === 'all' || p.pinType === _hv2PinType) &&
    (_hv2TripId === 'all' || p.tripId === _hv2TripId));
}

function _hv2MapSettings() {
  const hm = getSettings().homeMap || {};
  return { projection: hm.projection === 'flat' ? 'flat' : 'globe',
           base: ['standard', 'relief', 'satellite'].includes(hm.base) ? hm.base : 'relief' };
}

function _renderHomeV2(wrap, { myTrips, observingTrips, filter }) {
  // Chaque onglet garde sa propre position de défilement (avant : la même position était
  // réappliquée à l'onglet suivant, qui s'ouvrait donc au milieu de sa liste)
  const prevSc = document.getElementById('hv2-scroll');
  if (prevSc && _hv2RenderedTab) _hv2TabScroll[_hv2RenderedTab] = prevSc.scrollTop;
  const unreadLive = _lvUnreadCount(observingTrips);
  const content = _homeLibTab === 'live' ? _hv2LiveHtml(observingTrips)
    : _homeLibTab === 'observing' ? _hv2ObservingHtml(observingTrips)
    : _hv2MineHtml(myTrips, filter);
  const tab = (key, icon, label, badge = '') =>
    `<button class="hv2-tab${_homeLibTab === key ? ' active' : ''}" data-action="lib-tab" data-tab="${key}">${icon}<b>${label}</b>${badge}</button>`;
  const filtersOn = _currentFilter !== 'all' || _hv2PinType !== 'all' || _hv2TripId !== 'all';

  wrap.innerHTML = `
    <div class="hv2" id="hv2" data-snap="${_hv2Snap}">
      <div class="hv2-map-slot" id="hv2-map-slot"></div>
      <div class="hv2-dim"></div>
      <div class="hv2-top" id="hv2-top">
        <button class="hv2-round hv2-menu${filtersOn ? ' hv2-has-filter' : ''}" data-action="hv2-destinations" title="Destinations & filtres">${_HV2_ICONS.menu}</button>
        <div class="hv2-brand">${appLogoHtml('hv2-logo')}Atlas</div>
        <button class="hv2-round" data-action="open-settings" title="Paramètres">${_HV2_ICONS.gear}</button>
      </div>
      <div class="hv2-pin-pop" id="hv2-pin-pop" hidden></div>
      <section class="hv2-sheet" id="hv2-sheet">
        <div class="hv2-grab"><span></span></div>
        <div class="hv2-scroll" id="hv2-scroll">
          <div class="hv2-sheet-head">
            <button class="hv2-round hv2-round-light" data-action="hv2-collapse" title="Revenir à la carte">${_HV2_ICONS.down}</button>
            <button class="hv2-round hv2-round-light" data-action="open-settings" title="Paramètres">${_HV2_ICONS.gear}</button>
          </div>
          <div class="hv2-pane">${content}</div>
        </div>
      </section>
      <nav class="hv2-nav">
        <div class="hv2-tabs">
          ${tab('mine', _HV2_ICONS.mine, 'Mes voyages')}
          ${tab('observing', _HV2_ICONS.obs, 'Observations')}
          ${tab('live', _HV2_ICONS.live, 'En direct', unreadLive > 0 ? `<em>${unreadLive}</em>` : '')}
        </div>
        <button class="hv2-search-btn" data-action="hv2-search" title="Rechercher">${_HV2_ICONS.search}</button>
      </nav>
    </div>`;

  _hv2BindSheet();
  _hv2BindNavCompact();
  _hv2Pins = _hv2FilteredPins(myTrips);
  // Position de la feuille d'abord (le padding de la carte en dépend), puis la carte
  _hv2SetSnap(_hv2Snap, false);
  const sc = document.getElementById('hv2-scroll');
  if (sc && _hv2Snap === 'full') sc.scrollTop = _hv2TabScroll[_homeLibTab] || 0;
  _hv2RenderedTab = _homeLibTab;
  // Arrivée du nouvel onglet en glissant depuis le côté (transform/opacity uniquement)
  if (_hv2PaneEnter) {
    const pane = sc?.querySelector('.hv2-pane');
    pane?.classList.add(_hv2PaneEnter > 0 ? 'hv2-pane-in-r' : 'hv2-pane-in-l');
    _hv2PaneEnter = 0;
  }
  attachHomeMap(document.getElementById('hv2-map-slot'), {
    pins: _hv2Pins,
    ..._hv2MapSettings(),
    padding: _hv2MapPadding(),
    onPinsTap: _hv2ShowPinPop,
    onResize: () => { if (document.getElementById('hv2')) _hv2SetSnap(_hv2Snap, false); },
    onError: () => notify('Carte indisponible (hors-ligne ?)', '🗺'),
  });
}

// ── Panneau « Destinations & filtres » (bouton ☰) ──────────────────────────────

function _hv2OpenDestinations() {
  const myTrips = getTrips().filter(t => !isCurrentUserObserver(t.id));
  const allPins = collectMapPins(myTrips, getEventTypes());
  const usedPinTypes = new Set(allPins.map(p => p.pinType).filter(Boolean));
  // Tuiles de largeur égale (grille) : icône au-dessus, nom en dessous — des pastilles de
  // largeurs différentes renvoyées à la ligne donnaient un alignement irrégulier.
  const tile = (group, key, icon, label, active) =>
    `<button class="hv2-tile${active ? ' active' : ''}" data-f="${group}" data-v="${_esc(key)}"><b>${icon}</b><span>${label}</span></button>`;

  const render = () => {
    const pins = _hv2FilteredPins(myTrips);
    const byTrip = new Map();
    for (const p of pins) {
      if (!byTrip.has(p.tripId)) byTrip.set(p.tripId, []);
      byTrip.get(p.tripId).push(p);
    }
    const trips = myTrips.filter(t => byTrip.has(t.id))
      .sort((a, b) => (b.endDate || b.startDate || '').localeCompare(a.endDate || a.startDate || ''));
    const typeChips = [['all', '🌍', 'Tous'], ['voyage', '✈️', 'Voyages'], ['weekend', '🌿', 'Week-ends'], ['sortie', '📍', 'Sorties']]
      .map(([k, ic, l]) => tile('type', k, ic, l, _currentFilter === k)).join('');
    const pinChips = [tile('pin', 'all', '✳️', 'Tous', _hv2PinType === 'all')]
      .concat(getEventTypes().filter(et => usedPinTypes.has(et.key)).map(et => tile('pin', et.key, et.emoji, _esc(et.label), _hv2PinType === et.key)))
      .join('');
    const list = trips.map(t => {
      const tp = byTrip.get(t.id);
      const focused = _hv2TripId === t.id;
      return `
        <details class="hv2-dest"${focused ? ' open' : ''}>
          <summary>
            <span class="hv2-dest-dot" style="background:${_esc(t.color || '#0d9488')}"></span>
            <span class="hv2-dest-name">${_esc(t.name || 'Voyage')}</span>
            <span class="hv2-dest-count">${tp.length}</span>
            <button class="hv2-dest-focus${focused ? ' active' : ''}" data-focus="${t.id}" title="${focused ? 'Afficher tous les voyages' : 'N\'afficher que ce voyage'}">${focused ? '✓ Seul' : 'Isoler'}</button>
          </summary>
          ${tp.map((p, i) => `
            <button class="hv2-dest-row" data-trip="${t.id}" data-i="${i}">
              <span>${p.emoji}</span><b>${_esc(p.title)}</b>${p.date ? `<small>${fmtDateShort(p.date)}</small>` : ''}
            </button>`).join('')}
        </details>`;
    }).join('');
    const box = document.querySelector('.hv2-dest-panel');
    if (!box) return;
    box.innerHTML = `
      <div class="hv2-modal-head">
        <h3>Destinations</h3>
        <button class="hv2-round hv2-round-light" onclick="closeModal()" title="Fermer">✕</button>
      </div>
      <div class="hv2-fsec">Type de voyage</div>
      <div class="hv2-tiles">${typeChips}</div>
      ${usedPinTypes.size > 1 ? `<div class="hv2-fsec">Type de lieu</div><div class="hv2-tiles">${pinChips}</div>` : ''}
      <div class="hv2-fsec">${pins.length} lieu${pins.length > 1 ? 'x' : ''} · ${trips.length} voyage${trips.length > 1 ? 's' : ''}
        ${(_currentFilter !== 'all' || _hv2PinType !== 'all' || _hv2TripId !== 'all') ? '<button class="hv2-link" data-reset="1">Réinitialiser</button>' : ''}</div>
      <div class="hv2-dest-list">${list || '<div class="hv2-empty"><div>🗺</div>Aucun lieu avec ces filtres</div>'}</div>`;
    box._byTrip = byTrip;
  };

  showModal('<div class="hv2-dest-panel"></div>', { fullscreenMobile: true, boxClass: 'hv2-modal' });
  render();
  const box = document.querySelector('.hv2-dest-panel');
  box.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.f === 'type') { _currentFilter = b.dataset.v; }
    else if (b.dataset.f === 'pin') { _hv2PinType = b.dataset.v; }
    else if (b.dataset.focus) { e.preventDefault(); _hv2TripId = _hv2TripId === b.dataset.focus ? 'all' : b.dataset.focus; }
    else if (b.dataset.reset) { _currentFilter = 'all'; _hv2PinType = 'all'; _hv2TripId = 'all'; }
    else if (b.dataset.trip) {
      const pin = box._byTrip?.get(b.dataset.trip)?.[+b.dataset.i];
      closeModal();
      if (pin) { _hv2SetSnap('peek'); setTimeout(() => { flyToPin(pin); _hv2ShowPinPop([pin]); }, 200); }
      return;
    } else return;
    render();
    renderHome(_currentFilter); // met à jour la liste + la carte derrière le panneau
  });
}

window.addEventListener('resize', () => {
  if (document.getElementById('hv2')) _hv2SetSnap(_hv2Snap, false);
});

// ── Render home ────────────────────────────────────────────────────────────────

/**
 * Rafraîchissement venant du réseau (autre appareil, voyage partagé…) — v247.
 * renderHome() ramène à l'onglet « Mes voyages » et reconstruit la barre de
 * recherche : appelé tel quel, il sortait de la page Statistiques et effaçait le
 * texte en cours de frappe. Regroupé à une fois par image.
 */
let _homeDirty = false, _homeRaf = 0;
export function refreshHome() {
  cancelAnimationFrame(_homeRaf);
  _homeRaf = requestAnimationFrame(() => {
    if (_currentTab === 'stats') { _homeDirty = true; return; }
    const q = document.getElementById('global-search');
    if (q && (q.value || document.activeElement === q)) { _homeDirty = true; return; }
    _homeDirty = false;
    renderHome();
  });
}
// Recherche quittée et vidée : on applique la mise à jour mise de côté
document.addEventListener('focusout', e => {
  if (_homeDirty && e.target?.id === 'global-search' && !e.target.value) setTimeout(refreshHome, 0);
});

export function renderHome(filter = _currentFilter) {
  _homeDirty = false;
  syncLogoCache(getSettings().appLogo);   // logo choisi sur un autre appareil
  _currentFilter = filter;
  _currentTab    = 'trips';

  const wrap = document.getElementById('home-wrap');
  if (!wrap) return;

  const allTrips = getTrips();
  // Newest startDate first, fallback to createdAt (the "upcoming" section re-sorts ascending)
  const myTrips = allTrips.filter(t => !isCurrentUserObserver(t.id)).sort((a, b) => {
    const da = a.startDate || a.createdAt || '';
    const db = b.startDate || b.createdAt || '';
    return da > db ? -1 : da < db ? 1 : 0;
  });
  const observingTrips = allTrips.filter(t => isCurrentUserObserver(t.id));

  const settings = getSettings();

  // ── Grands-parents mode: ultra-simplified view ───────────────────────────────
  if (settings.grandParentsMode) {
    // v244 : même fil « En direct » que l'accueil v2, en grand, sans carte ni onglets
    const dark = document.documentElement.dataset.theme === 'dark';
    for (const el of [document.documentElement, document.body]) el.style.setProperty('background', dark ? '#14181d' : '#ffffff', 'important');
    wrap.innerHTML = `
      <div class="gp">
        <header class="gp-top">
          ${appLogoHtml('gp-logo')}<div><small>Bonjour 👋</small><b>Les voyages que vous suivez</b></div>
          <button class="hv2-round hv2-round-light" data-action="open-settings" title="Paramètres">⚙️</button>
        </header>
        <div class="live-feed-wrap gp-feed">${_buildLiveFeedHtml(observingTrips)}</div>
      </div>`;
    if (!_listenerAttached) { _attachListeners(wrap); _listenerAttached = true; }
    return;
  }

  _renderHomeV2(wrap, { myTrips, observingTrips, filter });

  // Attach the click listener only once; subsequent renderHome calls reuse it
  if (!_listenerAttached) {
    _attachListeners(wrap);
    _listenerAttached = true;
  }
}

function _renderStats() {
  _currentTab = 'stats';
  const wrap = document.getElementById('home-wrap');
  if (!wrap) return;
  const allTrips  = getTrips();
  const heroTrips = allTrips.filter(t => !isCurrentUserObserver(t.id));
  const doneTrips = heroTrips.filter(t => t.status === 'done');
  const filtered  = _statsTypeFilter === 'all' ? doneTrips : doneTrips.filter(t => t.type === _statsTypeFilter);
  _statsLastFiltered = filtered;

  const tabs = [['all', 'Tous'], ['voyage', 'Voyages'], ['weekend', 'Week-ends'], ['sortie', 'Sorties']];
  // Page dans le style de l'accueil v2 (tokens --hv-*) ; défile avec le body comme les
  // autres écrans mobiles, fond = couleur de la page (cf. bande iOS, CLAUDE.md).
  wrap.innerHTML = `
    <div class="hs">
      <header class="hs-top">
        <button class="hv2-round hv2-round-light" data-action="go-home" title="Retour">${_HV2_ICONS.back}</button>
        <h1>Statistiques</h1>
      </header>
      <div class="hs-seg">${tabs.map(([k, l]) =>
        `<button class="${_statsTypeFilter === k ? 'active' : ''}" data-stats-type="${k}">${l}</button>`).join('')}</div>
      <div class="hs-sub">${filtered.length} voyage${filtered.length > 1 ? 's' : ''} réalisé${filtered.length > 1 ? 's' : ''}</div>
      <div id="stats-view">${_statsViewHtml(filtered)}</div>
    </div>
  `;
  window.scrollTo(0, 0);

  if (!_listenerAttached) {
    _attachListeners(wrap);
    _listenerAttached = true;
  }

  wrap.querySelectorAll('[data-stats-type]').forEach(btn => {
    btn.addEventListener('click', () => {
      _statsTypeFilter = btn.dataset.statsType;
      _renderStats();
    });
  });

  // Globe en plein écran
  document.getElementById('wm-expand-btn')?.addEventListener('click', () => {
    const wmWrap = document.getElementById('world-map-wrap');
    if (!wmWrap) return;
    const isFs = wmWrap.classList.toggle('stat-fs');
    document.getElementById('wm-expand-btn').textContent = isFs ? '✕' : '⛶';
    requestAnimationFrame(() => _initGlobe(_statsLastFiltered));
  });

  requestAnimationFrame(() => _initGlobe(filtered));
}

// ── Export helpers ─────────────────────────────────────────────────────────────

const _CSV_HEADERS = ['Nom','Destination','Type','Statut','DateDébut','DateFin','Budget€','Compagnons','Drapeau'];

function _tripToCsvRow(t) {
  const budget = (t.budgetLines || []).reduce((s, b) => s + (Number(b.amount) || 0), 0);
  return [
    t.name        || '',
    t.destination || '',
    t.type        || '',
    t.status      || '',
    t.startDate   || '',
    t.endDate     || '',
    budget,
    (t.companions || []).map(c => c.name).join(';'),
    t.flag        || '',
  ];
}

function _buildCsv(rows) {
  return [_CSV_HEADERS, ...rows]
    .map(row => row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(','))
    .join('\r\n');
}

// ── Settings Modal ─────────────────────────────────────────────────────────────

// Voyages qui comptent pour les tampons pays du logo : les siens (pas les voyages
// observés) et déjà faits ou commencés — un voyage seulement prévu ne débloque rien.
function _logoTrips() {
  const today = new Date().toLocaleDateString('sv');
  return getTrips().filter(t => !isCurrentUserObserver(t.id)
    && (t.status === 'done' || ((t.startDate || t.pin?.date || '9999') <= today)));
}

// Sous-titre de « Activer les notifications » : où en est le push sur cet appareil
function _pushStatusText(enabled, push = _push) {
  const a = push.pushAvailability();
  if (a === 'ios-install') return 'iPhone : seulement depuis l\'appli ajoutée à l\'écran d\'accueil';
  if (a === 'unsupported') return 'Seulement quand l\'appli est ouverte (navigateur sans push)';
  if (enabled && push.pushActive()) return 'Activées sur cet appareil, même appli fermée';
  return 'Requiert l\'autorisation du navigateur';
}

function _openSettingsModal() {
  const settings   = getSettings();
  const curTheme   = settings.theme || 'light';
  const curNotif   = settings.notifications || { enabled: false, departure: true, collaborative: true };

  // Contrôle segmenté : des radios natives stylées (le listener 'change' délégué
  // plus bas lit toujours `input[name=…]:checked`, rien à changer côté logique).
  const seg = (name, cur, opts) => `<div class="hv2-seg">${opts.map(([v, l]) => `
      <label><input type="radio" name="${name}" value="${v}" ${cur === v ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div>`;
  const sw = (id, label, checked, sub = '') => `
      <label class="hv2-row hv2-switch-row"><span>${label}${sub ? `<small>${sub}</small>` : ''}</span>
        <input type="checkbox" class="hv2-switch" id="${id}" ${checked ? 'checked' : ''}></label>`;
  const btnRow = (id, label, extra = '') =>
    `<button type="button" class="hv2-row hv2-row-btn ${extra}" ${id.startsWith('data-') ? id : `id="${id}"`}><span>${label}</span><i>›</i></button>`;

  function buildHtml(curLang, curTheme, curNotif) {
    const hm = _hv2MapSettings();
    const user = getCurrentUser();
    return `
      <div class="hv2-modal-head">
        <h3>Paramètres</h3>
        <button class="hv2-round hv2-round-light" onclick="closeModal()" title="Fermer">✕</button>
      </div>

      ${user ? `<div class="hv2-card-group hv2-account">
        <div class="hv2-avatar hv2-avatar-sm">${user.photoURL ? `<img src="${_esc(user.photoURL)}" alt="" referrerpolicy="no-referrer">` : `<span>${_esc(((user.displayName || user.email || '?')[0]).toUpperCase())}</span>`}</div>
        <div><b>${_esc(user.displayName || '')}</b><small>${_esc(user.email || '')}</small></div>
      </div>` : ''}

      <div class="hv2-fsec">Carte de l'accueil</div>
      <div class="hv2-card-group">
        <div class="hv2-row hv2-row-col"><span>Projection</span>
          ${seg('map-proj', hm.projection, [['globe', '🌍 Globe'], ['flat', '🗺 Plate']])}</div>
        <div class="hv2-row hv2-row-col"><span>Fond de carte</span>
          ${seg('map-base', hm.base, [['standard', 'Standard'], ['relief', '⛰ Relief'], ['satellite', '🛰 Satellite']])}</div>
      </div>

      <div class="hv2-fsec">Apparence</div>
      <div class="hv2-card-group">
        <div class="hv2-row hv2-row-col"><span>Thème</span>
          ${seg('theme-sel', curTheme, [['light', '☀️ Clair'], ['dark', '🌙 Sombre'], ['auto', 'Système']])}</div>
        <div class="hv2-row hv2-row-col"><span>Langue <small>Carte, recherche et étiquettes</small></span>
          ${seg('lang-sel', curLang, [['fr', '🇫🇷 Français'], ['en', '🇬🇧 English']])}</div>
        ${sw('gp-mode', 'Mode Grands-parents', settings.grandParentsMode, 'Affichage simplifié : titre, ⚙️ et fil En direct')}
      </div>

      <div class="hv2-fsec">Logo de l'appli</div>
      <div class="hv2-card-group">
        <button type="button" class="hv2-row hv2-row-btn hv2-logo-row" id="hv2-logo-toggle">
          ${appLogoHtml('hv2-logo-cur')}<span>Changer de logo<small>Écran de démarrage et en-tête de l'accueil</small></span><i>›</i></button>
        <div class="hv2-logo-panel" id="hv2-logo-panel" hidden>
          <div class="hv2-logo-grid" id="hv2-logo-grid">${availableLogos(_logoTrips()).map(l => `
            <button type="button" class="hv2-logo-opt${l.id === currentLogoId() ? ' sel' : ''}" data-logo="${_esc(l.id)}" title="${_esc(l.name)}">
              <span class="app-logo" aria-hidden="true">${logoSvg(l.id)}</span><small>${_esc(l.name)}</small></button>`).join('')}</div>
          <div class="hv2-logo-hint">🛂 Un tampon se débloque pour chaque pays où vous êtes allé (voyages faits, hors voyages observés).</div>
          <div class="hv2-logo-hint">📱 Icône de l'écran d'accueil de l'iPhone : iOS la fixe au moment de l'ajout. Choisissez l'icône ici <b>dans Safari</b>, puis Partager → « Sur l'écran d'accueil » (supprimez l'ancienne appli d'abord ; vos voyages se resynchronisent à la connexion).</div>
        </div>
      </div>

      <div class="hv2-fsec">Notifications</div>
      <div class="hv2-card-group">
        ${sw('notif-enabled', 'Activer les notifications', curNotif.enabled, _pushStatusText(curNotif.enabled))}
        <div id="notif-sub" style="transition:opacity .15s;${curNotif.enabled ? '' : 'opacity:0.45;pointer-events:none'}">
          ${sw('notif-departure', 'Rappel de départ (veille et jour J)', curNotif.departure !== false)}
          ${sw('notif-collaborative', 'Modifications des voyages partagés', curNotif.collaborative !== false)}
          ${sw('notif-observer-publish', 'Publications des voyages observés', curNotif.observerPublish !== false)}
          ${sw('notif-social', 'Commentaires et ❤ sur vos publications', curNotif.social !== false)}
        </div>
      </div>

      <div class="hv2-fsec">Données</div>
      <div class="hv2-card-group">
        ${btnRow('data-action="export-all"', '⬇ Exporter (CSV)')}
        ${'' /* v256 : « Nettoyer les photos en double » retiré — il effaçait de Storage tout fichier non référencé, y compris quand les références avaient été perdues */}
        ${btnRow('settings-backfill-countries', '🌍 Détecter les pays des PINs existants')}
        ${btnRow('settings-force-update', '🔄 Forcer la mise à jour de l\'appli')}
        ${btnRow('settings-clear-data', '🗑 Effacer toutes les données', 'hv2-row-danger')}
      </div>

      <div class="hv2-version">Atlas v${APP_VERSION}</div>
      <div class="hv2-version" style="margin-top:4px;opacity:.7">${(() => {
        // Mesure fraîche à l'ouverture (pas celle du lancement)
        const d = window._measureIosGap?.() || window._iosGapDiag || {};
        return `Affichage : écran ${d.screen} · fenêtre ${d.inner} · client ${d.client} · vv ${d.vv}/${d.vvTop} · fixe ${d.fixed} · dvh ${d.dvh} · lvh ${d.lvh} · safe ${d.safeT}/${d.safeB} · écart ${d.gap}px · ${d.standalone ? 'appli' : 'navigateur'}`;
      })()}</div>`;
  }

  showModal(buildHtml(getLanguage(), curTheme, curNotif), { fullscreenMobile: true, boxClass: 'hv2-modal' });

  // ── Auto-save: apply settings immediately on any change ──────────────────────

  function _applySettings() {
    const lang            = document.querySelector('input[name="lang-sel"]:checked')?.value    || 'fr';
    const theme           = document.querySelector('input[name="theme-sel"]:checked')?.value   || 'light';
    const notifEnabled    = document.getElementById('notif-enabled')?.checked                  ?? false;
    const notifDep        = document.getElementById('notif-departure')?.checked                ?? true;
    const notifCollab     = document.getElementById('notif-collaborative')?.checked            ?? true;
    const notifObsPub     = document.getElementById('notif-observer-publish')?.checked         ?? true;
    const notifSocial     = document.getElementById('notif-social')?.checked                   ?? true;
    const grandParents    = document.getElementById('gp-mode')?.checked                       ?? false;
    const mapProj         = document.querySelector('input[name="map-proj"]:checked')?.value   || 'globe';
    const mapBase         = document.querySelector('input[name="map-base"]:checked')?.value   || 'relief';

    updateSettings({
      lang, theme,
      notifications: { enabled: notifEnabled, departure: notifDep, collaborative: notifCollab, observerPublish: notifObsPub, social: notifSocial },
      grandParentsMode: grandParents,
      homeMap: { projection: mapProj, base: mapBase },
    });

    const root = document.documentElement;
    if (theme === 'dark')      root.dataset.theme = 'dark';
    else if (theme === 'auto') root.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : '';
    else                       delete root.dataset.theme;

    if (_currentTab === 'stats') _renderStats();
    else renderHome(_currentFilter);
  }

  // Delegate change events on the whole modal — covers all inputs/radios/checkboxes.
  // La boîte .mbox est réutilisée par toutes les fenêtres : l'écouteur est remplacé à
  // chaque ouverture et ne réagit que tant que les Paramètres sont affichés — avant
  // v247, un changement dans une autre fenêtre (dépense, voyage…) ré-enregistrait les
  // paramètres avec leurs valeurs par défaut (thème clair, mode grands-parents coupé…).
  const _box = document.querySelector('.mbox');
  if (_box?._settingsChange) _box.removeEventListener('change', _box._settingsChange);
  if (_box) _box._settingsChange = async e => {
    if (!_box.querySelector('input[name="theme-sel"]')) return;
    // Toggle notification sub-panel visibility
    if (e.target.id === 'notif-enabled') {
      const sub = document.getElementById('notif-sub');
      if (sub) {
        sub.style.opacity       = e.target.checked ? '1' : '0.45';
        sub.style.pointerEvents = e.target.checked ? ''  : 'none';
      }
    }
    _applySettings();
    // Notifications push (v252) : abonnement de cet appareil à l'activation, désabonnement
    // à la désactivation. La demande d'autorisation part dans le geste (pas d'await avant).
    if (e.target.id === 'notif-enabled') {
      const push = _push;   // import statique : pas d'await avant la demande d'autorisation (iOS)
      const small = e.target.closest('label')?.querySelector('small');
      if (e.target.checked) {
        const res = await push.enablePush();
        if (res.ok) notify('Notifications activées sur cet appareil', '🔔');
        else if (res.reason === 'ios-install' || res.reason === 'unsupported') {
          // Pas de push ici : on garde les notifications quand l'appli est ouverte
          if (!notificationPermissionGranted()) await requestNotificationPermission();
          notify(push.pushErrorText(res), 'ℹ️');
        } else notify(push.pushErrorText(res), '⚠️');
      } else {
        await push.disablePush();
      }
      if (small) small.textContent = _pushStatusText(e.target.checked, push);
    }
  };
  _box?.addEventListener('change', _box._settingsChange);

  // Choix du logo (écran de démarrage, en-tête de l'accueil, connexion) : la liste
  // s'ouvre au tap sur « Changer de logo »
  document.getElementById('hv2-logo-toggle')?.addEventListener('click', e => {
    const panel = document.getElementById('hv2-logo-panel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
    e.currentTarget.classList.toggle('open', !panel.hidden);
    if (!panel.hidden) panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  document.getElementById('hv2-logo-grid')?.addEventListener('click', e => {
    const b = e.target.closest('[data-logo]');
    if (!b) return;
    setAppLogo(b.dataset.logo);
    updateSettings({ appLogo: b.dataset.logo });
    b.parentElement.querySelectorAll('.hv2-logo-opt').forEach(x => x.classList.toggle('sel', x === b));
  });

  // La modale est hors de #home-wrap : le listener délégué de l'accueil ne la voit pas
  document.querySelector('.mbox [data-action="export-all"]')?.addEventListener('click', () => _openExportModal());

  // Vide le cache de l'appli (pas les données) et recharge la dernière version
  document.getElementById('settings-force-update')?.addEventListener('click', async () => {
    try {
      const regs = await navigator.serviceWorker?.getRegistrations?.() || [];
      await Promise.all(regs.map(r => r.unregister()));
      const keys = await caches.keys();
      await Promise.all(keys.filter(k => k.startsWith('cv-shell-')).map(k => caches.delete(k)));
    } catch (_) {}
    location.reload();
  });

  // ── Clear data ────────────────────────────────────────────────────────────────

  document.getElementById('settings-clear-data')?.addEventListener('click', () => {
    if (confirm('Effacer TOUTES les données (voyages, journal, bagages) ? Cette action est irréversible.')) {
      wipeLocalData(true);
      location.reload();
    }
  });

  // ── Cleanup duplicate/orphaned Storage photos ───────────────────────────────────

  document.getElementById('settings-cleanup-photos')?.addEventListener('click', async e => {
    if (!confirm('Rechercher et supprimer les photos en double ou inutilisées dans le stockage cloud ? Vos photos actuelles ne sont jamais touchées.')) return;
    const btn = e.currentTarget;
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ Nettoyage en cours…';
    try {
      const { scanned, removed } = await cleanupDuplicatePhotos(getTrips());
      notify(removed > 0
        ? `${removed} photo(s) en double supprimée(s) sur ${scanned} analysée(s)`
        : `Aucun doublon trouvé (${scanned} photo(s) analysée(s))`, '🧹');
    } catch (err) {
      notify('Échec du nettoyage : ' + err.message, '⚠️');
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });

  // ── Backfill country detection on pins added before this existed ───────────────

  document.getElementById('settings-backfill-countries')?.addEventListener('click', async e => {
    const btn = e.currentTarget;
    const original = btn.textContent;
    btn.disabled = true;
    try {
      const { scanned, updated } = await _backfillPinCountries((done, total) => {
        btn.textContent = `⏳ Détection… ${done}/${total}`;
      });
      notify(scanned > 0
        ? `${updated} PIN(s) mis à jour sur ${scanned} analysé(s)`
        : 'Aucun PIN à mettre à jour', '🌍');
    } catch (err) {
      notify('Échec de la détection : ' + err.message, '⚠️');
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });
}

/**
 * One-off repair for pins added before per-PIN country detection existed:
 * reverse-geocodes every geolocated event still missing a countryCode, one
 * at a time with a ~1.1s gap between requests (Nominatim's usage policy caps
 * free reverse-geocoding at ~1 req/s) — a trip with many pins can take a
 * while, hence the progress callback for the button label.
 *
 * Each write re-reads the trip fresh and locates the item by id (not array
 * index) right before saving it, rather than accumulating changes against a
 * days snapshot captured once at the start — this whole pass can take
 * minutes for a trip with many pins, long enough for a real edit (from this
 * device or, for a shared trip, a companion's) to land in between. Writing
 * against a stale snapshot at the end would silently overwrite that edit;
 * writing per-pin, always against the latest data, can't.
 */
async function _backfillPinCountries(onProgress) {
  const targets = [];
  for (const trip of getTrips()) {
    for (const day of (trip.days || [])) {
      for (const item of (day.items || [])) {
        if (item.lat != null && item.lng != null && !item.countryCode) {
          targets.push({ tripId: trip.id, dayId: day.id, itemId: item.id });
        }
      }
    }
  }

  let done = 0, updated = 0;
  for (const { tripId, dayId, itemId } of targets) {
    const trip = getTrip(tripId);
    const day  = trip?.days?.find(d => d.id === dayId);
    const item = day?.items?.find(it => it.id === itemId);
    if (item && item.lat != null && item.lng != null && !item.countryCode) {
      const geo = await reverseGeocodeCountry(item.lat, item.lng);
      if (geo) {
        const newItems = day.items.map(it => it.id === itemId ? { ...it, countryCode: geo.code, countryFlag: geo.flag } : it);
        updateTrip(tripId, { days: trip.days.map(d => d.id === dayId ? { ...d, items: newItems } : d) });
        updated++;
      }
    }
    done++;
    onProgress?.(done, targets.length);
    await new Promise(r => setTimeout(r, 1100));
  }

  return { scanned: targets.length, updated };
}

// ── Event delegation ───────────────────────────────────────────────────────────

function _attachListeners(wrap) {
  wrap.addEventListener('click', e => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;

    switch (action) {
      case 'logout':
        e.stopPropagation();
        // Flush any pending local changes to Firestore before wiping localStorage
        syncToFirestore(getState())
          .catch(() => {})
          .finally(() => {
            logout().then(() => {
              wipeLocalData();
              window.location.reload();
            });
          });
        break;

      case 'pwa-install': {
        const prompt = window._pwaPrompt;
        if (prompt) {
          prompt.prompt();
          prompt.userChoice.then(() => { window._pwaPrompt = null; renderHome(); });
        } else {
          const ua = navigator.userAgent;
          const isIos = /iPad|iPhone|iPod/.test(ua);
          const isSafariBased = !ua.includes('Chrome') && !ua.includes('CriOS') && (ua.includes('Safari') || isIos);
          const msg = (isIos && isSafariBased)
            ? 'Safari : appuyez sur Partager ⬆ → "Sur l\'écran d\'accueil"'
            : 'Chrome : icône ⊕ dans la barre d\'adresse, ou ⋮ → "Installer l\'application"';
          notify(msg, '📲');
        }
        break;
      }

      case 'export-all':
        _openExportModal();
        break;

      case 'share-trip':
        e.stopPropagation();
        openShareModal(target.dataset.tripId);
        break;

      case 'edit-trip':
        e.stopPropagation();
        openEditTripModal(target.dataset.tripId);
        break;

      case 'open-trip':
        window.navigateToTrip(target.dataset.tripId);
        break;

      case 'filter':
        renderHome(target.dataset.filter);
        break;

      case 'focus-country':
        _focusGlobeOnCountry(target.dataset.code);
        break;

      case 'go-home':
        renderHome(_currentFilter);
        break;

      case 'lib-tab':
        if (target.dataset.tab === _homeLibTab) {
          // Onglet déjà actif : remonte en haut de sa liste
          document.getElementById('hv2-scroll')?.scrollTo({ top: 0, behavior: 'smooth' });
        } else {
          _hv2SwitchTab(target.dataset.tab);
        }
        break;

      case 'show-stats':
        _renderStats();
        break;

      case 'hv2-add':
        _hv2OpenAddMenu();
        break;

      case 'hv2-more':
        _hv2OpenMoreMenu();
        break;

      case 'hv2-join':
        _openJoinTripModal();
        break;

      case 'hv2-search':
        _hv2OpenSearch();
        break;

      case 'hv2-destinations':
        _hv2OpenDestinations();
        break;

      case 'hv2-collapse':
        _hv2SetSnap('mid');
        break;

      case 'hv2-pop-close':
        _hv2ShowPinPop([]);
        break;

      case 'open-settings':
        _openSettingsModal();
        break;

      case 'toggle-status': {
        e.stopPropagation();
        const tripId = target.dataset.tripId;
        const trip   = getTrips().find(t => t.id === tripId);
        if (!trip) break;
        const newStatus = (trip.status || 'done') === 'done' ? 'planning' : 'done';
        updateTrip(tripId, { status: newStatus });
        renderHome(_currentFilter);
        break;
      }

      case 'leave-trip': {
        e.stopPropagation();
        const tripId = target.dataset.tripId;
        const trip   = getTrips().find(t => t.id === tripId);
        const name   = trip?.name || 'ce voyage';
        if (!confirm(`Quitter "${name}" ? Vous ne recevrez plus ses mises à jour.`)) break;
        leaveSharedTrip(tripId).catch(() => {});
        deleteTrip(tripId);
        renderHome(_currentFilter);
        notify(`Vous avez quitté "${name}".`, '👁');
        break;
      }

      case 'trip-menu':
        e.stopPropagation();
        _openTripMenu(target.dataset.tripId, target);
        break;

      case 'lv-toggle-reaction': {
        const tripId = target.dataset.tripId;
        const itemId = target.dataset.itemId;
        if (tripId && itemId) addObserverReaction(tripId, itemId).catch(() => {});
        break;
      }

      case 'lv-profile':
        _openLiveProfile(target.dataset.owner);
        break;

      case 'lv-open-comments':
        _openLiveCommentsModal(
          target.dataset.tripId,
          target.dataset.itemId,
          target.dataset.itemText
        );
        break;
    }
  });

  // Debounced on 'input' (fires per keystroke — _searchAll lowercases and
  // scans every trip/day/item/expense field in the library on each call);
  // 'search' (Enter, or the input's native clear ✕) is a single discrete
  // action and stays instant.
  let _searchDebounce = null;
  wrap.addEventListener('input', e => {
    if (e.target.id !== 'global-search') return;
    clearTimeout(_searchDebounce);
    const q = e.target.value;
    _searchDebounce = setTimeout(() => _handleSearchInput(q), 200);
  });
  wrap.addEventListener('search', e => {
    if (e.target.id === 'global-search') { clearTimeout(_searchDebounce); _handleSearchInput(e.target.value); }
  });
}

// ── Modal: companion list HTML ─────────────────────────────────────────────────

function _compsListHtml(comps = _modalComps) {
  if (comps.length === 0) {
    return `<div style="font-size:11px;color:var(--ink4);font-style:italic">Aucun compagnon pour l'instant</div>`;
  }
  return comps.map((c, i) => {
    const bg = c.color || _compColor(i);
    return `
      <div class="comp-tag" data-comp-idx="${i}">
        <div class="comp-avatar"
             style="background:${bg};width:18px;height:18px;font-size:9px">${_initials(c.name)}</div>
        <span class="comp-name-lbl" data-rename-comp="${i}" title="Cliquer pour renommer">${_esc(c.name)}</span>
        <button class="comp-tag-rm" data-remove-comp="${i}" title="Retirer">✕</button>
      </div>
    `;
  }).join('');
}

// ── Sortie modal ───────────────────────────────────────────────────────────────

function _cleanupSortieModalMap() {
  _sortieMapSeq++;            // une carte encore en chargement ne s'installera pas
  if (_sortieModalMap) {
    _sortieModalMap.destroy();
    _sortieModalMap = null;
  }
}
let _sortieMapSeq = 0;

function _updateSortieCoordDisplay() {
  const el = document.getElementById('sm-coords');
  if (!el) return;
  el.textContent = _sortieLat != null
    ? `${_sortieLat.toFixed(5)}, ${_sortieLng.toFixed(5)}`
    : 'Aucune position — cliquez sur la carte';
}

// #sm-extra-thumbs itself carries a single delegated click listener (bound
// once when the modal opens, see the '#sm-extra-thumbs' addEventListener
// below) that already catches clicks on [data-rm-extra] buttons regenerated
// here. This function used to ALSO bind a listener directly on each button —
// since the container persists across calls, that meant one click fired
// both handlers, splicing the same index twice: the second splice, reading
// the same (now-stale) index after the first had already shifted the array,
// removed a different photo than the one the user clicked.
function _renderExtraThumbs() {
  const container = document.getElementById('sm-extra-thumbs');
  if (!container) return;
  container.innerHTML = _sortieExtraPhotos.map((p, i) =>
    `<div style="position:relative;display:inline-block">
       <img src="${_esc(p.url)}" style="width:60px;height:60px;object-fit:cover;border-radius:6px;border:1.5px solid var(--c3)">
       <button type="button" data-rm-extra="${i}"
         style="position:absolute;top:-5px;right:-5px;background:var(--coral);color:#fff;border:none;border-radius:50%;width:17px;height:17px;font-size:10px;cursor:pointer;line-height:1;padding:0;display:flex;align-items:center;justify-content:center">✕</button>
     </div>`
  ).join('');
}

function _buildSortieModalHtml(trip) {
  const isEdit      = _editingId !== null;
  const pin         = trip?.pin || {};
  const name        = trip?.name        || '';
  const destination = trip?.destination || '';
  // Banner photo: prefer photos[0].url for consistency, fall back to trip.photo
  const photo       = trip?.photos?.[0]?.url ?? trip?.photo ?? '';

  // Seed sortie state from existing trip
  _sortieLat         = pin.lat  ?? null;
  _sortieLng         = pin.lng  ?? null;
  _sortieWeather     = pin.weather || null;
  _sortiePinType     = pin.pinType || 'visit';
  _sortiePhotoMode   = 'url';
  _sortiePhotoBase64 = null;
  _sortieExtraPhotos = trip?.photos?.slice(1) || [];
  _sortieComps       = (trip?.companions || []).map(c => ({ ...c }));
  _sortieGpxTrack    = null;
  _sortieGpxStats    = pin.gpxStats  || null;
  _sortieGpxDeleted  = false;

  const coordsText  = _sortieLat != null
    ? `${_sortieLat.toFixed(5)}, ${_sortieLng.toFixed(5)}`
    : 'Aucune position — cliquez sur la carte';

  const eventTypes   = getEventTypes();
  const typePills    = Object.entries(TRIP_TYPES).map(([key, t]) => {
    const isSel = key === 'sortie';
    return `<button class="tp${isSel ? ' sel' : ''}"
                    style="${isSel ? `background:${t.color};border-color:${t.color};color:#fff` : ''}"
                    data-modal-type="${key}">${t.icon} ${t.label}</button>`;
  }).join('');

  const pinTypePills = eventTypes.map(et =>
    `<button class="tp${_sortiePinType === et.key ? ' sel' : ''}"
             style="${_sortiePinType === et.key ? `background:${et.color};border-color:${et.color};color:#fff` : ''}"
             data-sortie-pin-type="${et.key}">${et.emoji} ${et.label}</button>`
  ).join('');

  const weatherHtml = WEATHER_EMOJIS.map(w =>
    `<button class="sw-btn${_sortieWeather === w ? ' sel' : ''}" data-sortie-weather="${w}" title="${w}">${w}</button>`
  ).join('');

  const urlTabActive  = _sortiePhotoMode === 'url';
  const photoPreview  = urlTabActive ? photo : (_sortiePhotoBase64 || '');
  const showPreview   = urlTabActive ? !!photo : !!_sortiePhotoBase64;

  const extraThumbsHtml = _sortieExtraPhotos.map((p, i) =>
    `<div style="position:relative;display:inline-block">
       <img src="${_esc(p.url)}" style="width:60px;height:60px;object-fit:cover;border-radius:6px;border:1.5px solid var(--c3)">
       <button type="button" data-rm-extra="${i}"
         style="position:absolute;top:-5px;right:-5px;background:var(--coral);color:#fff;border:none;border-radius:50%;width:17px;height:17px;font-size:10px;cursor:pointer;line-height:1;padding:0;display:flex;align-items:center;justify-content:center">✕</button>
     </div>`
  ).join('');

  const photoSection = `
    <div class="fg">
      <label>Photo bannière</label>
      <div style="display:flex;gap:6px;margin-bottom:6px">
        <button type="button" id="spt-url"
          style="background:${urlTabActive ? 'var(--teal)' : 'var(--c2)'};color:${urlTabActive ? '#fff' : 'var(--ink3)'};border:1.5px solid ${urlTabActive ? 'var(--teal)' : 'var(--c3)'};border-radius:7px;padding:5px 12px;font-size:12px;font-weight:700;cursor:pointer">
          🔗 URL</button>
        <button type="button" id="spt-file"
          style="background:${urlTabActive ? 'var(--c2)' : 'var(--teal)'};color:${urlTabActive ? 'var(--ink3)' : '#fff'};border:1.5px solid ${urlTabActive ? 'var(--c3)' : 'var(--teal)'};border-radius:7px;padding:5px 12px;font-size:12px;font-weight:700;cursor:pointer">
          📁 Fichier</button>
      </div>
      <div id="sp-url-sec" style="display:${urlTabActive ? 'block' : 'none'}">
        <input type="url" id="sm-photo" value="${_esc(photo)}" placeholder="https://…" autocomplete="off">
      </div>
      <div id="sp-file-sec" style="display:${urlTabActive ? 'none' : 'block'}">
        <input type="file" id="sm-photo-file" accept="image/*" style="width:100%;padding:6px 0;font-size:12px;cursor:pointer">
      </div>
      <img id="sm-photo-preview" class="ip" src="${_esc(photoPreview)}"
           style="${showPreview ? 'display:block' : 'display:none'}" alt="aperçu"
           onerror="this.style.display='none'">
    </div>
    <div class="fg">
      <label>Photos supplémentaires <span style="font-size:10px;font-weight:400;color:var(--ink4);text-transform:none">— carousel dans Mes Destinations</span></label>
      <input type="file" id="sm-photos-extra" accept="image/*" multiple style="width:100%;padding:6px 0;font-size:12px;cursor:pointer">
      <div id="sm-extra-thumbs" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px">${extraThumbsHtml}</div>
    </div>`;

  return `
    <h3 style="font-size:18px;font-weight:800;margin-bottom:16px">
      ${isEdit ? '✎ Modifier la sortie' : '🎯 Nouvelle sortie'}
    </h3>

    <div class="fg">
      <label>Type</label>
      <div class="t-row" id="m-types">${typePills}</div>
    </div>

    <div class="fg">
      <label>Nom de la sortie</label>
      <input type="text" id="sm-name" value="${_esc(name)}"
             placeholder="Randonnée en forêt, Musée d'Orsay…" autocomplete="off">
    </div>

    <div class="fg">
      <label>Lieu <span style="font-weight:400;color:var(--ink4);text-transform:none;font-size:10px">— rechercher ou cliquer sur la carte</span></label>
      <div style="display:flex;gap:6px;margin-bottom:6px">
        <input type="text" id="sm-search" placeholder="Chercher un lieu…" autocomplete="off" style="flex:1;min-width:0">
        <button type="button" id="sm-search-btn" class="bc" style="padding:6px 10px;white-space:nowrap">🔍</button>
        <button type="button" id="sm-locate" class="bc" style="padding:6px 10px;white-space:nowrap" title="Ma position">🎯</button>
      </div>
      <div id="sm-map"></div>
      <div style="font-size:10px;color:var(--ink4);margin-top:4px">📌 <span id="sm-coords">${_esc(coordsText)}</span></div>
    </div>

    <div class="fg">
      <label>Nom du lieu / destination</label>
      <input type="text" id="sm-dest" value="${_esc(destination)}"
             placeholder="Forêt de Fontainebleau…" autocomplete="off">
    </div>

    <div class="fg">
      <label>Dates</label>
      <div id="sm-dp"></div>
    </div>
    <div class="fg">
      <label>Heure de début</label>
      <input type="time" id="sm-time" value="${_esc(pin.time || '')}" autocomplete="off">
    </div>

    <div class="fg">
      <label>Type de point</label>
      <div class="t-row" id="sm-pin-types">${pinTypePills}</div>
    </div>

    <div class="fg">
      <label>Description / notes</label>
      <textarea id="sm-desc" rows="3" placeholder="Notes sur cette sortie…">${_esc(pin.description || '')}</textarea>
    </div>

    <div class="fg">
      <label>Avec qui ?</label>
      <div class="comp-list" id="sm-comp-list">${_compsListHtml(_sortieComps)}</div>
      <div class="comp-add-row" style="margin-top:6px">
        <input type="text" id="sm-comp-input" placeholder="Prénom ou nom…" autocomplete="off">
        <button class="comp-add-btn" id="sm-comp-add">Ajouter</button>
      </div>
      <div id="sm-comp-suggest">${_compSuggestChipsHtml(_sortieComps)}</div>
    </div>

    <div class="fg-row-2">
      <div class="fg">
        <label>Météo</label>
        <div class="sw-picker" id="sm-weather-picker">${weatherHtml}</div>
      </div>
      <div class="fg">
        <label>Coût (€)</label>
        <input type="number" id="sm-cost" value="${pin.cost || ''}" min="0" step="0.01" placeholder="0.00">
      </div>
    </div>

    ${photoSection}

    <div class="fg">
      <label>Trace GPX <span style="font-size:10px;font-weight:400;color:var(--ink4);text-transform:none">— optionnel</span></label>
      <div id="sm-gpx-exists" style="display:${pin.gpxTrackId ? 'block' : 'none'}">
        <div id="sm-gpx-stats-display" style="display:flex;flex-wrap:wrap;gap:4px;padding:8px 10px;background:var(--c2);border:1px solid var(--c3);border-radius:8px;margin-bottom:6px">
          ${_sortieGpxStats ? (() => {
              const s = _sortieGpxStats;
              const dist = s.distanceM >= 1000 ? (s.distanceM/1000).toFixed(1)+' km' : s.distanceM+' m';
              const h = s.durationSecs ? Math.floor(s.durationSecs/3600) : 0;
              const m = s.durationSecs ? Math.round((s.durationSecs%3600)/60) : 0;
              const dur = s.durationSecs ? (h > 0 ? h+'h'+(m+'').padStart(2,'0') : m+' min') : '';
              return [
                `📏 ${dist}`,
                s.elevGain ? `↑ ${s.elevGain} m` : '',
                s.elevLoss ? `↓ ${s.elevLoss} m` : '',
                dur        ? `⏱ ${dur}` : '',
                s.speedAvgKph ? `⚡ ${s.speedAvgKph} km/h` : '',
              ].filter(Boolean).map(t => `<span style="background:#e0f2fe;color:#0284c7;border:1px solid #7dd3fc;border-radius:5px;padding:2px 7px;font-size:10px;font-weight:700">${t}</span>`).join('');
            })() : ''}
        </div>
        <button type="button" id="sm-gpx-del" style="width:100%;background:none;border:1.5px solid var(--coral);color:var(--coral);border-radius:7px;padding:5px;font-size:11px;font-weight:700;cursor:pointer;font-family:var(--fn)">🗑 Supprimer la trace GPX</button>
      </div>
      <div id="sm-gpx-upload" style="display:${pin.gpxTrackId ? 'none' : 'block'}">
        <input type="file" id="sm-gpx-file" accept=".gpx" style="width:100%;font-size:12px;cursor:pointer;padding:4px 0">
        <div id="sm-gpx-preview" style="display:none;flex-wrap:wrap;gap:4px;padding:8px 10px;background:var(--c2);border:1px solid var(--c3);border-radius:8px;margin-top:6px"></div>
      </div>
    </div>

    <div class="ma">
      ${isEdit ? `<button class="bd" id="sm-delete">🗑 Supprimer</button>` : ''}
      <button class="bc" id="sm-cancel">Annuler</button>
      <button class="bs" id="sm-save">${isEdit ? 'Enregistrer' : 'Créer la sortie'}</button>
    </div>
  `;
}

function _initSortieModalListeners(trip) {
  // Type pill — switching away from sortie
  document.getElementById('m-types')?.addEventListener('click', e => {
    const pill = e.target.closest('[data-modal-type]');
    if (!pill) return;
    const newType = pill.dataset.modalType;
    if (newType === 'sortie') return;
    _cleanupSortieModalMap();
    _editingId   = null;   // don't try to overwrite the sortie
    _modalType   = newType;
    _modalComps  = [];
    _modalStatus = 'planning';
    _modalColor  = '#0d9488';
    _photoMode   = 'url';
    _photoBase64 = null;
    showModal(_buildModalHtml(null));
    _initModalListeners(null);
  });

  // Pin type pills
  document.getElementById('sm-pin-types')?.addEventListener('click', e => {
    const pill = e.target.closest('[data-sortie-pin-type]');
    if (!pill) return;
    _sortiePinType = pill.dataset.sortiePinType;
    const et = getEventTypes();
    document.querySelectorAll('#sm-pin-types [data-sortie-pin-type]').forEach(p => {
      const key  = p.dataset.sortiePinType;
      const info = et.find(x => x.key === key) || et[0];
      const sel  = key === _sortiePinType;
      p.classList.toggle('sel', sel);
      p.style.background  = sel ? info.color : '';
      p.style.borderColor = sel ? info.color : '';
      p.style.color       = sel ? '#fff'     : '';
    });
  });

  // Weather picker
  document.getElementById('sm-weather-picker')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-sortie-weather]');
    if (!btn) return;
    const w = btn.dataset.sortieWeather;
    _sortieWeather = _sortieWeather === w ? null : w;
    document.querySelectorAll('#sm-weather-picker [data-sortie-weather]').forEach(b => {
      b.classList.toggle('sel', b.dataset.sortieWeather === _sortieWeather);
    });
  });

  // Photo tabs
  document.getElementById('spt-url')?.addEventListener('click', () => {
    _sortiePhotoMode = 'url';
    _sortiePhotoBase64 = null;
    document.getElementById('sp-url-sec').style.display  = 'block';
    document.getElementById('sp-file-sec').style.display = 'none';
    const btn = document.getElementById('spt-url');
    const btn2 = document.getElementById('spt-file');
    if (btn)  { btn.style.background = 'var(--teal)'; btn.style.color = '#fff'; btn.style.borderColor = 'var(--teal)'; }
    if (btn2) { btn2.style.background = 'var(--c2)'; btn2.style.color = 'var(--ink3)'; btn2.style.borderColor = 'var(--c3)'; }
    const url = document.getElementById('sm-photo')?.value.trim() || '';
    const prev = document.getElementById('sm-photo-preview');
    if (prev) { prev.src = url; prev.style.display = url ? 'block' : 'none'; }
  });

  document.getElementById('spt-file')?.addEventListener('click', () => {
    _sortiePhotoMode = 'file';
    document.getElementById('sp-url-sec').style.display  = 'none';
    document.getElementById('sp-file-sec').style.display = 'block';
    const btn = document.getElementById('spt-file');
    const btn2 = document.getElementById('spt-url');
    if (btn)  { btn.style.background = 'var(--teal)'; btn.style.color = '#fff'; btn.style.borderColor = 'var(--teal)'; }
    if (btn2) { btn2.style.background = 'var(--c2)'; btn2.style.color = 'var(--ink3)'; btn2.style.borderColor = 'var(--c3)'; }
    const prev = document.getElementById('sm-photo-preview');
    if (prev && _sortiePhotoBase64) { prev.src = _sortiePhotoBase64; prev.style.display = 'block'; }
    else if (prev) prev.style.display = 'none';
  });

  document.getElementById('sm-photo')?.addEventListener('input', e => {
    if (_sortiePhotoMode !== 'url') return;
    const url  = e.target.value.trim();
    const prev = document.getElementById('sm-photo-preview');
    if (prev) { prev.src = url; prev.style.display = url ? 'block' : 'none'; }
  });

  document.getElementById('sm-photo-file')?.addEventListener('change', ev => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async e => {
      // Photo réduite à 2000 px (v252) : avant, l'original (souvent 3–8 Mo) allait tel
      // quel dans le stockage local. Format illisible (HEIC…) → original gardé.
      _sortiePhotoBase64 = (await compressPhotoDataUrl(e.target.result, 2000, 0.88)) || e.target.result;
      const prev = document.getElementById('sm-photo-preview');
      if (prev) { prev.src = _sortiePhotoBase64; prev.style.display = 'block'; }
    };
    reader.readAsDataURL(file);
  });

  document.getElementById('sm-photos-extra')?.addEventListener('change', async ev => {
    const files = Array.from(ev.target.files || []);
    for (const file of files) {
      const b64 = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload  = e => resolve(e.target.result);
        r.onerror = reject;
        r.readAsDataURL(file);
      });
      _sortieExtraPhotos.push({ url: (await compressPhotoDataUrl(b64, 2000, 0.88)) || b64 });
    }
    ev.target.value = '';
    _renderExtraThumbs();
  });

  document.getElementById('sm-extra-thumbs')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-rm-extra]');
    if (!btn) return;
    _sortieExtraPhotos.splice(parseInt(btn.dataset.rmExtra), 1);
    _renderExtraThumbs();
  });

  // Companions
  const sortieCompInput = document.getElementById('sm-comp-input');
  const addSortieComp = (presetName) => {
    const name = presetName || sortieCompInput?.value.trim();
    if (!name) return;
    _sortieComps.push({ id: 'c_' + uid(), name, color: _compColor(_sortieComps.length) });
    if (sortieCompInput) sortieCompInput.value = '';
    _refreshSortieCompList();
    sortieCompInput?.focus();
  };
  document.getElementById('sm-comp-add')?.addEventListener('click', () => addSortieComp());
  sortieCompInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); addSortieComp(); }
  });
  sortieCompInput?.addEventListener('input', () => {
    const suggest = document.getElementById('sm-comp-suggest');
    if (suggest) suggest.innerHTML = _compSuggestChipsHtml(_sortieComps, sortieCompInput.value);
  });
  document.getElementById('sm-comp-suggest')?.addEventListener('click', e => {
    const chip = e.target.closest('[data-action="add-suggested-comp"]');
    if (chip) addSortieComp(chip.dataset.name);
  });
  document.getElementById('sm-comp-list')?.addEventListener('click', e => {
    const rmBtn = e.target.closest('[data-remove-comp]');
    if (rmBtn) {
      _sortieComps.splice(parseInt(rmBtn.dataset.removeComp, 10), 1);
      _refreshSortieCompList();
      return;
    }
    const lbl = e.target.closest('[data-rename-comp]');
    if (lbl) _startInlineSortieCompRename(parseInt(lbl.dataset.renameComp, 10));
  });

  // Date picker
  const _pin = trip?.pin || {};
  dpInit('sm-dp', _pin.date || trip?.startDate || null, _pin.endDate || trip?.endDate || null);

  // GPX file upload
  document.getElementById('sm-gpx-file')?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { parseGpx, computeGpxStats } = await import('./gpx.js');
      const text        = await file.text();
      const { tracks }  = parseGpx(text);
      if (!tracks.length || !tracks[0].points.length) { notify('Fichier GPX invalide ou vide', '⚠️'); return; }
      const points      = tracks[0].points;
      const stats       = computeGpxStats(points);
      _sortieGpxTrack   = { id: 'gpx_' + uid(), name: file.name.replace(/\.gpx$/i, ''), color: '#e85d3e', points, importedAt: new Date().toISOString() };
      _sortieGpxStats   = stats;
      const preview     = document.getElementById('sm-gpx-preview');
      if (preview) {
        const dist = stats.distanceM >= 1000 ? (stats.distanceM/1000).toFixed(1)+' km' : stats.distanceM+' m';
        const h = stats.durationSecs ? Math.floor(stats.durationSecs/3600) : 0;
        const m = stats.durationSecs ? Math.round((stats.durationSecs%3600)/60) : 0;
        preview.innerHTML = [
          `📏 ${dist}`,
          stats.elevGain ? `↑ ${stats.elevGain} m` : '',
          stats.elevLoss ? `↓ ${stats.elevLoss} m` : '',
          stats.durationSecs ? `⏱ ${h > 0 ? h+'h'+(m+'').padStart(2,'0') : m+' min'}` : '',
          stats.speedAvgKph  ? `⚡ ${stats.speedAvgKph} km/h` : '',
        ].filter(Boolean).map(t => `<span style="background:#e0f2fe;color:#0284c7;border:1px solid #7dd3fc;border-radius:5px;padding:2px 7px;font-size:10px;font-weight:700">${t}</span>`).join('');
        preview.style.display = 'flex';
      }
      e.target.style.display = 'none';
      notify('Trace GPX chargée !', '✅');
    } catch (_) { notify('Impossible de lire le fichier GPX', '⚠️'); }
  });

  // Delete existing GPX
  document.getElementById('sm-gpx-del')?.addEventListener('click', () => {
    _sortieGpxDeleted = true;
    _sortieGpxStats   = null;
    _sortieGpxTrack   = null;
    const exists = document.getElementById('sm-gpx-exists');
    const upload = document.getElementById('sm-gpx-upload');
    if (exists) exists.style.display = 'none';
    if (upload) upload.style.display = 'block';
  });

  // Save / cancel / delete
  document.getElementById('sm-save')?.addEventListener('click', _handleSortieSave);
  document.getElementById('sm-cancel')?.addEventListener('click', () => { _cleanupSortieModalMap(); closeModal(); });
  document.getElementById('sm-delete')?.addEventListener('click', _handleDelete);

  // Carte de choix du lieu (MapLibre, v252 — Leaflet n'est plus utilisé nulle part)
  _initSortieModalMap();
}

async function _initSortieModalMap() {
  const container = document.getElementById('sm-map');
  if (!container) return;
  _cleanupSortieModalMap();
  const seq = _sortieMapSeq;
  const setPos = (la, ln) => { _sortieLat = la; _sortieLng = ln; _updateSortieCoordDisplay(); };
  try {
    const picker = await createPickerMap(container, { lat: _sortieLat, lng: _sortieLng, onPick: setPos });
    if (seq !== _sortieMapSeq || !container.isConnected) { picker.destroy(); return; }
    _sortieModalMap = picker;
  } catch (e) {
    console.warn('[home] sortie modal map error', e);
    container.innerHTML = '<div class="sm-map-off">Carte indisponible (hors-ligne ?) — recherchez le lieu ci-dessus</div>';
  }

  // Recherche d'un lieu (Nominatim)
  const searchBtn = document.getElementById('sm-search-btn');
  const searchIn  = document.getElementById('sm-search');
  const doSearch = async () => {
    const q = searchIn?.value.trim();
    if (!q) return;
    try {
      const res  = await fetch(`https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=fr`);
      const data = await res.json();
      if (data.length > 0) {
        setPos(parseFloat(data[0].lat), parseFloat(data[0].lon));
        _sortieModalMap?.setPoint(_sortieLat, _sortieLng, 13);
        const destInput = document.getElementById('sm-dest');
        if (destInput && !destInput.value.trim()) destInput.value = q;
      } else {
        notify('Lieu introuvable.', '⚠️');
      }
    } catch (_) {
      notify('Erreur de géocodage.', '⚠️');
    }
  };
  searchBtn?.addEventListener('click', doSearch);
  searchIn?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSearch(); } });

  // Ma position
  document.getElementById('sm-locate')?.addEventListener('click', () => {
    if (!navigator.geolocation) { notify('Position indisponible', '⚠️'); return; }
    navigator.geolocation.getCurrentPosition(
      p => { setPos(p.coords.latitude, p.coords.longitude); _sortieModalMap?.setPoint(_sortieLat, _sortieLng, 14); },
      () => notify('Position refusée ou indisponible', '⚠️'),
      { enableHighAccuracy: true, timeout: 10000 });
  });
}

async function _handleSortieSave() {
  const name = (document.getElementById('sm-name')?.value || '').trim();
  if (!name) {
    notify('Veuillez saisir un nom de sortie.', '⚠️');
    document.getElementById('sm-name')?.focus();
    return;
  }
  // Double tap pendant la recherche du pays (jusqu'à 6 s) : une seule sortie créée (v247)
  const saveBtn = document.getElementById('sm-save');
  if (saveBtn?.disabled) return;
  if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = 'Enregistrement…'; }

  const { start: startDate, end: rawEnd } = dpGetDates();
  const endDate = rawEnd || startDate;
  const time    = (document.getElementById('sm-time')?.value || '').trim();
  const description = (document.getElementById('sm-desc')?.value || '').trim();
  const cost        = parseFloat(document.getElementById('sm-cost')?.value || '0') || 0;
  const destination = (document.getElementById('sm-dest')?.value || '').trim();

  let photo;
  if (_sortiePhotoMode === 'file' && _sortiePhotoBase64) {
    photo = _sortiePhotoBase64;
  } else {
    photo = (document.getElementById('sm-photo')?.value || '').trim();
  }

  // Build photos array: banner first, then carousel extras
  const photos = [];
  if (photo) photos.push({ url: photo });
  photos.push(..._sortieExtraPhotos);

  const _existingTrip = _editingId ? getTrip(_editingId) : null;
  const _existingPin  = _existingTrip?.pin || {};

  // Reverse-geocode the pin position to get the country flag emoji so MyMap
  // can assign the correct country color. Skipped when editing without moving
  // the pin (reuses the existing flag) — on a slow/flaky mobile connection this
  // fetch had no timeout, so editing a sortie's name/date/notes could appear to
  // hang indefinitely on "Enregistrer" while waiting on a network call that
  // wasn't even needed since the location never changed.
  const _locationUnchanged = _existingTrip &&
    _existingPin.lat === _sortieLat && _existingPin.lng === _sortieLng;

  let flag = _locationUnchanged ? (_existingTrip.flag || '🎯') : '🎯';
  // Pays du PIN (v252) : comme pour les événements d'un voyage — avant, une sortie
  // n'avait que trip.flag, donc pas de couleur de pays sur la carte ni de tampon pays
  let country = _locationUnchanged && _existingPin.countryCode
    ? { code: _existingPin.countryCode, flag: _existingPin.countryFlag } : null;
  if ((!_locationUnchanged || !country) && _sortieLat != null && _sortieLng != null) {
    const geo = await reverseGeocodeCountry(_sortieLat, _sortieLng);
    if (geo) { flag = geo.flag; country = geo; }
    // Fenêtre fermée (glissée vers le bas…) pendant la recherche : rien n'est enregistré
    if (!document.getElementById('sm-save') || !document.getElementById('modal-overlay')?.classList.contains('open')) return;
  }
  _cleanupSortieModalMap();

  // GPX — resolve final state (new upload / existing / deleted). gpx.js is only
  // loaded here, on demand, when this save actually touches a GPX track.
  let finalGpxTrackId   = _existingPin.gpxTrackId  || null;
  let finalGpxStats     = _existingPin.gpxStats    || null;
  let finalGpxPoints    = _existingPin.gpxPoints   || null;
  const _gpxMod = (_sortieGpxDeleted || _sortieGpxTrack) ? await import('./gpx.js') : null;
  if (_sortieGpxDeleted) {
    if (finalGpxTrackId && _editingId) _gpxMod.removeLocalGpxTrack(_editingId, finalGpxTrackId);
    finalGpxTrackId = null; finalGpxStats = null; finalGpxPoints = null;
  }
  if (_sortieGpxTrack) {
    finalGpxTrackId = _sortieGpxTrack.id;
    finalGpxStats   = _sortieGpxStats;
    const step      = Math.max(1, Math.floor(_sortieGpxTrack.points.length / 300));
    finalGpxPoints  = _sortieGpxTrack.points.filter((_, i) => i % step === 0);
  }

  // On repart du PIN existant (v252) : avant, il était remplacé en entier et tout champ
  // hors de cette liste (pays, carnet…) disparaissait à chaque modification
  const pin = {
    ..._existingPin,
    lat:         _sortieLat,
    lng:         _sortieLng,
    pinType:     _sortiePinType,
    date:        startDate,
    time,
    description,
    weather:     _sortieWeather,
    cost,
    currency:    'EUR',
  };
  if (endDate && endDate !== startDate) pin.endDate = endDate; else delete pin.endDate;
  if (country?.code) { pin.countryCode = country.code; pin.countryFlag = country.flag; }
  else if (!_locationUnchanged) { delete pin.countryCode; delete pin.countryFlag; }
  if (finalGpxTrackId) {
    pin.gpxTrackId = finalGpxTrackId;
    pin.gpxStats   = finalGpxStats;
    pin.gpxPoints  = finalGpxPoints;
  } else { delete pin.gpxTrackId; delete pin.gpxStats; delete pin.gpxPoints; }

  const data = {
    name,
    destination,
    photo,
    photos,
    color:     '#d97706',
    flag,
    type:      'sortie',
    status:    'done',
    startDate,
    endDate:   endDate || startDate,
    pin,
    companions: _sortieComps,
    multiCountry: false,
  };

  if (_editingId) {
    updateTrip(_editingId, data);
    if (_sortieGpxTrack) _gpxMod.saveLocalGpxTrack(_editingId, _sortieGpxTrack);
    notify('Sortie mise à jour !', '✅');
  } else {
    const newTrip = addTrip(data);
    if (_sortieGpxTrack) _gpxMod.saveLocalGpxTrack(newTrip.id, _sortieGpxTrack);
    notify('Sortie créée !', '✅');
  }

  closeModal();
  renderHome(_currentFilter);
}

// ── Modal: build HTML ──────────────────────────────────────────────────────────

function _buildModalHtml(trip) {
  const name         = trip?.name         || '';
  const destination  = trip?.destination  || '';
  const photo        = trip?.photo        || '';
  const status       = trip?.status       || 'done';

  // Color swatches (using class names from CSS: .col-opts, .col-o, .sel)
  const colors = ['#0d9488','#7c3aed','#e85d3e','#d97706','#db2777','#0284c7','#16a34a'];
  const colorSwatches = colors.map(c =>
    `<div class="col-o${c === _modalColor ? ' sel' : ''}"
          style="background:${c}"
          data-modal-color="${c}"
          title="${c}"></div>`
  ).join('');

  // Type pills (using class names: .t-row, .tp, .sel)
  const typePills = Object.entries(TRIP_TYPES).map(([key, t]) => {
    const isSel = _modalType === key;
    return `<button class="tp${isSel ? ' sel' : ''}"
                    style="${isSel ? `background:${t.color};border-color:${t.color};color:#fff` : ''}"
                    data-modal-type="${key}">${t.icon} ${t.label}</button>`;
  }).join('');

  // Status pills — Réalisé left, En planification right
  const statuses = [
    { key: 'done',     label: '✅ Réalisé' },
    { key: 'planning', label: '📝 En planification' },
  ];
  const statusPills = statuses.map(s => {
    const isSel = _modalStatus === s.key;
    const col   = s.key === 'done' ? '#16a34a' : '#0284c7';
    return `<button class="tp${isSel ? ' sel' : ''}"
                    style="${isSel ? `background:${col};border-color:${col};color:#fff` : ''}"
                    data-modal-status="${s.key}">${s.label}</button>`;
  }).join('');

  const isEdit = _editingId !== null;

  // Photo section — tabs for URL vs file
  const urlTabActive  = _photoMode === 'url';
  const fileTabActive = _photoMode === 'file';

  const photoPreviewSrc = urlTabActive ? photo : (_photoBase64 || '');
  const showPreview     = urlTabActive ? !!photo : !!_photoBase64;

  const photoSection = `
    <div class="fg">
      <label>Photo</label>
      <div style="display:flex;gap:6px;margin-bottom:6px">
        <button type="button" id="photo-tab-url"
          style="background:${urlTabActive ? 'var(--teal)' : 'var(--c2)'};color:${urlTabActive ? '#fff' : 'var(--ink3)'};border:1.5px solid ${urlTabActive ? 'var(--teal)' : 'var(--c3)'};border-radius:7px;padding:5px 12px;font-size:12px;font-weight:700;cursor:pointer">
          🔗 URL
        </button>
        <button type="button" id="photo-tab-file"
          style="background:${fileTabActive ? 'var(--teal)' : 'var(--c2)'};color:${fileTabActive ? '#fff' : 'var(--ink3)'};border:1.5px solid ${fileTabActive ? 'var(--teal)' : 'var(--c3)'};border-radius:7px;padding:5px 12px;font-size:12px;font-weight:700;cursor:pointer">
          📁 Fichier
        </button>
      </div>
      <div id="photo-url-section" style="display:${urlTabActive ? 'block' : 'none'}">
        <input type="url" id="m-photo" value="${_esc(photo)}"
               placeholder="https://…" autocomplete="off">
      </div>
      <div id="photo-file-section" style="display:${fileTabActive ? 'block' : 'none'}">
        <input type="file" id="m-photo-file" accept="image/*"
               style="width:100%;padding:6px 0;font-size:12px;cursor:pointer">
      </div>
      <img id="m-photo-preview" class="ip"
           src="${_esc(photoPreviewSrc)}"
           style="${showPreview ? 'display:block' : 'display:none'}"
           alt="aperçu"
           onerror="this.style.display='none'">
    </div>`;

  return `
    <h3 style="font-size:18px;font-weight:800;margin-bottom:16px">
      ${isEdit ? '✎ Modifier le voyage' : '＋ Nouveau voyage'}
    </h3>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:0 14px">
      <div class="fg" style="grid-column:1/-1">
        <label>Nom du voyage</label>
        <input type="text" id="m-name" value="${_esc(name)}"
               placeholder="Mon beau voyage…" autocomplete="off">
      </div>
      <div class="fg" style="grid-column:1/-1">
        <label>Destination</label>
        <input type="text" id="m-dest" value="${_esc(destination)}"
               placeholder="Paris, Tokyo…" autocomplete="off">
      </div>
    </div>

    ${photoSection}

    <div class="fg">
      <label>Couleur</label>
      <div class="col-opts" id="m-colors">${colorSwatches}</div>
    </div>

    <div class="fg">
      <label>Type de voyage</label>
      <div class="t-row" id="m-types">${typePills}</div>
    </div>

    <div class="fg">
      <label>Statut</label>
      <div class="t-row" id="m-statuses">${statusPills}</div>
    </div>

    <div class="fg">
      <label>Dates</label>
      <div id="m-dp"></div>
    </div>

    <div class="fg">
      <label>Compagnons de voyage</label>
      <div class="comp-list" id="m-comp-list">${_compsListHtml()}</div>
      <div class="comp-add-row" style="margin-top:6px">
        <input type="text" id="m-comp-input" placeholder="Prénom ou nom…" autocomplete="off">
        <button class="comp-add-btn" id="m-comp-add">Ajouter</button>
      </div>
      <div id="m-comp-suggest">${_compSuggestChipsHtml(_modalComps)}</div>
    </div>

    <div class="ma">
      <button class="bc" id="m-cancel">Annuler</button>
      <button class="bs" id="m-save">${isEdit ? 'Enregistrer' : 'Créer le voyage'}</button>
    </div>
  `;
}

// ── Modal: open ────────────────────────────────────────────────────────────────

export function openEditTripModal(id = null, presetType = null) {
  _editingId = id;
  const trip = id ? getTrips().find(t => t.id === id) : null;

  // Apply preset type when creating new (not editing existing)
  if (!trip && presetType) _modalType = presetType;

  // Sortie gets its own dedicated form
  if (trip?.type === 'sortie' || (!trip && _modalType === 'sortie')) {
    _modalType = 'sortie';
    showModal(_buildSortieModalHtml(trip), { onClose: _cleanupSortieModalMap, fullscreenMobile: true });
    _initSortieModalListeners(trip);
    return;
  }

  // Reset photo mode state
  _photoMode   = 'url';
  _photoBase64 = null;

  // Seed module state from the trip being edited (or defaults)
  _modalComps  = trip
    ? (trip.companions || []).map(c => ({ ...c }))
    : [];
  _modalColor  = trip?.color  || '#0d9488';
  _modalType   = trip?.type   || presetType || 'voyage';
  _modalStatus = trip?.status || 'planning';

  showModal(_buildModalHtml(trip));
  _initModalListeners(trip);
}

// Expose on window so sortie.js detail view can call it without circular imports
window._openEditTripModal = openEditTripModal;
// Écran voyage v2 : bouton ⚙️ = même menu que le ⋯ des cartes de voyage
window._openTripMenu = (tripId, btn) => _openTripMenu(tripId, btn);

// ── Crop modal ────────────────────────────────────────────────────────────────

function _openCropModal(imgSrc, onCrop) {
  // Standalone overlay — deliberately NOT showModal()/closeModal(), which share a
  // single global .mbox. Opening the crop step on top of the trip create/edit modal
  // used to overwrite that modal's content, and closing it afterwards closed the
  // whole thing — silently discarding the in-progress form (name, dates, etc. typed
  // by the user) since the "Enregistrer" button was gone by the time cropping ended.
  const overlay = document.createElement('div');
  overlay.className = 'ov open';
  overlay.style.zIndex = '9500';
  overlay.innerHTML = `
    <div class="mbox">
      <button class="mc" data-crop-close type="button">✕</button>
      <h3 class="modal-title">Recadrer la photo</h3>
      <p style="font-size:12px;color:var(--ink4);margin-bottom:10px">Faites glisser l'image pour choisir la zone visible (format 16:9).</p>
      <div id="crop-frame" style="position:relative;width:100%;aspect-ratio:16/9;overflow:hidden;background:#111;border-radius:10px;cursor:grab;touch-action:none;margin-bottom:12px">
        <img id="crop-img" src="${_esc(imgSrc)}" draggable="false"
             style="position:absolute;max-width:none;max-height:none;user-select:none;pointer-events:none;top:0;left:0">
      </div>
      <button id="crop-ok" type="button" style="width:100%;background:var(--teal);color:#fff;border:none;border-radius:10px;padding:11px;font-size:14px;font-weight:700;cursor:pointer">✓ Valider ce cadrage</button>
    </div>
  `;
  document.documentElement.appendChild(overlay); // hors de body : cf. showModal (utils.js)

  const closeCrop = () => overlay.remove();
  overlay.addEventListener('click', e => { if (e.target === overlay) closeCrop(); });
  overlay.querySelector('[data-crop-close]')?.addEventListener('click', closeCrop);

  const frame = overlay.querySelector('#crop-frame');
  const img   = overlay.querySelector('#crop-img');
  let ox = 0, oy = 0, dragging = false, sx = 0, sy = 0;

  function clamp() {
    const fw = frame.clientWidth, fh = frame.clientHeight;
    const iw = img.clientWidth,   ih = img.clientHeight;
    ox = Math.min(0, Math.max(fw - iw, ox));
    oy = Math.min(0, Math.max(fh - ih, oy));
    img.style.left = ox + 'px';
    img.style.top  = oy + 'px';
  }

  img.addEventListener('load', () => {
    const fw = frame.clientWidth, fh = frame.clientHeight;
    const scale = Math.max(fw / img.naturalWidth, fh / img.naturalHeight);
    img.style.width  = Math.round(img.naturalWidth  * scale) + 'px';
    img.style.height = Math.round(img.naturalHeight * scale) + 'px';
    // Center initially
    ox = (fw - img.clientWidth)  / 2;
    oy = (fh - img.clientHeight) / 2;
    clamp();
  }, { once: true });

  frame.addEventListener('pointerdown', e => {
    dragging = true; sx = e.clientX - ox; sy = e.clientY - oy;
    frame.style.cursor = 'grabbing';
    frame.setPointerCapture(e.pointerId);
  });
  frame.addEventListener('pointermove', e => {
    if (!dragging) return;
    ox = e.clientX - sx; oy = e.clientY - sy;
    clamp();
  });
  frame.addEventListener('pointerup', () => { dragging = false; frame.style.cursor = 'grab'; });

  overlay.querySelector('#crop-ok')?.addEventListener('click', () => {
    const fw    = frame.clientWidth, fh = frame.clientHeight;
    const scale = img.clientWidth / img.naturalWidth;
    const sx2   = -ox / scale, sy2 = -oy / scale;
    const sw    = fw / scale,  sh  = fh / scale;

    function _drawAndExport(source) {
      const canvas = document.createElement('canvas');
      canvas.width  = 1200;
      canvas.height = Math.round(1200 * fh / fw);
      canvas.getContext('2d').drawImage(source, sx2, sy2, sw, sh, 0, 0, canvas.width, canvas.height);
      try {
        const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
        closeCrop();
        onCrop(dataUrl);
      } catch (_) {
        closeCrop();
        notify('Recadrage impossible pour cette URL (restriction CORS). Téléchargez d\'abord l\'image.', '⚠️');
      }
    }

    // For data URLs (base64) draw directly — no CORS issue
    if (imgSrc.startsWith('data:')) {
      _drawAndExport(img);
      return;
    }

    // For external URLs, reload with crossOrigin to allow canvas export
    const corsImg = new Image();
    corsImg.crossOrigin = 'anonymous';
    corsImg.onload  = () => _drawAndExport(corsImg);
    corsImg.onerror = () => {
      // CORS load failed — draw the already-loaded display img (may taint canvas)
      _drawAndExport(img);
    };
    // Cache-bust to force a fresh CORS-enabled request (avoids opaque cached response)
    corsImg.src = imgSrc + (imgSrc.includes('?') ? '&' : '?') + '_cv=' + Date.now();
  });
}

// ── Modal: wire up listeners ───────────────────────────────────────────────────

function _initModalListeners(trip) {
  // Date picker
  dpInit('m-dp', trip?.startDate ?? null, trip?.endDate ?? null);

  // Photo tab switching
  document.getElementById('photo-tab-url')?.addEventListener('click', () => {
    _photoMode = 'url';
    _photoBase64 = null;
    document.getElementById('photo-url-section').style.display  = 'block';
    document.getElementById('photo-file-section').style.display = 'none';
    // Update tab button styles
    document.getElementById('photo-tab-url').style.background   = 'var(--teal)';
    document.getElementById('photo-tab-url').style.color        = '#fff';
    document.getElementById('photo-tab-url').style.borderColor  = 'var(--teal)';
    document.getElementById('photo-tab-file').style.background  = 'var(--c2)';
    document.getElementById('photo-tab-file').style.color       = 'var(--ink3)';
    document.getElementById('photo-tab-file').style.borderColor = 'var(--c3)';
    // Restore URL preview
    const url     = document.getElementById('m-photo')?.value?.trim() || '';
    const preview = document.getElementById('m-photo-preview');
    if (preview) {
      preview.src          = url;
      preview.style.display = url ? 'block' : 'none';
    }
  });

  document.getElementById('photo-tab-file')?.addEventListener('click', () => {
    _photoMode = 'file';
    document.getElementById('photo-url-section').style.display  = 'none';
    document.getElementById('photo-file-section').style.display = 'block';
    // Update tab button styles
    document.getElementById('photo-tab-file').style.background  = 'var(--teal)';
    document.getElementById('photo-tab-file').style.color       = '#fff';
    document.getElementById('photo-tab-file').style.borderColor = 'var(--teal)';
    document.getElementById('photo-tab-url').style.background   = 'var(--c2)';
    document.getElementById('photo-tab-url').style.color        = 'var(--ink3)';
    document.getElementById('photo-tab-url').style.borderColor  = 'var(--c3)';
    // Show existing base64 preview if any
    const preview = document.getElementById('m-photo-preview');
    if (preview && _photoBase64) {
      preview.src          = _photoBase64;
      preview.style.display = 'block';
    } else if (preview) {
      preview.style.display = 'none';
    }
  });

  // Photo URL preview + URL crop button
  const photoInput   = document.getElementById('m-photo');
  const photoPreview = document.getElementById('m-photo-preview');
  if (photoInput && photoPreview) {
    photoInput.addEventListener('input', () => {
      if (_photoMode !== 'url') return;
      const url = photoInput.value.trim();
      if (url) {
        photoPreview.src          = url;
        photoPreview.style.display = 'block';
        photoPreview.onerror      = () => { photoPreview.style.display = 'none'; };
        // Show/create URL crop button
        let cropBtn = document.getElementById('m-url-crop-btn');
        if (!cropBtn) {
          cropBtn = document.createElement('button');
          cropBtn.id   = 'm-url-crop-btn';
          cropBtn.type = 'button';
          cropBtn.textContent = '✂ Recadrer';
          cropBtn.style.cssText = 'display:block;margin-top:6px;font-size:11px;padding:4px 10px;border-radius:6px;background:var(--c2);border:1px solid var(--c3);cursor:pointer;color:var(--ink2);font-weight:600';
          photoPreview.insertAdjacentElement('afterend', cropBtn);
        }
        cropBtn.style.display = 'block';
        cropBtn.onclick = () => {
          _openCropModal(url, cropped => {
            _photoBase64 = cropped;
            photoPreview.src = _photoBase64;
            photoPreview.style.display = 'block';
          });
        };
      } else {
        photoPreview.style.display = 'none';
        const cropBtn = document.getElementById('m-url-crop-btn');
        if (cropBtn) cropBtn.style.display = 'none';
      }
    });
  }

  // Photo file input
  // Photo file input → open crop dialog after reading
  document.getElementById('m-photo-file')?.addEventListener('change', ev => {
    const file = ev.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = e => {
      _openCropModal(e.target.result, cropped => {
        _photoBase64 = cropped;
        const preview = document.getElementById('m-photo-preview');
        if (preview) { preview.src = _photoBase64; preview.style.display = 'block'; }
        // Show a "Recadrer" button next to preview
        let btn = document.getElementById('m-crop-btn');
        if (!btn) {
          btn = document.createElement('button');
          btn.id = 'm-crop-btn';
          btn.type = 'button';
          btn.textContent = '✂ Recadrer';
          btn.style.cssText = 'margin-top:6px;font-size:11px;padding:4px 10px;border-radius:6px;background:var(--c2);border:1px solid var(--c3);cursor:pointer;color:var(--ink2);font-weight:600';
          document.getElementById('m-photo-preview')?.insertAdjacentElement('afterend', btn);
        }
        btn.onclick = () => _openCropModal(_photoBase64, cropped2 => {
          _photoBase64 = cropped2;
          const prev = document.getElementById('m-photo-preview');
          if (prev) prev.src = _photoBase64;
        });
      });
    };
    reader.readAsDataURL(file);
  });

  // Color swatches
  document.getElementById('m-colors')?.addEventListener('click', e => {
    const sw = e.target.closest('[data-modal-color]');
    if (!sw) return;
    _modalColor = sw.dataset.modalColor;
    document.querySelectorAll('#m-colors [data-modal-color]').forEach(s => {
      s.classList.toggle('sel', s.dataset.modalColor === _modalColor);
    });
  });

  // Type pills
  document.getElementById('m-types')?.addEventListener('click', e => {
    const pill = e.target.closest('[data-modal-type]');
    if (!pill) return;
    const newType = pill.dataset.modalType;

    // Switch to sortie-specific form
    if (newType === 'sortie') {
      _modalType = 'sortie';
      showModal(_buildSortieModalHtml(null), { onClose: _cleanupSortieModalMap, fullscreenMobile: true });
      _initSortieModalListeners(null);
      return;
    }

    _modalType = newType;
    document.querySelectorAll('#m-types [data-modal-type]').forEach(p => {
      const key    = p.dataset.modalType;
      const isSel  = key === _modalType;
      const tInfo  = TRIP_TYPES[key];
      p.classList.toggle('sel', isSel);
      p.style.background  = isSel ? tInfo.color : '';
      p.style.borderColor = isSel ? tInfo.color : '';
      p.style.color       = isSel ? '#fff'      : '';
    });
  });

  // Status pills
  document.getElementById('m-statuses')?.addEventListener('click', e => {
    const pill = e.target.closest('[data-modal-status]');
    if (!pill) return;
    _modalStatus = pill.dataset.modalStatus;
    const colMap = { done: '#16a34a', planning: '#0284c7' };
    document.querySelectorAll('#m-statuses [data-modal-status]').forEach(p => {
      const k     = p.dataset.modalStatus;
      const isSel = k === _modalStatus;
      const col   = colMap[k] || '#0d9488';
      p.classList.toggle('sel', isSel);
      p.style.background  = isSel ? col  : '';
      p.style.borderColor = isSel ? col  : '';
      p.style.color       = isSel ? '#fff' : '';
    });
  });

  // Add companion
  const compInput = document.getElementById('m-comp-input');
  const addCompFn = (presetName) => {
    const name = presetName || compInput?.value.trim();
    if (!name) return;
    _modalComps.push({
      id:    'c_' + uid(),
      name,
      color: _compColor(_modalComps.length),
    });
    if (compInput) compInput.value = '';
    _refreshCompList();
    compInput?.focus();
  };

  document.getElementById('m-comp-add')?.addEventListener('click', () => addCompFn());
  compInput?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); addCompFn(); }
  });
  compInput?.addEventListener('input', () => {
    const suggest = document.getElementById('m-comp-suggest');
    if (suggest) suggest.innerHTML = _compSuggestChipsHtml(_modalComps, compInput.value);
  });

  // Suggested companions (people from previous trips)
  document.getElementById('m-comp-suggest')?.addEventListener('click', e => {
    const chip = e.target.closest('[data-action="add-suggested-comp"]');
    if (chip) addCompFn(chip.dataset.name);
  });

  // Remove / rename companion (delegated)
  document.getElementById('m-comp-list')?.addEventListener('click', e => {
    const rmBtn = e.target.closest('[data-remove-comp]');
    if (rmBtn) {
      _modalComps.splice(parseInt(rmBtn.dataset.removeComp, 10), 1);
      _refreshCompList();
      return;
    }
    const lbl = e.target.closest('[data-rename-comp]');
    if (lbl) _startInlineCompRename(parseInt(lbl.dataset.renameComp, 10));
  });

  // Save
  document.getElementById('m-save')?.addEventListener('click', _handleSave);

  // Cancel
  document.getElementById('m-cancel')?.addEventListener('click', closeModal);
}

function _refreshCompList() {
  const list = document.getElementById('m-comp-list');
  if (list) list.innerHTML = _compsListHtml();
  const suggest = document.getElementById('m-comp-suggest');
  if (suggest) suggest.innerHTML = _compSuggestChipsHtml(_modalComps);
}

function _refreshSortieCompList() {
  const list = document.getElementById('sm-comp-list');
  if (list) list.innerHTML = _compsListHtml(_sortieComps);
  const suggest = document.getElementById('sm-comp-suggest');
  if (suggest) suggest.innerHTML = _compSuggestChipsHtml(_sortieComps);
}

function _startInlineCompRename(idx) {
  const lbl = document.querySelector(`.comp-name-lbl[data-rename-comp="${idx}"]`);
  if (!lbl) return;
  const current = _modalComps[idx]?.name || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.value = current;
  input.className = 'comp-rename-input';
  lbl.replaceWith(input);
  input.focus();
  input.select();
  const save = () => {
    if (_modalComps[idx]) _modalComps[idx].name = input.value.trim() || current;
    _refreshCompList();
  };
  input.addEventListener('blur', save);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.removeEventListener('blur', save); _refreshCompList(); }
  });
}

function _startInlineSortieCompRename(idx) {
  const lbl = document.querySelector(`.comp-name-lbl[data-rename-comp="${idx}"]`);
  if (!lbl) return;
  const current = _sortieComps[idx]?.name || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.value = current;
  input.className = 'comp-rename-input';
  lbl.replaceWith(input);
  input.focus();
  input.select();
  const save = () => {
    if (_sortieComps[idx]) _sortieComps[idx].name = input.value.trim() || current;
    _refreshSortieCompList();
  };
  input.addEventListener('blur', save);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.removeEventListener('blur', save); _refreshSortieCompList(); }
  });
}

// ── Modal: save / delete ───────────────────────────────────────────────────────

// ── Changement de dates d'un voyage (v245) ─────────────────────────────────────
// Le voyage glisse en bloc de l'écart de la date de début : le jour 1 reste le
// jour 1 avec tous ses événements (et son identifiant, donc dépenses et lignes de
// budget restent rattachées), les dates des hébergements suivent — sauf si seule la
// date de début change (jours ajoutés/retirés au début : chaque jour garde sa date). Allongé → jours
// vides ajoutés ; raccourci → les jours en trop sont retirés (leurs événements
// déplacés au premier/dernier jour restant ou supprimés, au choix — demandé avant d'enregistrer).
function _isoAdd(iso, n) { const d = isoToDate(iso); d.setDate(d.getDate() + n); return dateToIso(d); }
function _isoDiff(a, b) { return Math.round((isoToDate(b) - isoToDate(a)) / 86400000); }

function _replanDays(trip, newStart, newEnd, dropMode = 'delete') {
  // Pas de glissement si seule la date de début bouge (jours ajoutés/retirés AVANT)
  // ou si la nouvelle période englobe l'ancienne (jours ajoutés des deux côtés) :
  // les événements gardent leurs dates. Sinon le voyage glisse de l'écart du début.
  const startDelta = trip.startDate ? _isoDiff(trip.startDate, newStart) : 0;
  const endUnchanged = trip.endDate && trip.endDate === newEnd;
  const widened = trip.startDate && trip.endDate && newStart <= trip.startDate && newEnd >= trip.endDate;
  const shift = endUnchanged || widened ? 0 : startDelta;
  const shiftItem = it => (it.type === 'sleep' && shift)
    ? { ...it, dateFrom: it.dateFrom ? _isoAdd(it.dateFrom, shift) : it.dateFrom, dateTo: it.dateTo ? _isoAdd(it.dateTo, shift) : it.dateTo }
    : it;
  const moved = (trip.days || []).map(d => ({ ...d, date: d.date ? _isoAdd(d.date, shift) : d.date, items: (d.items || []).map(shiftItem) }));
  // 1er jour de chaque date seulement (« ＋ jour » peut créer un 2ᵉ jour à la même date)
  const byDate = new Map();
  moved.forEach(d => { if (d.date && !byDate.has(d.date)) byDate.set(d.date, d); });
  const used = new Set();
  const days = generateDays({ startDate: newStart, endDate: newEnd, destination: trip.destination }).map(nd => {
    const old = byDate.get(nd.date);
    if (!old) return nd;
    used.add(old);
    // Titre par défaut « Jour N » renuméroté (sinon il passerait pour un titre personnalisé)
    const title = /^Jour \d+$/.test((old.title || '').trim()) || !old.title ? nd.title : old.title;
    return { ...old, num: nd.num, title };
  });
  const genLen = days.length;
  // Jours en double (même date) ou sans date : gardés, à la suite — jamais « perdus »
  const inRange = d => !d.date || (d.date >= newStart && d.date <= newEnd);
  moved.filter(d => !used.has(d) && inRange(d)).forEach(d => {
    used.add(d);
    const num = days.length + 1;
    days.push({ ...d, num, title: /^Jour \d+$/.test((d.title || '').trim()) || !d.title ? `Jour ${num}` : d.title });
  });
  const dropped = moved.filter(d => !used.has(d));
  const first = days[0], last = days[genLen - 1];
  const byDay = new Map(days.filter(d => d.date).map(d => [d.date, d]));
  // Hébergement d'un jour retiré mais dont des nuits restent dans la période : ré-ancré
  // au 1er soir encore couvert, ses nuits suivantes sont gardées
  dropped.forEach(d => {
    d.items = (d.items || []).filter(it => {
      if (it.type !== 'sleep' || !it.dateTo || it.dateTo < newStart || (it.dateFrom || '') > newEnd) return true;
      const from = it.dateFrom && it.dateFrom > newStart ? it.dateFrom : newStart;
      const host = byDay.get(from);
      if (!host) return true;
      host.items = [...(host.items || []), { ...it, dateFrom: from }];
      return false;
    });
  });
  const lostItems = dropped.flatMap(d => d.items || []);
  // Jour retiré au début → ses événements vont au 1er jour ; à la fin → au dernier
  const target = {};
  dropped.forEach(d => { target[d.id] = d.date && d.date < newStart ? first : last; });
  if (dropMode === 'move' && last) {
    dropped.forEach(d => {
      const t = target[d.id];
      if (!t || !(d.items || []).length) return;
      const its = d.items.map(it => it.type === 'sleep' ? { ...it, dateFrom: t.date, dateTo: t.date } : it);
      t.items = t === first && t !== last ? [...its, ...(t.items || [])] : [...(t.items || []), ...its];
    });
  }
  // Hébergement qui déborde après la nouvelle fin : dernière nuit ramenée dans le voyage
  days.forEach(d => {
    d.items = (d.items || []).map(it => (it.type === 'sleep' && it.dateTo && it.dateTo > newEnd)
      ? { ...it, dateTo: it.dateFrom && it.dateFrom > newEnd ? it.dateFrom : newEnd } : it);
  });
  return { days, dropped, lostItems, targetId: id => target[id]?.id || null };
}

/** Petite fenêtre de choix par-dessus la fenêtre ouverte → Promise(valeur du bouton | null). */
function _askChoice(title, text, buttons) {
  return new Promise(resolve => {
    const ov = document.createElement('div');
    ov.className = 'ask-ov';
    ov.innerHTML = `<div class="ask-box hv2-modal"><h3>${_esc(title)}</h3><p>${text}</p>
      ${buttons.map(b => `<button class="ask-btn${b.cls ? ' ' + b.cls : ''}" data-v="${_esc(b.value)}">${_esc(b.label)}</button>`).join('')}</div>`;
    document.documentElement.appendChild(ov);   // hors de body (règle iOS 26)
    ov.addEventListener('click', e => {
      const b = e.target.closest('[data-v]');
      if (!b && e.target !== ov) return;
      ov.remove();
      resolve(b ? b.dataset.v : null);
    });
  });
}

async function _handleSave() {
  const name = (document.getElementById('m-name')?.value || '').trim();
  if (!name) {
    notify('Veuillez saisir un nom de voyage.', '⚠️');
    document.getElementById('m-name')?.focus();
    return;
  }

  const destination = (document.getElementById('m-dest')?.value  || '').trim();
  const { start, end: endPicked } = dpGetDates();
  const end = endPicked || start;   // une seule date choisie = voyage d'un jour (comme les sorties)

  // Resolve photo: base64 takes priority (from file upload or URL crop)
  let photo;
  if (_photoBase64) {
    photo = _photoBase64;
  } else {
    photo = (document.getElementById('m-photo')?.value || '').trim();
  }

  const data = {
    name,
    destination,
    photo,
    color:        _modalColor,
    type:         _modalType,
    status:       _modalStatus,
    startDate:    start || null,
    endDate:      end   || null,
    companions:   _modalComps,
  };

  if (_editingId) {
    // Capture old state before updating
    const existing   = getTrips().find(t => t.id === _editingId);
    const oldStart   = existing?.startDate || null;
    const oldEnd     = existing?.endDate   || null;
    const oldDays    = existing?.days      || [];
    const hadDays    = Array.isArray(existing?.days) && existing.days.length > 0;
    const oldCompIds = (existing?.companions || []).map(c => c.id);
    const dateChanged = data.startDate !== oldStart || data.endDate !== oldEnd;

    // Dates modifiées et des jours en trop contiennent des événements : demander avant
    let dropMode = 'delete';
    if (dateChanged && hadDays && data.startDate && data.endDate) {
      const { dropped, lostItems } = _replanDays(existing, data.startDate, data.endDate);
      if (lostItems.length) {
        const pub = lostItems.filter(it => it.journalData?.validated).length;
        const nums = dropped.filter(d => (d.items || []).length).map(d => d.num);
        const choice = await _askChoice('Jours retirés',
          `Le voyage est raccourci : ${lostItems.length} événement${lostItems.length > 1 ? 's' : ''} sur ${nums.length > 1 ? 'les jours' : 'le jour'} ${nums.join(', ')}${pub ? ` (dont ${pub} publié${pub > 1 ? 's' : ''})` : ''} ne tien${lostItems.length > 1 ? 'nent' : 't'} plus dans les nouvelles dates.`,
          [{ value: 'move', label: 'Les garder (premier ou dernier jour)', cls: 'ask-pri' },
           { value: 'delete', label: 'Les supprimer', cls: 'ask-del' },
           { value: 'cancel', label: 'Annuler' }]);
        if (!choice || choice === 'cancel') return;
        dropMode = choice;
      }
    }

    const updated = updateTrip(_editingId, data);

    // Revoke Firestore access for companions that were removed from a shared trip
    if (isTripShared(_editingId)) {
      const newCompIdSet = new Set(_modalComps.map(c => c.id));
      oldCompIds
        .filter(id => !newCompIdSet.has(id))
        .forEach(compId => removeSharedTripMember(_editingId, compId).catch(() => {}));
    }

    if (updated) {
      if (dateChanged && hadDays && data.startDate && data.endDate) {
        // Glissement en bloc (cf. _replanDays) — remplace l'ancienne fusion par date
        // exacte, qui vidait tout le voyage s'il était décalé (ex. d'un an)
        const { days, dropped, targetId } = _replanDays(
          // relu après la fenêtre de choix (un co-voyageur a pu ajouter des étapes entre-temps),
          // avec les ANCIENNES dates (updateTrip(data) vient de poser les nouvelles)
          { ...(getTrips().find(t => t.id === _editingId) || existing), startDate: oldStart, endDate: oldEnd },
          data.startDate, data.endDate, dropMode);
        const gone = new Set(dropped.map(d => d.id));
        const relink = arr => (arr || []).map(x => gone.has(x.dayId) ? { ...x, dayId: dropMode === 'move' ? targetId(x.dayId) : null } : x);
        const patch = { days };
        if (gone.size) {
          const fresh = getTrips().find(t => t.id === _editingId) || {};
          patch.budgetLines  = relink(fresh.budgetLines);
          patch.realExpenses = relink(fresh.realExpenses);
        }
        updateTrip(_editingId, patch);
      } else if (!hadDays) {
        // No days existed before — generate fresh if possible
        const newDays = generateDays(updated);
        if (newDays.length > 0) {
          updateTrip(_editingId, { days: newDays });
        }
      }
    }
    notify('Voyage mis à jour !', '✅');
  } else {
    // Create new trip
    const trip    = addTrip(data);
    const newDays = generateDays(trip);
    if (newDays.length > 0) {
      updateTrip(trip.id, { days: newDays });
    }
    notify('Voyage créé !', '✅');
  }

  closeModal();
  renderHome(_currentFilter);
}

function _handleDelete() {
  if (!_editingId) return;
  const trip = getTrips().find(t => t.id === _editingId);
  const name = trip?.name || 'ce voyage';

  if (!confirm(`Supprimer "${name}" ? Cette action est irréversible.`)) return;

  const id = _editingId;
  leaveSharedTrip(id); // unsubscribe listener + clean sharedTripIds (no-op if not shared)
  deleteTrip(id);
  closeModal();
  renderHome(_currentFilter);
  notify(`"${name}" supprimé.`, '🗑');
}

// ── Join a shared trip (paste link or scan QR) ──────────────────────────────────

let _joinScanStream = null;
let _joinScanRAF    = null;

/** Extract an invite token from a pasted full link, or treat the input as a raw token. */
function _extractInviteToken(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const token = new URL(trimmed).searchParams.get('invite');
    if (token) return token;
  } catch (_) { /* not a full URL — fall through to raw-token below */ }
  return trimmed;
}

async function _submitJoinLink(raw) {
  const token    = _extractInviteToken(raw);
  const statusEl = document.getElementById('join-status');
  if (!token) {
    if (statusEl) statusEl.textContent = 'Collez un lien ou un code d\'invitation valide.';
    return;
  }
  const user = getCurrentUser();
  if (!user) { notify('Connectez-vous d\'abord.', '⚠️'); return; }
  _stopJoinScan();
  sessionStorage.setItem('_pendingInvite', token);
  closeModal();
  await handlePendingInvite(user);
  // Belt-and-suspenders: handlePendingInvite() refreshes the view itself via
  // window._rerenderCurrentView, but that hook lives in app.js and depends on
  // currentScreen state we can't see from here — re-render directly since we
  // know for a fact we're still on the home screen (we just closed a modal
  // opened from it), so the newly joined trip reliably shows up immediately
  // instead of only appearing after some unrelated later re-render.
  renderHome(_currentFilter);
}

async function _loadJsQR() {
  if (window.jsQR) return window.jsQR;
  return new Promise((resolve, reject) => {
    const s   = document.createElement('script');
    s.src     = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
    s.onload  = () => resolve(window.jsQR);
    s.onerror = () => reject(new Error('Impossible de charger le lecteur QR'));
    document.head.appendChild(s);
  });
}

/**
 * Camera QR scan via jsQR (pure-JS decoder loaded on demand) rather than the
 * native BarcodeDetector API — BarcodeDetector isn't implemented in Safari/
 * iOS at all, which would leave most of this app's users (a French travel
 * app skews heavily iPhone) without any working scan option. getUserMedia
 * itself works fine in Safari/iOS PWAs, so jsQR + a polling loop over canvas
 * frames covers every browser BarcodeDetector would have, plus Safari/iOS.
 */
async function _startJoinScan() {
  const wrap   = document.getElementById('join-scan-wrap');
  const video  = document.getElementById('join-scan-video');
  if (!wrap || !video) return;

  let jsQR;
  try {
    jsQR = await _loadJsQR();
  } catch (_) {
    notify('Impossible de charger le lecteur de QR code.', '⚠️');
    return;
  }

  try {
    _joinScanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  } catch (_) {
    notify('Impossible d\'accéder à la caméra.', '⚠️');
    return;
  }

  wrap.style.display = 'block';
  video.srcObject = _joinScanStream;
  await video.play().catch(() => {});

  const canvas = document.createElement('canvas');
  const ctx    = canvas.getContext('2d', { willReadFrequently: true });

  const scan = () => {
    if (!_joinScanStream) return; // stopped
    if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth) {
      canvas.width  = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code  = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
      if (code?.data) {
        const raw   = code.data;
        const input = document.getElementById('join-link-input');
        if (input) input.value = raw;
        _stopJoinScan();
        _submitJoinLink(raw);
        return;
      }
    }
    _joinScanRAF = requestAnimationFrame(scan);
  };
  _joinScanRAF = requestAnimationFrame(scan);
}

function _stopJoinScan() {
  if (_joinScanRAF) { cancelAnimationFrame(_joinScanRAF); _joinScanRAF = null; }
  if (_joinScanStream) { _joinScanStream.getTracks().forEach(t => t.stop()); _joinScanStream = null; }
  const wrap = document.getElementById('join-scan-wrap');
  if (wrap) wrap.style.display = 'none';
}

function _openJoinTripModal() {
  showModal(`
    <button class="mc" onclick="closeModal()">✕</button>
    <h3>🔭 Rejoindre un voyage</h3>
    <p style="font-size:13px;color:var(--ink3);margin-bottom:12px">
      Collez le lien d'invitation reçu, ou scannez son QR code directement avec l'appareil photo.
    </p>
    <div class="fg">
      <label>Lien ou code d'invitation</label>
      <input type="text" id="join-link-input" placeholder="https://…">
    </div>
    <div class="fg">
      <button type="button" id="join-scan-btn"
        style="width:100%;background:var(--c2);border:1.5px solid var(--c3);border-radius:8px;padding:9px;font-size:13px;font-weight:700;cursor:pointer;color:var(--ink2)">
        📷 Scanner un QR code
      </button>
      <div id="join-scan-wrap" style="display:none;margin-top:8px">
        <video id="join-scan-video" style="width:100%;border-radius:8px;background:#000;display:block" playsinline muted></video>
        <div style="font-size:11px;color:var(--ink4);margin-top:4px;text-align:center">Visez le QR code…</div>
      </div>
    </div>
    <div id="join-status" style="font-size:12px;color:var(--coral);min-height:16px;margin-top:2px"></div>
    <div class="ma">
      <button class="bc" onclick="closeModal()">Annuler</button>
      <button class="bs" id="join-confirm-btn">Rejoindre</button>
    </div>
  `, { onClose: _stopJoinScan });

  document.getElementById('join-scan-btn')?.addEventListener('click', _startJoinScan);
  document.getElementById('join-confirm-btn')?.addEventListener('click', () => {
    _submitJoinLink(document.getElementById('join-link-input')?.value);
  });
  document.getElementById('join-link-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); _submitJoinLink(e.target.value); }
  });
}

// ── Import modal ───────────────────────────────────────────────────────────────

function _openImportModal() {
  showModal(`
    <button class="mc" onclick="closeModal()">✕</button>
    <h3>⬆ Importer des voyages</h3>
    <p style="font-size:13px;color:var(--ink3);margin-bottom:12px">
      Importez depuis un fichier <strong>JSON</strong> (voyage exporté depuis l'appli ou export Polarsteps), <strong>ZIP</strong> (export complet Polarsteps avec photos), <strong>KML</strong> (Google Earth) ou <strong>CSV</strong>.
    </p>
    <div style="margin-bottom:12px">
      <button type="button" id="imp-download-sample"
        style="background:var(--c2);border:1.5px solid var(--c3);border-radius:8px;padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;color:var(--ink3);display:inline-flex;align-items:center;gap:6px">
        📥 Exemple CSV
      </button>
    </div>
    <div class="fg">
      <label>Type de voyage (pour KML/CSV)</label>
      <div class="t-row" id="imp-types">
        <button class="tp sel" data-imp-type="voyage"  style="background:#0d9488;border-color:#0d9488;color:#fff">✈️ Voyage</button>
        <button class="tp"     data-imp-type="weekend">🏕️ Week-end</button>
        <button class="tp"     data-imp-type="sortie" >🎯 Sortie</button>
      </div>
    </div>
    <div class="fg">
      <label>Fichier JSON, ZIP, KML ou CSV</label>
      <input type="file" id="imp-file" accept=".kml,.csv,.json,.zip" class="mi"
             style="padding:8px;cursor:pointer" />
    </div>
    <div id="imp-status" style="font-size:12px;color:var(--ink4);margin-top:8px;min-height:18px"></div>
    <div class="ma">
      <button class="bc" onclick="closeModal()">Annuler</button>
      <button class="bs" id="imp-go">Importer</button>
    </div>`);

  // Sample CSV download
  document.getElementById('imp-download-sample')?.addEventListener('click', () => {
    const csvContent = [
      'name,date,lat,lng,region',
      'Reykjavik,2024-06-01,64.1355,-21.8954,Islande',
      'Akureyri,2024-06-03,65.6885,-18.1006,Islande',
    ].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = 'exemple_voyage.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  // Type selection
  let selectedType = 'voyage';
  document.getElementById('imp-types')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-imp-type]');
    if (!btn) return;
    selectedType = btn.dataset.impType;
    const types = { voyage: { color: '#0d9488' }, weekend: { color: '#7c3aed' }, sortie: { color: '#d97706' } };
    document.querySelectorAll('#imp-types [data-imp-type]').forEach(b => {
      const isSel = b.dataset.impType === selectedType;
      const col   = types[b.dataset.impType]?.color || '#0d9488';
      b.classList.toggle('sel', isSel);
      b.style.background  = isSel ? col : '';
      b.style.borderColor = isSel ? col : '';
      b.style.color       = isSel ? '#fff' : '';
    });
  });

  document.getElementById('imp-go')?.addEventListener('click', async () => {
    const fileInput = document.getElementById('imp-file');
    const file      = fileInput?.files?.[0];
    const statusEl  = document.getElementById('imp-status');
    if (!file) {
      statusEl.textContent = 'Veuillez sélectionner un fichier.';
      return;
    }

    const { importFile, importAnyZip } = await import('./import.js');

    // ZIP: Polarsteps full export with photos
    if (file.name.toLowerCase().endsWith('.zip')) {
      statusEl.style.color = '';
      statusEl.textContent = 'Lecture du ZIP…';
      try {
        const result = await importAnyZip(file, (done, total) => {
          statusEl.textContent = total > 0 ? `Traitement : ${done} / ${total}…` : 'Chargement…';
        });
        const trips = result.trips || [];
        closeModal();
        renderHome(_currentFilter);
        if (result.format === 'polarsteps') {
          const t = trips[0];
          const steps = t?.days?.reduce((n, d) => n + (d.items?.length || 0), 0) || 0;
          notify(`Polarsteps importé : ${t?.name} — ${t?.days?.length || 0} jours, ${steps} étapes`, '✅');
        } else {
          const count = trips.length;
          notify(`${count} voyage${count > 1 ? 's' : ''} importé${count > 1 ? 's' : ''}`, '✅');
        }
      } catch (err) {
        statusEl.style.color = 'var(--coral)';
        statusEl.textContent = err.message;
      }
      return;
    }

    statusEl.style.color = '';
    statusEl.textContent = 'Import en cours…';
    await importFile(file, selectedType, count => {
      closeModal();
      renderHome(_currentFilter);
    });
  });
}

// ── Trip three-dot menu ────────────────────────────────────────────────────────

function _closeTripMenu() {
  if (_openTripMenuEl) { _openTripMenuEl.remove(); _openTripMenuEl = null; }
  // Écouteurs « une fois » restés en place (menu fermé par défilement) : retirés, sinon
  // ils refermaient le menu suivant aussitôt ouvert (v247)
  document.removeEventListener('click', _closeTripMenu);
  if (_tripMenuScroll) { window.removeEventListener('scroll', _tripMenuScroll, { capture: true }); _tripMenuScroll = null; }
}
let _tripMenuScroll = null;

function _openTripMenu(tripId, btn) {
  _closeTripMenu();
  const menu = document.createElement('div');
  menu.className = 'tc-dropdown';
  menu.innerHTML = `
    <button data-tm="edit">✎ Modifier</button>
    <button data-tm="stats">📊 Statistiques</button>
    <button data-tm="share">🔗 Partager</button>
    <button data-tm="duplicate">⧉ Dupliquer</button>
    <button data-tm="export-planning">📋 Exporter Planning</button>
    <button data-tm="export-all">📦 Exporter Tout</button>
    <button data-tm="export-pdf">🖨 Exporter / Imprimer</button>
    <button data-tm="delete" style="color:var(--coral)">🗑 Supprimer</button>
  `;
  document.body.appendChild(menu);
  _openTripMenuEl = menu;

  const rect = btn.getBoundingClientRect();
  const mw   = 210;
  let left   = rect.right - mw;
  if (left < 8) left = 8;
  if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
  // Tentative position below — flip above if it would overflow viewport bottom
  menu.style.cssText = `position:fixed;top:${rect.bottom + 4}px;left:${left}px;z-index:99999;min-width:${mw}px`;
  const mh = menu.getBoundingClientRect().height;
  if (rect.bottom + 4 + mh > window.innerHeight - 8) {
    menu.style.top = Math.max(8, rect.top - mh - 4) + 'px';
  }

  menu.addEventListener('click', async e2 => {
    const btn2 = e2.target.closest('[data-tm]');
    if (!btn2) return;
    _closeTripMenu();
    const trip = getTrip(tripId);
    if (!trip) return;
    switch (btn2.dataset.tm) {
      case 'edit':
        openEditTripModal(tripId);
        break;
      case 'stats': {
        const { openTripStatsModal } = await import('./trip/tripstats.js');
        openTripStatsModal(tripId);
        break;
      }
      case 'share':
        openShareModal(tripId);
        break;
      case 'duplicate':
        _duplicateTrip(trip);
        break;
      case 'export-planning': {
        const { downloadTripPlanning } = await import('./export.js');
        downloadTripPlanning(trip);
        break;
      }
      case 'export-all': {
        notify('Préparation de l\'export…', '📦');
        try {
          const { downloadTripAll } = await import('./export.js');
          await downloadTripAll(trip);
        } catch (err) { notify(err.message, '⚠'); }
        break;
      }
      case 'export-pdf':
        _openPdfExportModal(trip);
        break;
      case 'delete': {
        const name = trip.name || 'ce voyage';
        if (!confirm(`Supprimer "${name}" ? Cette action est irréversible.`)) break;
        // If shared, notify all members/observers before cleaning up locally
        if (isTripShared(tripId)) {
          deleteOwnerSharedTrip(tripId).catch(() => {});
        } else {
          leaveSharedTrip(tripId);
        }
        deleteTrip(tripId);
        // Depuis l'écran voyage (menu ⚙️), revenir à l'accueil
        if (window.goHome) window.goHome(); else renderHome(_currentFilter);
        notify(`"${name}" supprimé.`, '🗑');
        break;
      }
    }
  });

  // Close on any scroll (once)
  const onScroll = () => _closeTripMenu();
  _tripMenuScroll = onScroll;
  window.addEventListener('scroll', onScroll, { once: true, capture: true, passive: true });

  setTimeout(() => document.addEventListener('click', _closeTripMenu, { once: true }), 0);
}

// ── PDF / Word export customization modal ─────────────────────────────────────

function _openPdfExportModal(trip) {
  let _fmt     = 'pdf';
  let _theme   = 'classic';

  const themes = [
    { key: 'classic', label: '🎨 Classique', color: '#0d9488' },
    { key: 'nature',  label: '🌿 Nature',    color: '#16a34a' },
    { key: 'warm',    label: '🌅 Chaleureux', color: '#d97706' },
    { key: 'marine',  label: '🌊 Marin',      color: '#0284c7' },
  ];

  const themePills = () => themes.map(t => {
    const sel = t.key === _theme;
    return `<button class="tp${sel ? ' sel' : ''}"
      style="${sel ? `background:${t.color};border-color:${t.color};color:#fff` : ''}"
      data-pdf-theme="${t.key}">${t.label}</button>`;
  }).join('');

  showModal(`
    <button class="mc" onclick="closeModal()">✕</button>
    <h3>🖨 Exporter le carnet</h3>

    <div class="fg">
      <label>Format de sortie</label>
      <div class="t-row" id="pdf-fmt">
        <button class="tp sel" data-pdf-fmt="pdf"
          style="background:#0d9488;border-color:#0d9488;color:#fff">📄 PDF (impression)</button>
        <button class="tp" data-pdf-fmt="word">📝 Word (.doc)</button>
      </div>
    </div>

    <div class="fg">
      <label>Sections à inclure</label>
      <div style="display:flex;flex-direction:column;gap:4px;margin-top:4px">
        <label class="s-toggle-row"><span>📅 Planning &amp; Carnet</span><input type="checkbox" data-pdf-sec="planning" checked></label>
        <label class="s-toggle-row"><span>💳 Dépenses</span><input type="checkbox" data-pdf-sec="expenses" checked></label>
        <label class="s-toggle-row"><span>💶 Budget prévisionnel</span><input type="checkbox" data-pdf-sec="budget" checked></label>
        <label class="s-toggle-row"><span>🧳 Bagages</span><input type="checkbox" data-pdf-sec="packing" checked></label>
        <label class="s-toggle-row"><span>👥 Compagnons</span><input type="checkbox" data-pdf-sec="companions" checked></label>
      </div>
    </div>

    <div class="fg">
      <label>Thème visuel</label>
      <div class="t-row" id="pdf-themes">${themePills()}</div>
    </div>

    <div class="fg">
      <label>Mise en page</label>
      <div style="display:flex;flex-direction:column;gap:4px;margin-top:4px">
        <label class="s-toggle-row"><span>📖 Page de couverture</span><input type="checkbox" id="pdf-cover" checked></label>
        <label class="s-toggle-row"><span>📑 Table des matières</span><input type="checkbox" id="pdf-toc"></label>
        <label class="s-toggle-row"><span>🎨 Fond décoratif (couverture)</span><input type="checkbox" id="pdf-decor"></label>
        <label class="s-toggle-row"><span>🖼 Photos plein-largeur</span><input type="checkbox" id="pdf-fullphotos"></label>
      </div>
    </div>

    <div class="fg">
      <label>Anecdote / citation en couverture <span style="font-weight:400;color:var(--ink4);font-size:10px">(optionnel)</span></label>
      <textarea id="pdf-anecdote" rows="2"
        placeholder="Une phrase mémorable de ce voyage…"
        style="width:100%;resize:vertical"></textarea>
    </div>

    <div class="ma">
      <button class="bc" onclick="closeModal()">Annuler</button>
      <button class="bs" id="pdf-go">✦ Générer</button>
    </div>`);

  // Format switch
  document.getElementById('pdf-fmt')?.addEventListener('click', e => {
    const b = e.target.closest('[data-pdf-fmt]');
    if (!b) return;
    _fmt = b.dataset.pdfFmt;
    document.querySelectorAll('#pdf-fmt [data-pdf-fmt]').forEach(x => {
      const s = x.dataset.pdfFmt === _fmt;
      x.classList.toggle('sel', s);
      x.style.background  = s ? '#0d9488' : '';
      x.style.borderColor = s ? '#0d9488' : '';
      x.style.color       = s ? '#fff' : '';
    });
  });

  // Theme switch
  document.getElementById('pdf-themes')?.addEventListener('click', e => {
    const b = e.target.closest('[data-pdf-theme]');
    if (!b) return;
    _theme = b.dataset.pdfTheme;
    document.querySelectorAll('#pdf-themes [data-pdf-theme]').forEach(x => {
      const t   = themes.find(t => t.key === x.dataset.pdfTheme);
      const sel = x.dataset.pdfTheme === _theme;
      x.classList.toggle('sel', sel);
      x.style.background  = sel ? t?.color : '';
      x.style.borderColor = sel ? t?.color : '';
      x.style.color       = sel ? '#fff' : '';
    });
  });

  // Generate
  document.getElementById('pdf-go')?.addEventListener('click', async () => {
    const sections = [];
    document.querySelectorAll('[data-pdf-sec]').forEach(cb => { if (cb.checked) sections.push(cb.dataset.pdfSec); });
    closeModal();
    const { exportTripCustom } = await import('./export.js');
    exportTripCustom(trip, {
      format:     _fmt,
      sections,
      theme:      _theme,
      cover:      document.getElementById('pdf-cover')?.checked      ?? true,
      toc:        document.getElementById('pdf-toc')?.checked        ?? false,
      decorBg:    document.getElementById('pdf-decor')?.checked      ?? false,
      fullPhotos: document.getElementById('pdf-fullphotos')?.checked ?? false,
      anecdote:   (document.getElementById('pdf-anecdote')?.value    || '').trim(),
    });
  });
}

function _duplicateTrip(trip) {
  const days = (trip.days || []).map(day => ({
    ...day,
    id:    'd_' + uid(),
    items: (day.items || []).map(item => ({ ...item, id: 'i_' + uid() })),
  }));
  const copy = addTrip({
    ...trip,
    id:        undefined,
    name:      (trip.name || 'Voyage') + ' (copie)',
    createdAt: undefined,
    updatedAt: undefined,
    days,
  });
  renderHome(_currentFilter);
  notify(`"${copy.name}" créé.`, '⧉');
}

// ── Export modal ──────────────────────────────────────────────────────────────

function _openExportModal() {
  const trips    = getTrips();
  const listHtml = trips.map(t => `
    <div class="exp-trip-row">
      <input type="checkbox" class="exp-cb" value="${t.id}" checked>
      <div class="exp-trip-info">
        <span class="exp-trip-lbl">${_esc(t.flag || '🌍')} ${_esc(t.name || 'Voyage')}</span>
        ${t.startDate ? `<span class="exp-trip-meta">${t.startDate.slice(0, 7)}</span>` : ''}
      </div>
    </div>`).join('');

  showModal(`
    <button class="mc" onclick="closeModal()">✕</button>
    <h3>⬇ Exporter des voyages</h3>
    <div class="fg" style="margin-bottom:10px">
      <label>Format d'export</label>
      <div class="t-row" id="exp-types">
        <button class="tp sel" data-exp-type="planning" style="background:#0d9488;border-color:#0d9488;color:#fff">📋 Planning</button>
        <button class="tp" data-exp-type="all">📦 Tout (avec photos)</button>
        <button class="tp" data-exp-type="csv">📊 CSV</button>
      </div>
    </div>
    <div class="fg">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">
        <label style="margin-bottom:0">Voyages à exporter</label>
        <button id="exp-sel-all" style="font-size:11px;font-weight:700;color:var(--teal);background:none;border:none;cursor:pointer;padding:2px 6px">Tout désélectionner</button>
      </div>
      <div id="exp-trips-list" style="max-height:260px;overflow-y:auto;border:1px solid var(--c3);border-radius:8px;padding:4px 0">
        ${listHtml || '<p style="padding:12px;font-size:12px;color:var(--ink4)">Aucun voyage</p>'}
      </div>
    </div>
    <div id="exp-status" style="font-size:12px;color:var(--ink4);margin-top:8px;min-height:18px"></div>
    <div class="ma">
      <button class="bc" onclick="closeModal()">Annuler</button>
      <button class="bs" id="exp-go">Exporter</button>
    </div>`);

  let selectedType = 'planning';
  let allSelected  = true;

  document.getElementById('exp-types')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-exp-type]');
    if (!btn) return;
    selectedType = btn.dataset.expType;
    const colors = { planning: '#0d9488', all: '#7c3aed', csv: '#d97706' };
    document.querySelectorAll('#exp-types [data-exp-type]').forEach(b => {
      const sel = b.dataset.expType === selectedType;
      const col = colors[b.dataset.expType] || '#0d9488';
      b.classList.toggle('sel', sel);
      b.style.background  = sel ? col : '';
      b.style.borderColor = sel ? col : '';
      b.style.color       = sel ? '#fff' : '';
    });
  });

  document.getElementById('exp-sel-all')?.addEventListener('click', () => {
    allSelected = !allSelected;
    document.querySelectorAll('#exp-trips-list .exp-cb').forEach(cb => { cb.checked = allSelected; });
    document.getElementById('exp-sel-all').textContent = allSelected ? 'Tout désélectionner' : 'Tout sélectionner';
  });

  document.getElementById('exp-go')?.addEventListener('click', async () => {
    const checked = [...document.querySelectorAll('#exp-trips-list .exp-cb:checked')].map(cb => cb.value);
    const statusEl = document.getElementById('exp-status');
    if (!checked.length) { statusEl.textContent = 'Sélectionnez au moins un voyage.'; return; }
    const selectedTrips = checked.map(id => getTrip(id)).filter(Boolean);

    if (selectedType === 'csv') {
      const blob = new Blob(['﻿' + _buildCsv(selectedTrips.map(_tripToCsvRow))], { type: 'text/csv;charset=utf-8' });
      const date = new Date().toISOString().slice(0, 10);
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href = url; a.download = `carnet-voyages_${date}.csv`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      closeModal();
      return;
    }

    statusEl.style.color = '';
    statusEl.textContent = 'Préparation…';
    try {
      const { downloadTripsZip } = await import('./export.js');
      await downloadTripsZip(selectedTrips, selectedType, (done, total) => {
        statusEl.textContent = `${done} / ${total} voyage${total > 1 ? 's' : ''}…`;
      });
      closeModal();
      notify(`${selectedTrips.length} voyage${selectedTrips.length > 1 ? 's' : ''} exporté${selectedTrips.length > 1 ? 's' : ''}`, '✅');
    } catch (err) {
      statusEl.style.color = 'var(--coral)';
      statusEl.textContent = err.message;
    }
  });
}
