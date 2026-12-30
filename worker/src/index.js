/**
 * AutoLeitwerk API – eigener Server (Cloudflare Worker)
 *
 * Ersetzt die Base44-Funktionen workshopLogin, getTabletData, tabletAction und portalApi.
 * Liest und schreibt direkt in die Base44-Datenbank über die Apps-API (Personal Access Token),
 * damit Tablet und Kundenportal nicht vom Base44-Integrations-Kontingent abhängen.
 *
 * Secrets (in Cloudflare unter Settings → Variables and Secrets):
 *   BASE44_TOKEN  – Base44 Personal Access Token (Lesen + Schreiben)
 *   ADMIN_KEY     – frei gewähltes langes Passwort für /admin/export (Daten-Backup)
 * Bindings (wrangler.toml): PHOTOS (KV, Fotos), AI (Workers AI – ALEX + Reifenscan, kostenloses Tageskontingent)
 * Variablen (wrangler.toml):
 *   BASE44_APP_ID, ALLOWED_ORIGINS
 *
 * Gleiche Formate wie die Base44-Funktionen: Tablet-Token = 64 Hex-Zeichen,
 * gespeichert als SHA-256 in WorkshopSession; PIN = sha256(salt + ":" + pin).
 */

import { alexAsk, tireScan, berichtsheftDraft } from './ai.js';
import { offerPageHtml, offerExpired } from './tires.js';
import { handleFunction } from './dash.js';
import { publicBookingPage } from './booking.js';
import { waWebhook, waFunction } from './whatsapp.js';
import { groupTasks, siblingIds } from './tasks.js';
import { syncInvoiceMirror } from './invoices.js';
import { dropPlanned, reconcilePlanned } from './auto_order.js';
import { handleCeo, readSettings, parseModules, logError, storeTicket } from './ceo.js';
import { count as countUsage, maybeFlush } from './usage.js';

const SESSION_HOURS = 12;
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const CACHE_MS = 30_000;
const WORKTIME_CAP_MIN = 720;
const ATTEND_MAX_MIN = 16 * 60;
// Vorschlag Pause nach Arbeitszeitgesetz (mehr als 6 h → 30 Min., mehr als 9 h → 45 Min.), wenn nichts angegeben ist
const statutoryBreak = (min) => (min > 9 * 60 ? 45 : min > 6 * 60 ? 30 : 0);
const TIME_SLOTS = ['08:00','08:30','09:00','09:30','10:00','10:30','11:00','11:30','13:00','13:30','14:00','14:30','15:00','15:30'];
const TABLET_ENTITIES = ['Order', 'OrderTask', 'Employee', 'WorkTime', 'Lift', 'Appointment', 'TireSet', 'Workshop', 'Service'];

/* ---------------- Hilfsfunktionen ---------------- */
const enc = new TextEncoder();
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function randomHex(bytes) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const nowIso = () => new Date().toISOString();
// Offline-Warteschlange im Tablet: Zeitpunkt, zu dem der Mechaniker getippt hat (statt Ankunft beim Server).
// Nur glaubwürdige Werte (bis 72 h zurück, max. 2 min in der Zukunft), sonst „jetzt“.
function clientTime(body) {
  const t = Date.parse(String((body && body.client_at) || ''));
  const now = Date.now();
  if (!Number.isFinite(t) || t < now - 72 * 3600_000 || t > now + 120_000) return nowIso();
  return new Date(Math.min(t, now)).toISOString();
}
// Reifenlager: ausgelagerte Sätze belegen keinen Platz mehr
const isStoredTire = t => ((t && t.status) || 'eingelagert') !== 'ausgelagert';
const locKey = v => String(v || '').trim().toUpperCase();
const berlinDate = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const TIRE_POS = ['VL', 'VR', 'HL', 'HR', 'RES'];
function cleanTires(list) {
  if (!Array.isArray(list) || list.length > 6) throw new HttpError(400, 'params');
  return list.map(x => {
    const pos = String((x && x.pos) || '').toUpperCase();
    if (!TIRE_POS.includes(pos)) throw new HttpError(400, 'params');
    const out = { pos };
    if (x.tread_depth !== undefined && x.tread_depth !== null && x.tread_depth !== '') {
      const d = Number(String(x.tread_depth).replace(',', '.'));
      if (!(d >= 0 && d <= 12)) throw new HttpError(400, 'params', { message: `Profiltiefe ${pos} zwischen 0 und 12 mm eingeben.` });
      out.tread_depth = Math.round(d * 10) / 10;
    }
    const dot = String((x && x.dot) || '').replace(/\s+/g, '');
    if (dot) { if (!/^\d{4}$/.test(dot)) throw new HttpError(400, 'params', { message: `DOT ${pos}: 4 Ziffern (Woche + Jahr), z. B. 2319.` }); out.dot = dot; }
    return out;
  }).filter((x, i, a) => a.findIndex(y => y.pos === x.pos) === i);
}
async function tireOccupant(db, code, loc, selfId) {
  const all = await db.list('TireSet', { workshop_code: code }, { limit: 2000 }).catch(() => []);
  return all.find(t => t.id !== selfId && t.workshop_code === code && isStoredTire(t) && locKey(t.storage_location) === locKey(loc)) || null;
}
const opIdOf = body => (body && /^[A-Za-z0-9-]{8,64}$/.test(String(body.op_id || ''))) ? String(body.op_id) : null;
function berlinToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
}
function berlinNowMinutes() {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  const [h, m] = p.split(':').map(Number); return h * 60 + m;
}

class HttpError extends Error { constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra || {}; } }

/* ---------------- Base44 Apps-API ---------------- */
class Base44 {
  constructor(env) {
    if (!env.BASE44_TOKEN) throw new HttpError(500, 'server_not_configured');
    this.base = `${env.BASE44_API_BASE || 'https://app.base44.com'}/api/apps/${env.BASE44_APP_ID}/entities`;
    this.headers = { 'Authorization': `Bearer ${env.BASE44_TOKEN}`, 'Content-Type': 'application/json' };
  }
  async req(method, path, body) {
    const res = await fetch(this.base + path, { method, headers: this.headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) {
      console.log('base44_error', method, path.split('?')[0], res.status, String(text).slice(0, 300));
      throw new HttpError(res.status === 429 ? 503 : 502, res.status === 429 ? 'busy' : 'database_error', { upstream: res.status });
    }
    return data;
  }
  async list(entity, q, opts = {}) {
    const items = []; let cursor = null; let guard = 0;
    do {
      const p = new URLSearchParams({ limit: String(opts.limit || 5000) });
      if (q && Object.keys(q).length) p.set('q', JSON.stringify(q));
      if (opts.sort) p.set('sort', opts.sort);
      if (cursor) p.set('cursor', cursor);
      const d = await this.req('GET', `/${entity}/v2/list?${p}`);
      items.push(...(d.items || []));
      cursor = d.has_more ? d.next_cursor : null;
    } while (cursor && ++guard < 20);
    return items;
  }
  get(entity, id) { return this.req('GET', `/${entity}/${encodeURIComponent(id)}`); }
  create(entity, data) { return this.req('POST', `/${entity}`, data); }
  update(entity, id, data) { return this.req('PUT', `/${entity}/${encodeURIComponent(id)}`, data); }
  remove(entity, id) { return this.req('DELETE', `/${entity}/${encodeURIComponent(id)}`); }
}

/* Kurzzeit-Cache pro Worker-Instanz: schont das Base44-Ratenlimit (70 Abfragen/Min). */
const cache = new Map();
async function cachedList(db, entity) {
  const hit = cache.get(entity);
  if (hit && Date.now() - hit.ts < CACHE_MS) return hit.items;
  const items = await db.list(entity, null, { sort: '-created_date' });
  cache.set(entity, { ts: Date.now(), items });
  return items;
}
function invalidate(...entities) { entities.forEach(e => cache.delete(e)); }

/* Fortschritt der Hebebühne aus den Aufgaben des zugewiesenen Auftrags neu berechnen.
   Dashboard-Hebebühnen-Ansicht liest lift.progress / current_task / remaining_minutes. */
async function syncLiftProgress(db, orderId, code) {
  if (!orderId) return null;
  const lifts = (await db.list('Lift', { assigned_order_id: orderId }, { limit: 5 })).filter(l => l.workshop_code === code);
  if (!lifts.length) return null;
  // zusammengeführt wie am Tablet – doppelt angelegtes „Fahrzeug aufbocken“ zählt nur einmal
  const tasks = groupTasks(await db.list('OrderTask', { order_id: orderId }, { limit: 500 }));
  const total = tasks.length;
  const done = tasks.filter(t => t.status === 'erledigt').length;
  const progress = total ? Math.round(done / total * 100) : 0;
  const current = tasks.find(t => t.status === 'in_arbeit') || tasks.find(t => t.status === 'offen') || null;
  const remaining = tasks.filter(t => t.status !== 'erledigt').reduce((s, t) => s + (Number(t.estimated_minutes) || 0), 0);
  const upd = { progress, current_task: current ? (current.title || null) : (total ? 'Alle Aufgaben erledigt' : null), remaining_minutes: remaining || null };
  for (const l of lifts) await db.update('Lift', l.id, upd);
  invalidate('Lift');
  return progress;
}

/* ---------------- Sitzungen ---------------- */
async function requireSession(db, request) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new HttpError(401, 'unauthorized');
  const hash = await sha256Hex(token);
  const key = 'sess:' + hash;
  let sess = cache.get(key);
  if (!sess || Date.now() - sess.ts > 60_000) {
    const rows = await db.list('WorkshopSession', { token_hash: hash }, { limit: 1 });
    sess = { ts: Date.now(), row: rows[0] || null };
    cache.set(key, sess);
  }
  const s = sess.row;
  if (!s || new Date(s.expires_at) < new Date()) throw new HttpError(401, 'unauthorized');
  return s;
}

/* ---------------- Mitarbeiter-Herkunft (Mandantenschutz) ----------------
 * Base44 prüft beim Ändern nur den alten Datensatz. Ein Dashboard-Nutzer könnte deshalb einen eigenen Mitarbeiter
 * nachträglich in eine fremde Werkstatt verschieben und sich dort am Tablet anmelden. Darum zählen fürs Tablet nur
 * Mitarbeiter, die ein Admin, der Server/eine Backend-Funktion (service_…), der Werkstatt-Inhaber oder ein Nutzer
 * derselben Werkstatt angelegt hat. Ist die Nutzerliste nicht lesbar, wird nicht gesperrt (nur protokolliert). */
let creatorCheck = { state: 'unbekannt', at: null };
async function userDirectory(db) {
  const hit = cache.get('_users');
  if (hit && Date.now() - hit.ts < 5 * 60_000) return hit.map;
  try {
    // „List app users“ ist GET /entities/User (die v2-Liste gilt nicht für Nutzer)
    let rows;
    try { const d = await db.req('GET', '/User?limit=1000'); rows = Array.isArray(d) ? d : (d && (d.items || d.results)) || []; }
    catch { rows = await db.list('User', null, { limit: 1000 }); }
    const map = new Map(rows.map(u => [u.id, { role: u.role, workshop_code: u.workshop_code || '' }]));
    cache.set('_users', { ts: Date.now(), map });
    creatorCheck = { state: 'ok', at: nowIso() };
    return map;
  } catch (e) {
    console.log('user_directory_failed', String(e && e.message || e));
    creatorCheck = { state: 'nicht verfügbar', at: nowIso() };
    return null;
  }
}
function trustedEmployee(emp, users, workshops) {
  const by = String(emp.created_by_id || '');
  if (!by || by.startsWith('service_') || !users) return true;
  const ws = workshops.find(w => w.code === emp.workshop_code);
  if (ws && ws.owner_user_id === by) return true;
  const u = users.get(by);
  if (!u) { console.log('employee_untrusted', emp.id, emp.workshop_code, 'creator_unknown'); return false; }
  if (u.role === 'admin' || (u.workshop_code && u.workshop_code === emp.workshop_code)) return true;
  console.log('employee_untrusted', emp.id, emp.workshop_code, 'creator_from', u.workshop_code || '-');
  return false;
}
async function trustedEmployees(db, list) {
  const [users, workshops] = await Promise.all([userDirectory(db), cachedList(db, 'Workshop')]);
  return list.filter(e => trustedEmployee(e, users, workshops));
}

/* ---------------- Profilauswahl (Netflix-Stil) ----------------
 * Öffentlich mit Werkstatt-Code: nur Vorname + Initial, Rolle, Sperrstatus – keine PINs, keine IDs anderer Werkstätten.
 * Einfache Bremse gegen Durchprobieren von Codes pro IP. */
const probe = new Map();
function rateLimit(ip, max, windowMs) {
  const now = Date.now(); const e = probe.get(ip) || { n: 0, t: now };
  if (now - e.t > windowMs) { e.n = 0; e.t = now; }
  e.n++; probe.set(ip, e);
  if (probe.size > 5000) probe.clear();
  if (e.n > max) throw new HttpError(429, 'too_many_requests');
}
/* Freischaltung durch die CEO-Konsole: Wartungsmodus, gesperrte Werkstatt, abgeschaltete Funktion */
const MODULE_NAMES = { tablet: 'Die Tablet-App', alex: 'ALEX', reifenscan: 'Der Reifenscan', kundenportal: 'Das Kundenportal' };
async function workshopGate(db, env, code, module) {
  const st = await readSettings(env);
  if (st.maintenance) throw new HttpError(503, 'maintenance', { message: st.maintenance_message });
  const ws = (await cachedList(db, 'Workshop')).find(w => w.code === code);
  if (!ws) return;
  if (ws.is_active === false) throw new HttpError(403, 'workshop_disabled', { message: 'Diese Werkstatt ist derzeit gesperrt. Bitte wenden Sie sich an AutoLeitwerk (info@autoleitwerk.de).' });
  if (module && parseModules(ws)[module] === false) throw new HttpError(403, module === 'tablet' ? 'workshop_disabled' : 'module_disabled', { message: `${MODULE_NAMES[module] || 'Diese Funktion'} ist für diese Werkstatt nicht freigeschaltet.` });
}
function displayName(name) {
  const parts = String(name || '').trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0] || '?';
}
async function workshopProfiles(db, body, ip) {
  rateLimit(ip, 30, 60_000);
  const code = String(body.workshop_code || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{3,20}$/.test(code)) throw new HttpError(404, 'unknown_code');
  const [workshops, emps] = await Promise.all([cachedList(db, 'Workshop'), cachedList(db, 'Employee')]);
  const ws = workshops.find(w => w.code === code);
  const active = await trustedEmployees(db, emps.filter(e => e.workshop_code === code && e.is_active !== false));
  if (!ws && !active.length) throw new HttpError(404, 'unknown_code');
  const order = { admin: 0, serviceberater: 1, meister: 2, mechaniker: 3 };
  return {
    workshop_code: code, workshop_name: ws ? ws.name : '',
    profiles: active.sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || String(a.name).localeCompare(String(b.name), 'de'))
      .map(e => ({ id: e.id, name: displayName(e.name), role: e.role, locked: !!(e.locked_until && new Date(e.locked_until) > new Date()) })),
  };
}

/* ---------------- Login ---------------- */
async function workshopLogin(db, body, env) {
  const code = String(body.workshop_code || '').trim().toUpperCase();
  const name = norm(body.name);
  const empId = String(body.employee_id || '').trim();
  const pin = String(body.pin || '').trim();
  if (!code || (!name && !empId) || !/^\d{4,8}$/.test(pin)) throw new HttpError(400, 'invalid');
  await workshopGate(db, env, code, 'tablet');
  const emps = await db.list('Employee', { workshop_code: code });
  const active = await trustedEmployees(db, emps.filter(e => e.is_active !== false && e.workshop_code === code));
  // per Profil-ID (Profilauswahl), sonst exakter Name, sonst eindeutiger Vorname
  let emp = empId ? active.find(e => e.id === empId) : active.find(e => norm(e.name) === name);
  if (!emp && !empId) {
    const byFirst = active.filter(e => norm(e.name).split(' ')[0] === name.split(' ')[0]);
    emp = byFirst.length === 1 ? byFirst[0] : null;
  }
  if (!emp) throw new HttpError(401, 'invalid');
  if (emp.locked_until && new Date(emp.locked_until) > new Date()) throw new HttpError(423, 'locked', { retry_at: emp.locked_until });
  const ok = emp.pin_salt ? safeEqual(await sha256Hex(`${emp.pin_salt}:${pin}`), String(emp.pin || '')) : false;
  if (!ok) {
    const failed = (Number(emp.failed_attempts) || 0) + 1;
    const upd = { failed_attempts: failed };
    if (failed >= MAX_FAILED) { upd.locked_until = new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString(); upd.failed_attempts = 0; }
    await db.update('Employee', emp.id, upd);
    if (upd.locked_until) throw new HttpError(423, 'locked', { retry_at: upd.locked_until });
    throw new HttpError(401, 'invalid');
  }
  if (emp.failed_attempts || emp.locked_until) await db.update('Employee', emp.id, { failed_attempts: 0, locked_until: null });
  const token = randomHex(32);
  const expires = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
  await db.create('WorkshopSession', {
    token_hash: await sha256Hex(token), workshop_code: code, employee_id: emp.id, role: emp.role,
    created_at: nowIso(), expires_at: expires, last_seen_at: nowIso(),
  });
  return { token, expires_at: expires, employee: { id: emp.id, name: emp.name, role: emp.role } };
}

/* ---------------- Tablet-Daten ---------------- */
function stripOrder(o) {
  const { customer_token, ...rest } = o;
  return { ...rest, has_portal: !!customer_token };
}
function stripEmployee(e) {
  const { pin, pin_salt, failed_attempts, locked_until, ...rest } = e;
  return rest;
}
function stripTireSet(t) {
  if (!Array.isArray(t.protocols)) return t;
  return { ...t, protocols: t.protocols.map(({ signature, ...p }) => ({ ...p, signed: !!signature })) };
}
function tabletTireRacks(list) {
  const str = v => String(v == null ? '' : v).trim().slice(0, 20);
  const int = (v, max) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
  return (Array.isArray(list) ? list : []).filter(r => r && str(r.hall) && str(r.rack)).slice(0, 300)
    .map(r => ({ hall: str(r.hall), rack: str(r.rack), levels: int(r.levels, 12), compartments: int(r.compartments, 60) }));
}
function tabletTasks(tasks, services) {
  const svcById = new Map(services.map(s => [s.id, s]));
  const withCat = tasks.map(t => { const svc = t.service_id && svcById.get(t.service_id); return svc && svc.category ? { ...t, category: svc.category } : t; });
  const byOrder = new Map();
  for (const t of withCat) { const k = t.order_id || ''; if (!byOrder.has(k)) byOrder.set(k, []); byOrder.get(k).push(t); }
  const name = id => (svcById.get(id) || {}).name;
  return [...byOrder.values()].flatMap(list => groupTasks(list, name));
}
async function getTabletData(db, sess) {
  const code = sess.workshop_code;
  const lists = await Promise.all(TABLET_ENTITIES.map(e => cachedList(db, e)));
  const by = Object.fromEntries(TABLET_ENTITIES.map((e, i) => [e, lists[i]]));
  const mine = arr => arr.filter(x => x.workshop_code === code);
  // Geplante Aufträge (aus Terminanfragen) erst ab dem Termintag auf dem Tablet zeigen
  const today = berlinToday();
  const showPlanned = o => by.Appointment.some(a => a.order_id === o.id && a.status !== 'storniert' && String(a.appointment_date).slice(0, 10) <= today);
  const hidden = new Set(mine(by.Order).filter(o => o.status === 'termin_geplant' && !showPlanned(o)).map(o => o.id));
  const orders = mine(by.Order).filter(o => !hidden.has(o.id));
  const orderIds = new Set(orders.map(o => o.id));
  const ws = by.Workshop.find(w => w.code === code) || {};
  const [media, notes, vehiclesAll, defectsAll, approvalsAll, profilesAll] = await Promise.all([cachedList(db, 'MediaItem').catch(() => []), cachedList(db, 'InternalNote').catch(() => []),
    cachedList(db, 'Vehicle').catch(() => []), cachedList(db, 'DefectReport').catch(() => []), cachedList(db, 'ApprovalRequest').catch(() => []), cachedList(db, 'WorkshopProfile').catch(() => [])]);
  const profile = profilesAll.find(p => p.workshop_code === code) || {};
  const vehicleInfo = tabletVehicleInfo(orders, mine(by.Order), mine(vehiclesAll), by.OrderTask);
  const tasks = tabletTasks(by.OrderTask.filter(t => (t.workshop_code === code || orderIds.has(t.order_id)) && !hidden.has(t.order_id)), by.Service);
  // Fotos/Notizen/Timer an einer zusammengeführten (ausgeblendeten) Aufgabe → an der sichtbaren Aufgabe zeigen
  const primary = new Map(); tasks.forEach(t => (t.merged_ids || []).forEach(id => primary.set(id, t.id)));
  const remap = id => (id && primary.get(id)) || id || null;
  return {
    generated_at: nowIso(),
    workshop_code: code,
    workshop: { name: ws.name || '', trial_ends_at: ws.trial_ends_at || null, subscription_status: ws.subscription_status || null },
    orders: orders.map(stripOrder),
    // Kategorie der verknüpften Dienstleistung mitgeben (Tablet zeigt sonst „Allgemein“)
    // Zusammengehörige Aufgaben je Auftrag zusammenführen (z. B. „Fahrzeug aufbocken“ bei Bremse vorne + hinten nur einmal)
    tasks,
    employees: (await trustedEmployees(db, mine(by.Employee).filter(e => e.is_active !== false))).map(stripEmployee),
    // auch Timer ohne Werkstatt-Code (z. B. im Dashboard gestartet), sofern sie zu einem eigenen Auftrag gehören
    worktimes: by.WorkTime.filter(w => w.workshop_code === code || (!w.workshop_code && orderIds.has(w.order_id))).slice(0, 300).map(w => w.task_id && primary.has(w.task_id) ? { ...w, task_id: remap(w.task_id) } : w),
    parts: [],
    lifts: mine(by.Lift),
    appointments: mine(by.Appointment),
    // Unterschriften aus Übergabeprotokollen bleiben im Dashboard – das Tablet bekommt nur die Eckdaten
    tire_sets: mine(by.TireSet).map(stripTireSet),
    // Lagerplan (Regalgröße Ebenen × Fächer) aus dem Werkstattprofil – nur diese Eckdaten
    tire_racks: tabletTireRacks(profile.tire_racks),
    // Fotos und Sprachberichte zu Aufgaben – damit sie nach Neuladen am Tablet wieder da sind
    task_media: media.filter(m => m.workshop_code === code && orderIds.has(m.order_id) && (m.media_type === 'foto' || !m.media_type))
      .slice(0, 2000).map(m => ({ id: m.id, order_id: m.order_id, task_id: remap(m.task_id), caption: m.caption || '', file_url: m.file_url, created_date: m.created_date })),
    // Fahrzeugdaten (Öl, Reifendruck, Wartung, Anzugsmomente) und frühere Aufträge desselben Fahrzeugs
    vehicles: vehicleInfo.vehicles,
    service_history: vehicleInfo.history,
    // Zusatzmängel mit aktuellem Stand der Kundenfreigabe
    defects: tabletDefects(defectsAll.filter(d => d.workshop_code === code && orderIds.has(d.order_id)), approvalsAll),
    task_notes: notes.filter(n => n.task_id && n.workshop_code === code && orderIds.has(n.order_id))
      .slice(0, 2000).map(n => ({ id: n.id, order_id: n.order_id, task_id: remap(n.task_id), content: n.content || '', created_date: n.created_date })),
    backend: 'worker',
  };
}


