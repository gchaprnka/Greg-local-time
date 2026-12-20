// GLT new-place alert (v2).
// Finds check-ins that are more than THRESHOLD_MILES from every earlier check-in and sends a push via ntfy.
//
// v1 re-read the whole `visits` collection every run, which burned through Firestore's free read quota
// (50,000 reads/day) and made the site and apps get "429 Quota exceeded". v2 reads only NEW visits
// (a query on `ts`) and keeps the distinct earlier locations in .state/state.json, so a quiet run costs ~1 read.
//
// It also publishes map-data.json (one entry per distinct place, with a visit count) so the map page and apps
// can read ONE static file instead of querying Firestore, no matter how many people open the map.
//
// Usage:
//   NTFY_TOPIC=... node scripts/new-place-alert.mjs
//   node scripts/new-place-alert.mjs --file visits.json [--dry]     (local test against a saved list of visits)
import fs from 'node:fs';
import path from 'node:path';

const PROJECT_ID = 'greg-local-time';
const API_KEY = 'AIzaSyAy03xmndT-oMbxrBWoKgsiJc4W_HZmspI'; // public by design (same as the website)
const THRESHOLD_MILES = 50;
const OVERLAP_MS = 15 * 60 * 1000; // re-look a little way back in case a client's clock put a visit slightly out of order
const PAGE = 200;
const STATE_FILE = process.env.STATE_FILE || '.state/state.json';
const MAP_FILE = process.env.MAP_FILE || 'map-data.json';
const LEGACY_FILE = process.env.LEGACY_STATE_FILE || '.state/last-visit.txt'; // v1 state, read once to migrate
const MAP_URL = 'https://greglocaltime.com/map.html';
const GEO_UA = 'GLT new-place alert (https://greglocaltime.com; greglocaltime@gmail.com)'; // Nominatim requires an identifying User-Agent
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const fileArg = args.includes('--file') ? args[args.indexOf('--file') + 1] : null;
const TOPIC = process.env.NTFY_TOPIC;

