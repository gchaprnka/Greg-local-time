// GLT new-place alert (v2).
// Finds check-ins that are more than THRESHOLD_MILES from every earlier check-in and sends a push via ntfy.
//
// v1 re-read the whole `visits` collection every run, which burned through Firestore's free read quota
// (50,000 reads/day) and made the site and apps get "429 Quota exceeded". v2 reads only NEW visits
// (a query on `ts`) and keeps the distinct earlier locations in .state/state.json, so a quiet run costs ~1 read.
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
const LEGACY_FILE = process.env.LEGACY_STATE_FILE || '.state/last-visit.txt'; // v1 state, read once to migrate
const MAP_URL = 'https://greglocaltime.com/map.html';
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
function writeState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state) + '\n');
}

async function notify(v, nearestMiles) {
  const place = v.city || `${v.lat.toFixed(1)}, ${v.lon.toFixed(1)}`;
  const detail = nearestMiles === null
    ? 'first check-in ever'
    : `${Math.round(nearestMiles)} mi from the nearest earlier check-in`;
  const body = `${place} (${detail})`;
  if (DRY || !TOPIC) { console.log(`[dry] would notify: ${body}`); return; }
  const resp = await fetch(`https://ntfy.sh/${encodeURIComponent(TOPIC)}`, {
    method: 'POST',
    headers: { Title: 'New GLT place', Tags: 'world_map', Click: MAP_URL },
    body,
  });
  if (!resp.ok) throw new Error(`ntfy ${resp.status}: ${await resp.text()}`);
  console.log(`notified: ${body}`);
}

// Checks one visit against the distinct earlier places, alerts if it is a new place, then remembers it.
async function process_(v, points, keys) {
  let nearest = null;
  for (const p of points) {
    const d = haversineMiles([v.lat, v.lon], p);
    if (nearest === null || d < nearest) nearest = d;
  }
  let sent = 0;
  if (nearest === null || nearest > THRESHOLD_MILES) { await notify(v, nearest); sent = 1; }
  const key = `${v.lat},${v.lon}`;
  if (!keys.has(key)) { keys.add(key); points.push([v.lat, v.lon]); }
  return sent;
}

const state = readJson(STATE_FILE);

if (!state) {
  // First run of v2: read the whole collection ONCE, build the list of distinct places,
  // and (if there was v1 state) alert on anything newer than what v1 had already reported.
  const all = (await loadAll()).sort((a, b) => a.tsMs - b.tsMs);
  if (all.length === 0) { console.log('no visits yet'); process.exit(0); }
  let legacyMs = null;
  try { const s = fs.readFileSync(LEGACY_FILE, 'utf8').trim(); if (s) legacyMs = Date.parse(s); } catch { /* none */ }
  const points = [], keys = new Set();
  let sent = 0;
  for (const v of all) {
    if (legacyMs !== null && v.createMs > legacyMs) sent += await process_(v, points, keys);
    else { const k = `${v.lat},${v.lon}`; if (!keys.has(k)) { keys.add(k); points.push([v.lat, v.lon]); } }
  }
  const lastMs = all[all.length - 1].tsMs;
  const next = { lastTs: new Date(lastMs).toISOString(), points, recent: all.filter((v) => v.tsMs >= lastMs - OVERLAP_MS).map((v) => v.name) };
  console.log(`bootstrap: ${all.length} visits -> ${points.length} distinct places; ${sent} alert(s); last ts ${next.lastTs}`);
  if (!DRY) { writeState(next); try { fs.unlinkSync(LEGACY_FILE); } catch { /* none */ } }
  process.exit(0);
}

const lastMs = Date.parse(state.lastTs);
const fresh = (await loadSince(lastMs - OVERLAP_MS)).sort((a, b) => a.tsMs - b.tsMs);
const seen = new Set(state.recent || []);
const points = state.points.slice(), keys = new Set(points.map((p) => `${p[0]},${p[1]}`));
let sent = 0, handled = 0;
for (const v of fresh) {
  if (seen.has(v.name)) continue;
  sent += await process_(v, points, keys);
  handled++;
}
const newLast = fresh.reduce((m, v) => Math.max(m, v.tsMs), lastMs);
const next = { lastTs: new Date(newLast).toISOString(), points, recent: fresh.filter((v) => v.tsMs >= newLast - OVERLAP_MS).map((v) => v.name) };
console.log(`checked ${handled} new visit(s); ${sent} new-place alert(s)`);
if (!DRY && JSON.stringify(next) !== JSON.stringify(state)) writeState(next);