/* ---- ALEX im Auftrag: alles, was die Werkstatt zu diesem Fahrzeug schon weiß ---- */
// Nur eigene Daten: Fahrzeugdaten (von der Werkstatt gepflegt), frühere Aufträge, Notizen (auch Diagnose und
// Reifenbefund), Zusatzmängel, abgelehnte Arbeiten früherer Besuche, eingelagerte Reifen, Checkliste.
async function alexOrderContext(db, code, orderId, tablet) {
  const order = (tablet.orders || []).find(o => o.id === orderId);
  if (!order) return null;
  const key = normPlateKey(order.license_plate);
  const samePlate = x => !!key && normPlateKey(x.license_plate) === key;
  const [notesAll, approvalsAll, defectsAll, partsAll] = await Promise.all([cachedList(db, 'InternalNote').catch(() => []), cachedList(db, 'ApprovalRequest').catch(() => []),
    cachedList(db, 'DefectReport').catch(() => []), cachedList(db, 'PartOrder').catch(() => [])]);
  const byDate = (a, b) => String(b.created_date || '').localeCompare(String(a.created_date || ''));
  const history = ((tablet.service_history || []).find(h => h.order_id === order.id) || {}).items || [];
  const pastIds = new Set(history.map(h => h.order_id));
  const past = x => x.workshop_code === code && x.order_id !== order.id && (pastIds.has(x.order_id) || samePlate(x));
  const vehicle = (tablet.vehicles || []).find(v => samePlate(v)) || null;
  const taskTitle = new Map((tablet.tasks || []).filter(t => t.order_id === order.id).map(t => [t.id, t.title]));
  return {
    vehicle,
    history: history.slice(0, 6),
    notes: notesAll.filter(n => n.workshop_code === code && n.order_id === order.id).sort(byDate).slice(0, 12)
      .map(n => ({ at: n.created_date || null, by: n.author_name || '', task: n.task_id ? taskTitle.get(n.task_id) || '' : '', text: String(n.content || '').slice(0, 700) })),
    defects: (tablet.defects || []).filter(d => d.order_id === order.id)
      .map(d => ({ title: d.title, priority: d.priority, status: d.status, cost: d.estimated_cost, text: String(d.description || d.voice_note || '').slice(0, 200) })),
    declined: approvalsAll.filter(a => a.status === 'abgelehnt' && past(a)).sort(byDate).slice(0, 6)
      .map(a => ({ title: String(a.title || a.description || 'Zusatzarbeit').slice(0, 160), at: a.customer_response_date || a.created_date || null })),
    pastDefects: defectsAll.filter(d => past(d) && ['erfasst', 'abgelehnt'].includes(d.status || 'erfasst')).sort(byDate).slice(0, 6)
      .map(d => ({ title: String(d.title || '').slice(0, 160), priority: d.priority || '', at: d.created_date || null })),
    tires: (tablet.tire_sets || []).filter(samePlate).slice(0, 4).map(t => {
      const depths = (Array.isArray(t.tires) ? t.tires : []).map(x => Number(x.tread_depth)).filter(Number.isFinite);
      const min = depths.length ? Math.min(...depths) : (Number.isFinite(Number(t.tread_depth)) && t.tread_depth !== '' && t.tread_depth != null ? Number(t.tread_depth) : null);
      return { season: t.season || '', status: t.status || 'eingelagert', location: t.storage_location || '', size: t.size || '', brand: [t.brand, t.model].filter(Boolean).join(' '), min };
    }),
    qc: (Array.isArray(order.qc_checklist) ? order.qc_checklist : []).filter(q => q && q.label).slice(0, 60).map(q => ({ label: q.label, status: q.status || (q.checked ? 'ok' : '') })),
    parts: partsAll.filter(x => x.workshop_code === code && x.related_order_id === order.id && x.status !== 'storniert').slice(0, 20)
      .map(x => ({ name: String(x.part_name || '').slice(0, 120), number: x.part_number || '', qty: x.quantity || 1, status: x.status || 'offen', eta: x.expected_delivery || null })),
  };
}

/* ---- Fahrzeugdaten, Servicehistorie und Zusatzmängel fürs Tablet ---- */
const normPlateKey = p => String(p || '').toUpperCase().replace(/[^A-Z0-9ÄÖÜ]/g, '');
const VEHICLE_SPEC_FIELDS = ['oil_capacity', 'oil_spec', 'tire_pressure_front', 'tire_pressure_rear', 'maintenance_specs', 'torque_specs'];
function vehicleForOrder(o, vehicles) {
  return (o.vehicle_id && vehicles.find(v => v.id === o.vehicle_id)) || (normPlateKey(o.license_plate) && vehicles.find(v => normPlateKey(v.license_plate) === normPlateKey(o.license_plate))) || null;
}
function tabletVehicleInfo(orders, allOrders, vehicles, allTasks) {
  const out = [], history = [], seen = new Set();
  const tasksByOrder = new Map();
  for (const t of allTasks) { if (!tasksByOrder.has(t.order_id)) tasksByOrder.set(t.order_id, []); tasksByOrder.get(t.order_id).push(t); }
  for (const o of orders) {
    const v = vehicleForOrder(o, vehicles);
    if (v && !seen.has(v.id)) {
      seen.add(v.id);
      out.push({ id: v.id, license_plate: v.license_plate || '', engine_code: v.engine_code || '', tire_size: v.tire_size || '', next_service_date: v.next_service_date || null, next_service_km: v.next_service_km || null,
        ...Object.fromEntries(VEHICLE_SPEC_FIELDS.map(f => [f, v[f] == null ? (f === 'torque_specs' ? [] : '') : v[f]])), specs_updated_by: v.specs_updated_by || '', specs_updated_at: v.specs_updated_at || null });
    }
    const key = normPlateKey(o.license_plate);
    const past = allOrders.filter(x => x.id !== o.id && x.status !== 'termin_geplant'
      && ((o.vehicle_id && x.vehicle_id === o.vehicle_id) || (key && normPlateKey(x.license_plate) === key)))
      .map(x => ({ order_id: x.id, order_number: x.order_number || '', date: x.completed_date || x.service_date || x.created_date || null, mileage: x.mileage ?? null, status: x.status,
        description: String(x.description || '').slice(0, 240), tasks: (tasksByOrder.get(x.id) || []).map(t => t.title).filter(Boolean).slice(0, 8) }))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, 10);
    if (past.length) history.push({ order_id: o.id, items: past });
  }
  return { vehicles: out, history };
}
async function ensureVehicle(db, order, code, data) {
  const vehicles = (await cachedList(db, 'Vehicle').catch(() => [])).filter(v => v.workshop_code === code);
  let v = vehicleForOrder(order, vehicles);
  if (v) { await db.update('Vehicle', v.id, data); v = { ...v, ...data }; }
  else {
    v = await db.create('Vehicle', { license_plate: order.license_plate || '–', vehicle_brand: order.vehicle_brand || '', vehicle_model: order.vehicle_model || '', vin: order.vin || '',
      hsn: order.hsn || '', tsn: order.tsn || '', fuel_type: order.fuel_type || '', power_kw: order.power_kw || undefined, displacement_ccm: order.displacement_ccm || undefined,
      first_registration: order.first_registration || undefined, customer_id: order.customer_id || '', customer_name: order.customer_name || '', workshop_code: code, ...data });
  }
  if (order.vehicle_id !== v.id) { await db.update('Order', order.id, { vehicle_id: v.id }); invalidate('Order'); }
  invalidate('Vehicle');
  return v;
}
const APPROVAL_TO_DEFECT = { ausstehend: 'freigabe_angefragt', rueckruf_angefordert: 'rueckruf', freigegeben: 'freigegeben', abgelehnt: 'abgelehnt', abgeschlossen: 'erledigt' };
function tabletDefects(defects, approvals) {
  return defects.map(d => {
    const ap = d.approval_id ? approvals.find(a => a.id === d.approval_id) : null;
    return { id: d.id, order_id: d.order_id, task_id: d.task_id || null, title: d.title || '', description: d.description || '', priority: d.priority || 'gelb', voice_note: d.voice_note || '',
      estimated_cost: d.estimated_cost ?? null, photo_urls: Array.isArray(d.photo_urls) ? d.photo_urls : [], created_by_name: d.created_by_name || '', created_date: d.created_date || null,
      status: ap ? (APPROVAL_TO_DEFECT[ap.status] || d.status) : (d.status || 'erfasst'), approval_id: d.approval_id || null, customer_response_date: ap ? ap.customer_response_date || null : null };
  }).sort((a, b) => String(a.created_date || '').localeCompare(String(b.created_date || '')));
}
const DEFECT_PRIO = { rot: 'Rot – sofort, sicherheitsrelevant', gelb: 'Gelb – bald erforderlich', gruen: 'Grün – beobachten' };
function cleanDefectInput(body, origin, code) {
  const str = (v, n) => String(v == null ? '' : v).replace(/\u0000/g, '').trim().slice(0, n);
  const out = {};
  if ('title' in body) out.title = str(body.title, 120);
  if ('description' in body) out.description = str(body.description, 2000);
  if ('voice_note' in body) out.voice_note = str(body.voice_note, 2000);
  if ('priority' in body) { if (!DEFECT_PRIO[body.priority]) throw new HttpError(400, 'params'); out.priority = body.priority; }
  if ('estimated_cost' in body) {
    if (body.estimated_cost === null || body.estimated_cost === '') out.estimated_cost = null;
    else { const n = Number(body.estimated_cost); if (!Number.isFinite(n) || n < 0 || n > 100000) throw new HttpError(400, 'params'); out.estimated_cost = Math.round(n * 100) / 100; }
  }
  if ('photo_urls' in body) {
    if (!Array.isArray(body.photo_urls) || body.photo_urls.length > 12) throw new HttpError(400, 'params');
    // nur eigene Fotos aus dem Foto-Speicher dieser Werkstatt
    out.photo_urls = body.photo_urls.map(u => String(u || '')).filter(u => u.startsWith(`${origin}/photo/${code}/`)).slice(0, 12);
  }
  if ('task_id' in body) out.task_id = body.task_id ? str(body.task_id, 64) : '';
  return out;
}