function haversineMiles(a, b) {
  const R = 3958.8, rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function parseDoc(doc) {
  const f = doc.fields || {};
  const num = (v) => v ? parseFloat(v.doubleValue ?? v.integerValue) : null;
  const lat = num(f.lat), lon = num(f.lon);
  const tsStr = f.ts?.timestampValue || doc.createTime || null;
  const tsMs = tsStr ? Date.parse(tsStr) : NaN;
  const createMs = doc.createTime ? Date.parse(doc.createTime) : tsMs;
  if (lat === null || lon === null || Number.isNaN(lat) || Number.isNaN(lon) || Number.isNaN(tsMs)) return null;
  return { name: doc.name || `${lat},${lon},${tsStr}`, lat, lon, city: f.city?.stringValue || '', tsMs, createMs };
}

async function api(url, options) {
  const resp = await fetch(url, options);
  if (!resp.ok) throw new Error(`Firestore ${resp.status}: ${await resp.text()}`);
  return resp.json();
}

function mockDocs() {
  const data = JSON.parse(fs.readFileSync(fileArg, 'utf8'));
  return (data.documents || data).map(parseDoc).filter(Boolean);
}

// One-time: read everything (only when there is no state file yet).
async function loadAll() {
  if (fileArg) return mockDocs();
  const all = [];
  let pageToken = null;
  do {
    const url = `${BASE}/visits?key=${API_KEY}&pageSize=300` + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const data = await api(url);
    (data.documents || []).forEach((d) => { const v = parseDoc(d); if (v) all.push(v); });
    pageToken = data.nextPageToken || null;
  } while (pageToken);
  return all;
}

// Every run: only visits whose ts is after `sinceMs`.
async function loadSince(sinceMs) {
  if (fileArg) return mockDocs().filter((v) => v.tsMs > sinceMs);
  const out = [];
  let cursor = sinceMs;
  for (let guard = 0; guard < 50; guard++) {
    const body = { structuredQuery: {
      from: [{ collectionId: 'visits' }],
      where: { fieldFilter: { field: { fieldPath: 'ts' }, op: 'GREATER_THAN', value: { timestampValue: new Date(cursor).toISOString() } } },
      orderBy: [{ field: { fieldPath: 'ts' }, direction: 'ASCENDING' }],
      limit: PAGE,
    } };
    const rows = await api(`${BASE}:runQuery?key=${API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const docs = rows.map((r) => r.document).filter(Boolean).map(parseDoc).filter(Boolean);
    out.push(...docs);
    if (docs.length < PAGE) break;
    cursor = Math.max(cursor, docs[docs.length - 1].tsMs); // next page starts after the last one seen
  }
  return out;
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeIfChanged(file, obj) {
  const text = JSON.stringify(obj) + '\n';
  let old = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch { /* none */ }
  if (old === text) return false;
  fs.mkdirSync(path.dirname(file) || '.', { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

// Reverse geocode via OpenStreetMap Nominatim (free, no key; usage policy: <=1 request/s, identifying User-Agent).
// Check-ins are rounded to 0.1 deg, so ask for city-level detail (zoom 10). Returns '' on any failure.
let lastGeoMs = 0;
async function placeName(lat, lon) {
  if (process.env.NO_GEOCODE) return '';
  const wait = lastGeoMs + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeoMs = Date.now();
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=10&accept-language=en`;
    const resp = await fetch(url, { headers: { 'User-Agent': GEO_UA }, signal: AbortSignal.timeout(10000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return formatAddress((await resp.json()).address);
  } catch (e) {
    console.log(`reverse geocode failed for ${lat},${lon}: ${e.message}`);
    return '';
  }
}
function formatAddress(a) {
  if (!a) return ''; // e.g. open ocean
  const local = a.city || a.town || a.village || a.hamlet || a.municipality || a.suburb || a.county || '';
  const region = a.state || a.region || a.province || '';
  const country = a.country_code === 'us' ? '' : (a.country || '');
  const parts = [];
  for (const x of [local, region, country]) if (x && !parts.includes(x)) parts.push(x);
  return parts.join(', ');
}

async function notify(v, nearestMiles) {
  const coords = `${v.lat.toFixed(1)}, ${v.lon.toFixed(1)}`;
  const place = v.city ? `${v.city} (${coords})` : coords;
  const detail = nearestMiles === null
    ? 'first check-in ever'
    : `${Math.round(nearestMiles)} mi from the nearest earlier check-in`;
  const body = `${place}\n${detail}`;
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${v.lat}%2C${v.lon}`; // %2C, not a comma: ntfy's Actions header splits on commas
  if (DRY || !TOPIC) { console.log(`[dry] would notify: ${body.replace('\n', ' | ')} | ${mapsUrl}`); return; }
  const send = (withButtons) => fetch(`https://ntfy.sh/${encodeURIComponent(TOPIC)}`, {
    method: 'POST',
    headers: {
      Title: 'New GLT place', Tags: 'world_map', Click: MAP_URL,
      ...(withButtons ? { Actions: `view, Google Maps, ${mapsUrl}; view, GLT map, ${MAP_URL}` } : {}),
    },
    body,
  });
  let resp = await send(true);
  if (resp.status === 400) { // a bad Actions header shouldn't block the alert: resend without buttons
    console.log(`ntfy rejected buttons: ${await resp.text()}`);
    resp = await send(false);
  }
  if (!resp.ok) throw new Error(`ntfy ${resp.status}: ${await resp.text()}`);
  console.log(`notified: ${body}`);
}

// places: Map of "lat,lon" -> { lat, lon, city, n }  (n = number of check-ins there)
function addVisit(places, v) {
  const k = `${v.lat},${v.lon}`;
  let p = places.get(k);
  if (!p) { p = { lat: v.lat, lon: v.lon, city: '', n: 0 }; places.set(k, p); }
  p.n++;
  if (v.city) p.city = v.city;
}

// Alerts if this visit is a new place (more than THRESHOLD_MILES from every earlier place), then records it.
async function check(v, places) {
  let nearest = null;
  for (const p of places.values()) {
    const d = haversineMiles([v.lat, v.lon], [p.lat, p.lon]);
    if (nearest === null || d < nearest) nearest = d;
  }
  let sent = 0;
  if (nearest === null || nearest > THRESHOLD_MILES) {
    if (!v.city) v.city = await placeName(v.lat, v.lon); // also saved into map-data.json for the map's popups
    await notify(v, nearest);
    sent = 1;
  }
  addVisit(places, v);
  return sent;
}

function toState(places, lastMs, recent) {
  return { v: 2, lastTs: new Date(lastMs).toISOString(), places: [...places.values()].map((p) => [p.lat, p.lon, p.city, p.n]), recent };
}
function fromState(state) {
  const places = new Map();
  for (const [lat, lon, city, n] of state.places) places.set(`${lat},${lon}`, { lat, lon, city, n });
  return places;
}
function toMapDoc(state) {
  const places = state.places.map(([lat, lon, city, n]) => ({ lat, lon, city, n }));
  return { updated: state.lastTs, total: places.reduce((t, p) => t + p.n, 0), places };
}
function save(state) {
  const a = writeIfChanged(STATE_FILE, state);
  const b = writeIfChanged(MAP_FILE, toMapDoc(state));
  return a || b;
}

// Reads the whole collection ONCE. Used on the first run, and to upgrade older state files.
// Visits newer than afterMs (when given) are alerted on exactly as in a normal run; older ones are only recorded.
async function bootstrap(afterMs) {
  const all = (await loadAll()).sort((a, b) => a.tsMs - b.tsMs);
  if (all.length === 0) { console.log('no visits yet'); return; }
  const places = new Map();
  let sent = 0;
  for (const v of all) {
    if (afterMs !== null && v.tsMs > afterMs) sent += await check(v, places);
    else addVisit(places, v);
  }
  const lastMs = all[all.length - 1].tsMs;
  const state = toState(places, lastMs, all.filter((v) => v.tsMs >= lastMs - OVERLAP_MS).map((v) => v.name));
  console.log(`bootstrap: ${all.length} visits -> ${places.size} distinct places; ${sent} alert(s); last ts ${state.lastTs}`);
  if (!DRY) { save(state); try { fs.unlinkSync(LEGACY_FILE); } catch { /* none */ } }
}

const state = readJson(STATE_FILE);

if (!state || state.v !== 2) {
  let afterMs = null;
  if (state && state.lastTs) afterMs = Date.parse(state.lastTs); // v1 state: carry on from where it stopped
  else {
    try { const s = fs.readFileSync(LEGACY_FILE, 'utf8').trim(); if (s) afterMs = Date.parse(s); } catch { /* none */ }
  }
  await bootstrap(afterMs);
  process.exit(0);
}

const lastMs = Date.parse(state.lastTs);
const fresh = (await loadSince(lastMs - OVERLAP_MS)).sort((a, b) => a.tsMs - b.tsMs);
const seen = new Set(state.recent || []);
const places = fromState(state);
let sent = 0, handled = 0;
for (const v of fresh) {
  if (seen.has(v.name)) continue;
  sent += await check(v, places);
  handled++;
}
const newLast = fresh.reduce((m, v) => Math.max(m, v.tsMs), lastMs);
const next = toState(places, newLast, fresh.filter((v) => v.tsMs >= newLast - OVERLAP_MS).map((v) => v.name));
console.log(`checked ${handled} new visit(s); ${sent} new-place alert(s)`);
if (!DRY) save(next);