/* ---------------- Tablet-Aktionen ---------------- */
const NOT_AVAILABLE = ['alex_execute'];
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
function decodeDataUrl(dataUrl) {
  const m = /^data:(image\/(jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new HttpError(400, 'invalid_image');
  const bin = atob(m[3].replace(/\s+/g, ''));
  if (bin.length > MAX_PHOTO_BYTES) throw new HttpError(413, 'too_large');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { bytes, contentType: m[1], ext: m[2] === 'jpeg' ? 'jpg' : m[2] };
}
/* ---- Dashboard-Uploads (Fotos + Videos, ersetzt Base44 UploadPublicFile) ---- */
const MEDIA_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
async function storeMedia(env, origin, code, dataUrl, folder) {
  if (!env.PHOTOS) throw new HttpError(503, 'not_available', { message: 'Datei-Speicher ist noch nicht eingerichtet.' });
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m || !MEDIA_TYPES[m[1]]) throw new HttpError(400, 'invalid_file', { message: 'Nur Fotos (JPG, PNG, WebP, GIF, HEIC) und Videos (MP4, WebM, MOV) sind erlaubt.' });
  const bin = atob(m[2].replace(/\s+/g, ''));
  if (bin.length > MAX_MEDIA_BYTES) throw new HttpError(413, 'too_large', { message: 'Datei ist zu groß (max. 20 MB).' });
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const key = `${String(code || 'ALLGEMEIN').toUpperCase().replace(/[^A-Z0-9-]/g, '') || 'ALLGEMEIN'}/${folder || 'media'}/${randomHex(16)}.${MEDIA_TYPES[m[1]]}`;
  await env.PHOTOS.put(key, bytes, { metadata: { contentType: m[1], uploaded_at: nowIso() } });
  countUsage('photos', 1, code || undefined); countUsage('kv_writes');
  return { file_url: `${origin}/photo/${key}`, content_type: m[1], size: bytes.length };
}
/* ---- Chat-Anhänge (Fotos + PDF) im Foto-Speicher (KV) ---- */
const FILE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const MAX_FILE_BYTES = 6 * 1024 * 1024;
const ATTACH_MARK = '📎 Anhang';
function cleanFileName(n, ext) {
  let s = String(n || '').replace(/[\u0000-\u001f\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!s) s = ext === 'pdf' ? 'Dokument.pdf' : 'Foto.' + ext;
  return s;
}
async function storeAttachment(env, origin, code, dataUrl, name) {
  if (!env.PHOTOS) throw new HttpError(503, 'not_available', { message: 'Datei-Speicher ist noch nicht eingerichtet.' });
  const m = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m || !FILE_TYPES[m[1]]) throw new HttpError(400, 'invalid_file', { message: 'Nur Fotos (JPG, PNG, WebP) und PDF-Dateien sind erlaubt.' });
  const bin = atob(m[2].replace(/\s+/g, ''));
  if (bin.length > MAX_FILE_BYTES) throw new HttpError(413, 'too_large', { message: 'Datei ist zu groß (max. 6 MB).' });
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (m[1] === 'application/pdf' && !(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) throw new HttpError(400, 'invalid_file', { message: 'Die Datei ist kein gültiges PDF.' });
  const ext = FILE_TYPES[m[1]];
  const fileName = cleanFileName(name, ext);
  const key = `${String(code || 'SUPPORT').toUpperCase().replace(/[^A-Z0-9-]/g, '') || 'SUPPORT'}/chat/${randomHex(16)}.${ext}`;
  await env.PHOTOS.put(key, bytes, { metadata: { contentType: m[1], name: fileName, uploaded_at: nowIso() } });
  countUsage('kv_writes');
  return { url: `${origin}/photo/${key}`, name: fileName, type: m[1], size: bytes.length };
}
// Nur Anhänge aus dem eigenen Speicher und der eigenen Werkstatt übernehmen
function cleanAttachments(list, origin, code) {
  if (!Array.isArray(list)) return [];
  const prefix = `${origin}/photo/${String(code || 'SUPPORT').toUpperCase()}/chat/`;
  return list.slice(0, 5).filter(a => a && typeof a.url === 'string' && a.url.startsWith(prefix) && /\/[a-f0-9]{32}\.(jpg|png|webp|pdf)$/.test(a.url))
    .map(a => ({ url: a.url, name: String(a.name || '').slice(0, 100), type: Object.keys(FILE_TYPES).includes(a.type) ? a.type : (a.url.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg'), size: Number(a.size) || 0 }));
}
async function ownRecord(db, entity, id, code) {
  if (!id) throw new HttpError(400, 'params');
  let rec;
  try { rec = await db.get(entity, id); } catch (e) { if (e.extra && e.extra.upstream === 404) throw new HttpError(404, 'not_found'); throw e; }
  if (!rec || rec.workshop_code !== code) throw new HttpError(404, 'not_found');
  return rec;
}
async function employeeOf(db, sess) {
  const key = 'emp:' + sess.employee_id;
  const c = cache.get(key);
  if (c && Date.now() - c.ts < 300_000) return c.row;
  const row = await db.get('Employee', sess.employee_id).catch(() => null);
  cache.set(key, { ts: Date.now(), row });
  return row || { name: 'Tablet', role: sess.role };
}
/* ---- Gespeicherter Reifenscan ---- */
const TIRE_SLOT_KEYS = ['flanke', 'laufflaeche', 'felge'];
const TIRE_SLOT_BY_LABEL = { 'flanke': 'flanke', 'lauffläche': 'laufflaeche', 'felge': 'felge' };
const tireKey = (code, orderId) => `_tirescan/${code}/${orderId}`;
const utcMs = d => { if (!d) return 0; const s = String(d); return Date.parse(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z') || 0; };
const tf = v => ({ value: v === undefined ? null : v, confidence: 1, manual: true });
// Befund-Notiz („Reifenscan (KI) – …“) zurück in Felder übersetzen – für Scans, die vor der strukturierten Ablage gespeichert wurden
function parseTireNote(text) {
  const lines = String(text || '').split('\n').map(l => l.trim());
  const head = lines[0] || '';
  const r = {}; ['brand', 'model', 'size', 'load_index', 'speed_index', 'season', 'dot_code', 'production_week', 'production_year', 'tire_age_years', 'tread_depth_mm', 'overall_condition'].forEach(k => { r[k] = tf(null); });
  r.tire_damages = []; r.rim_damages = []; r.mech_notes = '';
  r.manual = /^Reifendaten/.test(head);
  if (/korrigiert/.test(head)) r.edited = true;
  const num = s => { const n = Number(String(s).replace(',', '.')); return Number.isFinite(n) ? n : null; };
  const dmg = s => (!s || /^keine erkannt$/i.test(s.trim())) ? [] : s.split(/;\s*/).map(x => x.trim()).filter(Boolean);
  for (const l of lines.slice(1)) {
    let m;
    if ((m = /^Reifen:\s*(.*)$/.exec(l))) {
      let rest = m[1];
      const sm = /,?\s*Saison\s+(\S+)\s*$/.exec(rest);
      if (sm) { r.season = tf(sm[1].toLowerCase()); rest = rest.slice(0, sm.index); }
      const zm = /(\d{3}\/\d{2}\s*Z?R\s*\d{2}(?:[.,]\d)?)(?:\s+(?:(\d{2,3})|–)?([A-Z]{1,2})?)?/.exec(rest);
      if (zm) {
        r.size = tf(zm[1].replace(/\s+/g, ' '));
        if (zm[2]) r.load_index = tf(parseInt(zm[2], 10));
        if (zm[3]) r.speed_index = tf(zm[3]);
        rest = rest.slice(0, zm.index);
      }
      const bm = rest.replace(/,\s*$/, '').trim();
      if (bm) { const p = bm.split(/\s+/); r.brand = tf(p[0]); if (p.length > 1) r.model = tf(p.slice(1).join(' ')); }
    } else if (/^(DOT\b|Profil\b|Zustand\b|ca\.)/.test(l)) {
      if ((m = /DOT\s+(\d{3,4})/.exec(l))) {
        r.dot_code = tf(m[1]);
        const d = /(\d{2})(\d{2})$/.exec(m[1]);
        if (d && +d[1] >= 1 && +d[1] <= 53) { r.production_week = tf(+d[1]); r.production_year = tf(2000 + +d[2]); }
      }
      if ((m = /ca\.\s*([\d.,]+)\s*Jahre/.exec(l))) r.tire_age_years = tf(num(m[1]));
      if ((m = /Profil\s+([\d.,]+)\s*mm/.exec(l))) r.tread_depth_mm = tf(num(m[1]));
      if ((m = /Zustand\s+([^\s,]+)/.exec(l)) && m[1] !== '–') r.overall_condition = tf(m[1]);
    } else if ((m = /^Schäden Reifen:\s*(.*)$/.exec(l))) r.tire_damages = dmg(m[1]);
    else if ((m = /^Schäden Felge:\s*(.*)$/.exec(l))) r.rim_damages = dmg(m[1]);
    else if ((m = /^Schäden\/Bemerkungen Mechaniker:\s*(.*)$/.exec(l))) r.mech_notes = m[1].split(/;\s*/).join('\n');
  }
  return r;
}
async function loadSavedTireScan(db, env, code, orderId) {
  const [stored, notes, media] = await Promise.all([
    env.PHOTOS ? env.PHOTOS.get(tireKey(code, orderId), { type: 'json' }).catch(() => null) : null,
    db.list('InternalNote', { order_id: orderId }, { sort: '-created_date' }).catch(() => []),
    db.list('MediaItem', { order_id: orderId }, { sort: '-created_date' }).catch(() => []),
  ]);
  const note = notes.filter(n => n.workshop_code === code && /^(Reifenscan|Reifendaten) \(/.test(String(n.content || '')))
    .sort((a, b) => utcMs(b.created_date) - utcMs(a.created_date))[0];
  // Strukturierte Ablage gewinnt, außer es gibt eine deutlich neuere Befund-Notiz (z. B. aus einem anderen Weg)
  if (stored && stored.result && !(note && utcMs(note.created_date) > utcMs(stored.saved_at) + 60_000)) {
    return { result: stored.result, photos: stored.photos || {}, saved_at: stored.saved_at, saved_by: stored.saved_by || '' };
  }
  const photos = {};
  media.filter(m => m.workshop_code === code && /^Reifenscan – /.test(String(m.caption || '')))
    .sort((a, b) => utcMs(b.created_date) - utcMs(a.created_date))
    .forEach(m => { const slot = TIRE_SLOT_BY_LABEL[String(m.caption).slice('Reifenscan – '.length).trim().toLowerCase()]; if (slot && !photos[slot]) photos[slot] = m.file_url; });
  if (!note && !Object.keys(photos).length) return null;
  return { result: note ? parseTireNote(note.content) : null, photos, saved_at: note ? new Date(utcMs(note.created_date)).toISOString() : null, saved_by: note ? (note.author_name || '') : '', from_note: !!note };
}

/* ---- OBD-Diagnose (Tablet liest Fehlerspeicher über ELM327-Adapter; Server speichert nur den Befund) ---- */
const diagKey = (code, orderId) => `_diag/${code}/${orderId}`;
// Codierungs-Sicherungen (nur gelesene Werte): je Auftrag und je FIN, damit sie dem Fahrzeug über Aufträge hinweg folgen
const codingKey = (code, orderId) => `_coding/${code}/order/${orderId}`;
const codingVinKey = (code, vin) => `_coding/${code}/vin/${vin}`;
function cleanCodingBackup(b) {
  const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  if (!Array.isArray(b.ecus) || !b.ecus.length || b.ecus.length > 40) throw new HttpError(400, 'params');
  const ecus = b.ecus.map(e => ({
    id: str(e && e.id, 4).toUpperCase(), name: str(e && e.name, 60), addr: str(e && e.addr, 4).toUpperCase(),
    part: str(e && e.part, 40), sw: str(e && e.sw, 40), hw: str(e && e.hw, 40), sys: str(e && e.sys, 40),
    coding: /^[0-9A-F]{0,128}$/i.test(String((e && e.coding) || '')) ? String(e.coding || '').toUpperCase() : '',
  })).filter(e => /^[0-9A-F]{2}$/.test(e.id) && e.name);
  if (!ecus.length) throw new HttpError(400, 'params');
  const vinRaw = str(b.vin, 20).toUpperCase();
  const v = Number(b.voltage);
  return { ecus, vin: /^[A-HJ-NPR-Z0-9]{17}$/.test(vinRaw) ? vinRaw : '', voltage: Number.isFinite(v) && v > 0 && v < 30 ? Math.round(v * 10) / 10 : null, simulated: !!b.simulated };
}
const DIAG_LIVE_KEYS = ['rpm', 'coolant_c', 'voltage', 'speed_kmh', 'load_pct', 'intake_c', 'fuel_pct', 'dtc_count', 'distance_mil_km', 'distance_clear_km',
  'throttle_pct', 'stft1', 'ltft1', 'stft2', 'ltft2', 'map_kpa', 'maf_gs', 'timing_deg', 'oil_c', 'rail_bar', 'ambient_c', 'ecu_v'];
const DIAG_LIVE_LABEL = { rpm: ['Drehzahl', ' 1/min'], speed_kmh: ['Geschw.', ' km/h'], coolant_c: ['Kühlmittel', ' °C'], load_pct: ['Last', ' %'], throttle_pct: ['Drosselklappe', ' %'],
  stft1: ['Kurzzeit-Trim B1', ' %'], ltft1: ['Langzeit-Trim B1', ' %'], stft2: ['Kurzzeit-Trim B2', ' %'], ltft2: ['Langzeit-Trim B2', ' %'], map_kpa: ['Saugrohrdruck', ' kPa'],
  maf_gs: ['Luftmasse', ' g/s'], intake_c: ['Ansaugluft', ' °C'], timing_deg: ['Zündwinkel', '°'], oil_c: ['Öl', ' °C'], rail_bar: ['Raildruck', ' bar'], ambient_c: ['Außen', ' °C'],
  fuel_pct: ['Tank', ' %'], ecu_v: ['Spannung SG', ' V'] };
function cleanDiagnosis(b) {
  const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
  if (!Array.isArray(b.codes) || b.codes.length > 60) throw new HttpError(400, 'params');
  const seen = new Set();
  const codes = [];
  for (const c of b.codes) {
    const id = str(c && c.code, 5).toUpperCase();
    const type = ['stored', 'pending', 'permanent'].includes(c && c.type) ? c.type : 'stored';
    if (!/^[PCBU][0-3][0-9A-F]{3}$/.test(id) || seen.has(id + type)) continue;
    seen.add(id + type);
    codes.push({ code: id, type, desc: str(c.desc, 200) });
  }
  const vinRaw = str(b.vin, 20).toUpperCase();
  const vin = /^[A-HJ-NPR-Z0-9]{17}$/.test(vinRaw) ? vinRaw : '';
  const live = {};
  if (b.live && typeof b.live === 'object') for (const k of DIAG_LIVE_KEYS) { const n = Number(b.live[k]); if (b.live[k] !== null && b.live[k] !== '' && Number.isFinite(n) && Math.abs(n) < 1e6) live[k] = Math.round(n * 10) / 10; }
  if (b.live && typeof b.live.mil === 'boolean') live.mil = b.live.mil;
  const num = (v, max) => { const n = Number(v); return v !== null && v !== '' && Number.isFinite(n) && Math.abs(n) < max ? Math.round(n * 10) / 10 : null; };
  // Readiness (AU-Bereitschaft): nur Bezeichnung + fertig/offen
  let readiness = null;
  if (b.readiness && Array.isArray(b.readiness.items) && b.readiness.items.length <= 16) {
    const items = b.readiness.items.map(x => ({ key: str(x && x.key, 20), label: str(x && x.label, 60), ok: !!(x && x.ok) })).filter(x => x.label);
    if (items.length) readiness = { diesel: !!b.readiness.diesel, items, open: items.filter(x => !x.ok).length };
  }
  // Freeze-Frame: Code + bekannte Messwerte
  let freeze = null;
  if (b.freeze && typeof b.freeze === 'object') {
    const fc = str(b.freeze.code, 5).toUpperCase(); const values = {};
    if (b.freeze.values && typeof b.freeze.values === 'object') for (const k of DIAG_LIVE_KEYS) { const n = num(b.freeze.values[k], 1e6); if (n !== null) values[k] = n; }
    if (/^[PCBU][0-3][0-9A-F]{3}$/.test(fc)) freeze = { code: fc, values };
  }
  let since_clear = null;
  if (b.since_clear && typeof b.since_clear === 'object') {
    const km = num(b.since_clear.km, 1e6), warmups = num(b.since_clear.warmups, 1000);
    if (km !== null || warmups !== null) since_clear = { ...(km !== null ? { km } : {}), ...(warmups !== null ? { warmups } : {}) };
  }
  // Steuergeräte-Scan (VW-Konzern, UDS): je Steuergerät Adresse, Bezeichnung, Teilenummer, Fehler mit Fehlerart
  let ecus = null;
  if (Array.isArray(b.ecus) && b.ecus.length <= 40) {
    ecus = b.ecus.slice(0, 40).map(e => ({
      id: str(e && e.id, 4).toUpperCase(), name: str(e && e.name, 60), part: str(e && e.part, 40), sys: str(e && e.sys, 40),
      status: ['ok', 'neg'].includes(e && e.status) ? e.status : 'ok',
      codes: (Array.isArray(e && e.codes) ? e.codes : []).slice(0, 40).map(x => ({
        code: str(x && x.code, 5).toUpperCase(), ftb: /^[0-9A-F]{2}$/i.test(String(x && x.ftb)) ? String(x.ftb).toUpperCase() : '00',
        active: !!(x && x.active), desc: str(x && x.desc, 200), ftb_text: str(x && x.ftb_text, 80),
      })).filter(x => /^[PCBU][0-3][0-9A-F]{3}$/.test(x.code)),
    })).filter(e => /^[0-9A-F]{2}$/.test(e.id) && e.name);
    if (!ecus.length) ecus = null;
  }
  let battery = null;
  if (b.battery && typeof b.battery === 'object') {
    const bt = {}; for (const k of ['rest', 'crank', 'charge']) { const n = num(b.battery[k], 30); if (n !== null && n > 0) bt[k] = n; }
    if (Object.keys(bt).length) battery = bt;
  }
  return { codes, vin, live, readiness, freeze, since_clear, ecus, battery, simulated: !!b.simulated, cleared: !!b.cleared, share: !!b.share && !b.simulated, adapter: str(b.adapter, 80), protocol: str(b.protocol, 60), remark: str(b.remark, 1000) };
}
const DIAG_TYPE_LABEL = { stored: 'gespeichert', pending: 'sporadisch/ausstehend', permanent: 'permanent' };
function diagnosisNote(d, name) {
  const lines = [`OBD-Diagnose (${d.simulated ? 'SIMULATION – keine echten Fahrzeugdaten' : 'Fahrzeug ausgelesen'}) – ${name}`];
  if (d.vin) lines.push(`FIN laut Steuergerät: ${d.vin}`);
  if (d.adapter || d.protocol) lines.push(`Adapter: ${[d.adapter, d.protocol].filter(Boolean).join(', ')}`);
  if (d.cleared) lines.push(d.codes.length ? 'Fehlerspeicher wurde gelöscht. Vorher ausgelesen:' : 'Fehlerspeicher wurde gelöscht.');
  else if (!d.codes.length) lines.push('Fehlerspeicher: keine Fehlercodes.');
  d.codes.forEach(c => lines.push(`${c.code} (${DIAG_TYPE_LABEL[c.type]})${c.desc ? ': ' + c.desc : ''}`));
  const L = d.live, f = (v, u) => String(v).replace('.', ',') + u, parts = [];
  if (L.mil !== undefined) parts.push(`MIL ${L.mil ? 'an' : 'aus'}`);
  if (L.rpm !== undefined) parts.push(`Drehzahl ${f(L.rpm, ' 1/min')}`);
  if (L.coolant_c !== undefined) parts.push(`Kühlmittel ${f(L.coolant_c, ' °C')}`);
  if (L.voltage !== undefined) parts.push(`Bordspannung ${f(L.voltage, ' V')}`);
  if (L.load_pct !== undefined) parts.push(`Last ${f(L.load_pct, ' %')}`);
  if (L.distance_mil_km !== undefined) parts.push(`seit MIL ${f(L.distance_mil_km, ' km')}`);
  for (const k of DIAG_LIVE_KEYS) if (L[k] !== undefined && DIAG_LIVE_LABEL[k] && !['rpm', 'coolant_c', 'load_pct'].includes(k)) parts.push(`${DIAG_LIVE_LABEL[k][0]} ${f(L[k], DIAG_LIVE_LABEL[k][1])}`);
  if (parts.length) lines.push('Messwerte: ' + parts.join(', '));
  if (d.freeze) {
    const fv = Object.entries(d.freeze.values).filter(([k]) => DIAG_LIVE_LABEL[k]).map(([k, v]) => `${DIAG_LIVE_LABEL[k][0]} ${f(v, DIAG_LIVE_LABEL[k][1])}`);
    lines.push(`Freeze-Frame zu ${d.freeze.code}${fv.length ? ': ' + fv.join(', ') : ''}`);
  }
  if (d.readiness) {
    const open = d.readiness.items.filter(x => !x.ok).map(x => x.label);
    lines.push(`AU-Bereitschaft (Readiness): ${open.length ? open.length + ' von ' + d.readiness.items.length + ' offen (' + open.join(', ') + ')' : 'alle ' + d.readiness.items.length + ' Prüfungen abgeschlossen'}`);
  }
  if (d.ecus) {
    const bad = d.ecus.filter(e => e.codes.length);
    lines.push(`Steuergeräte-Scan (VW-Konzern): ${d.ecus.length} Steuergeräte, ${bad.length ? bad.reduce((s, e) => s + e.codes.length, 0) + ' Fehlereinträge' : 'keine Fehler'}`);
    bad.forEach(e => e.codes.forEach(x => lines.push(`  ${e.id} ${e.name}: ${x.code}${x.ftb !== '00' ? ' ' + x.ftb : ''} (${x.active ? 'aktiv' : 'sporadisch'})${x.desc ? ' – ' + x.desc : ''}${x.ftb_text ? ', ' + x.ftb_text : ''}`)));
    const neg = d.ecus.filter(e => e.status === 'neg').map(e => e.id + ' ' + e.name);
    if (neg.length) lines.push(`  nicht lesbar: ${neg.join(', ')}`);
  }
  if (d.battery) lines.push('Batterie & Ladung: ' + [d.battery.rest !== undefined && `Ruhespannung ${f(d.battery.rest, ' V')}`, d.battery.crank !== undefined && `Startspannung min. ${f(d.battery.crank, ' V')}`, d.battery.charge !== undefined && `Ladespannung ${f(d.battery.charge, ' V')}`].filter(Boolean).join(', '));
  if (d.since_clear) lines.push(`Seit letztem Löschen: ${d.since_clear.km !== undefined ? f(d.since_clear.km, ' km') : '–'}${d.since_clear.warmups !== undefined ? ', ' + d.since_clear.warmups + ' Warmlaufzyklen' : ''}`);
  if (d.remark) lines.push('Bemerkung Mechaniker: ' + d.remark.split(/\n+/).join('; '));
  lines.push('Generische OBD-Beschreibung – Herstellerdaten und Prüfung durch Mechaniker erforderlich.');
  return lines.join('\n');
}

async function tabletAction(db, sess, body, env, origin, ctx) {
  const action = body.action;
  const code = sess.workshop_code;
  if (NOT_AVAILABLE.includes(action)) throw new HttpError(503, 'not_available', { message: 'Diese Funktion ist auf dem eigenen Server noch nicht eingerichtet.' });
  const emp = await employeeOf(db, sess);

  if (action === 'alex_ask') {
    const [tablet, inventory] = await Promise.all([getTabletData(db, sess), cachedList(db, 'InventoryItem')]);
    const orderCtx = body.order_id ? await alexOrderContext(db, code, body.order_id, tablet).catch(() => null) : null;
    const res = await alexAsk(db, sess, body, env, { ...tablet, inventory: inventory.filter(i => i.workshop_code === code), orderCtx });
    countUsage('alex', 1, code);
    return res;
  }
  // Berichtsheft-Vorschlag: Tätigkeiten des angemeldeten Mitarbeiters an einem Tag (KI nur, wenn ALEX für die Werkstatt freigeschaltet ist)
  if (action === 'berichtsheft_draft') {
    rateLimit('bh:' + sess.employee_id, 30, 3600_000);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
    let useAi = body.ai !== false;
    if (useAi) { try { await workshopGate(db, env, code, 'alex'); } catch (_) { useAi = false; } }
    const [tablet, notes] = await Promise.all([getTabletData(db, sess), cachedList(db, 'InternalNote').catch(() => [])]);
    const res = await berichtsheftDraft(env, emp.name, tablet, notes.filter(n => n.workshop_code === code), date, useAi);
    if (res.ai) countUsage('alex', 1, code);
    return res;
  }
  if (action === 'tire_scan') {
    if (body.order_id) await ownRecord(db, 'Order', body.order_id, code);
    const res = await tireScan(sess, body, env, decodeDataUrl);
    countUsage('scans', 1, code);
    return res;
  }
  // Zuletzt gespeicherten Reifenscan eines Auftrags laden (Tablet zeigt ihn nach Neuladen wieder an)
  if (action === 'tire_scan_get') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    return { ok: true, saved: await loadSavedTireScan(db, env, code, order.id) };
  }
  // Strukturierte Kopie des Befunds (Felder + Foto-Adressen) zusätzlich zur Notiz ablegen
  if (action === 'tire_scan_store') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    if (!env.PHOTOS) return { ok: true, stored: false };
    const raw = JSON.stringify(body.result || null);
    if (!body.result || typeof body.result !== 'object' || raw.length > 30000) throw new HttpError(400, 'params');
    const prefix = `${origin}/photo/${code}/${order.id}/`;
    const photos = {};
    for (const s of TIRE_SLOT_KEYS) {
      const u = body.photos && body.photos[s];
      if (typeof u === 'string' && u.startsWith(prefix) && /\/[a-f0-9]{32}\.(jpg|png|webp)$/.test(u)) photos[s] = u;
    }
    countUsage('kv_writes');
    await env.PHOTOS.put(tireKey(code, order.id), JSON.stringify({ result: JSON.parse(raw), photos, saved_at: nowIso(), saved_by: emp.name }));
    return { ok: true, stored: true };
  }

  if (action === 'diagnosis_save') {
    rateLimit('diag:' + sess.employee_id, 60, 3600_000);
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const d = cleanDiagnosis(body);
    await db.create('InternalNote', { order_id: order.id, content: diagnosisNote(d, emp.name), author_name: emp.name, author_role: ['admin', 'serviceberater', 'mechaniker'].includes(emp.role) ? emp.role : 'mechaniker', workshop_code: code });
    invalidate('InternalNote');
    let vin_set = false, vin_mismatch = null;
    if (d.vin && !d.simulated) {
      const cur = String(order.vin || '').trim().toUpperCase();
      if (!cur || cur === '–') { await db.update('Order', order.id, { vin: d.vin }); invalidate('Order'); vin_set = true; }
      else if (cur !== d.vin) vin_mismatch = cur;
    }
    const entry = { ...d, saved_at: nowIso(), saved_by: emp.name };
    if (env.PHOTOS) {
      const prev = await env.PHOTOS.get(diagKey(code, order.id), { type: 'json' }).catch(() => null);
      countUsage('kv_writes');
      await env.PHOTOS.put(diagKey(code, order.id), JSON.stringify([entry, ...(Array.isArray(prev) ? prev : [])].slice(0, 20)));
    }
    return { ok: true, entry, vin_set, vin_mismatch };
  }
  if (action === 'coding_backup_save') {
    rateLimit('coding:' + sess.employee_id, 30, 3600_000);
    if (!env.PHOTOS) throw new HttpError(503, 'not_available', { message: 'Speicher ist noch nicht eingerichtet.' });
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const d = cleanCodingBackup(body);
    const entry = { ...d, order_id: order.id, saved_at: nowIso(), saved_by: emp.name };
    const push = async key => { const prev = await env.PHOTOS.get(key, { type: 'json' }).catch(() => null); countUsage('kv_writes'); await env.PHOTOS.put(key, JSON.stringify([entry, ...(Array.isArray(prev) ? prev : [])].slice(0, 10))); };
    await push(codingKey(code, order.id));
    if (d.vin && !d.simulated) await push(codingVinKey(code, d.vin));
    const lines = [`Codierungs-Sicherung (${d.simulated ? 'SIMULATION – keine echten Fahrzeugdaten' : 'aus dem Fahrzeug gelesen'}) – ${emp.name}`];
    if (d.vin) lines.push(`FIN: ${d.vin}`); if (d.voltage) lines.push(`Bordspannung: ${String(d.voltage).replace('.', ',')} V`);
    d.ecus.forEach(e => lines.push(`${e.id} ${e.name}: ${[e.part && 'Teil ' + e.part, e.sw && 'SW ' + e.sw, e.coding ? 'Codierung ' + e.coding : 'keine Codierung gelesen'].filter(Boolean).join(', ')}`));
    lines.push('Nur gelesene Werte – es wurde nichts im Fahrzeug geändert.');
    await db.create('InternalNote', { order_id: order.id, content: lines.join('\n').slice(0, 5000), author_name: emp.name, author_role: ['admin', 'serviceberater', 'mechaniker'].includes(emp.role) ? emp.role : 'mechaniker', workshop_code: code });
    invalidate('InternalNote');
    return { ok: true, entry };
  }
  if (action === 'coding_backup_list') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    if (!env.PHOTOS) return { ok: true, items: [] };
    const own = await env.PHOTOS.get(codingKey(code, order.id), { type: 'json' }).catch(() => null);
    const vin = String(order.vin || '').toUpperCase();
    const byVin = /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ? await env.PHOTOS.get(codingVinKey(code, vin), { type: 'json' }).catch(() => null) : null;
    const seen = new Set(); const items = [];
    [...(Array.isArray(own) ? own : []), ...(Array.isArray(byVin) ? byVin : [])].forEach(x => { const k = x.saved_at + x.saved_by; if (!seen.has(k)) { seen.add(k); items.push(x); } });
    items.sort((a, b) => String(b.saved_at).localeCompare(String(a.saved_at)));
    return { ok: true, items: items.slice(0, 15) };
  }
  if (action === 'diagnosis_list') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const list = env.PHOTOS ? await env.PHOTOS.get(diagKey(code, order.id), { type: 'json' }).catch(() => null) : null;
    return { ok: true, items: Array.isArray(list) ? list : [] };
  }

  /* ---- Support aus dem Tablet: Ticket direkt an info@ (ohne Mailprogramm) + Live-Chat wie im Dashboard ---- */
  if (action === 'support_ticket') {
    rateLimit('ticket:' + sess.employee_id, 10, 3600_000);
    const subject = String(body.subject || '').trim().slice(0, 200) || 'Support-Anfrage';
    const message = String(body.message || '').trim().slice(0, 5000);
    if (!message) throw new HttpError(400, 'params', { message: 'Bitte eine Nachricht eingeben.' });
    const ws = await workshopInfo(db, code);
    const device = String(body.device || '').slice(0, 300);
    await storeTicket(env, { source: 'Tablet', subject, message: message + (device ? `\n\nGerät: ${device}` : ''), name: emp.name, email: ws.email, workshop_code: code }).catch(e => console.log('ticket_store', String(e)));
    const r = await sendMail(env, null, {
      to: SUPPORT_TO(env), replyTo: ws.email || undefined, subject: `[Support ${code}] ${subject}`,
      html: mailHtml({ title: 'Support-Anfrage aus dem Tablet', intro: `<b>${esc(emp.name)}</b> (${esc(ws.name)}, Werkstatt-Code ${esc(code)}) schreibt:</p><div style="white-space:pre-wrap;background:#f7f6fb;border-radius:10px;padding:12px 14px;margin:0 0 14px">${esc(message)}</div><p style="font-size:13px;color:#6b6b88;margin:0 0 16px">Betreff: ${esc(subject)}${ws.email ? ` · Antwort geht an ${esc(ws.email)}` : ''}${device ? `<br>Gerät: ${esc(device)}` : ''}`,
        button: { label: 'In der CEO-Konsole öffnen', href: `${origin}/ceo` }, footer: 'Auch in der CEO-Konsole unter „Support“ gespeichert.' }),
    });
    return { ok: true, mailed: r.sent };
  }
  if (action === 'chat_list' || action === 'chat_get' || action === 'chat_send') {
    const prefix = `tablet:${code}:`;
    const own = s0 => s0 && String(s0.user_id || '').startsWith(prefix);
    if (action === 'chat_list') {
      const list = (await db.list('ChatSession', null).catch(() => [])).filter(own)
        .sort((a, b) => String(b.last_message_at || b.updated_date || '').localeCompare(String(a.last_message_at || a.updated_date || '')));
      return { ok: true, sessions: list.map(x => ({ id: x.id, subject: x.subject, status: x.status, user_name: x.user_name, last_message: String(x.last_message || '').slice(0, 200), last_message_at: x.last_message_at || x.updated_date, last_sender: x.last_sender, unread: !!x.unread_user })) };
    }
    let session = body.id ? await db.get('ChatSession', String(body.id)).catch(() => null) : null;
    if (body.id && !own(session)) throw new HttpError(404, 'not_found');
    if (action === 'chat_get') {
      if (!session) throw new HttpError(404, 'not_found');
      const msgs = (await db.list('ChatMessage', { session_id: session.id }, { limit: 500 })).sort((a, b) => String(a.created_date).localeCompare(String(b.created_date)));
      if (session.unread_user) await db.update('ChatSession', session.id, { unread_user: false }).catch(() => {});
      return { ok: true, session: { id: session.id, subject: session.subject, status: session.status }, messages: msgs.map(m => ({ id: m.id, sender: m.sender, author_name: m.author_name, content: m.content, attachments: m.attachments || [], created_date: m.created_date })) };
    }
    rateLimit('chat:' + sess.employee_id, 60, 3600_000);
    const content = String(body.content || '').trim().slice(0, 5000);
    if (!content) throw new HttpError(400, 'params', { message: 'Bitte eine Nachricht eingeben.' });
    if (!session) {
      const subject = String(body.subject || '').trim().slice(0, 200);
      if (!subject) throw new HttpError(400, 'params', { message: 'Bitte einen Betreff eingeben.' });
      const ws = await workshopInfo(db, code);
      session = await db.create('ChatSession', {
        subject, status: 'offen', priority: 'normal', user_id: `${prefix}${sess.employee_id}`,
        user_name: `${emp.name} · ${ws.name} (${code}, Tablet)`, user_email: ws.email || '',
        last_message: content.slice(0, 300), last_message_at: nowIso(), last_sender: 'user', unread_admin: true, unread_user: false,
      });
    } else {
      await db.update('ChatSession', session.id, { last_message: content.slice(0, 300), last_message_at: nowIso(), last_sender: 'user', unread_admin: true, ...(session.status === 'abgeschlossen' ? { status: 'offen' } : {}) });
    }
    await db.create('ChatMessage', { session_id: session.id, user_id: session.user_id, sender: 'user', author_name: emp.name, content });
    const q = mailSupportChat(env, { toAdmin: true, session, content, user: { workshop_code: code }, attachments: [] }).catch(e => console.log('chat_mail', String(e)));
    if (ctx && ctx.waitUntil) ctx.waitUntil(q);
    return { ok: true, id: session.id };
  }

  if (action === 'media_upload') {
    if (!env.PHOTOS) throw new HttpError(503, 'not_available', { message: 'Foto-Speicher ist noch nicht eingerichtet.' });
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const { bytes, contentType, ext } = decodeDataUrl(body.data_url);
    const opId = opIdOf(body);
    const key = `${code}/${order.id}/${opId ? 'op-' + opId : randomHex(16)}.${ext}`;
    if (opId && body.replay) {
      // schon einmal angekommen (Antwort ging unterwegs verloren) → nicht doppelt anlegen
      const done = (await cachedList(db, 'MediaItem').catch(() => [])).find(m => m.file_url === `${origin}/photo/${key}`);
      if (done) return { ok: true, file_url: done.file_url, media_id: done.id, replayed: true };
    }
    await env.PHOTOS.put(key, bytes, { metadata: { contentType, uploaded_by: emp.name, uploaded_at: nowIso() } });
    countUsage('photos', 1, code); countUsage('kv_writes');
    const fileUrl = `${origin}/photo/${key}`;
    const media = await db.create('MediaItem', {
      file_url: fileUrl, media_type: 'foto', order_id: order.id, workshop_code: code,
      caption: String(body.caption || '').slice(0, 200), uploaded_by_name: emp.name,
      ...(body.task_id ? { task_id: String(body.task_id).slice(0, 64) } : {}),
    });
    invalidate('MediaItem');
    if (body.set_as_vehicle_photo) { await db.update('Order', order.id, { vehicle_photo: fileUrl }); invalidate('Order'); }
    return { ok: true, file_url: fileUrl, media_id: media.id };
  }

  if (action === 'task_update') {
    const task = await db.get('OrderTask', body.task_id).catch(() => null);
    if (!task) throw new HttpError(404, 'not_found');
    if (task.workshop_code !== code) await ownRecord(db, 'Order', task.order_id, code);
    const status = ['offen', 'in_arbeit', 'erledigt'].includes(body.status) ? body.status : null;
    if (!status) throw new HttpError(400, 'params');
    const upd = { status };
    if (status === 'erledigt') { upd.completed_by = emp.name; upd.completed_date = clientTime(body); }
    // Tablet zeigt zusammengeführte Aufgaben → alle dazugehörigen Datensätze mitziehen
    const siblings = task.order_id ? await db.list('OrderTask', { order_id: task.order_id }, { limit: 500 }).catch(() => [task]) : [task];
    const ids = siblingIds(siblings.some(t => t.id === task.id) ? siblings : [...siblings, task], task.id);
    for (const id of ids) {
      const cur = id === task.id ? task : siblings.find(t => t.id === id);
      if (cur && (id === task.id || cur.status !== status)) await db.update('OrderTask', id, upd);
    }
    invalidate('OrderTask');
    // Erste Aufgabe begonnen/erledigt → Auftrag von „Fahrzeug angenommen“ auf „Reparatur läuft“ (sichtbar in Base44 + Kundenportal)
    let orderStatus = null;
    if (status !== 'offen' && task.order_id) {
      const order = await db.get('Order', task.order_id).catch(() => null);
      if (order && order.workshop_code === code && ['termin_geplant', 'fahrzeug_angenommen'].includes(order.status)) {
        await db.update('Order', order.id, { status: 'reparatur_laeuft' });
        invalidate('Order'); orderStatus = 'reparatur_laeuft';
      }
    }
    // Hebebühnen-Ansicht im Dashboard liest Fortschritt/aktuelle Aufgabe vom Lift → hier nachziehen
    await syncLiftProgress(db, task.order_id, code).catch(e => console.log('lift_sync', String(e)));
    return { ok: true, order_status: orderStatus };
  }
  if (action === 'task_create') {
    rateLimit('taskc:' + sess.employee_id, 60, 3600_000);
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim().slice(0, n);
    const title = clean(body.title, 120);
    if (!title) throw new HttpError(400, 'params');
    const est = Number(body.estimated_minutes);
    const existing = await db.list('OrderTask', { order_id: order.id }, { limit: 500 });
    const task = await db.create('OrderTask', {
      order_id: order.id, workshop_code: code, title, description: clean(body.description, 1000) || null, status: 'offen',
      order_index: existing.reduce((m, t) => Math.max(m, Number(t.order_index) || 0), 0) + 1,
      ...(Number.isFinite(est) && est > 0 && est <= 600 ? { estimated_minutes: Math.round(est) } : {}),
    });
    invalidate('OrderTask');
    await syncLiftProgress(db, order.id, code).catch(e => console.log('lift_sync', String(e)));
    return { ok: true, task_id: task.id };
  }
  if (action === 'worktime_start') {
    if (body.order_id) await ownRecord(db, 'Order', body.order_id, code);
    const start = clientTime(body);
    if (opIdOf(body) && body.replay) {
      const done = (await cachedList(db, 'WorkTime').catch(() => [])).find(w => w.workshop_code === code && w.employee_name === emp.name
        && w.start_timestamp === start && String(w.task_id || '') === String(body.task_id || ''));
      if (done) return { ok: true, worktime_id: done.id, replayed: true };
    }
    const wt = await db.create('WorkTime', {
      employee_name: emp.name, order_id: body.order_id || null, description: String(body.description || '').slice(0, 300),
      start_timestamp: start, workshop_code: code,
      ...(body.task_id ? { task_id: String(body.task_id).slice(0, 64) } : {}),
    });
    invalidate('WorkTime');
    return { ok: true, worktime_id: wt.id };
  }
  if (action === 'worktime_stop') {
    const wt = await ownRecord(db, 'WorkTime', body.worktime_id, code);
    if (wt.end_timestamp) return { ok: true };
    const end = new Date(Math.max(Date.parse(clientTime(body)), Date.parse(wt.start_timestamp) || 0));
    const minutes = Math.min(WORKTIME_CAP_MIN, Math.max(0, Math.round((end - new Date(wt.start_timestamp)) / 60000)));
    await db.update('WorkTime', wt.id, { end_timestamp: end.toISOString(), duration_minutes: minutes });
    invalidate('WorkTime');
    return { ok: true, duration_minutes: minutes };
  }
  // Stempeluhr: Kommen/Gehen je Mitarbeiter (Grundlage für den Arbeitszeiten-Export ans Lohnbüro)
  if (action === 'attendance_status' || action === 'attendance_in' || action === 'attendance_out') {
    const mine = (await db.list('Attendance', { employee_id: sess.employee_id }, { limit: 60, sort: '-clock_in' }))
      .filter(a => a.workshop_code === code);
    let open = mine.find(a => !a.clock_out) || null;
    // vergessen auszustempeln: nach 16 h automatisch schließen und zur Prüfung markieren
    if (open && Date.now() - Date.parse(open.clock_in) > ATTEND_MAX_MIN * 60000) {
      const end = new Date(Date.parse(open.clock_in) + ATTEND_MAX_MIN * 60000);
      const brk = statutoryBreak(ATTEND_MAX_MIN);
      await db.update('Attendance', open.id, { clock_out: end.toISOString(), break_minutes: brk, duration_minutes: ATTEND_MAX_MIN - brk, needs_review: true, note: 'Nicht ausgestempelt – bitte prüfen' });
      open = null;
    }
    const today = berlinDate();
    const todayMin = mine.filter(a => a.work_date === today && a.clock_out).reduce((s, a) => s + (Number(a.duration_minutes) || 0), 0);
    if (action === 'attendance_status') return { ok: true, open, today_minutes: todayMin };
    if (action === 'attendance_in') {
      if (open) return { ok: true, open, already: true, today_minutes: todayMin };
      const rec = await db.create('Attendance', { employee_id: sess.employee_id, employee_name: emp.name, work_date: today, clock_in: clientTime(body), source: 'tablet', break_minutes: 0, workshop_code: code });
      return { ok: true, open: rec, today_minutes: todayMin };
    }
    if (!open) return { ok: true, open: null, already: true, today_minutes: todayMin };
    const end = new Date(Math.max(Date.parse(clientTime(body)), Date.parse(open.clock_in)));
    const gross = Math.max(0, Math.round((end - new Date(open.clock_in)) / 60000));
    let brk = Number(body.break_minutes);
    brk = Number.isFinite(brk) && brk >= 0 ? Math.min(Math.round(brk), 240, gross) : statutoryBreak(gross);
    const net = Math.max(0, gross - brk);
    await db.update('Attendance', open.id, { clock_out: end.toISOString(), break_minutes: brk, duration_minutes: net });
    return { ok: true, open: null, closed: { id: open.id, gross, break_minutes: brk, duration_minutes: net }, today_minutes: todayMin + net };
  }
  if (action === 'note_add') {
    const content = String(body.content || '').trim().slice(0, 5000);
    if (!content) throw new HttpError(400, 'params');
    await ownRecord(db, 'Order', body.order_id, code);
    if (opIdOf(body) && body.replay) {
      const since = Date.now() - 72 * 3600_000;
      const done = (await cachedList(db, 'InternalNote').catch(() => [])).find(n => n.order_id === body.order_id && n.content === content
        && String(n.task_id || '') === String(body.task_id || '') && Date.parse(n.created_date || 0) > since);
      if (done) return { ok: true, replayed: true };
    }
    await db.create('InternalNote', { order_id: body.order_id, content, author_name: emp.name, author_role: ['admin', 'serviceberater', 'mechaniker'].includes(emp.role) ? emp.role : 'mechaniker', workshop_code: code, ...(body.task_id ? { task_id: String(body.task_id).slice(0, 64) } : {}) });
    invalidate('InternalNote');
    return { ok: true };
  }
  // Qualitätskontrolle: jeder Haken wird sofort am Auftrag gespeichert (überlebt Neuladen/Gerätewechsel)
  if (action === 'qc_save') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    if (!Array.isArray(body.qc) || !body.qc.length || body.qc.length > 80) throw new HttpError(400, 'params');
    const prev = Array.isArray(order.qc_checklist) ? order.qc_checklist : [];
    const qc = body.qc.map(q => {
      const label = String((q && q.label) || '').slice(0, 200);
      const group = String((q && q.group) || '').slice(0, 80);
      // Status: ok = erledigt, na = nicht erforderlich, nm = nicht möglich (ältere Tablets senden nur checked)
      const raw = q && ['ok', 'na', 'nm'].includes(q.status) ? q.status : '';
      const checked = !!(q && q.checked) || !!raw;
      const status = checked ? (raw || 'ok') : '';
      const old = prev.find(p => p.label === label);
      const oldStatus = old ? (old.status || (old.checked ? 'ok' : '')) : null;
      // Wer/wann nur ändern, wenn sich die Antwort wirklich ändert
      if (old && oldStatus === status) return { label, group, status, checked, by: old.by || '', at: old.at || '' };
      return { label, group, status, checked, by: checked ? emp.name : '', at: checked ? clientTime(body) : '' };
    });
    await db.update('Order', order.id, { qc_checklist: qc });
    invalidate('Order');
    return { ok: true, qc };
  }
  // Teil anfordern (z. B. per ALEX „Teil fehlt: Ölfilter“): erscheint im Büro beim Auftrag unter Teile als „offen“ (noch zu bestellen)
  if (action === 'part_request') {
    rateLimit('partreq:' + sess.employee_id, 60, 3600_000);
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
    const name = clean(body.part_name, 160);
    if (!name) throw new HttpError(400, 'params', { message: 'Bitte das Teil benennen.' });
    const qty = Math.min(999, Math.max(1, Math.round(Number(body.quantity) || 1)));
    const note = clean(body.note, 300);
    const rec = await db.create('PartOrder', { part_name: name, quantity: qty, related_order_id: order.id, status: 'offen',
      notes: `Angefordert am Tablet von ${emp.name}${note ? ' – ' + note : ''}`, workshop_code: code });
    invalidate('PartOrder');
    return { ok: true, part_order_id: rec.id };
  }
  // Zusatzmangel erfassen/ändern (nur solange noch keine Kundenfreigabe angefragt ist)
  if (action === 'defect_save') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const data = cleanDefectInput(body, origin, code);
    if (body.defect_id) {
      const d = await ownRecord(db, 'DefectReport', body.defect_id, code);
      if (d.order_id !== order.id) throw new HttpError(404, 'not_found');
      if ((d.status || 'erfasst') !== 'erfasst') throw new HttpError(409, 'locked', { message: 'Für diesen Mangel wurde schon eine Kundenfreigabe angefragt – Änderungen bitte über das Büro.' });
      if ('title' in data && !data.title) throw new HttpError(400, 'params', { message: 'Bitte den Mangel kurz benennen.' });
      await db.update('DefectReport', d.id, data);
      invalidate('DefectReport');
      return { ok: true, defect_id: d.id };
    }
    if (!data.title) throw new HttpError(400, 'params', { message: 'Bitte den Mangel kurz benennen.' });
    const opId = opIdOf(body);
    if (opId && body.replay) {
      const done = (await cachedList(db, 'DefectReport').catch(() => [])).find(x => x.order_id === order.id && x.title === data.title && x.created_by_name === emp.name && Date.parse(x.created_date || 0) > Date.now() - 864e5);
      if (done) return { ok: true, defect_id: done.id, replayed: true };
    }
    const rec = await db.create('DefectReport', { priority: 'gelb', ...data, order_id: order.id, status: 'erfasst', created_by_name: emp.name,
      license_plate: order.license_plate || '', ...(order.vehicle_id ? { vehicle_id: order.vehicle_id } : {}), workshop_code: code });
    invalidate('DefectReport');
    return { ok: true, defect_id: rec.id };
  }
  if (action === 'defect_delete') {
    const d = await ownRecord(db, 'DefectReport', body.defect_id, code);
    if ((d.status || 'erfasst') !== 'erfasst') throw new HttpError(409, 'locked', { message: 'Für diesen Mangel wurde schon eine Kundenfreigabe angefragt.' });
    await db.remove('DefectReport', d.id);
    invalidate('DefectReport');
    return { ok: true };
  }
  // Kundenfreigabe anfordern: legt eine Freigabe-Anfrage an (Dashboard + Kundenportal), optional Mail an den Kunden
  if (action === 'defect_request_approval') {
    const d = await ownRecord(db, 'DefectReport', body.defect_id, code);
    const order = await ownRecord(db, 'Order', d.order_id, code);
    if (d.approval_id || (d.status || 'erfasst') !== 'erfasst') return { ok: true, approval_id: d.approval_id || null, already: true };
    if (!(Number(d.estimated_cost) > 0)) throw new HttpError(400, 'cost_required', { message: 'Für die Kundenfreigabe bitte zuerst eine Kostenschätzung eintragen.' });
    const description = [d.description, `Priorität: ${DEFECT_PRIO[d.priority] || DEFECT_PRIO.gelb}`, d.voice_note && d.voice_note !== d.description ? `Notiz Mechaniker: ${d.voice_note}` : '']
      .filter(Boolean).join('\n\n').slice(0, 4000);
    const ap = await db.create('ApprovalRequest', { order_id: order.id, title: d.title, description, additional_cost: Number(d.estimated_cost), status: 'ausstehend',
      created_by_name: emp.name, customer_name: order.customer_name || '', license_plate: order.license_plate || '', vehicle_brand: order.vehicle_brand || '', vehicle_model: order.vehicle_model || '', workshop_code: code });
    await db.update('DefectReport', d.id, { status: 'freigabe_angefragt', approval_id: ap.id });
    invalidate('DefectReport', 'ApprovalRequest');
    const canMail = !!(order.email && order.customer_token);
    if (body.notify_customer !== false && canMail && ctx) ctx.waitUntil(mailStatusUpdate(env, db, order, 'freigabe_erforderlich').catch(e => console.log('mail', String(e))));
    return { ok: true, approval_id: ap.id, customer_notified: body.notify_customer !== false && canMail, has_portal: !!order.customer_token };
  }
  // Fahrzeugdaten (Öl, Reifendruck, Wartungsvorgaben, Anzugsmomente) am Fahrzeug speichern – gelten für alle künftigen Aufträge
  if (action === 'vehicle_specs_save') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    const str = (v, n) => String(v == null ? '' : v).replace(/\u0000/g, '').trim().slice(0, n);
    const data = {};
    for (const f of ['oil_capacity', 'oil_spec', 'tire_pressure_front', 'tire_pressure_rear']) if (f in body) data[f] = str(body[f], 80);
    if ('maintenance_specs' in body) data.maintenance_specs = str(body.maintenance_specs, 4000);
    if ('torque_specs' in body) {
      if (!Array.isArray(body.torque_specs) || body.torque_specs.length > 40) throw new HttpError(400, 'params');
      data.torque_specs = body.torque_specs.map(t => ({ part: str(t && t.part, 80), value: str(t && t.value, 40) })).filter(t => t.part || t.value);
    }
    if (!Object.keys(data).length) throw new HttpError(400, 'params');
    data.specs_updated_by = emp.name; data.specs_updated_at = nowIso();
    const v = await ensureVehicle(db, order, code, data);
    return { ok: true, vehicle_id: v.id };
  }
  if (action === 'order_complete') {
    const order = await ownRecord(db, 'Order', body.order_id, code);
    // Wiederholung aus der Offline-Warteschlange: schon abgeschlossen → keine zweite Meldung/Kunden-Mail
    if (body.replay && ['abholbereit', 'abgeschlossen'].includes(order.status)) return { ok: true, replayed: true };
    const doneAt = clientTime(body);
    const qc = Array.isArray(body.qc) ? body.qc.slice(0, 80) : [];
    const QC_TXT = { na: ' (nicht erforderlich)', nm: ' (nicht möglich)' };
    let lastGroup = '';
    const lines = [];
    qc.forEach(q => {
      const g = String(q.group || '').slice(0, 80);
      if (g && g !== lastGroup) { lines.push(`${lines.length ? '\n' : ''}${g}`); lastGroup = g; }
      const st = ['ok', 'na', 'nm'].includes(q.status) ? q.status : (q.checked ? 'ok' : '');
      lines.push(`${st === 'ok' ? '✓' : st === 'na' ? '–' : st === 'nm' ? '!' : '✗'} ${String(q.label || '').slice(0, 200)}${QC_TXT[st] || ''}`);
    });
    await db.create('WorkshopLog', {
      title: 'Qualitätsprüfung & Fertigmeldung', log_type: 'qualitaet',
      description: lines.length ? lines.join('\n') : 'Auftrag am Tablet abgeschlossen.',
      related_order_id: order.id, employee_name: emp.name, log_date: doneAt,
      vehicle_info: [order.vehicle_brand, order.vehicle_model, order.license_plate].filter(Boolean).join(' '), workshop_code: code,
    });
    const tasks = (await cachedList(db, 'OrderTask')).filter(t => t.order_id === order.id && t.status !== 'erledigt');
    for (const t of tasks) await db.update('OrderTask', t.id, { status: 'erledigt', completed_by: emp.name, completed_date: doneAt });
    await db.update('Order', order.id, { status: 'abholbereit' });
    invalidate('Order', 'OrderTask');
    if (body.notify_customer !== false && ctx) ctx.waitUntil(mailReady(env, db, order).catch(e => console.log('mail', String(e))));
    return { ok: true, email_queued: !!(env.RESEND_API_KEY && order.email) };
  }
  if (action === 'send_portal_link') {
    if (!['admin', 'serviceberater'].includes(sess.role)) throw new HttpError(403, 'forbidden');
    const order = await ownRecord(db, 'Order', body.order_id, code);
    if (!order.customer_token) throw new HttpError(400, 'no_portal');
    if (!order.email) throw new HttpError(400, 'no_email');
    if (!env.RESEND_API_KEY) throw new HttpError(503, 'not_available', { message: 'E-Mail-Versand ist noch nicht eingerichtet.' });
    const r = await mailPortalLink(env, db, order);
    if (!r.sent) throw new HttpError(502, 'mail_failed');
    return { ok: true, sent_to: order.email.replace(/^(.).*(@.*)$/, '$1…$2') };
  }
  if (action === 'tire_update' || action === 'tire_checkout' || action === 'tire_checkin' || action === 'tire_photo') {
    const tire = await ownRecord(db, 'TireSet', body.id, code);
    const stored = isStoredTire(tire);
    const hist = entry => [...(Array.isArray(tire.history) ? tire.history : []), { at: nowIso(), by: emp.name, ...entry }].slice(-50);
    if (action === 'tire_photo') {
      // Foto direkt am Reifensatz (Zustand, Schäden, DOT) – liegt im eigenen Foto-Speicher
      if (!env.PHOTOS) throw new HttpError(503, 'not_available', { message: 'Foto-Speicher ist noch nicht eingerichtet.' });
      const photos = Array.isArray(tire.photos) ? tire.photos : [];
      if (photos.length >= 30) throw new HttpError(400, 'too_many', { message: 'Maximal 30 Fotos pro Reifensatz.' });
      const opId = opIdOf(body);
      const { bytes, contentType, ext } = decodeDataUrl(body.data_url);
      const key = `${code}/tires/${tire.id}/${opId ? 'op-' + opId : randomHex(16)}.${ext}`;
      const url = `${origin}/photo/${key}`;
      if (photos.some(p => p.url === url)) return { ok: true, photos, replayed: true };
      await env.PHOTOS.put(key, bytes, { metadata: { contentType, uploaded_by: emp.name, uploaded_at: nowIso() } });
      countUsage('photos', 1, code); countUsage('kv_writes');
      const caption = String(body.caption || '').trim().slice(0, 120);
      const next = [...photos, { url, at: nowIso(), by: emp.name, ...(caption ? { caption } : {}) }];
      await db.update('TireSet', tire.id, { photos: next });
      invalidate('TireSet');
      return { ok: true, photos: next };
    }
    if (action === 'tire_checkout') {
      // Räder ausgelagert (z. B. beim Saisonwechsel montiert) → Platz wird frei
      if (!stored) return { ok: true, status: 'ausgelagert' };
      const upd = { status: 'ausgelagert', removal_date: berlinDate(), history: hist({ type: 'auslagerung', location: tire.storage_location || '' }) };
      await db.update('TireSet', tire.id, upd);
      invalidate('TireSet');
      return { ok: true, ...upd };
    }
    const allowed = ['tread_depth', 'condition', 'season', 'storage_location', 'storage_hall', 'storage_rack', 'storage_level', 'storage_compartment'];
    const upd = {};
    allowed.forEach(k => { if (body[k] !== undefined) upd[k] = typeof body[k] === 'string' ? body[k].trim().slice(0, 40) : body[k]; });
    if (upd.season && !['sommer', 'winter', 'ganzjahr'].includes(upd.season)) throw new HttpError(400, 'invalid_season');
    if (upd.condition && !['neu', 'gut', 'mittel', 'abgefahren'].includes(upd.condition)) throw new HttpError(400, 'invalid_condition');
    if (upd.tread_depth !== undefined) { upd.tread_depth = Number(upd.tread_depth); if (!(upd.tread_depth >= 0 && upd.tread_depth <= 12)) throw new HttpError(400, 'params'); }
    if (body.tires !== undefined) {
      upd.tires = cleanTires(body.tires);
      const depths = upd.tires.map(x => x.tread_depth).filter(v => typeof v === 'number');
      if (depths.length && body.tread_depth === undefined) upd.tread_depth = Math.min(...depths); // Satz = schlechtester Reifen
    }
    // Lagerplatz immer aus Halle-Regal-Ebene-Fach bilden, sobald eins davon geändert wird
    const parts = ['storage_hall', 'storage_rack', 'storage_level', 'storage_compartment'];
    if (parts.some(k => upd[k] !== undefined)) upd.storage_location = parts.map(k => String(upd[k] ?? tire[k] ?? '').trim()).filter(Boolean).join('-');
    const newLoc = upd.storage_location !== undefined ? upd.storage_location : tire.storage_location;
    const moved = locKey(newLoc) !== locKey(tire.storage_location);
    if (action === 'tire_checkin' && !newLoc) throw new HttpError(400, 'params', { message: 'Bitte einen Lagerplatz angeben.' });
    if ((action === 'tire_checkin' || (stored && moved)) && newLoc) {
      const other = await tireOccupant(db, code, newLoc, tire.id);
      if (other) throw new HttpError(409, 'location_occupied', { message: `Platz ${newLoc} ist schon belegt (${[other.customer_name, other.license_plate].filter(Boolean).join(', ') || 'anderer Reifensatz'}).` });
    }
    if (action === 'tire_checkin') {
      if (stored && !moved) return { ok: true, status: 'eingelagert' };
      Object.assign(upd, { status: 'eingelagert', storage_date: berlinDate(), removal_date: null, history: hist({ type: 'einlagerung', location: newLoc }) });
    } else {
      if (!Object.keys(upd).length) throw new HttpError(400, 'params');
      if (stored && moved) upd.history = hist({ type: 'umlagerung', location: newLoc, note: tire.storage_location ? `vorher ${tire.storage_location}` : '' });
    }
    await db.update('TireSet', tire.id, upd);
    invalidate('TireSet');
    return { ok: true, ...upd };
  }
  throw new HttpError(400, 'unknown_action');
}

/* ---------------- Kundenportal ---------------- */
async function portalOrder(db, token) {
  token = String(token || '').trim();
  if (token.length < 6 || token.length > 128) throw new HttpError(404, 'not_found');
  const rows = await db.list('Order', { customer_token: token }, { limit: 1 });
  if (!rows[0]) throw new HttpError(404, 'not_found');
  return rows[0];
}
async function portalApi(db, body, env, ctx, origin) {
  const order = await portalOrder(db, body.token);
  const code = order.workshop_code;
  await workshopGate(db, env, code, 'kundenportal');
  const action = body.action || 'get';

  if (action === 'get') {
    const [approvals, media, apptsByOrder, apptsByToken, services, logs, profiles, messages] = await Promise.all([
      db.list('ApprovalRequest', { order_id: order.id }),
      db.list('MediaItem', { order_id: order.id }),
      db.list('Appointment', { order_id: order.id }),
      db.list('Appointment', { customer_token: order.customer_token }),
      cachedList(db, 'Service'),
      db.list('WorkshopLog', { related_order_id: order.id }),
      cachedList(db, 'WorkshopProfile'),
      db.list('OrderMessage', { order_id: order.id }).catch(() => []),
    ]);
    // Nachrichten der Werkstatt als vom Kunden gelesen markieren (im Hintergrund)
    const unreadForCustomer = messages.filter(m => m.sender === 'werkstatt' && !m.read_by_customer).slice(0, 20);
    if (unreadForCustomer.length && ctx) ctx.waitUntil(Promise.all(unreadForCustomer.map(m => db.update('OrderMessage', m.id, { read_by_customer: true }).catch(() => {}))));
    const appts = [...new Map([...apptsByOrder, ...apptsByToken].map(a => [a.id, a])).values()]
      .sort((a, b) => String(a.appointment_date + a.time_slot).localeCompare(String(b.appointment_date + b.time_slot)));
    const prof = profiles.find(p => p.workshop_code === code) || {};
    // Fahrzeugdiagnose nur, wenn die Werkstatt sie ausdrücklich fürs Portal freigegeben hat (nie Simulation, nie interne Bemerkung)
    const diagList = env.PHOTOS ? await env.PHOTOS.get(diagKey(code, order.id), { type: 'json' }).catch(() => null) : null;
    const shared = Array.isArray(diagList) ? diagList.find(d => d && d.share && !d.simulated) : null;
    const diagnosis = shared ? { saved_at: shared.saved_at, cleared: !!shared.cleared, codes: (shared.codes || []).map(c => ({ code: c.code, type: c.type, desc: c.desc })), mil: shared.live ? shared.live.mil : undefined } : null;
    const { customer_token, billing_street, billing_zip, billing_city, ...pubOrder } = order;
    return {
      order: pubOrder,
      diagnosis,
      approvals,
      media: media.filter(m => m.media_type === 'foto' || !m.media_type).map(m => ({ id: m.id, file_url: m.file_url, caption: m.caption, created_date: m.created_date })),
      appointments: appts.map(({ customer_token: _t, owner_user_id, ...a }) => a),
      services: services.filter(s => s.is_active !== false && (!s.workshop_code || s.workshop_code === code))
        .map(s => ({ id: s.id, name: s.name, category: s.category, description: s.description, estimated_duration_minutes: s.estimated_duration_minutes, base_price: s.base_price, price_range_min: s.price_range_min, price_range_max: s.price_range_max, is_active: s.is_active, workshop_code: s.workshop_code })),
      workshop_logs: logs.map(l => ({ id: l.id, title: l.title, log_type: l.log_type, description: l.description, log_date: l.log_date, employee_name: l.employee_name })),
      workshop: { name: prof.company_name || '', phone: prof.phone || '', email: prof.email || '', address: [prof.address_street, [prof.address_zip, prof.address_city].filter(Boolean).join(' ')].filter(Boolean).join(', ') },
      messages: messages.map(m => ({ id: m.id, sender: m.sender, sender_name: m.sender === 'kunde' ? '' : (m.sender_name || prof.company_name || 'Werkstatt'), content: m.content, attachments: Array.isArray(m.attachments) ? m.attachments : [], created_date: m.created_date }))
        .sort((a, b) => String(a.created_date).localeCompare(String(b.created_date))),
    };
  }
  if (action === 'respond') {
    const decision = body.decision;
    if (!['freigegeben', 'abgelehnt', 'rueckruf_angefordert'].includes(decision)) throw new HttpError(400, 'params');
    const ap = await db.get('ApprovalRequest', body.approval_id).catch(() => null);
    if (!ap || ap.order_id !== order.id) throw new HttpError(404, 'not_found');
    if (ap.status !== 'ausstehend' && ap.status !== 'rueckruf_angefordert') throw new HttpError(409, 'already_answered');
    await db.update('ApprovalRequest', ap.id, { status: decision, customer_response_date: nowIso() });
    if (ctx) ctx.waitUntil(mailApprovalAnswer(env, db, order, ap, decision).catch(e => console.log('mail', String(e))));
    return { ok: true };
  }
  if (action === 'book') {
    const a = body.appointment || {};
    const date = String(a.appointment_date || '').slice(0, 10);
    const slot = String(a.time_slot || '').slice(0, 5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !TIME_SLOTS.includes(slot)) throw new HttpError(400, 'invalid_slot');
    const today = berlinToday();
    const dow = new Date(date + 'T12:00:00Z').getUTCDay();
    const [h, m] = slot.split(':').map(Number);
    if (dow === 0 || date < today || (date === today && h * 60 + m - berlinNowMinutes() < 60)) throw new HttpError(400, 'invalid_slot');
    const maxDate = new Date(Date.now() + 90 * 86400_000).toISOString().slice(0, 10);
    if (date > maxDate) throw new HttpError(400, 'invalid_slot');
    const sameDay = await db.list('Appointment', { workshop_code: code, appointment_date: date });
    if (sameDay.some(x => x.status !== 'storniert' && String(x.time_slot).slice(0, 5) === slot)) throw new HttpError(409, 'slot_taken');
    let service = null;
    if (a.service_id) {
      service = (await cachedList(db, 'Service')).find(s => s.id === a.service_id && (!s.workshop_code || s.workshop_code === code)) || null;
    }
    const type = ['fahrzeugabgabe', 'reifenwechsel', 'inspektion', 'sonstiges'].includes(a.appointment_type) ? a.appointment_type : 'sonstiges';
    const created = await db.create('Appointment', {
      order_id: order.id, workshop_code: code, customer_token: order.customer_token,
      customer_name: order.customer_name, phone: order.phone || '', email: order.email || '',
      vehicle_brand: order.vehicle_brand, vehicle_model: order.vehicle_model, license_plate: order.license_plate,
      appointment_type: type, service_id: service ? service.id : null, service_name: service ? service.name : null,
      estimated_duration: service ? service.estimated_duration_minutes || 30 : 30,
      appointment_date: date, time_slot: slot, status: 'offen',
      notification_channel: 'email', notification_sent: false, notes: 'Online gebucht (Kundenportal)',
    });
    invalidate('Appointment');
    if (ctx) ctx.waitUntil(mailBooking(env, db, order, created).catch(e => console.log('mail', String(e))));
    const { customer_token: _ct, owner_user_id: _ou, ...pubAppt } = created;
    return { ok: true, appointment_id: created.id, appointment: pubAppt };
  }
  if (action === 'attachment_upload') {
    rateLimit('portalfile:' + order.id, 30, 3600_000);
    return { ok: true, attachment: await storeAttachment(env, origin, code, body.data_url, body.name) };
  }
  if (action === 'message_send') {
    const attachments = cleanAttachments(body.attachments, origin, code);
    const content = String(body.content || '').trim().slice(0, 2000) || (attachments.length ? ATTACH_MARK : '');
    if (!content) throw new HttpError(400, 'params');
    rateLimit('portalmsg:' + order.id, 30, 3600_000);
    const created = await db.create('OrderMessage', {
      order_id: order.id, workshop_code: code, sender: 'kunde', sender_name: order.customer_name || 'Kunde',
      content, attachments, read_by_customer: true, read_by_workshop: false,
    });
    if (ctx) ctx.waitUntil(mailCustomerMessage(env, db, order, content, attachments).catch(e => console.log('mail', String(e))));
    return { ok: true, message: { id: created.id, sender: 'kunde', content, attachments, created_date: created.created_date || nowIso() } };
  }
  if (action === 'cancel') {
    const ap = await db.get('Appointment', body.appointment_id).catch(() => null);
    if (!ap || (ap.order_id !== order.id && ap.customer_token !== order.customer_token)) throw new HttpError(404, 'not_found');
    if (String(ap.appointment_date).slice(0, 10) < berlinToday()) throw new HttpError(400, 'past');
    await db.update('Appointment', ap.id, { status: 'storniert' });
    invalidate('Appointment');
    // Aus der Anfrage automatisch angelegter Auftrag fällt mit dem Termin weg
    if (ap.order_id) { const po = await db.get('Order', ap.order_id).catch(() => null); if (po && po.workshop_code === code && await dropPlanned(db, po).catch(() => false)) invalidate('Order', 'OrderTask', 'InvoiceItem'); }
    return { ok: true };
  }
  throw new HttpError(400, 'unknown_action');
}


/* ---------------- E-Mails (Resend) ----------------
 * Secret RESEND_API_KEY + Variable MAIL_FROM (z. B. "AutoLeitwerk <noreply@autoleitwerk.de>").
 * Ohne Schlüssel wird nichts verschickt – die Aktionen funktionieren trotzdem. */
const PORTAL_BASE = 'https://kabarabusiness-creator.github.io/werkstattflow-pilot/kundenapp.html';
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function mailHtml({ title, intro, rows = [], button, footer }) {
  return `<!doctype html><html lang="de"><body style="margin:0;background:#f4f4f7;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1a1a2e">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:14px;overflow:hidden">
<tr><td style="background:#1a1a2e;padding:18px 24px;color:#fff;font-weight:700;font-style:italic;letter-spacing:.5px"><span style="color:#a78bfa">AUTO</span>LEITWERK</td></tr>
<tr><td style="padding:24px">
<h1 style="font-size:20px;margin:0 0 10px">${esc(title)}</h1>
<p style="font-size:15px;line-height:1.55;margin:0 0 16px">${intro}</p>
${rows.length ? `<table width="100%" cellpadding="0" cellspacing="0" style="background:#f7f6fb;border-radius:10px;padding:12px 14px;margin-bottom:18px">${rows.map(([k, v]) => `<tr><td style="font-size:13px;color:#6b6b88;padding:3px 0">${esc(k)}</td><td style="font-size:14px;font-weight:600;text-align:right;padding:3px 0">${esc(v)}</td></tr>`).join('')}</table>` : ''}
${button ? `<a href="${esc(button.href)}" style="display:inline-block;background:#7c3aed;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">${esc(button.label)}</a>` : ''}
<p style="font-size:12.5px;color:#6b6b88;line-height:1.5;margin:22px 0 0">${footer || ''}</p>
</td></tr></table>
<p style="font-size:11px;color:#8a8aa8;margin-top:14px">Gesendet über AutoLeitwerk · <a href="https://kabarabusiness-creator.github.io/werkstattflow-pilot/datenschutz.html" style="color:#8a8aa8">Datenschutz</a></p>
</td></tr></table></body></html>`;
}
async function workshopInfo(db, code) {
  const [profiles, workshops] = await Promise.all([cachedList(db, 'WorkshopProfile'), cachedList(db, 'Workshop')]);
  const p = profiles.find(x => x.workshop_code === code) || {};
  const w = workshops.find(x => x.code === code) || {};
  return { name: p.company_name || w.name || 'Ihre Werkstatt', phone: p.phone || '', email: p.email || '',
    address: [p.address_street, [p.address_zip, p.address_city].filter(Boolean).join(' ')].filter(Boolean).join(', ') };
}
function contactFooter(ws) {
  return `${esc(ws.name)}${ws.address ? ' · ' + esc(ws.address) : ''}${ws.phone ? '<br>Telefon: ' + esc(ws.phone) : ''}${ws.email ? ' · ' + esc(ws.email) : ''}`;
}
async function sendMail(env, db, { to, subject, html, replyTo, orderId, code, statusText, attachments }) {
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(to || ''));
  if (!env.RESEND_API_KEY || !valid) return { sent: false, reason: !env.RESEND_API_KEY ? 'not_configured' : 'no_email' };
  let state = 'gesendet', reason = null;
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'AutoLeitwerk <noreply@autoleitwerk.de>', to: [to], subject, html, reply_to: replyTo || undefined, ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}) }),
    });
    if (!res.ok) { state = 'fehlgeschlagen'; reason = `${res.status} ${(await res.text()).slice(0, 200)}`; console.log('mail_error', reason); }
  } catch (e) { state = 'fehlgeschlagen'; reason = String(e); }
  countUsage(state === 'gesendet' ? 'emails' : 'emails_failed', 1, code);
  if (orderId && db) {
    await db.create('Notification', { order_id: orderId, channel: 'email', subject, body: subject, recipient: to, status_text: statusText || '', delivery_state: state, workshop_code: code }).catch(() => {});
  }
  return { sent: state === 'gesendet', reason };
}
const portalLink = o => `${PORTAL_BASE}?token=${encodeURIComponent(o.customer_token || '')}`;
const fmtDate = d => { const [y, m, dd] = String(d).slice(0, 10).split('-'); return `${dd}.${m}.${y}`; };
async function mailPortalLink(env, db, order) {
  const ws = await workshopInfo(db, order.workshop_code);
  return sendMail(env, db, {
    to: order.email, replyTo: ws.email, orderId: order.id, code: order.workshop_code, statusText: 'Portal-Link',
    subject: `Ihr Fahrzeug bei ${ws.name} – Status online verfolgen`,
    html: mailHtml({ title: `Hallo ${order.customer_name || ''},`, intro: `Ihr Fahrzeug ist bei <b>${esc(ws.name)}</b> angenommen. Über Ihr persönliches Kundenportal sehen Sie jederzeit den aktuellen Stand, können Zusatzarbeiten freigeben und Termine buchen.`,
      rows: [['Fahrzeug', [order.vehicle_brand, order.vehicle_model].filter(Boolean).join(' ')], ['Kennzeichen', order.license_plate || '–'], ['Auftrag', '#' + (order.order_number || '')]],
      button: { label: 'Kundenportal öffnen', href: portalLink(order) }, footer: contactFooter(ws) + '<br>Den Link bitte nicht weitergeben – er gilt nur für Ihren Auftrag.' }),
  });
}
async function mailReady(env, db, order) {
  const ws = await workshopInfo(db, order.workshop_code);
  return sendMail(env, db, {
    to: order.email, replyTo: ws.email, orderId: order.id, code: order.workshop_code, statusText: 'Abholbereit',
    subject: `Ihr ${[order.vehicle_brand, order.vehicle_model].filter(Boolean).join(' ') || 'Fahrzeug'} ist abholbereit`,
    html: mailHtml({ title: 'Ihr Fahrzeug ist fertig! 🎉', intro: `Gute Nachricht: Die Arbeiten an Ihrem Fahrzeug sind abgeschlossen und geprüft. Sie können es bei <b>${esc(ws.name)}</b> abholen.`,
      rows: [['Kennzeichen', order.license_plate || '–'], ['Auftrag', '#' + (order.order_number || '')]],
      button: order.customer_token ? { label: 'Details im Kundenportal', href: portalLink(order) } : null, footer: contactFooter(ws) }),
  });
}
async function mailBooking(env, db, order, appt) {
  const ws = await workshopInfo(db, order.workshop_code);
  const rows = [['Datum', fmtDate(appt.appointment_date)], ['Uhrzeit', appt.time_slot + ' Uhr'], ['Anliegen', appt.service_name || appt.appointment_type], ['Fahrzeug', order.license_plate || '–']];
  const r = await sendMail(env, db, {
    to: order.email, replyTo: ws.email, orderId: order.id, code: order.workshop_code, statusText: 'Termin angefragt',
    subject: `Terminanfrage bei ${ws.name}: ${fmtDate(appt.appointment_date)}, ${appt.time_slot} Uhr`,
    html: mailHtml({ title: 'Ihre Terminanfrage ist eingegangen', intro: `Vielen Dank! Ihr Wunschtermin ist bei <b>${esc(ws.name)}</b> eingegangen. Die Werkstatt bestätigt ihn in Kürze.`, rows,
      button: { label: 'Termin im Kundenportal ansehen', href: portalLink(order) }, footer: contactFooter(ws) + '<br>Absagen können Sie den Termin jederzeit im Kundenportal.' }),
  });
  if (ws.email) await sendMail(env, db, { to: ws.email, subject: `Neue Online-Terminanfrage: ${order.customer_name} · ${fmtDate(appt.appointment_date)} ${appt.time_slot}`,
    html: mailHtml({ title: 'Neue Terminanfrage', intro: `${esc(order.customer_name)} hat über das Kundenportal einen Termin angefragt.`, rows: [...rows, ['Kunde', order.customer_name], ['Telefon', order.phone || '–']], footer: 'Bitte im Dashboard bestätigen.' }) });
  return r;
}
async function mailApprovalAnswer(env, db, order, ap, decision) {
  const ws = await workshopInfo(db, order.workshop_code);
  if (!ws.email) return { sent: false, reason: 'no_email' };
  const label = { freigegeben: '✅ freigegeben', abgelehnt: '❌ abgelehnt', rueckruf_angefordert: '📞 Rückruf gewünscht' }[decision] || decision;
  return sendMail(env, db, { to: ws.email, subject: `Freigabe ${label}: ${ap.title || 'Zusatzarbeit'} · ${order.license_plate || ''}`,
    html: mailHtml({ title: `Kunde hat geantwortet: ${label}`, intro: `${esc(order.customer_name)} hat auf die Zusatzarbeit geantwortet.`,
      rows: [['Arbeit', ap.title || '–'], ['Kosten', ap.additional_cost != null ? `${Number(ap.additional_cost).toLocaleString('de-DE')} €` : '–'], ['Kennzeichen', order.license_plate || '–'], ['Telefon', order.phone || '–']] }) });
}

/* ---- Kunden-Mails aus dem Dashboard (ersetzt Base44 notifyCustomer / sendReviewRequest, ohne Base44-Credits) ---- */
const STATUS_MAIL = {
  fahrzeug_angenommen: ['Fahrzeug angenommen', v => `Ihr ${v} ist bei uns eingetroffen und wurde angenommen. Wir halten Sie über den Fortschritt auf dem Laufenden.`],
  diagnose_laeuft: ['Diagnose läuft', v => `Ihr ${v} wird nun im Detail geprüft. Die Diagnose läuft.`],
  kostenvoranschlag: ['Kostenvoranschlag wird erstellt', v => `Die Diagnose Ihres ${v} ist abgeschlossen. Wir erstellen jetzt einen Kostenvoranschlag für Sie.`],
  freigabe_erforderlich: ['Freigabe erforderlich', v => `Die Diagnose Ihres ${v} ist abgeschlossen. Für eine zusätzliche Arbeit brauchen wir Ihre Freigabe – bitte prüfen Sie sie im Kundenportal.`],
  ersatzteile_bestellt: ['Ersatzteile bestellt', v => `Die benötigten Ersatzteile für Ihr ${v} wurden bestellt.`],
  warte_auf_ersatzteile: ['Warte auf Ersatzteile', v => `Wir warten auf die Lieferung der Ersatzteile für Ihr ${v}.`],
  reparatur_laeuft: ['Reparatur läuft', v => `Ihr ${v} befindet sich aktuell in der Reparatur.`],
  qualitaetspruefung: ['Qualitätsprüfung', v => `Die Reparatur an Ihrem ${v} ist abgeschlossen und wird jetzt geprüft.`],
  abgeschlossen: ['Auftrag abgeschlossen', v => `Ihr Auftrag für ${v} ist abgeschlossen. Vielen Dank für Ihr Vertrauen!`],
};
async function mailStatusUpdate(env, db, order, statusKey) {
  if (statusKey === 'abholbereit') return mailReady(env, db, order);
  const def = STATUS_MAIL[statusKey];
  if (!def) return { sent: false, reason: 'unknown_status' };
  const ws = await workshopInfo(db, order.workshop_code);
  const vehicle = [order.vehicle_brand, order.vehicle_model].filter(Boolean).join(' ') || 'Fahrzeug';
  return sendMail(env, db, {
    to: order.email, replyTo: ws.email, orderId: order.id, code: order.workshop_code, statusText: def[0],
    subject: statusKey === 'freigabe_erforderlich' ? `Freigabe erforderlich – ${vehicle}` : `${ws.name}: Update zu Ihrem ${vehicle}`,
    html: mailHtml({ title: `Hallo ${order.customer_name || ''},`, intro: esc(def[1](vehicle)),
      rows: [['Status', def[0]], ['Kennzeichen', order.license_plate || '–'], ['Auftrag', '#' + (order.order_number || '')]],
      button: order.customer_token ? { label: statusKey === 'freigabe_erforderlich' ? 'Jetzt im Kundenportal freigeben' : 'Stand im Kundenportal ansehen', href: portalLink(order) } : null,
      footer: contactFooter(ws) }),
  });
}
async function mailAppointmentConfirm(env, db, appt) {
  const ws = await workshopInfo(db, appt.workshop_code);
  const d = new Date(String(appt.appointment_date).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Berlin' });
  const time = appt.end_time ? `${appt.time_slot} – ${appt.end_time} Uhr` : `${appt.time_slot || ''} Uhr`;
  const rows = [['Datum', d], ['Uhrzeit', time], ...(appt.service_name ? [['Leistung', appt.service_name]] : []), ['Fahrzeug', [appt.vehicle_brand, appt.vehicle_model].filter(Boolean).join(' ') || appt.license_plate || '–']];
  return sendMail(env, db, {
    to: appt.email, replyTo: ws.email, orderId: appt.order_id || null, code: appt.workshop_code, statusText: 'Termin bestätigt',
    subject: `Terminbestätigung bei ${ws.name}: ${fmtDate(appt.appointment_date)}, ${appt.time_slot || ''} Uhr`,
    html: mailHtml({ title: `Hallo ${appt.customer_name || ''},`, intro: `Ihr Termin bei <b>${esc(ws.name)}</b> ist bestätigt. Wir freuen uns auf Ihren Besuch.`, rows,
      button: appt.customer_token ? { label: 'Termin im Kundenportal ansehen', href: `${PORTAL_BASE}?token=${encodeURIComponent(appt.customer_token)}` } : null, footer: contactFooter(ws) }),
  });
}
async function mailReviewRequest(env, db, order) {
  const ws = await workshopInfo(db, order.workshop_code);
  const profile = (await cachedList(db, 'WorkshopProfile')).find(p => p.workshop_code === order.workshop_code) || {};
  const review = profile.google_review_url || profile.review_url || '';
  return sendMail(env, db, {
    to: order.email, replyTo: ws.email, orderId: order.id, code: order.workshop_code, statusText: 'Bewertungsanfrage',
    subject: `Wie zufrieden waren Sie mit ${ws.name}?`,
    html: mailHtml({ title: `Hallo ${order.customer_name || ''},`, intro: `wir hoffen, Sie sind mit der Arbeit an Ihrem ${esc([order.vehicle_brand, order.vehicle_model].filter(Boolean).join(' ') || 'Fahrzeug')} (${esc(order.license_plate || '–')}) zufrieden. Über eine kurze Bewertung würden wir uns sehr freuen – sie hilft uns und anderen Kunden.`,
      button: review ? { label: 'Jetzt bewerten', href: review } : (order.customer_token ? { label: 'Zum Kundenportal', href: portalLink(order) } : null), footer: contactFooter(ws) + '<br>Vielen Dank für Ihr Vertrauen!' }),
  });
}

/* ---- Saison-Erinnerung Reifenlager: Kunden mit eingelagertem Satz vor dem Wechsel anschreiben ----
 * Vorschau + Versand werden im Dashboard von der Werkstatt ausgelöst (nichts geht automatisch raus).
 * Je Satz und Saison höchstens eine Mail; jeder Kunde kann sich per Link abmelden. */
const REMINDER_MAX_PER_RUN = 80; // Resend-Gratistarif: 100 Mails/Tag – Rest am nächsten Tag
const SEASON_WORD = { winter: 'Winterreifen', sommer: 'Sommerreifen' };
const plateNorm = v => String(v || '').replace(/[\s-]/g, '').toUpperCase();
function reminderKey(season, now = new Date()) {
  const y = now.getUTCFullYear(), m = now.getUTCMonth() + 1;
  return `${season}-${season === 'winter' && m < 7 ? y - 1 : y}`;
}
async function optoutToken(env, id) { return (await sha256Hex(`${env.ADMIN_KEY || 'al'}|tire-optout|${id}`)).slice(0, 32); }
function tireReminderFlags(t) {
  const list = Array.isArray(t.tires) ? t.tires : [];
  const depths = list.map(x => Number(x.tread_depth)).filter(Number.isFinite);
  const min = depths.length ? Math.min(...depths) : (t.tread_depth != null && t.tread_depth !== '' ? Number(t.tread_depth) : null);
  const rec = t.season === 'sommer' ? 3 : 4;
  const now = new Date();
  const old = list.some(x => { const m = /^(\d{2})(\d{2})$/.exec(String(x.dot || '')); if (!m) return false; const made = new Date(Date.UTC(2000 + Number(m[2]), 0, 1 + (Number(m[1]) - 1) * 7)); return (now - made) / (365.25 * 864e5) >= 6; });
  return { illegal: min !== null && min < 1.6, low: min !== null && min < rec, old };
}
async function tireReminderList(db, code, season) {
  const [sets, orders] = await Promise.all([db.list('TireSet', { workshop_code: code }, { limit: 2000 }), db.list('Order', { workshop_code: code }, { limit: 2000 })]);
  const key = reminderKey(season);
  const byPlate = new Map(), byName = new Map();
  orders.filter(o => o.email || o.customer_token).sort((a, b) => String(b.created_date || '').localeCompare(String(a.created_date || ''))).forEach(o => {
    const p = plateNorm(o.license_plate), n = String(o.customer_name || '').trim().toLowerCase();
    if (p && !byPlate.has(p)) byPlate.set(p, o);
    if (n && !byName.has(n)) byName.set(n, o);
  });
  return sets.filter(t => isStoredTire(t) && t.season === season).map(t => {
    const order = byPlate.get(plateNorm(t.license_plate)) || byName.get(String(t.customer_name || '').trim().toLowerCase()) || null;
    const email = String(t.customer_email || (order && order.email) || '').trim();
    const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const status = t.reminder_optout ? 'abgemeldet' : t.last_reminder_key === key ? 'bereits_erinnert' : !valid ? 'keine_email' : 'bereit';
    return { t, order, email: valid ? email : '', status };
  }).sort((a, b) => String(a.t.customer_name || '').localeCompare(String(b.t.customer_name || ''), 'de'));
}
async function mailTireReminder(env, db, ws, x, origin) {
  const t = x.t, word = SEASON_WORD[t.season] || 'Reifen';
  const f = tireReminderFlags(t);
  const intro = t.season === 'winter'
    ? `bald wird es kalt: Ihre <b>Winterreifen</b> liegen bei <b>${esc(ws.name)}</b> eingelagert und sind bereit für den Wechsel. Vereinbaren Sie jetzt Ihren Termin – dann sind Sie rechtzeitig vor Frost, Schnee und Glätte richtig bereift.`
    : `der Frühling kommt: Ihre <b>Sommerreifen</b> liegen bei <b>${esc(ws.name)}</b> eingelagert und sind bereit für den Wechsel. Vereinbaren Sie jetzt Ihren Termin.`;
  const hint = f.illegal ? 'Wichtig: Mindestens ein Reifen hat weniger als 1,6 mm Profil und darf so nicht mehr gefahren werden. Wir empfehlen neue Reifen – sprechen Sie uns beim Termin an.'
    : (f.low || f.old) ? `Gut zu wissen: ${f.low ? 'Einige Reifen haben nur noch wenig Profil' : 'Einige Reifen sind älter als 6 Jahre'}. Gern beraten wir Sie beim Termin zu neuen Reifen.` : '';
  const optUrl = `${origin}/reifen-abmelden?id=${encodeURIComponent(t.id)}&t=${await optoutToken(env, t.id)}`;
  const booking = x.order && x.order.customer_token ? { label: 'Termin online buchen', href: portalLink(x.order) } : null;
  return sendMail(env, db, {
    to: x.email, replyTo: ws.email, orderId: x.order ? x.order.id : null, code: t.workshop_code, statusText: `Erinnerung ${word}`,
    subject: `Zeit für Ihre ${word} – ${ws.name}`,
    html: mailHtml({ title: `Hallo ${t.customer_name || ''},`, intro: intro + (hint ? `<br><br>${esc(hint)}` : ''),
      rows: [['Kennzeichen', t.license_plate || '–'], ['Reifen', [t.brand, t.size].filter(Boolean).join(' · ') || word], ['Anzahl', `${t.quantity || 4} Stück`]],
      button: booking,
      footer: `${booking ? '' : 'Für einen Termin antworten Sie einfach auf diese Mail oder rufen Sie uns an.<br>'}${contactFooter(ws)}<br><br>Sie erhalten diese Nachricht, weil Ihre Reifen bei uns eingelagert sind. Keine Saison-Erinnerungen mehr? <a href="${esc(optUrl)}" style="color:#6b6b88">Hier abmelden</a>.` }),
  });
}
// Reifenangebot: Kunde öffnet den Link aus der Mail, wählt eine Variante und einen Wunschtermin (ohne Anmeldung)
async function tireOfferPage(db, env, request, url) {
  rateLimit('angebot:' + (request.headers.get('CF-Connecting-IP') || 'x'), 60, 15 * 60_000);
  const page = (body, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
  let token = url.searchParams.get('t') || ''; let form = null;
  if (request.method === 'POST') { form = await request.formData(); token = String(form.get('t') || ''); }
  const blank = { name: 'AutoLeitwerk' };
  if (!/^[a-f0-9]{48}$/.test(token)) return page(offerPageHtml({ ws: blank, error: 'Der Link ist ungültig oder unvollständig.' }), 404);
  const offer = (await db.list('TireOffer', { token_hash: await sha256Hex(token) }, { limit: 2 }))[0];
  if (!offer) return page(offerPageHtml({ ws: blank, error: 'Dieses Angebot gibt es nicht mehr – vielleicht wurde Ihnen inzwischen ein neueres geschickt.' }), 404);
  const ws = await workshopInfo(db, offer.workshop_code);
  const prof = (await db.list('WorkshopProfile', { workshop_code: offer.workshop_code }, { limit: 1 }).catch(() => []))[0];
  const vat = prof && prof.kleinunternehmer ? 1 : 1.19;
  if (form && offer.status === 'gesendet' && !offerExpired(offer)) {
    const yes = form.get('answer') === 'yes';
    const n = (offer.options || []).length;
    const choice = Math.max(0, Math.min(n - 1, parseInt(String(form.get('choice') || '0'), 10) || 0));
    const wish = /^\d{4}-\d{2}-\d{2}$/.test(String(form.get('wish') || '')) ? String(form.get('wish')) : '';
    const msg = String(form.get('msg') || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 500);
    const upd = Object.fromEntries(Object.entries({ status: yes ? 'angenommen' : 'abgelehnt', answered_at: new Date().toISOString(), chosen_option: yes ? choice : undefined, appointment_wish: wish || undefined, customer_note: msg || undefined }).filter(([, v]) => v !== undefined));
    await db.update('TireOffer', offer.id, upd);
    Object.assign(offer, upd);
    if (ws.email) {
      const opt = yes ? offer.options[choice] : null;
      await sendMail(env, db, { to: ws.email, code: offer.workshop_code, statusText: 'Reifenangebot',
        subject: `Reifenangebot ${yes ? 'angenommen' : 'abgelehnt'}: ${offer.license_plate || offer.customer_name || ''}`,
        html: mailHtml({ title: yes ? 'Reifenangebot angenommen ✅' : 'Reifenangebot abgelehnt', intro: `<b>${esc(offer.customer_name || 'Der Kunde')}</b> hat das Reifenangebot ${yes ? 'angenommen' : 'abgelehnt'}.`,
          rows: [['Kennzeichen', offer.license_plate || '–'], ...(opt ? [['Gewählt', opt.label || ''], ['Wunschtermin', wish ? fmtDate(wish) : '–']] : []), ...(msg ? [['Nachricht', msg]] : [])],
          button: { label: 'Im Dashboard öffnen', href: `${DASHBOARD_URL}/reifen-warenwirtschaft?tab=angebote` }, footer: 'Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) }).catch(() => {});
    }
    return page(offerPageHtml({ offer, ws, token, vatFactor: vat, done: true }));
  }
  if (!['gesendet', 'angenommen', 'abgelehnt', 'abgelaufen'].includes(offer.status)) return page(offerPageHtml({ ws, error: 'Dieses Angebot ist nicht mehr aktiv. Bitte sprechen Sie uns an.' }), 410);
  return page(offerPageHtml({ offer, ws, token, vatFactor: vat }));
}

async function tireReminder(db, env, code, body, origin) {
  const season = body.season === 'sommer' ? 'sommer' : body.season === 'winter' ? 'winter' : null;
  if (!season) throw new HttpError(400, 'params');
  const list = await tireReminderList(db, code, season);
  const counts = list.reduce((a, x) => { a[x.status] = (a[x.status] || 0) + 1; return a; }, {});
  const view = x => ({ id: x.t.id, customer_name: x.t.customer_name || '', license_plate: x.t.license_plate || '', email: x.email, status: x.status,
    booking: !!(x.order && x.order.customer_token), last_reminder_at: x.t.last_reminder_at || null, hint: (f => f.illegal ? 'unter 1,6 mm' : f.low ? 'wenig Profil' : f.old ? 'älter als 6 Jahre' : '')(tireReminderFlags(x.t)) });
  if (body.action !== 'send') return { ok: true, season, key: reminderKey(season), counts, max_per_run: REMINDER_MAX_PER_RUN, mail_ready: !!env.RESEND_API_KEY, items: list.map(view) };
  if (!env.RESEND_API_KEY) throw new HttpError(503, 'not_available', { message: 'E-Mail-Versand ist noch nicht eingerichtet.' });
  const only = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
  const todo = list.filter(x => x.status === 'bereit' && (!only || only.has(x.t.id)));
  const batch = todo.slice(0, REMINDER_MAX_PER_RUN);
  const ws = await workshopInfo(db, code);
  const key = reminderKey(season);
  let sent = 0, failed = 0;
  for (const x of batch) {
    const r = await mailTireReminder(env, db, ws, x, origin);
    if (r.sent) { sent++; await db.update('TireSet', x.t.id, { last_reminder_key: key, last_reminder_at: nowIso() }).catch(e => console.log('reminder_mark', String(e))); }
    else failed++;
  }
  invalidate('TireSet');
  return { ok: true, season, sent, failed, remaining: todo.length - batch.length };
}
async function tireOptout(db, env, url) {
  const id = url.searchParams.get('id') || '', tok = url.searchParams.get('t') || '';
  const page = (title, text) => new Response(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px -apple-system,Segoe UI,sans-serif;background:#f4f4f7;margin:0;padding:48px 16px;color:#1a1a2e}main{max-width:440px;margin:auto;background:#fff;padding:28px;border-radius:14px;box-shadow:0 2px 12px #0001}p{color:#556;line-height:1.5}</style></head><body><main><h2>${esc(title)}</h2><p>${text}</p></main></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || tok !== await optoutToken(env, id)) return page('Link ungültig', 'Dieser Abmelde-Link ist nicht gültig. Bitte wenden Sie sich direkt an Ihre Werkstatt.');
  const t = await db.get('TireSet', id).catch(() => null);
  if (!t) return page('Link ungültig', 'Dieser Reifensatz ist nicht mehr gespeichert.');
  if (!t.reminder_optout) { await db.update('TireSet', id, { reminder_optout: true, reminder_optout_at: nowIso() }); invalidate('TireSet'); }
  return page('Abgemeldet', 'Sie erhalten keine Saison-Erinnerungen mehr zu Ihren eingelagerten Reifen. Ihre Reifen bleiben selbstverständlich weiter bei Ihrer Werkstatt eingelagert.');
}

/* ---- HU- und Service-Erinnerung: Kunden vor der fälligen HU/AU oder dem nächsten Service anschreiben ----
 * Wie die Reifen-Erinnerung: Vorschau + Versand löst die Werkstatt im Dashboard aus (nichts geht automatisch raus).
 * Datenquellen: Fahrzeug-Stammdaten (Vehicle + Customer) und Aufträge (HU/Service-Datum, E-Mail, Portal-Link).
 * Je Fahrzeug, Art und Fälligkeitsdatum höchstens eine Mail; jeder Empfänger kann sich per Link abmelden
 * (Abmeldung gilt für alle HU-/Service-Erinnerungen dieser Werkstatt). Protokoll in ReminderLog. */
const VEH_REM_KIND = { hu: { word: 'HU/AU', subject: 'Ihre HU/AU', field: 'hu' }, service: { word: 'Inspektion/Service', subject: 'Ihr Service', field: 'service' } };
const VEH_REM_OVERDUE_DAYS = 120; // überfällige Termine bis 4 Monate zurück noch anschreiben
const isoDay = v => (/^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : null);
const laterDay = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const validMail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || '').trim());
async function vehicleOptoutToken(env, id) { return (await sha256Hex(`${env.ADMIN_KEY || 'al'}|veh-optout|${id}`)).slice(0, 32); }
async function vehicleReminderList(db, code, kind, days, now = new Date()) {
  const [vehicles, customers, orders, logs] = await Promise.all([
    db.list('Vehicle', { workshop_code: code }, { limit: 5000 }).catch(() => []),
    db.list('Customer', { workshop_code: code }, { limit: 5000 }).catch(() => []),
    db.list('Order', { workshop_code: code }, { limit: 3000 }),
    db.list('ReminderLog', { workshop_code: code }, { limit: 10000 }).catch(() => []),
  ]);
  const custById = new Map(customers.map(c => [c.id, c]));
  const byPlate = new Map();
  const entry = p => { if (!byPlate.has(p)) byPlate.set(p, { plate: p, display: '', name: '', email: '', hu: null, service: null, service_km: null, vehicle: null, customer: null, order: null, brand: '', model: '' }); return byPlate.get(p); };
  for (const v of vehicles) {
    const p = plateNorm(v.license_plate); if (!p || p === 'OHNEKENNZEICHEN' || v.is_active === false) continue;
    const e = entry(p); const c = v.customer_id ? custById.get(v.customer_id) : null;
    e.vehicle = v; e.customer = c || e.customer; e.display = e.display || v.license_plate;
    e.brand = e.brand || v.vehicle_brand || ''; e.model = e.model || v.vehicle_model || '';
    e.name = e.name || (c && c.name) || v.customer_name || ''; if (!e.email && c && validMail(c.email)) e.email = String(c.email).trim();
    e.hu = laterDay(e.hu, isoDay(v.tuv_next_date)); e.service = laterDay(e.service, isoDay(v.next_service_date)); e.service_km = e.service_km || v.next_service_km || null;
  }
  const sorted = orders.slice().sort((a, b) => String(b.created_date || '').localeCompare(String(a.created_date || '')));
  for (const o of sorted) {
    const p = plateNorm(o.license_plate); if (!p || p === '—' || p === 'OHNEKENNZEICHEN') continue;
    const e = entry(p);
    e.display = e.display || o.license_plate; e.brand = e.brand || o.vehicle_brand || ''; e.model = e.model || o.vehicle_model || '';
    e.name = e.name || o.customer_name || ''; if (!e.email && validMail(o.email)) e.email = String(o.email).trim();
    if (!e.order && o.customer_token) e.order = o;
    e.hu = laterDay(e.hu, laterDay(isoDay(o.tuv_next_date), isoDay(o.next_hu))); e.service = laterDay(e.service, isoDay(o.next_service_date));
  }
  const today = now.toISOString().slice(0, 10);
  const until = new Date(now.getTime() + days * 864e5).toISOString().slice(0, 10);
  const from = new Date(now.getTime() - VEH_REM_OVERDUE_DAYS * 864e5).toISOString().slice(0, 10);
  const sentKeys = new Set(logs.filter(l => l.status === 'gesendet').map(l => `${l.plate}|${l.reminder_key}`));
  const optout = new Set(logs.filter(l => l.kind === 'optout' && l.email).map(l => String(l.email).toLowerCase()));
  const list = [];
  for (const e of byPlate.values()) {
    const due = e[VEH_REM_KIND[kind].field];
    if (!due || due > until || due < from) continue;
    const key = `${kind}-${due}`;
    const status = e.email && optout.has(e.email.toLowerCase()) ? 'abgemeldet' : sentKeys.has(`${e.plate}|${key}`) ? 'bereits_erinnert' : !e.email ? 'keine_email' : 'bereit';
    list.push({ ...e, due, key, overdue: due < today, status });
  }
  return list.sort((a, b) => a.due.localeCompare(b.due) || a.name.localeCompare(b.name, 'de'));
}
async function mailVehicleReminder(env, db, ws, x, kind, logId, origin) {
  const k = VEH_REM_KIND[kind];
  const car = [x.brand, x.model].filter(Boolean).join(' ');
  const intro = kind === 'hu'
    ? (x.overdue
      ? `die Hauptuntersuchung (HU/AU) für Ihr Fahrzeug war am <b>${fmtDate(x.due)}</b> fällig. Damit Sie wieder sicher und ohne Ärger unterwegs sind, kümmern wir uns gern darum – inklusive Vorab-Check, damit die Plakette beim ersten Mal klappt.`
      : `die Hauptuntersuchung (HU/AU) für Ihr Fahrzeug ist am <b>${fmtDate(x.due)}</b> fällig. Wir übernehmen den Termin für Sie – inklusive Vorab-Check, damit die Plakette beim ersten Mal klappt.`)
    : (x.overdue
      ? `der nächste Service für Ihr Fahrzeug war am <b>${fmtDate(x.due)}</b> fällig. Regelmäßige Wartung schützt vor teuren Schäden und erhält den Wert Ihres Fahrzeugs.`
      : `der nächste Service für Ihr Fahrzeug ist am <b>${fmtDate(x.due)}</b> fällig. Vereinbaren Sie jetzt Ihren Termin – regelmäßige Wartung schützt vor teuren Schäden und erhält den Wert Ihres Fahrzeugs.`);
  const optUrl = `${origin}/erinnerung-abmelden?id=${encodeURIComponent(logId)}&t=${await vehicleOptoutToken(env, logId)}`;
  const booking = x.order && x.order.customer_token ? { label: 'Termin online buchen', href: portalLink(x.order) } : null;
  const rows = [['Kennzeichen', x.display || '–'], ...(car ? [['Fahrzeug', car]] : []), [kind === 'hu' ? 'HU/AU fällig' : 'Service fällig', fmtDate(x.due) + (kind === 'service' && x.service_km ? ` oder bei ${Number(x.service_km).toLocaleString('de-DE')} km` : '')]];
  return sendMail(env, db, {
    to: x.email, replyTo: ws.email, orderId: x.order ? x.order.id : null, code: ws.code, statusText: `Erinnerung ${k.word}`,
    subject: `${k.subject} ist ${x.overdue ? 'überfällig' : 'bald fällig'} – ${x.display || car || ws.name}`,
    html: mailHtml({ title: `Hallo ${x.name || ''},`, intro, rows, button: booking,
      footer: `${booking ? '' : 'Für einen Termin antworten Sie einfach auf diese Mail oder rufen Sie uns an.<br>'}${contactFooter(ws)}<br><br>Sie erhalten diese Nachricht, weil Ihr Fahrzeug bei uns betreut wird. Keine Erinnerungen mehr? <a href="${esc(optUrl)}" style="color:#6b6b88">Hier abmelden</a>.` }),
  });
}
async function vehicleReminder(db, env, code, body, origin) {
  const kind = VEH_REM_KIND[body.kind] ? body.kind : null;
  if (!kind) throw new HttpError(400, 'params');
  const days = [30, 60, 90].includes(Number(body.days)) ? Number(body.days) : 60;
  const list = await vehicleReminderList(db, code, kind, days);
  const counts = list.reduce((a, x) => { a[x.status] = (a[x.status] || 0) + 1; return a; }, {});
  const view = x => ({ id: x.plate, customer_name: x.name, license_plate: x.display, vehicle: [x.brand, x.model].filter(Boolean).join(' '), due: x.due, overdue: x.overdue,
    email: x.email, status: x.status, booking: !!(x.order && x.order.customer_token), consent: !!(x.customer && x.customer.marketing_consent === true) });
  if (body.action !== 'send') return { ok: true, kind, days, counts, max_per_run: REMINDER_MAX_PER_RUN, mail_ready: !!env.RESEND_API_KEY, items: list.map(view) };
  if (!env.RESEND_API_KEY) throw new HttpError(503, 'not_available', { message: 'E-Mail-Versand ist noch nicht eingerichtet.' });
  const only = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
  const todo = list.filter(x => x.status === 'bereit' && (!only || only.has(x.plate)));
  const batch = todo.slice(0, REMINDER_MAX_PER_RUN);
  const ws = { ...(await workshopInfo(db, code)), code };
  let sent = 0, failed = 0;
  for (const x of batch) {
    const log = await db.create('ReminderLog', { workshop_code: code, kind, plate: x.plate, license_plate: x.display, due_date: x.due, reminder_key: x.key, email: x.email,
      customer_name: x.name, vehicle_id: x.vehicle ? x.vehicle.id : undefined, order_id: x.order ? x.order.id : undefined, status: 'geplant' });
    const r = await mailVehicleReminder(env, db, ws, x, kind, log.id, origin);
    await db.update('ReminderLog', log.id, r.sent ? { status: 'gesendet', sent_at: nowIso() } : { status: 'fehlgeschlagen', error: String(r.reason || '').slice(0, 200) }).catch(e => console.log('vrem_mark', String(e)));
    if (r.sent) sent++; else failed++;
  }
  return { ok: true, kind, sent, failed, remaining: todo.length - batch.length };
}
async function vehicleOptout(db, env, url) {
  const id = url.searchParams.get('id') || '', tok = url.searchParams.get('t') || '';
  const page = (title, text) => new Response(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px -apple-system,Segoe UI,sans-serif;background:#f4f4f7;margin:0;padding:48px 16px;color:#1a1a2e}main{max-width:440px;margin:auto;background:#fff;padding:28px;border-radius:14px;box-shadow:0 2px 12px #0001}p{color:#556;line-height:1.5}</style></head><body><main><h2>${esc(title)}</h2><p>${text}</p></main></body></html>`, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || tok !== await vehicleOptoutToken(env, id)) return page('Link ungültig', 'Dieser Abmelde-Link ist nicht gültig. Bitte wenden Sie sich direkt an Ihre Werkstatt.');
  const log = await db.get('ReminderLog', id).catch(() => null);
  if (!log || !log.email || !log.workshop_code) return page('Link ungültig', 'Diese Erinnerung ist nicht mehr gespeichert. Bitte wenden Sie sich direkt an Ihre Werkstatt.');
  const email = String(log.email).toLowerCase();
  const existing = await db.list('ReminderLog', { workshop_code: log.workshop_code, kind: 'optout' }, { limit: 10000 }).catch(() => []);
  if (!existing.some(l => String(l.email || '').toLowerCase() === email)) await db.create('ReminderLog', { workshop_code: log.workshop_code, kind: 'optout', email, status: 'abgemeldet', sent_at: nowIso() });
  return page('Abgemeldet', 'Sie erhalten von Ihrer Werkstatt keine HU- und Service-Erinnerungen mehr per E-Mail. Termine können Sie natürlich weiterhin jederzeit vereinbaren.');
}

/* ---------------- Nachrichten & Live-Chat ---------------- */
const DASHBOARD_URL = 'https://login.autoleitwerk.de';
const SUPPORT_TO = env => env.SUPPORT_EMAIL || 'info@autoleitwerk.de';
const notifyThrottle = new Map();
// höchstens eine Benachrichtigung pro Gesprächsrichtung in `ms` (verhindert Mail-Flut bei vielen kurzen Nachrichten)
function throttled(key, ms) {
  const now = Date.now(); const last = notifyThrottle.get(key) || 0;
  if (now - last < ms) return true;
  notifyThrottle.set(key, now);
  if (notifyThrottle.size > 5000) notifyThrottle.clear();
  return false;
}
const quote = (t, atts) => {
  const text = String(t || '') === ATTACH_MARK && atts && atts.length ? '' : String(t || '').slice(0, 1500);
  const files = (atts || []).map(a => `<div style="margin-top:6px">📎 <a href="${esc(a.url)}" style="color:#7c3aed">${esc(a.name || 'Anhang')}</a></div>`).join('');
  return `<div style="white-space:pre-wrap;background:#f7f6fb;border-left:3px solid #7c3aed;border-radius:8px;padding:10px 12px;margin:0 0 16px;font-size:14.5px;line-height:1.5">${esc(text)}${files}</div>`;
};
async function mailCustomerMessage(env, db, order, content, atts) {
  const ws = await workshopInfo(db, order.workshop_code);
  if (!ws.email || throttled('kunde>ws:' + order.id, 10 * 60_000)) return { sent: false };
  return sendMail(env, db, { to: ws.email, replyTo: order.email || undefined, orderId: order.id, code: order.workshop_code, statusText: 'Kundennachricht',
    subject: `Neue Kundennachricht: ${order.customer_name || 'Kunde'} · ${order.license_plate || ''}`,
    html: mailHtml({ title: 'Neue Nachricht im Kundenportal', intro: `<b>${esc(order.customer_name || 'Ein Kunde')}</b> hat Ihnen geschrieben:</p>${quote(content, atts)}<p style="font-size:13px;color:#6b6b88;margin:0 0 16px">`,
      rows: [['Fahrzeug', [order.vehicle_brand, order.vehicle_model].filter(Boolean).join(' ') || '–'], ['Kennzeichen', order.license_plate || '–'], ['Auftrag', '#' + (order.order_number || '')]],
      button: { label: 'Im Dashboard antworten', href: `${DASHBOARD_URL}/live-chat?tab=kunden&order=${encodeURIComponent(order.id)}` } }) });
}
async function mailWorkshopMessage(env, db, order, content, atts) {
  if (!order.email || throttled('ws>kunde:' + order.id, 10 * 60_000)) return { sent: false };
  const ws = await workshopInfo(db, order.workshop_code);
  return sendMail(env, db, { to: order.email, replyTo: ws.email, orderId: order.id, code: order.workshop_code, statusText: 'Nachricht an Kunden',
    subject: `Neue Nachricht von ${ws.name}`,
    html: mailHtml({ title: `Hallo ${order.customer_name || ''},`, intro: `<b>${esc(ws.name)}</b> hat Ihnen zu Ihrem Fahrzeug ${esc(order.license_plate || '')} geschrieben:</p>${quote(content, atts)}<p style="font-size:13px;color:#6b6b88;margin:0 0 16px">Antworten Sie bitte direkt im Kundenportal – dort sehen Sie auch den aktuellen Stand.`,
      button: { label: 'Nachricht beantworten', href: portalLink(order) + '#nachrichten' }, footer: contactFooter(ws) }) });
}
async function mailSupportChat(env, { toAdmin, session, content, user, attachments }) {
  if (throttled((toAdmin ? 'sup>admin:' : 'sup>user:') + session.id, 3 * 60_000)) return { sent: false };
  const link = `${DASHBOARD_URL}/live-chat?chat=${encodeURIComponent(session.id)}`;
  if (toAdmin) {
    return sendMail(env, null, { to: SUPPORT_TO(env), replyTo: session.user_email || undefined,
      subject: `[Live-Chat ${user.workshop_code || '–'}] ${session.subject || 'Neue Anfrage'}`,
      html: mailHtml({ title: 'Neue Live-Chat-Nachricht', intro: `<b>${esc(session.user_name || session.user_email || 'Ein Nutzer')}</b> (Werkstatt-Code ${esc(user.workshop_code || '–')}) schreibt im Live-Chat:</p>${quote(content, attachments)}<p style="font-size:13px;color:#6b6b88;margin:0 0 16px">Betreff: ${esc(session.subject || '–')}`,
        button: { label: 'Im Live-Chat antworten', href: link }, footer: 'Die Antwort erscheint beim Nutzer sofort im Dashboard; er bekommt zusätzlich eine E-Mail.' }) });
  }
  if (!session.user_email) return { sent: false };
  return sendMail(env, null, { to: session.user_email, replyTo: SUPPORT_TO(env),
    subject: `Antwort vom AutoLeitwerk-Support: ${session.subject || 'Ihre Anfrage'}`,
    html: mailHtml({ title: 'Neue Antwort im Live-Chat', intro: 'Das AutoLeitwerk-Team hat auf Ihre Anfrage geantwortet:</p>' + quote(content, attachments) + '<p style="font-size:13px;color:#6b6b88;margin:0 0 16px">',
      button: { label: 'Im Live-Chat öffnen', href: link }, footer: 'AutoLeitwerk · info@autoleitwerk.de' }) });
}

/* ---------------- Daten-Backup ---------------- */
const EXPORT_ENTITIES = ['Workshop', 'WorkshopProfile', 'Employee', 'Order', 'OrderTask', 'InvoiceItem', 'Service', 'ServiceTaskTemplate',
  'Appointment', 'ApprovalRequest', 'InternalNote', 'MediaItem', 'WorkTime', 'WorkshopLog', 'Notification', 'Lift', 'TireSet',
  'InventoryItem', 'PartOrder', 'OrderMessage', 'ChatSession', 'ChatMessage', 'AlexKnowledge',
  // Stammdaten, Planung und Buchhaltung (fehlten bis 1.12.2 in der Sicherung)
  'Customer', 'Vehicle', 'ImportRun', 'WorkAssignment', 'EmployeeAbsence', 'DefectReport',
  'Supplier', 'ExpenseReceipt', 'Subscription', 'BankAccount', 'BankTransaction', 'CashEntry', 'JournalEntry', 'ReminderLog', 'IntakeProtocol'];

/* Nächtliche Prüfung auf untergeschobene Datensätze: Ein Datensatz, den ein normaler Nutzer einer
 * anderen Werkstatt angelegt hat, gehört nicht in diese Werkstatt. Seit 1.12.2 verhindert eine Feldregel
 * das Verschieben; die Prüfung findet Altfälle und meldet sie (es wird nichts gelöscht). */
const INTEGRITY_SKIP = new Set(['Workshop', 'ChatSession', 'ChatMessage', 'AlexKnowledge']);
function integrityCheck(data, users, workshops) {
  const found = [];
  if (!users) return { checked: false, found };
  const owners = new Map((workshops || []).map(w => [w.code, w.owner_user_id]));
  for (const [ent, rows] of Object.entries(data.entities || {})) {
    if (INTEGRITY_SKIP.has(ent) || !Array.isArray(rows)) continue;
    for (const r of rows) {
      const code = r.workshop_code; const by = String(r.created_by_id || '');
      if (!code || !by || by.startsWith('service_')) continue;
      if (owners.get(code) === by) continue;
      const u = users.get(by);
      if (!u || u.role === 'admin') continue;
      if (u.workshop_code && u.workshop_code !== code) found.push({ entity: ent, id: r.id, workshop_code: code, creator_workshop: u.workshop_code });
    }
  }
  return { checked: true, found };
}
async function exportAll(db) {
  const out = { exported_at: nowIso(), entities: {} };
  for (const e of EXPORT_ENTITIES) {
    try { out.entities[e] = await db.list(e, null); } catch (err) { out.entities[e] = { error: err.code || String(err) }; }
  }
  return out;
}

/* ---------------- Automatisches Backup & Überwachung (Cron) ----------------
 * Täglich 03:30 Uhr (Berlin): alle Daten als JSON in den Speicher, 14 Tage aufbewahrt.
 * Alle 15 Minuten: Datenbank, Tablet, Kundenportal, Dashboard und Backup-Alter prüfen.
 * Mail an info@autoleitwerk.de nur bei Statuswechsel (Störung / wieder OK). */
const BACKUP_PREFIX = '_backup/';
const BACKUP_KEEP_DAYS = 14;
const MONITOR_KEY = '_monitor/state';
const FAIL_THRESHOLD = 2; // erst nach 2 Fehlprüfungen in Folge (30 Min.) alarmieren
const SITE_CHECKS = [
  ['Tablet-App', 'https://kabarabusiness-creator.github.io/werkstattflow-pilot/index.html'],
  ['Kundenportal', 'https://kabarabusiness-creator.github.io/werkstattflow-pilot/kundenapp.html'],
  ['Dashboard', 'https://login.autoleitwerk.de/'],
  ['Dashboard (Base44-Adresse)', 'https://autoleitwerk.base44.app/'],
];
async function readMonitor(env) {
  try { return (await env.PHOTOS.get(MONITOR_KEY, { type: 'json' })) || {}; } catch { return {}; }
}
async function writeMonitor(env, st) { try { await env.PHOTOS.put(MONITOR_KEY, JSON.stringify(st)); } catch (e) { console.log('monitor_write', String(e)); } }

/* ---- Buchhaltung: Abos (wiederkehrende Ausgaben) zum Fälligkeitstag als Eingangsbeleg anlegen ---- */
export const EXPENSE_ACCOUNTS = { 'Ersatzteile': '3400', 'Reifen': '3400', 'Öl und Betriebsstoffe': '3400', 'Werkzeug': '4985', 'Fremdleistung': '3100', 'Miete': '4210', 'Strom/Gas/Wasser': '4240', 'Versicherung': '4360', 'Fahrzeugkosten': '4530', 'Werbung': '4600', 'Telefon/Internet': '4920', 'Software/EDV': '4806', 'Bürobedarf': '4930', 'Entsorgung': '4969', 'Reparatur/Instandhaltung': '4805', 'Porto/Versand': '4910', 'Bewirtung': '4650', 'Reisekosten': '4670', 'Fortbildung': '4945', 'Beiträge/Gebühren': '4380', 'Leasing': '4570', 'Sonstiges': '4900' };
const SUB_MONTHS = { monatlich: 1, quartalsweise: 3, halbjaehrlich: 6, jaehrlich: 12 };
export function addMonthsIso(iso, n) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}
async function runSubscriptions(db, onlyCode) {
  const today = berlinToday();
  const subs = (await db.list('Subscription', onlyCode ? { workshop_code: onlyCode } : {}, { limit: 2000 }).catch(() => []))
    .filter(x => x.active !== false && x.workshop_code && x.next_date && String(x.next_date) <= today && SUB_MONTHS[x.interval || 'monatlich']);
  let created = 0;
  for (const sub of subs) {
    let next = String(sub.next_date).slice(0, 10); let last = sub.last_created || null; let guard = 0;
    const existing = await db.list('ExpenseReceipt', { subscription_id: sub.id }, { limit: 500 }).catch(() => []);
    const have = new Set(existing.map(e => String(e.receipt_date).slice(0, 10)));
    while (next <= today && guard++ < 24) {
      if (sub.end_date && next > String(sub.end_date).slice(0, 10)) break;
      if (!have.has(next)) {
        const rate = [19, 7, 0].includes(Number(sub.vat_rate)) ? Number(sub.vat_rate) : 19;
        const gross = Math.round(Number(sub.amount_gross) * 100) / 100;
        const net = Math.round(gross / (1 + rate / 100) * 100) / 100;
        const autoPaid = ['lastschrift', 'karte'].includes(sub.payment_method || 'lastschrift');
        await db.create('ExpenseReceipt', {
          kind: 'abo', status: 'geprueft', supplier_id: sub.supplier_id || undefined, supplier_name: sub.supplier_name || '', receipt_date: next, due_date: next,
          description: sub.name, category: sub.category || '', account: sub.account || EXPENSE_ACCOUNTS[sub.category] || '4900',
          gross, net, vat_rate: rate, vat: Math.round((gross - net) * 100) / 100, payment_method: sub.payment_method || 'lastschrift',
          payment_status: autoPaid ? 'bezahlt' : 'offen', ...(autoPaid ? { paid_date: next } : {}), subscription_id: sub.id, note: 'Automatisch aus Abo angelegt', workshop_code: sub.workshop_code,
        });
        created++;
      }
      last = next; next = addMonthsIso(next, SUB_MONTHS[sub.interval || 'monatlich']);
    }
    await db.update('Subscription', sub.id, { next_date: next, last_created: last, ...(sub.end_date && next > String(sub.end_date).slice(0, 10) ? { active: false } : {}) });
  }
  if (created) invalidate('ExpenseReceipt');
  return { checked: subs.length, created };
}

async function runBackup(env) {
  if (!env.PHOTOS) throw new Error('kein Speicher');
  const db = new Base44(env);
  const data = await exportAll(db);
  const counts = {}; const failed = [];
  for (const [k, v] of Object.entries(data.entities)) { if (Array.isArray(v)) counts[k] = v.length; else failed.push(k); }
  // ohne Komprimierung: spart Rechenzeit (Free-Plan), Speicher reicht für 14 Tage locker
  const raw = JSON.stringify(data);
  const day = berlinToday();
  await env.PHOTOS.put(`${BACKUP_PREFIX}${day}.json`, raw, { metadata: { created_at: nowIso(), bytes: raw.length, records: Object.values(counts).reduce((a, b) => a + b, 0), failed } });
  // alte Backups löschen
  const cutoff = new Date(Date.now() - BACKUP_KEEP_DAYS * 86400_000).toISOString().slice(0, 10);
  const listed = await env.PHOTOS.list({ prefix: BACKUP_PREFIX });
  for (const k of listed.keys) { const d = k.name.slice(BACKUP_PREFIX.length, BACKUP_PREFIX.length + 10); if (d < cutoff) await env.PHOTOS.delete(k.name); }
  const st = await readMonitor(env);
  st.last_backup = { day, at: nowIso(), bytes: raw.length, failed };
  try {
    const users = await userDirectory(db);
    const ws = Array.isArray(data.entities.Workshop) ? data.entities.Workshop : [];
    const ic = integrityCheck(data, users, ws);
    const prev = (st.integrity && st.integrity.count) || 0;
    st.integrity = { at: nowIso(), checked: ic.checked, count: ic.found.length, sample: ic.found.slice(0, 20) };
    if (ic.found.length && ic.found.length !== prev) {
      await sendMail(env, null, { to: SUPPORT_TO(env), subject: `⚠️ AutoLeitwerk: ${ic.found.length} Datensätze aus fremder Werkstatt`,
        html: mailHtml({ title: 'Datensätze aus fremder Werkstatt gefunden', intro: 'Bei der nächtlichen Prüfung wurden Datensätze gefunden, die ein Nutzer einer anderen Werkstatt angelegt hat. Bitte prüfen – es wurde nichts gelöscht.</p><pre style="font-size:12px;white-space:pre-wrap">' + esc(ic.found.slice(0, 20).map(x => `${x.entity} ${x.id}: in ${x.workshop_code}, angelegt von Nutzer aus ${x.creator_workshop}`).join('\n')) + '</pre><p>' }) }).catch(() => {});
    }
  } catch (e) { console.log('integrity_failed', String(e && e.message || e)); }
  await writeMonitor(env, st);
  return st.last_backup;
}

/* Tiefer Statuscheck für externe Überwachung (z. B. UptimeRobot): 200 = alles ok, 503 = etwas stimmt nicht.
 * /health bleibt bewusst immer 200 (Server lebt). /status erkennt zusätzlich: Prüfung läuft nicht mehr,
 * Störung (Datenbank, Seiten, E-Mail-Schlüssel) oder Backup älter als 36 Std. */
const STATUS_STALE_MS = 45 * 60_000;
async function statusReport(env) {
  const st = env.PHOTOS ? await readMonitor(env) : {};
  const problems = st.down && Array.isArray(st.problems) ? [...st.problems] : [];
  const checkedAge = st.checked_at ? Date.now() - new Date(st.checked_at).getTime() : null;
  if (!env.PHOTOS) problems.push('Speicher nicht eingerichtet');
  else if (checkedAge === null) problems.push('Prüfung noch nie gelaufen');
  else if (checkedAge > STATUS_STALE_MS) problems.push(`Prüfung läuft nicht mehr (letzte vor ${Math.round(checkedAge / 60_000)} Min.)`);
  const lb = st.last_backup && st.last_backup.at;
  if (env.PHOTOS && (!lb || Date.now() - new Date(lb).getTime() > 36 * 3600_000)) problems.push('Backup älter als 36 Std.');
  return { ok: problems.length === 0, problems, checked_at: st.checked_at || null, last_backup: st.last_backup ? st.last_backup.day : null, time: nowIso() };
}

async function listBackups(env) {
  const listed = await env.PHOTOS.list({ prefix: BACKUP_PREFIX });
  return listed.keys.map(k => ({ name: k.name.slice(BACKUP_PREFIX.length), ...(k.metadata || {}) })).sort((a, b) => b.name.localeCompare(a.name));
}

async function runChecks(env) {
  const problems = [];
  const t = async (name, fn) => { try { const r = await fn(); if (r !== true) problems.push(`${name}: ${r}`); } catch (e) { problems.push(`${name}: ${e && e.message || e}`); } };
  await t('Datenbank (Base44)', async () => {
    const res = await fetch(`${env.BASE44_API_BASE || 'https://app.base44.com'}/api/apps/${env.BASE44_APP_ID}/entities/Workshop/v2/list?limit=1`, { headers: { Authorization: `Bearer ${env.BASE44_TOKEN}` } });
    return res.ok ? true : `HTTP ${res.status}`;
  });
  for (const [name, url] of SITE_CHECKS) {
    await t(name, async () => { const r = await fetch(url, { method: 'GET', redirect: 'follow', cf: { cacheTtl: 0 } }); return r.status < 500 && r.status !== 404 ? true : `HTTP ${r.status}`; });
  }
  let st = await readMonitor(env);
  // erstes Backup sofort anlegen (z. B. direkt nach dem Einrichten)
  if (!st.last_backup) { await t('Backup', async () => { await runBackup(env); return true; }); st = await readMonitor(env); }
  const lb = st.last_backup && st.last_backup.at;
  if (!lb || Date.now() - new Date(lb).getTime() > 36 * 3600_000) problems.push(`Backup: letztes Backup ${lb ? 'vom ' + st.last_backup.day : 'fehlt'} (älter als 36 Std.)`);
  else if (st.last_backup.failed && st.last_backup.failed.length) problems.push(`Backup unvollständig: ${st.last_backup.failed.join(', ')}`);
  if (!env.RESEND_API_KEY) problems.push('E-Mail-Versand: Schlüssel fehlt');

  const prevDown = !!st.down;
  const fails = problems.length ? (st.fail_count || 0) + 1 : 0;
  const down = problems.length > 0 && fails >= FAIL_THRESHOLD;
  const changed = down !== prevDown || (down && JSON.stringify(problems) !== JSON.stringify(st.problems || []));
  // checked_at bei jedem Lauf setzen: /status erkennt damit, wenn die Prüfung selbst nicht mehr läuft
  await writeMonitor(env, { ...st, fail_count: fails, down, problems: down ? problems : [], since: down ? (prevDown ? st.since : nowIso()) : null, checked_at: nowIso() });
  if (changed) {
    const list = problems.map(p => `<li>${esc(p)}</li>`).join('');
    await sendMail(env, null, down
      ? { to: SUPPORT_TO(env), subject: '⚠️ AutoLeitwerk: Störung erkannt', html: mailHtml({ title: 'Störung erkannt', intro: `Die automatische Prüfung hat seit über 15 Minuten Probleme festgestellt:</p><ul style="font-size:14.5px;line-height:1.6">${list}</ul><p style="font-size:13px;color:#6b6b88;margin:0 0 16px">Du bekommst eine weitere Mail, sobald alles wieder läuft.`, button: { label: 'Status ansehen', href: 'https://werkstattflow-pilot.werkstattflow.workers.dev/health' } }) }
      : { to: SUPPORT_TO(env), subject: '✅ AutoLeitwerk: alles wieder in Ordnung', html: mailHtml({ title: 'Wieder in Ordnung', intro: `Alle Prüfungen sind wieder grün${st.since ? ` (Störung seit ${new Date(st.since).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })})` : ''}.` }) });
  }
  return { ok: problems.length === 0, problems, down };
}

/* ---------------- Router ---------------- */
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const ok = !allowed.length || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : allowed[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
function waDeps(db) {
  return { db, env: null, HttpError, rateLimit, readSettings, parseModules, cachedList, invalidate, workshopInfo, sendMail, mailHtml, fmtDate, nowIso, berlinToday, berlinNowMinutes, TIME_SLOTS, DASHBOARD_URL, expenseAccounts: EXPENSE_ACCOUNTS, userDirectory, vehicleReminderList, logError };
}
function json(data, status, cors) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors } });
}

export { WaChat } from './whatsapp.js';

export default {
  async scheduled(event, env, ctx) {
    if (event.cron === '30 1 * * *') {
      // Rechnungsarchiv: fehlende Belege in das gesperrte Zweitarchiv (R2) nachtragen
      ctx.waitUntil(runSubscriptions(new Base44(env)).then(r => console.log('subscriptions', JSON.stringify(r))).catch(e => console.log('subscriptions_failed', String(e))));
      ctx.waitUntil(syncInvoiceMirror(env).then(r => console.log('invoice_mirror', JSON.stringify(r))).catch(e => console.log('invoice_mirror_failed', String(e))));
      ctx.waitUntil(runBackup(env).catch(async e => {
        console.log('backup_failed', String(e));
        await sendMail(env, null, { to: SUPPORT_TO(env), subject: '⚠️ AutoLeitwerk: tägliches Backup fehlgeschlagen', html: mailHtml({ title: 'Backup fehlgeschlagen', intro: esc(String(e && e.message || e)) }) }).catch(() => {});
      }));
    } else {
      ctx.waitUntil(runChecks(env).catch(e => console.log('monitor_failed', String(e))));
      ctx.waitUntil(reconcilePlanned(new Base44(env)).then(r => { if (r.removed || r.accepted) console.log('planned_orders', JSON.stringify(r)); }).catch(e => console.log('planned_orders_failed', String(e))));
    }
  },
  async fetch(request, env, ctx) {
    countUsage('requests');
    try { return await handleFetch(request, env, ctx); } finally { maybeFlush(env, ctx); }
  },
};

async function handleFetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/functions/, '').replace(/\/+$/, '') || '/';
    try {
      if (path === '/' || path === '/health') {
        // Öffentlich nur das Nötigste für die Überwachung; Details (Schlüssel, Variablen) nur mit Admin-Schlüssel
        const base = { ok: true, service: 'autoleitwerk-api', configured: !!env.BASE44_TOKEN, photos: !!env.PHOTOS, ai: !!env.AI, email: !!env.RESEND_API_KEY, ...(await (async () => { if (!env.PHOTOS) return {}; const st = await readMonitor(env); return { last_backup: st.last_backup ? st.last_backup.day : null, monitor: st.down ? 'störung' : 'ok', checked_at: st.checked_at || null }; })()), time: nowIso() };
        const hk = request.headers.get('X-Admin-Key') || '';
        const adminKeyH = String(env.ADMIN_KEY || '').trim();
        if (hk) rateLimit('admin:' + (request.headers.get('CF-Connecting-IP') || 'x'), 10, 15 * 60_000);
        if (hk && adminKeyH.length >= 16 && safeEqual(hk.trim(), adminKeyH)) {
          Object.assign(base, { creator_check: env.BASE44_TOKEN ? ((await userDirectory(new Base44(env)).catch(() => null)) ? 'ok' : 'nicht verfügbar') : creatorCheck.state, secrets: { BASE44_TOKEN: !!env.BASE44_TOKEN, ADMIN_KEY: !!env.ADMIN_KEY, ADMIN_KEY_long_enough: adminKeyH.length >= 16, INVOICE_ARCHIVE: !!env.INVOICE_ARCHIVE }, env_names: Object.keys(env).sort() });
        }
        return json(base, 200, { ...cors, 'Cache-Control': 'no-store' });
      }
      if (path === '/status') { const r = await statusReport(env); return json(r, r.ok ? 200 : 503, cors); }
      if (path === '/demo' && request.method === 'GET') {
        // Demo-Dashboard: frischer Einmal-Login (60 s gültig) für den Demo-Nutzer, sieht per RLS nur AL-DEMO
        rateLimit('demo:' + (request.headers.get('CF-Connecting-IP') || 'x'), 20, 60_000);
        if (!env.BASE44_TOKEN) throw new HttpError(500, 'server_not_configured');
        const res = await fetch(`${env.BASE44_API_BASE || 'https://app.base44.com'}/api/apps/${env.BASE44_APP_ID}/embed-url`, {
          method: 'POST', headers: { 'Authorization': `Bearer ${env.BASE44_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: env.DEMO_EMAIL || 'demo@autoleitwerk.de', target: 'live_site' }),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok || !d.embed_url) { console.log('demo_embed', res.status, JSON.stringify(d).slice(0, 200)); throw new HttpError(502, 'demo_unavailable'); }
        return new Response(null, { status: 302, headers: { Location: d.embed_url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
      }
      if (path === '/ceo' || path === '/ceo/api') {
        return await handleCeo(request, env, ctx, {
          HttpError, sha256Hex, randomHex, safeEqual, nowIso, rateLimit, sendMail, mailHtml, esc, Base44, statusReport, readMonitor, listBackups,
          runChecks, runBackup, exportAll, invalidate, clearCache: () => cache.clear(), berlinToday, BACKUP_PREFIX, SUPPORT_TO, mailSupportChat,
        });
      }
      if (path.startsWith('/photo/') && request.method === 'GET') {
        const key = decodeURIComponent(path.slice('/photo/'.length));
        if (!env.PHOTOS || !/^[A-Z0-9-]+\/[a-z0-9]+\/[a-f0-9]{32}\.(jpg|png|webp|pdf|gif|heic|mp4|webm|mov)$/i.test(key)) throw new HttpError(404, 'not_found');
        const isVideo = /\.(mp4|webm|mov)$/i.test(key);
        const obj = await env.PHOTOS.getWithMetadata(key, { type: isVideo ? 'arrayBuffer' : 'stream' });
        if (!obj || !obj.value) throw new HttpError(404, 'not_found');
        const meta = obj.metadata || {};
        const ctype = FILE_TYPES[meta.contentType] || MEDIA_TYPES[meta.contentType] ? meta.contentType : 'image/jpeg';
        const headers = { 'Content-Type': ctype, 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' };
        if (meta.name) headers['Content-Disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(meta.name)}`;
        if (isVideo) {
          // Videos brauchen Teilabrufe (Range), sonst spielt Safari/iPhone sie nicht ab
          const buf = obj.value; const total = buf.byteLength;
          headers['Accept-Ranges'] = 'bytes';
          const rm = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
          if (rm && (rm[1] || rm[2])) {
            let start = rm[1] ? Number(rm[1]) : Math.max(0, total - Number(rm[2]));
            let end = rm[1] && rm[2] ? Math.min(Number(rm[2]), total - 1) : total - 1;
            if (start >= total || start > end) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${total}` } });
            return new Response(buf.slice(start, end + 1), { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': String(end - start + 1) } });
          }
          return new Response(buf, { headers: { ...headers, 'Content-Length': String(total) } });
        }
        return new Response(obj.value, { headers });
      }
      const db = new Base44(env);
      // WhatsApp-Webhook braucht den unveränderten Text für die Signaturprüfung → vor dem JSON-Lesen
      if (path === '/wa/webhook') return await waWebhook(waDeps(db), env, request, ctx);
      let body = {};
      if (request.method === 'POST' && !(request.headers.get('Content-Type') || '').includes('form')) {
        const len = Number(request.headers.get('Content-Length') || 0);
        if (len > (['/fn/uploadFile', '/fn/mailSend', '/fn/mailDraft'].includes(path) ? 30_000_000 : 9_000_000)) throw new HttpError(413, 'too_large');
        body = await request.json().catch(() => ({}));
      }
      if (path === '/workshopProfiles') return json(await workshopProfiles(db, body, request.headers.get('CF-Connecting-IP') || 'x'), 200, cors);
      if (path === '/workshopLogin') { rateLimit('login:' + (request.headers.get('CF-Connecting-IP') || 'x'), 40, 60_000); return json(await workshopLogin(db, body, env), 200, cors); }
      if (path === '/getTabletData') {
        const sess = await requireSession(db, request);
        await workshopGate(db, env, sess.workshop_code, 'tablet');
        return json({ ...(await getTabletData(db, sess)), announcement: (await readSettings(env)).announcement || '' }, 200, cors);
      }
      if (path === '/tabletAction') {
        const sess = await requireSession(db, request);
        await workshopGate(db, env, sess.workshop_code, body.action === 'alex_ask' ? 'alex' : body.action === 'tire_scan' ? 'reifenscan' : 'tablet');
        if (body.action === 'alex_ask' || body.action === 'tire_scan') await workshopGate(db, env, sess.workshop_code, 'tablet');
        return json(await tabletAction(db, sess, body, env, url.origin, ctx), 200, cors);
      }
      if (path === '/portalApi') return json(await portalApi(db, body, env, ctx, url.origin), 200, cors);
      if (path === '/fn/portalApi' && request.method === 'POST') return json(await portalApi(db, body, env, ctx, url.origin), 200, cors);
      if (path.startsWith('/fn/') && request.method === 'POST') {
        const r = await handleFunction(path.slice(4), body, { db, env, request, origin: url.origin, h: { gate: (c, m) => workshopGate(db, env, c, m), wa: (n, b, u, c) => waFunction(n, b, u, c, { ...waDeps(db), env, origin: url.origin }), getData: c => getTabletData(db, { workshop_code: c }), mailPortalLink: o => mailPortalLink(env, db, o), HttpError, sha256Hex, randomHex, decodeDataUrl, rateLimit, mailWorkshopMessage, mailSupportChat, storeAttachment, cleanAttachments, ATTACH_MARK, storeTicket, mailStatusUpdate, mailAppointmentConfirm, mailReviewRequest, storeMedia, tireReminder: (code, b) => tireReminder(db, env, code, b, url.origin), vehicleReminder: (code, b) => vehicleReminder(db, env, code, b, url.origin), runSubscriptions: code => runSubscriptions(db, code), sendMail: o => sendMail(env, db, o), mailHtml, contactFooter, workshopInfo: c => workshopInfo(db, c), invalidate, dashboardUrl: DASHBOARD_URL }, ctx });
        invalidate('Order');
        if (r instanceof Response) { const hd = new Headers(r.headers); for (const [k, v] of Object.entries(cors)) hd.set(k, v); hd.set('Access-Control-Expose-Headers', 'Content-Disposition'); return new Response(r.body, { status: r.status, headers: hd }); }
        return json(r, 200, cors);
      }
      if (path === '/angebot' && (request.method === 'GET' || request.method === 'POST')) return await tireOfferPage(db, env, request, url);
      if (path === '/termin' && (request.method === 'GET' || request.method === 'POST')) return await publicBookingPage({ db, HttpError, rateLimit, readSettings, parseModules, cachedList, invalidate, workshopInfo, sendMail, mailHtml, fmtDate, sha256Hex, nowIso, berlinToday, berlinNowMinutes, TIME_SLOTS, DASHBOARD_URL }, env, request, url);
      if (path === '/reifen-abmelden' && request.method === 'GET') return await tireOptout(db, env, url);
      if (path === '/erinnerung-abmelden' && request.method === 'GET') return await vehicleOptout(db, env, url);
      if (path === '/admin' && request.method === 'GET') {
        return new Response(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AutoLeitwerk – Daten-Backup</title>
<style>body{font:16px -apple-system,Segoe UI,sans-serif;background:#f4f4f7;margin:0;padding:40px 16px;color:#1a1a2e}main{max-width:420px;margin:auto;background:#fff;padding:24px;border-radius:14px;box-shadow:0 2px 12px #0001}input,button{width:100%;box-sizing:border-box;font:inherit;padding:12px;border-radius:10px;margin-top:10px}input{border:1px solid #ccd}button{background:#7c3aed;color:#fff;border:0;font-weight:600;cursor:pointer}p{color:#556;font-size:14px}</style></head>
<body><main><h2>Daten-Backup</h2><p>Lädt alle AutoLeitwerk-Daten als JSON-Datei herunter. Datei sicher aufbewahren – sie enthält Kundendaten.</p>
<form method="POST" action="/admin/export"><input type="password" name="key" placeholder="ADMIN_KEY" autocomplete="current-password" required><button type="submit">Backup herunterladen</button></form>
<h2 style="margin-top:28px">Automatische Backups</h2><p>Jede Nacht um 03:30 Uhr, die letzten 14 Tage.</p>
<form method="POST" action="/admin/backups"><input type="password" name="key" placeholder="ADMIN_KEY" autocomplete="current-password" required><button type="submit">Liste anzeigen</button></form></main></body></html>`,
          { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' } });
      }
      if (path === '/admin/backups' || path === '/admin/backup') {
        if (request.method !== 'POST') throw new HttpError(405, 'method');
        rateLimit('admin:' + (request.headers.get('CF-Connecting-IP') || 'x'), 10, 15 * 60_000);
        const form = await request.formData();
        const adminKey = String(env.ADMIN_KEY || '').trim();
        if (adminKey.length < 16 || !safeEqual(String(form.get('key') || '').trim(), adminKey)) throw new HttpError(401, 'unauthorized');
        if (!env.PHOTOS) throw new HttpError(503, 'not_available');
        if (path === '/admin/backup') {
          const name = String(form.get('name') || '');
          if (!/^\d{4}-\d{2}-\d{2}\.json$/.test(name)) throw new HttpError(400, 'params');
          const obj = await env.PHOTOS.get(BACKUP_PREFIX + name, { type: 'arrayBuffer' });
          if (!obj) throw new HttpError(404, 'not_found');
          return new Response(obj, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="autoleitwerk-backup-${name}"`, 'Cache-Control': 'no-store' } });
        }
        const rows = await listBackups(env);
        const keyEsc = esc(String(form.get('key')));
        const list = rows.length ? rows.map(b => `<form method="POST" action="/admin/backup" style="display:flex;gap:10px;align-items:center;margin-top:8px"><input type="hidden" name="key" value="${keyEsc}"><input type="hidden" name="name" value="${esc(b.name)}"><span style="flex:1">${esc(b.name.slice(0, 10))} · ${Math.round((b.bytes || 0) / 1024)} KB${b.records != null ? ` · ${b.records} Datensätze` : ''}${b.failed && b.failed.length ? ' · ⚠️ unvollständig' : ''}</span><button type="submit" style="width:auto;margin:0;padding:8px 14px">Laden</button></form>`).join('') : '<p>Noch keine automatischen Backups vorhanden.</p>';
        return new Response(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AutoLeitwerk – Backups</title><style>body{font:16px -apple-system,Segoe UI,sans-serif;background:#f4f4f7;margin:0;padding:40px 16px;color:#1a1a2e}main{max-width:520px;margin:auto;background:#fff;padding:24px;border-radius:14px;box-shadow:0 2px 12px #0001}button{font:inherit;border-radius:10px;background:#7c3aed;color:#fff;border:0;font-weight:600;cursor:pointer}</style></head><body><main><h2>Automatische Backups</h2><p style="color:#556;font-size:14px">Dateien enthalten Kundendaten – sicher aufbewahren.</p>${list}</main></body></html>`,
          { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' } });
      }
      if (path === '/admin/export') {
        rateLimit('admin:' + (request.headers.get('CF-Connecting-IP') || 'x'), 10, 15 * 60_000);
        let formKey = '';
        if (request.method === 'POST' && (request.headers.get('Content-Type') || '').includes('form')) {
          formKey = String((await request.formData()).get('key') || '').trim();
        }
        // Schlüssel nur per Formular oder Kopfzeile – nie in der Adresse (landet sonst in Protokollen)
        const key = formKey || request.headers.get('X-Admin-Key') || '';
        const adminKey = String(env.ADMIN_KEY || '').trim();
        if (adminKey.length < 16 || !safeEqual(String(key).trim(), adminKey)) throw new HttpError(401, 'unauthorized');
        const data = await exportAll(db);
        return new Response(JSON.stringify(data, null, 1), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="autoleitwerk-daten-${berlinToday()}.json"`, 'Cache-Control': 'no-store', ...cors } });
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError || (e && e.isHttp)) return json({ error: e.code, ...e.extra }, e.status, cors);
      console.log('unhandled', e && e.stack || String(e));
      logError(new URL(request.url).pathname, e);
      return json({ error: 'server_error' }, 500, cors);
    }
}
