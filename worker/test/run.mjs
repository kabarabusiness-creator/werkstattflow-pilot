// Lokaler Test des Workers gegen eine nachgebaute Base44-Apps-API (keine echten Daten, kein Netz).
// Aufruf: node worker/test/run.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';
import { WaChat } from '../src/whatsapp.js';
import { finCheckDigit, normalizeRegistration, parseRegistrationLines } from '../src/ai.js';
import { planTasks } from '../src/tasks.js';
import { bookingKey } from '../src/booking.js';
import { reconcilePlanned } from '../src/auto_order.js';
import { createHmac } from 'node:crypto';

const sha = s => createHash('sha256').update(s).digest('hex');
const APP = 'app1';
let seq = 0;
const db = {
  Workshop: [{ id: 'w1', code: 'AL-T1', name: 'Testwerkstatt', trial_ends_at: '2026-10-21', subscription_status: 'trial' }],
  WorkshopProfile: [{ id: 'p1', workshop_code: 'AL-T1', company_name: 'Testwerkstatt GmbH', phone: '0123', email: 'a@b.de', address_street: 'Str. 1', address_zip: '12345', address_city: 'Ort', bank_iban: 'DE00 geheim', tire_racks: [{ hall: 'A', rack: '01', levels: 4, compartments: 16 }, { hall: '', rack: 'x' }, { hall: 'B', rack: '02', levels: 99, compartments: '8' }] }],
  Employee: [
    { id: 'e1', name: 'Erika Muster', role: 'admin', is_active: true, workshop_code: 'AL-T1', pin_salt: 'abc', pin: sha('abc:1234'), failed_attempts: 0 },
    { id: 'e2', name: 'Otto Fremd', role: 'admin', is_active: true, workshop_code: 'AL-T2', pin_salt: 'x', pin: sha('x:1111') },
  ],
  Order: [
    { id: 'o1', order_number: '2001', email: 'kunde@example.com', phone: '0170', workshop_code: 'AL-T1', customer_name: 'Kunde A', license_plate: 'AB-C-1', vehicle_brand: 'VW', vehicle_model: 'Golf', status: 'reparatur_laeuft', customer_token: 'tok-aaaaaa', billing_street: 'geheim' },
    { id: 'o2', workshop_code: 'AL-T2', customer_name: 'Fremd', license_plate: 'X', status: 'fahrzeug_angenommen', customer_token: 'tok-bbbbbb' },
  ],
  OrderTask: [{ id: 't1', order_id: 'o1', workshop_code: 'AL-T1', title: 'Öl', status: 'offen' }, { id: 't2', order_id: 'o2', workshop_code: 'AL-T2', title: 'X', status: 'offen' }],
  WorkTime: [], Lift: [], Appointment: [], TireSet: [{ id: 'r1', workshop_code: 'AL-T1', customer_name: 'Kunde A', season: 'winter', tread_depth: 5, protocols: [{ type: 'einlagerung', signer: 'Kunde A', signature: 'data:image/png;base64,AAAA' }] }],
  WorkshopSession: [], InternalNote: [], WorkshopLog: [], ApprovalRequest: [{ id: 'a1', order_id: 'o1', status: 'ausstehend', title: 'Bremse', additional_cost: 120 }],
  User: [{ id: 'u1', role: 'user', workshop_code: 'AL-T1' }, { id: 'u9', role: 'user', workshop_code: 'AL-T9' }, { id: 'ua', role: 'admin' }, { id: 'u7', role: 'user', email: 'neu@test.de' }],
  MediaItem: [], Service: [{ id: 's1', name: 'Inspektion', is_active: true, workshop_code: 'AL-T1', estimated_duration_minutes: 60 }], InventoryItem: [],
};
const calls = [];
const mails = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url); const method = init.method || 'GET';
  if (u.host.endsWith('github.io') || u.host === 'autoleitwerk.base44.app' || u.host === 'login.autoleitwerk.de') return new Response('<html></html>', { status: globalThis.SITE_STATUS || 200 });
  if (u.host === 'api.uptimerobot.com') { globalThis.UR_CALLS = (globalThis.UR_CALLS || 0) + 1; const f = new URLSearchParams(init.body); assert.equal(f.get('api_key'), 'ur-test'); return new Response(JSON.stringify(globalThis.UR_RESPONSE), { status: 200 }); }
  if (u.host === 'graph.facebook.com') { if (globalThis.WA_META) return globalThis.WA_META(u, init); assert.equal(init.headers.Authorization, 'Bearer WA-TOKEN'); (globalThis.WA_SENT = globalThis.WA_SENT || []).push({ path: u.pathname, body: JSON.parse(init.body) }); return new Response(globalThis.WA_FAIL ? '{"error":{"message":"Template not found"}}' : '{"messages":[{"id":"wamid.x"}]}', { status: globalThis.WA_FAIL ? 400 : 200 }); }
  if (u.host === 'api.resend.com') { assert.equal(init.headers.Authorization, 'Bearer RE_TEST'); mails.push(JSON.parse(init.body)); return new Response('{"id":"m1"}', { status: 200 }); }
  if (u.pathname.endsWith('/entities/User/me')) {
    const a = (init.headers && (init.headers.Authorization || init.headers.authorization)) || '';
    if (a === 'Bearer USER-ADMIN-xxxxxxxxxxxxxxxx') return new Response(JSON.stringify({ id: 'ua', role: 'admin', email: 'mert@test.de', full_name: 'Mert' }), { status: 200 });
    if (a === 'Bearer USER-NOCODE-xxxxxxxxxxxxxxx') return new Response(JSON.stringify({ id: 'u7', role: 'user', email: 'neu@test.de', full_name: 'Neu' }), { status: 200 });
    if (a === 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx') return new Response(JSON.stringify({ id: 'u1', role: 'user', workshop_code: 'AL-T1', email: 'chef@werkstatt.test', full_name: 'Chef T1' }), { status: 200 });
    return new Response('{"detail":"unauthorized"}', { status: 401 });
  }
  assert.equal(init.headers.Authorization, 'Bearer TEST');
  const m = u.pathname.match(/^\/api\/apps\/app1\/entities\/(\w+)(?:\/(v2\/list|[^/]+))?$/);
  assert.ok(m, 'unexpected url ' + u.pathname);
  const [, ent, rest] = m; calls.push(method + ' ' + ent);
  const table = db[ent] || (db[ent] = []);
  const ok = d => new Response(JSON.stringify(d), { status: 200 });
  if (ent === 'User' && !rest && method === 'GET') return ok(table);
  if (rest === 'v2/list') {
    const q = u.searchParams.get('q') ? JSON.parse(u.searchParams.get('q')) : {};
    const items = table.filter(r => Object.entries(q).every(([k, v]) => r[k] === v));
    return ok({ items, has_more: false, next_cursor: null });
  }
  if (method === 'POST') { const rec = { id: 'n' + (++seq), created_date: new Date().toISOString(), ...JSON.parse(init.body) }; table.push(rec); return ok(rec); }
  const rec = table.find(r => r.id === decodeURIComponent(rest));
  if (!rec) return new Response('{"detail":"not found"}', { status: 404 });
  if (method === 'PUT') { Object.assign(rec, JSON.parse(init.body)); return ok(rec); }
  if (method === 'DELETE') { table.splice(table.indexOf(rec), 1); return ok({}); }
  return ok(rec);
};

const kv = new Map();
const PHOTOS = {
  async put(k, v, o) { kv.set(k, { v: typeof v === 'string' ? new TextEncoder().encode(v) : new Uint8Array(v), m: o && o.metadata }); },
  async delete(k) { kv.delete(k); },
  async get(k, o) { const e = kv.get(k); if (!e) return null; if (o && o.type === 'json') return JSON.parse(new TextDecoder().decode(e.v)); if (o && o.type === 'arrayBuffer') return e.v.buffer.slice(e.v.byteOffset, e.v.byteOffset + e.v.byteLength); return new TextDecoder().decode(e.v); },
  async list(o) { const pre = (o && o.prefix) || ''; return { keys: [...kv.entries()].filter(([k]) => k.startsWith(pre)).map(([name, e]) => ({ name, metadata: e.m })), list_complete: true }; },
  async getWithMetadata(k, o) { if (o && o.type === 'arrayBuffer') { const e = kv.get(k); return e ? { value: e.v.buffer.slice(e.v.byteOffset, e.v.byteOffset + e.v.byteLength), metadata: e.m } : { value: null, metadata: null }; } const e = kv.get(k); return e ? { value: new Blob([e.v]).stream(), metadata: e.m } : { value: null, metadata: null }; },
};
const env = { PHOTOS, RESEND_API_KEY: 'RE_TEST', BASE44_TOKEN: 'TEST', BASE44_APP_ID: APP, ALLOWED_ORIGINS: 'https://kabarabusiness-creator.github.io', ADMIN_KEY: 'x'.repeat(20) };
const pending = []; const ctx = { waitUntil: p => pending.push(p) };
async function call(path, body, token, method = 'POST', headers = {}) {
  const res = await worker.fetch(new Request('https://api.test/functions' + path, {
    method, headers: { 'Content-Type': 'application/json', Origin: 'https://kabarabusiness-creator.github.io', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
  }), env, ctx);
  await Promise.all(pending.splice(0));
  return { status: res.status, data: await res.json(), cors: res.headers.get('Access-Control-Allow-Origin') };
}
const results = [];
async function t(name, fn) { try { await fn(); results.push('✓ ' + name); } catch (e) { results.push('✗ ' + name + ': ' + e.message + (e.stack.match(/run\.mjs:\d+/)||[''])[0]); } }

let token;
await t('Login richtiger PIN (Vorname reicht)', async () => {
  const r = await call('/workshopLogin', { workshop_code: 'al-t1', name: 'erika', pin: '1234' });
  assert.equal(r.status, 200); assert.match(r.data.token, /^[a-f0-9]{64}$/); assert.equal(r.data.employee.role, 'admin');
  assert.equal(r.cors, 'https://kabarabusiness-creator.github.io');
  token = r.data.token;
  assert.equal(db.WorkshopSession.at(-1).token_hash, sha(token));
});
await t('Profilauswahl: nur aktive eigene Profile, gekürzte Namen, Login per Profil-ID', async () => {
  const r = await call('/workshopProfiles', { workshop_code: 'al-t1' });
  assert.equal(r.status, 200); assert.equal(r.data.workshop_name, 'Testwerkstatt');
  assert.deepEqual(r.data.profiles.map(p => p.name), ['Erika M.']); assert.equal(r.data.profiles[0].pin, undefined);
  assert.equal((await call('/workshopProfiles', { workshop_code: 'XX-999' })).data.error, 'unknown_code');
  const l = await call('/workshopLogin', { workshop_code: 'AL-T1', employee_id: r.data.profiles[0].id, pin: '1234' });
  assert.equal(l.status, 200); assert.equal(l.data.employee.name, 'Erika Muster');
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', employee_id: 'e2', pin: '1111' })).data.error, 'invalid');
});
await t('Login falscher PIN → invalid, nach 5 Versuchen gesperrt', async () => {
  for (let i = 0; i < 4; i++) assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Erika Muster', pin: '0000' })).data.error, 'invalid');
  const r = await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Erika Muster', pin: '0000' });
  assert.equal(r.status, 423); assert.equal(r.data.error, 'locked'); assert.ok(r.data.retry_at);
  const r2 = await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Erika Muster', pin: '1234' });
  assert.equal(r2.data.error, 'locked');
  db.Employee[0].locked_until = null;
});
await t('Fremde Werkstatt-Mitarbeiter nicht anmeldbar', async () => {
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Otto Fremd', pin: '1111' })).data.error, 'invalid');
});
await t('Mandantenschutz: verschobener Mitarbeiter aus fremder Werkstatt kann sich nicht anmelden', async () => {
  const add = (id, name, by, pin) => db.Employee.push({ id, name, role: 'mechaniker', is_active: true, workshop_code: 'AL-T1', pin_salt: 's' + id, pin: sha(`s${id}:${pin}`), created_by_id: by });
  add('e3', 'Mia Eigen', 'u1', '2222'); add('e4', 'Max Verschoben', 'u9', '3333'); add('e5', 'Ali Admin', 'ua', '4444'); add('e6', 'Sven Server', 'service_abc', '5555'); add('e7', 'Kim Unbekannt', 'u-gelöscht', '6666');
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Mia Eigen', pin: '2222' })).status, 200, 'Nutzer derselben Werkstatt');
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Ali Admin', pin: '4444' })).status, 200, 'Admin');
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Sven Server', pin: '5555' })).status, 200, 'Server');
  const bad = await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Max Verschoben', pin: '3333' });
  assert.equal(bad.status, 401); assert.equal(bad.data.error, 'invalid');
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', employee_id: 'e4', pin: '3333' })).data.error, 'invalid');
  assert.equal((await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'Kim Unbekannt', pin: '6666' })).data.error, 'invalid');
  db.Employee.splice(2);
  db.WorkshopSession.splice(1);
});
await t('Dashboard-Funktion: Nutzer ohne Werkstatt-Code wird abgelehnt', async () => {
  const r = await worker.fetch(new Request('https://api.test/fn/notifyCustomer', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer USER-NOCODE-xxxxxxxxxxxxxxx' }, body: JSON.stringify({ action: 'status_update', order_id: 'o2' }) }), env, ctx);
  assert.equal(r.status, 403); assert.equal((await r.json()).error, 'no_workshop');
});
await t('Tablet-Daten nur eigene Werkstatt, ohne Token/PIN', async () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
  db.Order.push({ id: 'pl-later', workshop_code: 'AL-T1', status: 'termin_geplant', customer_token: 'tok-pl1' }, { id: 'pl-today', workshop_code: 'AL-T1', status: 'termin_geplant', customer_token: 'tok-pl2' });
  db.OrderTask.push({ id: 'tpl', order_id: 'pl-later', workshop_code: 'AL-T1', title: 'Später', status: 'offen' });
  db.Appointment.push({ id: 'apl1', workshop_code: 'AL-T1', order_id: 'pl-later', appointment_date: '2099-01-01', status: 'offen' }, { id: 'apl2', workshop_code: 'AL-T1', order_id: 'pl-today', appointment_date: today, status: 'bestaetigt' });
  const r = await call('/getTabletData', null, token, 'GET');
  db.Order = db.Order.filter(o => !o.id.startsWith('pl-')); db.OrderTask = db.OrderTask.filter(x => x.id !== 'tpl'); db.Appointment = db.Appointment.filter(x => !x.id.startsWith('apl'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.orders.map(o => o.id).sort(), ['o1', 'pl-today'], 'geplant erst ab Termintag');
  r.data.orders = r.data.orders.filter(o => o.id === 'o1'); assert.equal(r.data.orders[0].customer_token, undefined); assert.equal(r.data.orders[0].has_portal, true);
  assert.deepEqual(r.data.tasks.map(x => x.id), ['t1']);
  assert.equal(r.data.employees[0].pin, undefined); assert.equal(r.data.employees[0].pin_salt, undefined);
  assert.equal(r.data.workshop.name, 'Testwerkstatt'); assert.equal(r.data.tire_sets.length, 1);
  // Unterschrift aus dem Übergabeprotokoll geht nicht ans Tablet
  assert.equal(r.data.tire_sets[0].protocols[0].signature, undefined); assert.equal(r.data.tire_sets[0].protocols[0].signed, true);
  // Lagerplan: nur Halle/Regal/Größe, ungültige Einträge raus, Größe begrenzt, keine anderen Profildaten
  assert.deepEqual(r.data.tire_racks, [{ hall: 'A', rack: '01', levels: 4, compartments: 16 }, { hall: 'B', rack: '02', levels: 12, compartments: 8 }]);
  assert.ok(!JSON.stringify(r.data).includes('DE00 geheim'));
  assert.equal(db.TireSet[0].protocols[0].signature.startsWith('data:image/png'), true);
});
await t('Rechnungsposition Typ „Reifen“ bleibt erhalten', async () => {
  const { cleanItems } = await import('../src/invoices.js');
  assert.deepEqual(cleanItems([{ description: 'Reifen 205/55', item_type: 'reifen', quantity: 4, unit_price: 80 }, { description: 'x', item_type: 'quatsch', quantity: 1, unit_price: 1 }]).map(i => i.item_type), ['reifen', 'leistung']);
});
await t('Ohne/ungültiger Token → 401', async () => {
  assert.equal((await call('/getTabletData', null, null, 'GET')).status, 401);
  assert.equal((await call('/getTabletData', null, 'f'.repeat(64), 'GET')).status, 401);
});
await t('Cache: zweiter Abruf ohne neue Datenbank-Listen', async () => {
  const before = calls.length; await call('/getTabletData', null, token, 'GET'); assert.equal(calls.length, before);
});
await t('Aufgabe erledigen', async () => {
  const r = await call('/tabletAction', { action: 'task_update', task_id: 't1', status: 'erledigt' }, token);
  assert.equal(r.data.ok, true); assert.equal(db.OrderTask[0].status, 'erledigt'); assert.equal(db.OrderTask[0].completed_by, 'Erika Muster');
});
await t('Erste Aufgabe startet → Auftrag „Reparatur läuft“ (nur aus „Fahrzeug angenommen“)', async () => {
  db.Order.push({ id: 'o3', workshop_code: 'AL-T1', status: 'fahrzeug_angenommen', customer_name: 'C' });
  db.OrderTask.push({ id: 't3', order_id: 'o3', workshop_code: 'AL-T1', title: 'X', status: 'offen' });
  const r = await call('/tabletAction', { action: 'task_update', task_id: 't3', status: 'in_arbeit' }, token);
  assert.equal(r.data.order_status, 'reparatur_laeuft'); assert.equal(db.Order.at(-1).status, 'reparatur_laeuft');
  db.Order.at(-1).status = 'diagnose_laeuft';
  await call('/tabletAction', { action: 'task_update', task_id: 't3', status: 'erledigt' }, token);
  assert.equal(db.Order.at(-1).status, 'diagnose_laeuft');
});
await t('Aufgabe starten/erledigen → Hebebühne zeigt Fortschritt + aktuelle Aufgabe', async () => {
  db.Order.push({ id: 'o4', workshop_code: 'AL-T1', status: 'reparatur_laeuft', customer_name: 'D' });
  db.OrderTask.push(
    { id: 't4a', order_id: 'o4', workshop_code: 'AL-T1', title: 'Bremsen', status: 'offen', order_index: 1, estimated_minutes: 60 },
    { id: 't4b', order_id: 'o4', workshop_code: 'AL-T1', title: 'Ölwechsel', status: 'offen', order_index: 2, estimated_minutes: 30 },
  );
  db.Lift.push({ id: 'l1', workshop_code: 'AL-T1', assigned_order_id: 'o4', status: 'in_arbeit', progress: 0, current_task: null });
  db.Lift.push({ id: 'l2', workshop_code: 'AL-T2', assigned_order_id: 'o4', status: 'in_arbeit', progress: 0 });
  await call('/tabletAction', { action: 'task_update', task_id: 't4a', status: 'in_arbeit' }, token);
  let l = db.Lift.find(x => x.id === 'l1');
  assert.equal(l.progress, 0); assert.equal(l.current_task, 'Bremsen'); assert.equal(l.remaining_minutes, 90);
  await call('/tabletAction', { action: 'task_update', task_id: 't4a', status: 'erledigt' }, token);
  assert.equal(l.progress, 50); assert.equal(l.current_task, 'Ölwechsel'); assert.equal(l.remaining_minutes, 30);
  await call('/tabletAction', { action: 'task_update', task_id: 't4b', status: 'erledigt' }, token);
  assert.equal(l.progress, 100); assert.equal(l.current_task, 'Alle Aufgaben erledigt');
  assert.equal(db.Lift.find(x => x.id === 'l2').progress, 0, 'fremde Werkstatt unberührt');
});
await t('Doppelte Aufgaben (Bremse vorne + hinten) am Tablet zusammengeführt, Status für alle Datensätze', async () => {
  db.Order.push({ id: 'o5', workshop_code: 'AL-T1', status: 'fahrzeug_angenommen', customer_name: 'E' });
  db.Service.push({ id: 'sbv', name: 'Bremsen vorne', category: 'bremse', is_active: false, workshop_code: 'AL-T1' }, { id: 'sbh', name: 'Bremsen hinten', category: 'bremse', is_active: false, workshop_code: 'AL-T1' });
  const mk = (id, sv, title, oi, min) => ({ id, order_id: 'o5', workshop_code: 'AL-T1', service_id: sv, title, status: 'offen', order_index: oi, estimated_minutes: min });
  db.OrderTask.push(
    mk('bv1', 'sbv', 'Fahrzeug aufbocken', 1, 5), mk('bv2', 'sbv', 'Vorderräder demontieren', 2, 10), mk('bv3', 'sbv', 'Bremsbeläge vorne wechseln', 3, 30), mk('bv4', 'sbv', 'Räder montieren, Probefahrt', 5, 15),
    mk('bh1', 'sbh', 'Fahrzeug aufbocken', 1, 5), mk('bh2', 'sbh', 'Hinterräder demontieren', 2, 10), mk('bh3', 'sbh', 'Bremsbeläge hinten wechseln', 3, 25), mk('bh4', 'sbh', 'Räder montieren, Probefahrt', 5, 15));
  db.Lift.push({ id: 'l5', workshop_code: 'AL-T1', assigned_order_id: 'o5', status: 'in_arbeit', progress: 0 });
  const realNow = Date.now; Date.now = () => realNow() + 60_000; // Server-Cache überspringen
  const d = (await call('/getTabletData', null, token, 'GET')).data;
  Date.now = realNow;
  const list = d.tasks.filter(x => x.order_id === 'o5').sort((a, b) => a.order_index - b.order_index);
  assert.deepEqual(list.map(x => x.title), ['Fahrzeug aufbocken', 'Räder demontieren (vorne + hinten)', 'Bremsbeläge vorne wechseln', 'Bremsbeläge hinten wechseln', 'Räder montieren, Probefahrt']);
  assert.deepEqual(list[0].merged_ids, ['bv1', 'bh1']); assert.match(list[0].description, /Bremsen vorne \+ Bremsen hinten/);
  assert.equal(list[2].category, 'bremse');
  await call('/tabletAction', { action: 'task_update', task_id: 'bv1', status: 'erledigt' }, token);
  assert.equal(db.OrderTask.find(x => x.id === 'bh1').status, 'erledigt', 'zweites „aufbocken“ mit erledigt');
  assert.equal(db.OrderTask.find(x => x.id === 'bh2').status, 'offen', 'andere Aufgaben unberührt');
  assert.equal(db.Lift.find(x => x.id === 'l5').progress, 20, '1 von 5 statt 2 von 8');
});
await t('Neuer Auftrag mit mehreren Leistungen: Rüstarbeiten nur einmal, sinnvolle Reihenfolge', async () => {
  const tp = (sid, ...ts) => ({ service_id: sid, templates: ts.map((title, i) => ({ title, order_index: i + 1, estimated_minutes: 10 })) });
  let p = planTasks([tp('rw', 'Fahrzeug aufbocken', 'Reifen wechseln', 'Wuchten', 'Reifendruck prüfen'),
    tp('bv', 'Fahrzeug aufbocken', 'Vorderräder demontieren', 'Bremsbeläge vorne wechseln', 'Räder montieren, Probefahrt'),
    tp('ig', 'Öl und alle Filter wechseln', 'Fahrwerk/Bremsen Probefahrt', 'Abschlusskontrolle')]);
  assert.deepEqual(p.map(x => x.title), ['Fahrzeug aufbocken', 'Vorderräder demontieren', 'Reifen wechseln', 'Wuchten', 'Bremsbeläge vorne wechseln', 'Öl und alle Filter wechseln', 'Reifendruck prüfen', 'Räder montieren, Probefahrt', 'Abschlusskontrolle']);
  assert.equal(p[0].service_id, null); assert.equal(p[2].service_id, 'rw');
  p = planTasks([tp('ik', 'Öl und Filter wechseln', 'Bremsen prüfen', 'Abschlusskontrolle'), tp('oel', 'Fahrzeug vorbereiten', 'Öl ablassen', 'Ölfilter wechseln', 'Abschlusskontrolle durchführen')]);
  assert.equal(p.filter(x => /^Öl und Filter/.test(x.title)).length, 0, 'grober Ölwechsel entfällt neben den Einzelschritten');
  assert.equal(p.filter(x => x.title === 'Abschlusskontrolle').length, 1); assert.equal(p.at(-1).title, 'Abschlusskontrolle');
});
await t('Fremde Aufgabe nicht änderbar', async () => {
  const r = await call('/tabletAction', { action: 'task_update', task_id: 't2', status: 'erledigt' }, token);
  assert.equal(r.status, 404); assert.equal(db.OrderTask[1].status, 'offen');
});
await t('Zeiterfassung Start/Stop', async () => {
  const s = await call('/tabletAction', { action: 'worktime_start', order_id: 'o1', task_id: 't1', description: 'Öl' }, token);
  assert.ok(s.data.worktime_id);
  const wt = db.WorkTime.find(w => w.id === s.data.worktime_id); wt.start_timestamp = new Date(Date.now() - 25 * 60000).toISOString();
  const e = await call('/tabletAction', { action: 'worktime_stop', worktime_id: s.data.worktime_id }, token);
  assert.equal(e.data.duration_minutes, 25);
});
await t('Stempeluhr: Kommen, Gehen mit Pause, vergessenes Ausstempeln', async () => {
  const st0 = await call('/tabletAction', { action: 'attendance_status' }, token);
  assert.equal(st0.data.open, null);
  const i1 = await call('/tabletAction', { action: 'attendance_in' }, token);
  assert.ok(i1.data.open && i1.data.open.id); assert.equal(i1.data.open.workshop_code, 'AL-T1');
  const again = await call('/tabletAction', { action: 'attendance_in' }, token);
  assert.equal(again.data.already, true); assert.equal(again.data.open.id, i1.data.open.id, 'kein zweiter offener Eintrag');
  const rec = db.Attendance.find(a => a.id === i1.data.open.id);
  rec.clock_in = new Date(Date.now() - (7 * 60 + 10) * 60000).toISOString();
  const o1 = await call('/tabletAction', { action: 'attendance_out' }, token);
  assert.equal(o1.data.closed.break_minutes, 30, 'über 6 h → 30 Min. Pause vorgeschlagen');
  assert.equal(o1.data.closed.duration_minutes, 7 * 60 + 10 - 30);
  const i2 = await call('/tabletAction', { action: 'attendance_in' }, token);
  db.Attendance.find(a => a.id === i2.data.open.id).clock_in = new Date(Date.now() - 125 * 60000).toISOString();
  const o2 = await call('/tabletAction', { action: 'attendance_out', break_minutes: 15 }, token);
  assert.equal(o2.data.closed.break_minutes, 15); assert.equal(o2.data.closed.duration_minutes, 110);
  const i3 = await call('/tabletAction', { action: 'attendance_in' }, token);
  db.Attendance.find(a => a.id === i3.data.open.id).clock_in = new Date(Date.now() - 20 * 3600000).toISOString();
  const st = await call('/tabletAction', { action: 'attendance_status' }, token);
  assert.equal(st.data.open, null, 'nach 16 h automatisch geschlossen');
  const r3 = db.Attendance.find(a => a.id === i3.data.open.id);
  assert.equal(r3.needs_review, true); assert.equal(r3.duration_minutes, 16 * 60 - 45);
});
await t('Notiz + Auftrag abschließen', async () => {
  assert.equal((await call('/tabletAction', { action: 'note_add', order_id: 'o1', content: 'Hallo' }, token)).data.ok, true);
  const r = await call('/tabletAction', { action: 'order_complete', order_id: 'o1', qc: [{ label: 'Probefahrt', checked: true }] }, token);
  assert.equal(r.data.ok, true); assert.equal(db.Order[0].status, 'abholbereit'); assert.match(db.WorkshopLog.at(-1).description, /✓ Probefahrt/);
});
await t('Reifensatz aktualisieren + Validierung', async () => {
  assert.equal((await call('/tabletAction', { action: 'tire_update', id: 'r1', tread_depth: 3.5, storage_rack: '04' }, token)).data.ok, true);
  assert.equal(db.TireSet[0].tread_depth, 3.5);
  assert.equal((await call('/tabletAction', { action: 'tire_update', id: 'r1', season: 'herbst' }, token)).status, 400);
});
await t('KI ohne AI-Binding → not_available (kein Absturz)', async () => {
  db.InventoryItem.push({ id: 'i1', workshop_code: 'AL-T1', name: 'Bremsbeläge vorne', part_number: 'BB-1', stock_quantity: 2, min_stock: 4, location: 'C-04' });
  db.InventoryItem.push({ id: 'i2', workshop_code: 'AL-T2', name: 'Bremsbeläge fremd', stock_quantity: 9, min_stock: 1 });
  const r = await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'Hallo' }] }, token);
  assert.equal(r.status, 503); assert.equal(r.data.error, 'not_available');
});
await t('ALEX: Wissen + Werkstattdaten im Prompt, Karten für Kunde/Auslastung/Lager', async () => {
  db.AlexKnowledge = [{ id: 'k1', title: 'AGR-Ventil P0401', keywords: 'p0401, agr', content: 'P0401: AGR-Durchfluss zu gering. Ventil reinigen.', active: true }];
  let seen;
  env.AI = { async run(model, input) { seen = { model, input }; return { response: 'Prüfe zuerst das **AGR-Ventil** [Eintrag 1].' }; } };
  const r = await call('/tabletAction', { action: 'alex_ask', order_id: 'o1', messages: [{ role: 'user', content: 'Fehlercode P0401, Kunde A, Bremsbeläge auf Lager? Wie voll sind wir Freitag?' }] }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.match(r.data.answer, /AGR/);
  assert.match(r.data.sources[0].title, /P0401/);
  const sys = seen.input.messages[0].content;
  assert.match(sys, /\[Eintrag 1\] .*P0401/); assert.match(sys, /VW Golf AB-C-1/); assert.match(sys, /Bremsbeläge vorne/);
  assert.ok(!/fremd/i.test(sys), 'fremde Werkstattdaten im Prompt');
  const types = r.data.cards.map(c => c.type);
  assert.ok(types.includes('kunde') && types.includes('kapazitaet') && types.includes('teil'), types.join());
  assert.equal(r.data.cards.find(c => c.type === 'kunde').customer.tires.length, 1);
  assert.equal(r.data.cards.find(c => c.type === 'teil').level, 'gelb');
});
await t('ALEX: Fehlercode-Bedeutung fest im Prompt, Sicherheitshinweis, Ausweichmodell bei Störung', async () => {
  const seen = [];
  env.AI = { async run(model, input) { seen.push({ model, input }); if (model.includes('gpt-oss')) throw new Error('upstream 500'); return { response: 'Ladedruck prüfen.' }; } };
  const r = await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'P0299 und P1234, MKL blinkt – was tun?' }] }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(seen.map(x => x.model), ['@cf/openai/gpt-oss-120b', '@cf/mistralai/mistral-small-3.1-24b-instruct']);
  const sys = seen[1].input.messages[0].content;
  assert.match(sys, /P0299: Turbolader\/Kompressor – Unterladung \(Ladedruck zu niedrig\)/);
  assert.match(sys, /P1234: Antrieb – herstellerspezifisch/);
  assert.match(sys, /Blinkende Motorkontrollleuchte = starke Zündaussetzer/);
  assert.match(sys, /NAVIGATION: Aufträge › Alle Aufträge/);
  assert.ok(!/FINANZEN: Rechnungen/.test(sys));
  assert.equal(r.data.codes.find(c => c.code === 'P0299').known, true);
});
await t('ALEX: Finanzen nur im Dashboard, Werte aus Rechnungen', async () => {
  const { financeFacts } = await import('../src/ai.js');
  const f = financeFacts([
    { invoice_number: 'R-1', invoice_date: '2026-11-03', total_amount: 119, payment_status: 'bezahlt' },
    { invoice_number: 'R-2', invoice_date: '2026-11-10', total_amount: 238, payment_due_date: '2026-11-15', customer_name: 'Meier' },
    { invoice_number: 'R-0', invoice_date: '2026-10-20', total_amount: 50, payment_status: 'bezahlt' },
    { status: 'abgeschlossen', total_amount: 999 },
  ], [{ receipt_date: '2026-11-02', gross: 80, payment_status: 'bezahlt' }, { receipt_date: '2026-11-05', gross: 20 }], '2026-11-19');
  assert.match(f, /diesen Monat \(2026-11\): 2 Stück, 357,00 € brutto/);
  assert.match(f, /Vormonat \(2026-10\): 1 Stück, 50,00 €/);
  assert.match(f, /überfällig: 1 \(238,00 €\) – R-2 Meier/);
  assert.match(f, /Belege diesen Monat: 2 Stück, 100,00 € brutto; unbezahlte Belege: 1 \(20,00 €\)/);
  const { searchKb } = await import('../src/ai.js');
  const kb = [{ title: 'Ruckeln beim Beschleunigen', keywords: 'ruckeln, beschleunigen', content: 'Zündung prüfen' }, { title: 'BMW E30 Schaltplan-Übersicht', keywords: 'e30, schaltplan', content: 'Übersicht der Stromlaufpläne' }, { title: 'Bremsflüssigkeit wechseln', keywords: 'bremsflüssigkeit, dot', content: 'alle 2 Jahre' }];
  assert.deepEqual(searchKb(kb, 'Welche Aufträge sind überfällig?', ''), []);
  assert.equal(searchKb(kb, 'Motor ruckelt beim Gasgeben', '')[0].title, 'Ruckeln beim Beschleunigen');
});
await t('ALEX: Tageskontingent leer → ai_quota', async () => {
  env.AI = { async run() { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); } };
  const r = await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'Was steht heute an?' }] }, token);
  assert.equal(r.status, 503); assert.equal(r.data.error, 'ai_quota');
});
await t('Reifenscan: Bilder an Vision-Modell, Ergebnis normalisiert, Fallback-Modell', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const models = [];
  env.AI = { async run(model, input) {
    models.push(model);
    if (models.length === 1) throw new Error('model error');
    assert.equal(input.messages[0].content.filter(c => c.type === 'image_url').length, 2);
    return { response: '```json\n{"brand":{"value":"Continental","confidence":0.9},"size":{"value":"205/55 R16","confidence":0.8},"season":{"value":"Winter (Alpine)","confidence":0.9},"dot_code":{"value":"DOT XY 2319","confidence":0.6},"tread_depth_mm":{"value":"3,5","confidence":0.5},"tire_damages":[],"rim_damages":[{"type":"Bordsteinschaden","description":"Kratzer","severity":"niedrig"}]}\n```' };
  } };
  const r = await call('/tabletAction', { action: 'tire_scan', order_id: 'o1', images: [png, png] }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const x = r.data.result;
  assert.equal(x.brand.value, 'Continental'); assert.equal(x.season.value, 'winter'); assert.equal(x.dot_code.value, '2319');
  assert.equal(x.production_year.value, 2019); assert.ok(x.tire_age_years.value > 6); assert.equal(x.tread_depth_mm.value, 3.5);
  assert.equal(x.rim_damages.length, 1); assert.equal(models.length, 2);
  assert.equal((await call('/tabletAction', { action: 'tire_scan', order_id: 'o2', images: [png] }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'tire_scan', order_id: 'o1', images: ['data:text/html;base64,AAAA'] }, token)).status, 400);
  delete env.AI;
});
await t('Foto hochladen, als Fahrzeugfoto setzen und ausliefern', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const r = await call('/tabletAction', { action: 'media_upload', order_id: 'o1', data_url: png, caption: 'Fahrzeugfoto', set_as_vehicle_photo: true }, token);
  assert.equal(r.data.ok, true); assert.match(r.data.file_url, /^https:\/\/api\.test\/photo\/AL-T1\/o1\/[a-f0-9]{32}\.png$/);
  assert.equal(db.Order[0].vehicle_photo, r.data.file_url); assert.equal(db.MediaItem.at(-1).file_url, r.data.file_url);
  const img = await worker.fetch(new Request(r.data.file_url), env);
  assert.equal(img.status, 200); assert.equal(img.headers.get('Content-Type'), 'image/png'); assert.equal((await img.arrayBuffer()).byteLength, 70);
  assert.equal((await call('/tabletAction', { action: 'media_upload', order_id: 'o2', data_url: png }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'media_upload', order_id: 'o1', data_url: 'data:text/html;base64,PGI+' }, token)).data.error, 'invalid_image');
  assert.equal((await worker.fetch(new Request('https://api.test/photo/../../x'), env)).status, 404);
});
await t('Reifenscan: gespeicherten Befund wieder laden (Notiz-Fallback + strukturierte Ablage)', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal((await call('/tabletAction', { action: 'tire_scan_get', order_id: 'o2' }, token)).status, 404);
  const up = (await call('/tabletAction', { action: 'media_upload', order_id: 'o1', data_url: png, caption: 'Reifenscan – Flanke' }, token)).data;
  await call('/tabletAction', { action: 'note_add', order_id: 'o1', content: 'Reifenscan (KI, vom Mechaniker korrigiert) – Test\nReifen: Continental AllSeasonContact, 195/55 R15 87H, Saison ganzjahr\nDOT 2319 (ca. 7 Jahre), Profil 5,5 mm, Zustand mittel\nSchäden Reifen: keine erkannt\nSchäden Felge: Kratzer Kleine Kratzer an der Felge (niedrig)\nSchäden/Bemerkungen Mechaniker: Ventil defekt; Felge verbogen\nKI-Einschätzung – Sichtprüfung durch Mechaniker erforderlich.' }, token);
  let s = (await call('/tabletAction', { action: 'tire_scan_get', order_id: 'o1' }, token)).data.saved;
  assert.equal(s.photos.flanke, up.file_url);
  const v = k => s.result[k].value;
  assert.equal(v('brand'), 'Continental'); assert.equal(v('model'), 'AllSeasonContact'); assert.equal(v('size'), '195/55 R15');
  assert.equal(v('load_index'), 87); assert.equal(v('speed_index'), 'H'); assert.equal(v('season'), 'ganzjahr');
  assert.equal(v('dot_code'), '2319'); assert.equal(v('production_week'), 23); assert.equal(v('production_year'), 2019);
  assert.equal(v('tire_age_years'), 7); assert.equal(v('tread_depth_mm'), 5.5); assert.equal(v('overall_condition'), 'mittel');
  assert.deepEqual(s.result.tire_damages, []); assert.equal(s.result.rim_damages.length, 1);
  assert.equal(s.result.mech_notes, 'Ventil defekt\nFelge verbogen'); assert.equal(s.result.manual, false);
  // strukturierte Ablage: nur eigene Foto-Adressen werden übernommen
  const result = { brand: { value: 'Michelin', confidence: 1 }, tire_damages: [], rim_damages: [] };
  assert.equal((await call('/tabletAction', { action: 'tire_scan_store', order_id: 'o1', result, photos: { flanke: up.file_url, felge: 'https://evil.test/x.jpg' } }, token)).data.stored, true);
  s = (await call('/tabletAction', { action: 'tire_scan_get', order_id: 'o1' }, token)).data.saved;
  assert.equal(s.result.brand.value, 'Michelin'); assert.equal(s.photos.flanke, up.file_url); assert.equal(s.photos.felge, undefined);
});
await t('OBD-Diagnose: Befund speichern, FIN übernehmen, Liste laden', async () => {
  assert.equal((await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o2', codes: [] }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', codes: 'x' }, token)).status, 400);
  // Simulation: FIN wird NICHT übernommen
  let r = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', simulated: true, vin: 'WVWZZZ1KZAW000001', codes: [{ code: 'p0420', type: 'stored', desc: 'Katalysator' }, { code: 'XYZ', type: 'stored' }, { code: 'U0100', type: 'pending' }], live: { rpm: 812.25, coolant_c: 88, mil: true, evil: 5 } }, token)).data;
  assert.equal(r.ok, true); assert.equal(r.vin_set, false);
  assert.deepEqual(r.entry.codes.map(c => c.code), ['P0420', 'U0100']);
  assert.equal(r.entry.live.rpm, 812.3); assert.equal(r.entry.live.evil, undefined); assert.equal(r.entry.live.mil, true);
  const note = db.InternalNote.filter(n => n.order_id === 'o1').pop();
  assert.match(note.content, /^OBD-Diagnose \(SIMULATION/); assert.match(note.content, /P0420 \(gespeichert\): Katalysator/); assert.match(note.content, /U0100 \(sporadisch/);
  assert.equal(db.Order.find(o => o.id === 'o1').vin, undefined);
  // echtes Auslesen: leere FIN wird übernommen, abweichende gemeldet
  r = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', vin: 'WVWZZZ1KZAW000001', codes: [], adapter: 'OBDLink CX' }, token)).data;
  assert.equal(r.vin_set, true); assert.equal(db.Order.find(o => o.id === 'o1').vin, 'WVWZZZ1KZAW000001');
  r = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', vin: 'WVWZZZ1KZAW000002', codes: [], cleared: true }, token)).data;
  assert.equal(r.vin_set, false); assert.equal(r.vin_mismatch, 'WVWZZZ1KZAW000001');
  assert.match(db.InternalNote.filter(n => n.order_id === 'o1').pop().content, /Fehlerspeicher wurde gelöscht/);
  const list = (await call('/tabletAction', { action: 'diagnosis_list', order_id: 'o1' }, token)).data.items;
  assert.equal(list.length, 3); assert.equal(list[0].cleared, true); assert.equal(list[2].simulated, true);
  assert.equal((await call('/tabletAction', { action: 'diagnosis_list', order_id: 'o2' }, token)).status, 404);
  // Kundenportal: nur freigegebene, echte Diagnose; keine Bemerkung
  assert.equal((await call('/portalApi', { token: 'tok-aaaaaa' })).data.diagnosis, null);
  await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', simulated: true, share: true, codes: [{ code: 'P0300' }] }, token);
  assert.equal((await call('/portalApi', { token: 'tok-aaaaaa' })).data.diagnosis, null);
  await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', share: true, remark: 'intern', codes: [{ code: 'P0301', desc: 'Zündaussetzer Zylinder 1' }] }, token);
  const pd = (await call('/portalApi', { token: 'tok-aaaaaa' })).data.diagnosis;
  assert.equal(pd.codes[0].code, 'P0301'); assert.equal(pd.remark, undefined); assert.equal(JSON.stringify(pd).includes('intern'), false);
});
await t('OBD-Diagnose: Readiness, Freeze-Frame, seit Löschen gespeichert und im Protokoll', async () => {
  const r = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', codes: [{ code: 'P0420', desc: 'Kat' }],
    live: { stft1: 9.4, ltft1: 11.7, maf_gs: 3.12, _no_oil_c: true },
    readiness: { diesel: false, items: [{ key: 'catalyst', label: 'Katalysator', ok: true }, { key: 'evap', label: 'Tankentlüftung (EVAP)', ok: false }, { label: '' }] },
    freeze: { code: 'p0420', values: { rpm: 1800, speed_kmh: 50, evil: 1 } },
    since_clear: { km: 1840, warmups: 37, x: 1 } }, token)).data;
  assert.equal(r.entry.readiness.open, 1); assert.equal(r.entry.readiness.items.length, 2);
  assert.deepEqual(r.entry.freeze, { code: 'P0420', values: { rpm: 1800, speed_kmh: 50 } });
  assert.deepEqual(r.entry.since_clear, { km: 1840, warmups: 37 });
  assert.equal(r.entry.live.ltft1, 11.7); assert.equal(r.entry.live._no_oil_c, undefined);
  const note = db.InternalNote.filter(n => n.order_id === 'o1').pop().content;
  assert.match(note, /Langzeit-Trim B1 11,7 %/); assert.match(note, /Freeze-Frame zu P0420: Drehzahl 1800 1\/min, Geschw\. 50 km\/h/);
  assert.match(note, /AU-Bereitschaft \(Readiness\): 1 von 2 offen \(Tankentlüftung \(EVAP\)\)/); assert.match(note, /Seit letztem Löschen: 1840 km, 37 Warmlaufzyklen/);
  // Steuergeräte-Scan
  const r3 = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', codes: [], ecus: [
    { id: '03', name: 'Bremsenelektronik (ABS/ESP)', part: '5Q0907379BA', sys: 'ESC', status: 'ok', codes: [{ code: 'c0035', ftb: '29', active: true, desc: 'Raddrehzahlsensor vorne links', ftb_text: 'Signal ungültig' }, { code: 'bad' }] },
    { id: '15', name: 'Airbag', status: 'ok', codes: [] }, { id: '44', name: 'Lenkhilfe', status: 'neg', codes: [] }, { id: 'zz', name: 'x' }] }, token)).data;
  assert.equal(r3.entry.ecus.length, 3); assert.deepEqual(r3.entry.ecus[0].codes.map(x => x.code + x.ftb), ['C003529']);
  const note3 = db.InternalNote.filter(n => n.order_id === 'o1').pop().content;
  assert.match(note3, /Steuergeräte-Scan \(VW-Konzern\): 3 Steuergeräte, 1 Fehlereinträge/);
  assert.match(note3, /03 Bremsenelektronik \(ABS\/ESP\): C0035 29 \(aktiv\) – Raddrehzahlsensor vorne links, Signal ungültig/);
  assert.match(note3, /nicht lesbar: 44 Lenkhilfe/);
  const r4 = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', codes: [], battery: { rest: 12.58, crank: 9.9, charge: 14.12, x: 5, bad: 'a' } }, token)).data;
  assert.deepEqual(r4.entry.battery, { rest: 12.6, crank: 9.9, charge: 14.1 });
  assert.match(db.InternalNote.filter(n => n.order_id === 'o1').pop().content, /Batterie & Ladung: Ruhespannung 12,6 V, Startspannung min\. 9,9 V, Ladespannung 14,1 V/);
  // ungültige Readiness/Freeze werden verworfen statt zu scheitern
  const r2 = (await call('/tabletAction', { action: 'diagnosis_save', order_id: 'o1', codes: [], readiness: { items: 'x' }, freeze: { code: 'XYZ' } }, token)).data;
  assert.equal(r2.entry.readiness, null); assert.equal(r2.entry.freeze, null);
});
await t('Aufgabe anlegen (z. B. aus Fehlercode): eigene Werkstatt, Reihenfolge, Hebebühne', async () => {
  assert.equal((await call('/tabletAction', { action: 'task_create', order_id: 'o2', title: 'X' }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'task_create', order_id: 'o1', title: '  ' }, token)).status, 400);
  const before = db.OrderTask.filter(t => t.order_id === 'o4').length;
  const r = await call('/tabletAction', { action: 'task_create', order_id: 'o4', title: 'Fehler P0420 prüfen – Kat', description: 'Aus OBD-Diagnose', estimated_minutes: 30 }, token);
  assert.equal(r.data.ok, true);
  const t = db.OrderTask.find(x => x.id === r.data.task_id);
  assert.equal(t.workshop_code, 'AL-T1'); assert.equal(t.status, 'offen'); assert.equal(t.order_index, 3); assert.equal(t.estimated_minutes, 30);
  assert.equal(db.OrderTask.filter(x => x.order_id === 'o4').length, before + 1);
  const l = db.Lift.find(x => x.id === 'l1'); assert.equal(l.progress, 67); assert.equal(l.current_task, 'Fehler P0420 prüfen – Kat');
  const r2 = await call('/tabletAction', { action: 'task_create', order_id: 'o1', title: 'Y', estimated_minutes: 9999 }, token);
  assert.equal(db.OrderTask.find(x => x.id === r2.data.task_id).estimated_minutes, undefined);
});
await t('Qualitätskontrolle: Haken sofort am Auftrag gespeichert, wer/wann bleibt stabil', async () => {
  let r = await call('/tabletAction', { action: 'qc_save', order_id: 'o1', qc: [{ label: 'Ölstand geprüft', checked: true }, { label: 'Probefahrt durchgeführt', checked: false }] }, token);
  assert.equal(r.data.ok, true);
  const first = db.Order.find(o => o.id === 'o1').qc_checklist;
  assert.equal(first[0].checked, true); assert.ok(first[0].by); assert.ok(first[0].at); assert.equal(first[1].by, '');
  r = await call('/tabletAction', { action: 'qc_save', order_id: 'o1', qc: [{ label: 'Ölstand geprüft', checked: true }, { label: 'Probefahrt durchgeführt', checked: true }] }, token);
  const second = db.Order.find(o => o.id === 'o1').qc_checklist;
  assert.equal(second[0].at, first[0].at); assert.equal(second[1].checked, true);
  const d = (await call('/getTabletData', null, token, 'GET')).data;
  assert.equal(d.orders.find(o => o.id === 'o1').qc_checklist.length, 2);
  assert.equal((await call('/tabletAction', { action: 'qc_save', order_id: 'o2', qc: [{ label: 'x', checked: true }] }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'qc_save', order_id: 'o1', qc: [] }, token)).status, 400);
});
await t('Checkliste: „Nicht erforderlich“/„Nicht möglich“ und Gruppe werden gespeichert', async () => {
  await call('/tabletAction', { action: 'qc_save', order_id: 'o1', qc: [
    { label: 'Bremsbeläge ersetzt', group: 'Bremsen vorne', status: 'ok', checked: true },
    { label: 'Verschleißsensor ersetzt (falls vorhanden)', group: 'Bremsen vorne', status: 'na', checked: true },
    { label: 'Bremsfunktion geprüft', group: 'Bremsen vorne', status: 'nm', checked: true },
    { label: 'Fotos dokumentiert', group: 'Abschluss (alle Leistungen)', status: '', checked: false },
  ] }, token);
  const q = db.Order.find(o => o.id === 'o1').qc_checklist;
  assert.deepEqual(q.map(x => x.status), ['ok', 'na', 'nm', '']);
  assert.equal(q[1].group, 'Bremsen vorne'); assert.equal(q[1].checked, true); assert.ok(q[1].by); assert.equal(q[3].by, '');
  // Statuswechsel na → ok setzt neuen Zeitstempel, unveränderte Punkte behalten ihn
  const at0 = q[0].at;
  await call('/tabletAction', { action: 'qc_save', order_id: 'o1', qc: [
    { label: 'Bremsbeläge ersetzt', group: 'Bremsen vorne', status: 'ok', checked: true },
    { label: 'Verschleißsensor ersetzt (falls vorhanden)', group: 'Bremsen vorne', status: '', checked: false },
  ] }, token);
  const q2 = db.Order.find(o => o.id === 'o1').qc_checklist;
  assert.equal(q2[0].at, at0); assert.equal(q2[1].status, ''); assert.equal(q2[1].by, '');
  // ältere Tablets (nur checked) → Status ok
  await call('/tabletAction', { action: 'qc_save', order_id: 'o1', qc: [{ label: 'Alt', checked: true }] }, token);
  assert.equal(db.Order.find(o => o.id === 'o1').qc_checklist[0].status, 'ok');
});
await t('Zusatzmängel: erfassen, ändern, Kundenfreigabe anfordern, danach gesperrt; fremde Werkstatt abgewiesen', async () => {
  let r = await call('/tabletAction', { action: 'defect_save', order_id: 'o1', title: '', priority: 'rot' }, token);
  assert.equal(r.status, 400);
  r = await call('/tabletAction', { action: 'defect_save', order_id: 'o1', title: 'Bremsscheiben HA verschlissen', description: 'Rillen, Rand 2 mm', priority: 'rot', voice_note: 'Scheiben hinten fertig',
    photo_urls: ['https://api.test/photo/AL-T1/o1/a.jpg', 'https://evil.example/x.jpg', 'https://api.test/photo/AL-T2/o2/b.jpg'] }, token);
  assert.equal(r.data.ok, true);
  const id = r.data.defect_id; const d = db.DefectReport.find(x => x.id === id);
  assert.equal(d.status, 'erfasst'); assert.equal(d.workshop_code, 'AL-T1'); assert.equal(d.created_by_name, 'Erika Muster');
  assert.deepEqual(d.photo_urls, ['https://api.test/photo/AL-T1/o1/a.jpg']);
  assert.equal((await call('/tabletAction', { action: 'defect_save', order_id: 'o1', title: 'X', priority: 'lila' }, token)).status, 400);
  // ohne Kostenschätzung keine Freigabe
  assert.equal((await call('/tabletAction', { action: 'defect_request_approval', defect_id: id }, token)).status, 400);
  r = await call('/tabletAction', { action: 'defect_save', order_id: 'o1', defect_id: id, estimated_cost: '289.5' }, token);
  assert.equal(db.DefectReport.find(x => x.id === id).estimated_cost, 289.5);
  const nAp = db.ApprovalRequest.length;
  r = await call('/tabletAction', { action: 'defect_request_approval', defect_id: id }, token);
  assert.equal(r.data.ok, true); assert.equal(r.data.customer_notified, true);
  assert.equal(db.ApprovalRequest.length, nAp + 1);
  const ap = db.ApprovalRequest.at(-1);
  assert.equal(ap.status, 'ausstehend'); assert.equal(ap.additional_cost, 289.5); assert.equal(ap.workshop_code, 'AL-T1'); assert.match(ap.description, /Priorität: Rot/);
  // zweimal tippen legt keine zweite Anfrage an
  r = await call('/tabletAction', { action: 'defect_request_approval', defect_id: id }, token);
  assert.equal(r.data.already, true); assert.equal(db.ApprovalRequest.length, nAp + 1);
  // nach Anfrage gesperrt
  assert.equal((await call('/tabletAction', { action: 'defect_save', order_id: 'o1', defect_id: id, title: 'Neu' }, token)).status, 409);
  assert.equal((await call('/tabletAction', { action: 'defect_delete', defect_id: id }, token)).status, 409);
  // Kundenantwort spiegelt sich am Tablet
  ap.status = 'freigegeben';
  let data = (await call('/getTabletData', null, token, 'GET')).data;
  assert.equal(data.defects.find(x => x.id === id).status, 'freigegeben');
  // Entwurf löschen geht
  r = await call('/tabletAction', { action: 'defect_save', order_id: 'o1', title: 'Wischerblätter rissig', priority: 'gruen' }, token);
  assert.equal((await call('/tabletAction', { action: 'defect_delete', defect_id: r.data.defect_id }, token)).data.ok, true);
  assert.ok(!db.DefectReport.some(x => x.id === r.data.defect_id));
  // fremde Werkstatt
  assert.equal((await call('/tabletAction', { action: 'defect_save', order_id: 'o2', title: 'X', priority: 'gelb' }, token)).status, 404);
  await Promise.all(pending.splice(0));
  // Aufräumen für die Portal-Tests
  db.ApprovalRequest.splice(nAp); db.DefectReport.length = 0;
});
await t('Fahrzeugdaten: speichern legt Fahrzeug an und verknüpft es, Servicehistorie aus früheren Aufträgen', async () => {
  db.Order.push({ id: 'o-alt', order_number: '1500', workshop_code: 'AL-T1', customer_name: 'Kunde A', license_plate: 'ab c 1', vehicle_brand: 'VW', vehicle_model: 'Golf', status: 'abgeschlossen', completed_date: '2026-03-02T10:00:00Z', mileage: 98000, description: 'Inspektion' });
  db.OrderTask.push({ id: 't-alt', order_id: 'o-alt', workshop_code: 'AL-T1', title: 'Ölwechsel', status: 'erledigt' });
  const o1 = db.Order.find(o => o.id === 'o1'); delete o1.vehicle_id;
  const nV = (db.Vehicle || []).length;
  let r = await call('/tabletAction', { action: 'vehicle_specs_save', order_id: 'o1', oil_capacity: '4,3 l mit Filter', oil_spec: '5W-30 VW 504 00', tire_pressure_front: '2,5', tire_pressure_rear: '2,3',
    maintenance_specs: 'Ölwechsel alle 30.000 km / 2 Jahre', torque_specs: [{ part: 'Radschrauben', value: '120 Nm' }, { part: '', value: '' }] }, token);
  assert.equal(r.data.ok, true);
  assert.equal(db.Vehicle.length, nV + 1);
  const v = db.Vehicle.find(x => x.id === r.data.vehicle_id);
  assert.equal(v.oil_spec, '5W-30 VW 504 00'); assert.deepEqual(v.torque_specs, [{ part: 'Radschrauben', value: '120 Nm' }]); assert.equal(v.specs_updated_by, 'Erika Muster'); assert.equal(v.workshop_code, 'AL-T1');
  assert.equal(o1.vehicle_id, v.id);
  // zweites Speichern ändert dasselbe Fahrzeug
  r = await call('/tabletAction', { action: 'vehicle_specs_save', order_id: 'o1', oil_capacity: '4,5 l' }, token);
  assert.equal(db.Vehicle.length, nV + 1); assert.equal(v.oil_capacity, '4,5 l'); assert.equal(v.oil_spec, '5W-30 VW 504 00');
  const data = (await call('/getTabletData', null, token, 'GET')).data;
  assert.equal(data.vehicles.find(x => x.id === v.id).oil_capacity, '4,5 l');
  const h = data.service_history.find(x => x.order_id === 'o1');
  assert.ok(h); assert.equal(h.items[0].order_number, '1500'); assert.ok(Array.isArray(h.items[0].tasks)); assert.equal(h.items[0].mileage, 98000);
  assert.equal((await call('/tabletAction', { action: 'vehicle_specs_save', order_id: 'o1' }, token)).status, 400);
  assert.equal((await call('/tabletAction', { action: 'vehicle_specs_save', order_id: 'o2', oil_spec: 'x' }, token)).status, 404);
  db.Order.splice(db.Order.findIndex(o => o.id === 'o-alt'), 1); db.OrderTask.splice(db.OrderTask.findIndex(t => t.id === 't-alt'), 1);
});
await t('Aufgaben-Fotos und Sprachberichte kommen mit getTabletData zurück', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const up = (await call('/tabletAction', { action: 'media_upload', order_id: 'o1', task_id: 'tk-1', data_url: png, caption: 'Bremse' }, token)).data;
  await call('/tabletAction', { action: 'note_add', order_id: 'o1', task_id: 'tk-1', content: 'Beläge 2 mm' }, token);
  const d = (await call('/getTabletData', null, token, 'GET')).data;
  assert.ok(d.task_media.some(m => m.task_id === 'tk-1' && m.file_url === up.file_url));
  assert.ok(d.task_notes.some(n => n.task_id === 'tk-1' && n.content === 'Beläge 2 mm'));
  assert.ok(d.task_media.every(m => m.order_id === 'o1'));
});
await t('Portal: get liefert nur eigenen Auftrag, ohne Token/Rechnungsadresse', async () => {
  const r = await call('/portalApi', { action: 'get', token: 'tok-aaaaaa' });
  assert.equal(r.status, 200); assert.equal(r.data.order.id, 'o1'); assert.equal(r.data.order.customer_token, undefined); assert.equal(r.data.order.billing_street, undefined);
  assert.equal(r.data.approvals.length, 1); assert.equal(r.data.services.length, 1); assert.equal(r.data.workshop.name, 'Testwerkstatt GmbH');
  assert.equal((await call('/portalApi', { action: 'get', token: 'falsch-123' })).data.error, 'not_found');
});
function nextWeekday() { const d = new Date(Date.now() + 2 * 86400000); if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }
await t('Portal: buchen, Doppelbuchung, Sonntag, stornieren', async () => {
  const date = nextWeekday();
  const b = await call('/portalApi', { action: 'book', token: 'tok-aaaaaa', appointment: { appointment_date: date, time_slot: '09:00', appointment_type: 'inspektion', service_id: 's1' } });
  assert.equal(b.data.ok, true);
  const dup = await call('/portalApi', { action: 'book', token: 'tok-aaaaaa', appointment: { appointment_date: date, time_slot: '09:00' } });
  assert.equal(dup.data.error, 'slot_taken');
  const sun = new Date(); sun.setUTCDate(sun.getUTCDate() + ((7 - sun.getUTCDay()) % 7 || 7));
  assert.equal((await call('/portalApi', { action: 'book', token: 'tok-aaaaaa', appointment: { appointment_date: sun.toISOString().slice(0, 10), time_slot: '09:00' } })).data.error, 'invalid_slot');
  assert.equal((await call('/portalApi', { action: 'book', token: 'tok-aaaaaa', appointment: { appointment_date: date, time_slot: '12:00' } })).data.error, 'invalid_slot');
  const g = await call('/portalApi', { action: 'get', token: 'tok-aaaaaa' });
  assert.equal(g.data.appointments.length, 1); assert.equal(g.data.appointments[0].customer_token, undefined);
  assert.equal((await call('/portalApi', { action: 'cancel', token: 'tok-aaaaaa', appointment_id: b.data.appointment_id })).data.ok, true);
  assert.equal((await call('/portalApi', { action: 'cancel', token: 'tok-bbbbbb', appointment_id: b.data.appointment_id })).status, 404);
});
await t('Portal: Freigabe beantworten (nur einmal)', async () => {
  assert.equal((await call('/portalApi', { action: 'respond', token: 'tok-aaaaaa', approval_id: 'a1', decision: 'freigegeben' })).data.ok, true);
  assert.equal((await call('/portalApi', { action: 'respond', token: 'tok-aaaaaa', approval_id: 'a1', decision: 'abgelehnt' })).status, 409);
});
await t('Admin-Export nur mit Schlüssel', async () => {
  assert.equal((await call('/admin/export', null, null, 'GET')).status, 401);
  const res = await worker.fetch(new Request('https://api.test/admin/export', { headers: { 'X-Admin-Key': 'x'.repeat(20) } }), env);
  const d = await res.json(); assert.equal(res.status, 200); assert.ok(Array.isArray(d.entities.Order));
});
await t('Ohne Token-Konfiguration: Health ok, API meldet server_not_configured', async () => {
  const h = await worker.fetch(new Request('https://api.test/health'), {}); assert.equal((await h.json()).configured, false);
  const r = await worker.fetch(new Request('https://api.test/workshopLogin', { method: 'POST', body: '{}' }), {}); assert.equal((await r.json()).error, 'server_not_configured');
});
await t('E-Mails: Abholbereit, Termin (Kunde + Werkstatt), Freigabe, Portal-Link', async () => {
  const subjects = mails.map(m => m.subject).join(' | ');
  assert.match(subjects, /ist abholbereit/); assert.match(subjects, /Terminanfrage bei Testwerkstatt GmbH/); assert.match(subjects, /Neue Online-Terminanfrage/); assert.match(subjects, /Freigabe ✅ freigegeben/);
  assert.ok(mails.every(m => !/<script/i.test(m.html)));
  const before = mails.length;
  const r = await call('/tabletAction', { action: 'send_portal_link', order_id: 'o1' }, token);
  assert.equal(r.data.ok, true); assert.equal(r.data.sent_to, 'k…@example.com'); assert.equal(mails.length, before + 1);
  assert.match(mails.at(-1).html, /kundenapp\.html\?token=tok-aaaaaa/); assert.equal(mails.at(-1).reply_to, 'a@b.de');
  assert.ok(db.Notification.some(n => n.status_text === 'Portal-Link' && n.delivery_state === 'gesendet'));
});
await t('Dashboard-Funktionen: Reifenscan per Handy (Token, Upload, Status, Auswertung)', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const U = { Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' };
  const fn = (name, body, headers) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://autoleitwerk.base44.app', ...(headers || {}) }, body: JSON.stringify(body) }), { ...env, ALLOWED_ORIGINS: env.ALLOWED_ORIGINS + ',https://autoleitwerk.base44.app' }, ctx).then(async r => ({ status: r.status, data: await r.json(), cors: r.headers.get('Access-Control-Allow-Origin') }));
  assert.equal((await fn('createTireScanToken', { order_id: 'o1' })).status, 401);
  assert.equal((await fn('createTireScanToken', { order_id: 'o2' }, U)).status, 403);
  const tk = await fn('createTireScanToken', { order_id: 'o1' }, U);
  assert.equal(tk.status, 200, JSON.stringify(tk.data)); assert.match(tk.data.token, /^[a-f0-9]{48}$/); assert.match(tk.data.context_label, /Golf/); assert.equal(tk.cors, 'https://autoleitwerk.base44.app');
  assert.equal((await fn('tireScanPublic', { token: 'x'.repeat(48), action: 'context' })).status, 401);
  assert.match((await fn('tireScanPublic', { token: tk.data.token, action: 'context' })).data.label, /Reifenscan/);
  const up = await fn('tireScanPublic', { token: tk.data.token, data_url: png, slot: 1 });
  assert.equal(up.data.ok, true); assert.match(up.data.file_url, /\/photo\/AL-T1\/o1\/[a-f0-9]{32}\.png$/);
  await fn('tireScanPublic', { token: tk.data.token, action: 'finish' });
  const st = await fn('tireScanPublic', { token: tk.data.token, action: 'status' });
  assert.equal(st.data.ready, true); assert.equal(st.data.photos.length, 1); assert.equal(st.data.photos[0].caption, 'Reifenflanke');
  let aiInput;
  env.AI = { async run(m, input) { aiInput = input; return { response: '{"brand":{"value":"Michelin","confidence":0.9},"season":{"value":"sommer","confidence":0.8}}' }; } };
  const sc = await fn('scanTire', { image_urls: st.data.photos.map(p => p.url) }, U);
  assert.equal(sc.status, 200, JSON.stringify(sc.data)); assert.equal(sc.data.result.brand.value, 'Michelin');
  assert.match(aiInput.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
  assert.equal((await fn('scanTire', { image_urls: ['https://evil.example/x.jpg'] }, U)).status, 400);
  delete env.AI;
});
await t('Dashboard-Funktionen: Fahrzeugschein per Handy (privat, nach Auswertung gelöscht)', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const U = { Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' };
  const fn = (name, body, headers) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ status: r.status, data: await r.json() }));
  const tk = await fn('createRegistrationScanToken', {}, U);
  assert.equal(tk.status, 200);
  assert.equal((await fn('registrationScanPublic', { token: tk.data.token, data_url: png })).data.ok, true);
  assert.equal((await fn('registrationScanPublic', { token: tk.data.token, action: 'status' })).data.has_photo, true);
  const tmpKeys = () => [...kv.keys()].filter(k => k.startsWith('regtmp/'));
  assert.equal(tmpKeys().length, 1);
  env.AI = { async run() { return { response: '{"kennzeichen":{"value":"ab-c 1","confidence":0.9},"fin":{"value":"WVWZZZ1KZ6W000001","confidence":0.9},"hsn":{"value":"0603","confidence":0.95},"tsn":{"value":"bjm","confidence":0.9},"erstzulassung":{"value":"01.03.2015","confidence":0.8},"leistung_kw":{"value":"110 kW","confidence":0.9}}' }; } };
  const r = await fn('scanRegistration', { token: tk.data.token }, U);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.result.hsn.value, '0603'); assert.equal(r.data.result.tsn.value, 'BJM'); assert.equal(r.data.result.kennzeichen.value, 'AB-C 1');
  assert.equal(r.data.result.erstzulassung.value, '2015-03-01'); assert.equal(r.data.result.leistung_kw.value, 110); assert.equal(r.data.result.marke.confidence, 0);
  assert.equal(tmpKeys().length, 0, 'Fahrzeugschein-Foto nicht gelöscht');
  delete env.AI;
});
await t('Dashboard-Funktionen: Fahrzeugfoto per Handy (Entwurf → an Auftrag binden)', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const U = { Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' };
  const fn = (name, body, headers) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ status: r.status, data: await r.json() }));
  const tk = await fn('createPhotoUploadToken', { draft_key: 'neu-123' }, U);
  assert.equal((await fn('uploadVehiclePhotoByToken', { token: tk.data.token, action: 'context' })).data.draft, true);
  const up = await fn('uploadVehiclePhotoByToken', { token: tk.data.token, data_url: png });
  assert.match(up.data.file_url, /\/photo\/AL-T1\/fahrzeugfoto\//);
  assert.equal((await fn('uploadVehiclePhotoByToken', { token: tk.data.token, action: 'status' })).data.photo_url, up.data.file_url);
  assert.equal((await fn('uploadVehiclePhotoByToken', { token: tk.data.token, action: 'bind', order_id: 'o2' })).status, 403);
  assert.equal((await fn('uploadVehiclePhotoByToken', { token: tk.data.token, action: 'bind', order_id: 'o1' })).data.ok, true);
  assert.equal(db.Order.find(o => o.id === 'o1').vehicle_photo, up.data.file_url);
  assert.equal((await fn('uploadVehiclePhotoByToken', { token: tk.data.token, action: 'status' })).status, 401, 'Token nach Binden gelöscht');
  const res = await worker.fetch(new Request(up.data.file_url.replace(/^https:\/\/api\.test/, 'https://api.test')), env); assert.equal(res.status, 200);
});
await t('ALEX empfiehlt (Dashboard): Regeln ohne KI, nur eigene Werkstatt', async () => {
  const U = { Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' };
  Object.assign(db.Order.find(o => o.id === 'o1'), { status: 'reparatur_laeuft', planned_completion: new Date(Date.now() - 3600_000).toISOString() });
  db.Order.find(o => o.id === 'o2').priority = 'eilig';
  db.ApprovalRequest.push({ id: 'a9', order_id: 'o1', workshop_code: 'AL-T1', status: 'ausstehend', title: 'Bremsscheiben', additional_cost: 180 });
  const r = await worker.fetch(new Request('https://api.test/fn/alexRecommendations', { method: 'POST', headers: { 'Content-Type': 'application/json', ...U }, body: '{}' }), env, ctx);
  const d = await r.json();
  assert.equal(r.status, 200, JSON.stringify(d));
  const titles = d.recommendations.map(x => x.title).join(' | ');
  assert.match(titles, /Überfällig: #2001 · VW Golf · AB-C-1/); assert.match(titles, /Freigabe offen: Bremsscheiben/);
  assert.ok(!/Fremd|#X/.test(titles), 'fremde Werkstatt in Empfehlungen: ' + titles);
  assert.ok(d.recommendations.length <= 5 && d.recommendations[0].priority === 3);
});
await t('Kundenportal im Dashboard: /fn/portalApi (gleiches Format, Token Pflicht)', async () => {
  const fn = body => worker.fetch(new Request('https://api.test/fn/portalApi', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://autoleitwerk.base44.app' }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ s: r.status, d: await r.json() }));
  const g = await fn({ action: 'get', token: 'tok-aaaaaa' });
  assert.equal(g.s, 200); assert.equal(g.d.order.license_plate, 'AB-C-1'); assert.equal(g.d.order.customer_token, undefined);
  assert.equal((await fn({ action: 'respond', approval_id: 'a1', decision: 'freigegeben' })).s, 404);
});
await t('Support-Anfrage aus dem Dashboard: Mail an info@, Antwort an Nutzer, Login Pflicht', async () => {
  const send = (headers, body) => worker.fetch(new Request('https://api.test/fn/sendSupportTicket', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), env, ctx);
  assert.equal((await send({}, { subject: 'x', message: 'y' })).status, 401);
  const before = mails.length;
  const r = await send({ Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' }, { subject: 'Frage <b>', message: 'Hallo\nTest' });
  assert.equal(r.status, 200, await r.clone().text());
  const m = mails[before]; assert.deepEqual(m.to, ['info@autoleitwerk.de']); assert.equal(m.reply_to, 'chef@werkstatt.test');
  assert.match(m.subject, /\[Support AL-T1\] Frage <b>/); assert.ok(m.html.includes('Frage &lt;b&gt;') && !m.html.includes('<b>Frage'));
});
await t('Kundennachrichten: Portal ↔ Werkstatt, Mail an beide Seiten, fremde Werkstatt gesperrt', async () => {
  const portal = body => worker.fetch(new Request('https://api.test/portalApi', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://kabarabusiness-creator.github.io' }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const fnU = (n, body) => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const m0 = mails.length;
  const sent = await portal({ action: 'message_send', token: 'tok-aaaaaa', content: 'Wann ist <b>mein</b> Auto fertig?' });
  assert.equal(sent.s, 200, JSON.stringify(sent.d));
  const stored = db.OrderMessage.find(m => m.order_id === 'o1' && m.sender === 'kunde');
  assert.equal(stored.workshop_code, 'AL-T1'); assert.equal(stored.read_by_workshop, false);
  const toWs = mails.slice(m0).find(m => m.to[0] === 'a@b.de');
  assert.ok(toWs, 'Werkstatt-Mail fehlt'); assert.match(toWs.html, /live-chat\?tab=kunden&amp;order=o1|live-chat\?tab=kunden&order=o1/); assert.ok(toWs.html.includes('&lt;b&gt;mein'));
  const r = await fnU('orderMessageSend', { order_id: 'o1', content: 'Heute 16 Uhr' });
  assert.equal(r.s, 200, JSON.stringify(r.d));
  assert.ok(mails.slice(m0).some(m => m.to[0] === 'kunde@example.com' && m.html.includes('kundenapp.html?token=tok-aaaaaa')));
  assert.equal((await fnU('orderMessageSend', { order_id: 'o2', content: 'x' })).s, 403);
  const g = await portal({ action: 'get', token: 'tok-aaaaaa' });
  assert.deepEqual(g.d.messages.map(m => m.sender), ['kunde', 'werkstatt']);
  assert.equal(g.d.messages[1].sender_name, 'Testwerkstatt GmbH'); assert.equal(g.d.messages[0].customer_token, undefined);
  assert.equal(db.OrderMessage.find(m => m.sender === 'werkstatt').read_by_customer, true);
  assert.equal((await portal({ action: 'message_send', token: 'tok-aaaaaa', content: '   ' })).s, 400);
});
await t('Live-Chat Support: Nutzer-Nachricht → Mail an info@ mit Antwort-Link, fremde Sitzung gesperrt', async () => {
  db.ChatSession = [{ id: 'cs1', user_id: 'u1', user_email: 'chef@werkstatt.test', user_name: 'Chef T1', subject: 'Frage zum Tablet', status: 'offen' }, { id: 'cs2', user_id: 'uX', subject: 'Fremd' }];
  db.ChatMessage = [{ id: 'cm1', session_id: 'cs1', user_id: 'u1', sender: 'user', content: 'Wie ändere ich die PIN?', created_date: new Date().toISOString() }];
  const fnU = (n, body) => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const m0 = mails.length;
  assert.equal((await fnU('chatNotify', { session_id: 'cs1' })).s, 200);
  const m = mails[m0]; assert.ok(m, 'Mail fehlt'); assert.deepEqual(m.to, ['info@autoleitwerk.de']); assert.equal(m.reply_to, 'chef@werkstatt.test');
  assert.match(m.subject, /Live-Chat AL-T1/); assert.ok(m.html.includes('/live-chat?chat=cs1') && m.html.includes('Wie ändere ich die PIN?'));
  assert.equal((await fnU('chatNotify', { session_id: 'cs2' })).s, 403);
  await fnU('chatNotify', { session_id: 'cs1' }); assert.equal(mails.length, m0 + 1, 'Drosselung greift nicht');
});
await t('Chat-Anhänge: Foto/PDF hochladen, nur eigene Anhänge in Nachrichten, PDF-Abruf, falsche Typen abgelehnt', async () => {
  const portal = body => worker.fetch(new Request('https://api.test/portalApi', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://kabarabusiness-creator.github.io' }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const fnU = (n, body) => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const pdf = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test').toString('base64');
  const up = await portal({ action: 'attachment_upload', token: 'tok-aaaaaa', data_url: pdf, name: 'Kosten<voranschlag>.pdf' });
  assert.equal(up.s, 200, JSON.stringify(up.d));
  const att = up.d.attachment; assert.match(att.url, /^https:\/\/api\.test\/photo\/AL-T1\/chat\/[a-f0-9]{32}\.pdf$/); assert.equal(att.type, 'application/pdf'); assert.ok(!att.name.includes('<'));
  assert.equal((await portal({ action: 'attachment_upload', token: 'tok-aaaaaa', data_url: 'data:text/html;base64,PGgxPg==' })).s, 400);
  assert.equal((await portal({ action: 'attachment_upload', token: 'tok-aaaaaa', data_url: 'data:application/pdf;base64,' + Buffer.from('<html>').toString('base64') })).s, 400);
  const foreign = { url: 'https://api.test/photo/AL-T2/chat/' + 'a'.repeat(32) + '.jpg', name: 'x.jpg', type: 'image/jpeg' };
  const evil = { url: 'https://evil.example/x.pdf', name: 'x.pdf' };
  const sent = await portal({ action: 'message_send', token: 'tok-aaaaaa', content: '', attachments: [att, foreign, evil] });
  assert.equal(sent.s, 200, JSON.stringify(sent.d));
  assert.deepEqual(sent.d.message.attachments.map(a => a.url), [att.url]); assert.equal(sent.d.message.content, '📎 Anhang');
  const file = await worker.fetch(new Request(att.url), env, ctx);
  assert.equal(file.status, 200); assert.equal(file.headers.get('Content-Type'), 'application/pdf'); assert.match(file.headers.get('Content-Disposition'), /filename\*=UTF-8''Kosten/);
  const img = await fnU('chatAttachmentUpload', { order_id: 'o1', data_url: 'data:image/png;base64,iVBORw0KGgo=', name: 'Schaden.png' });
  assert.equal(img.s, 200, JSON.stringify(img.d)); assert.match(img.d.attachment.url, /AL-T1\/chat\/.+\.png$/);
  assert.equal((await fnU('chatAttachmentUpload', { order_id: 'o2', data_url: 'data:image/png;base64,iVBORw0KGgo=' })).s, 403);
  const m0 = mails.length;
  const ws = await fnU('orderMessageSend', { order_id: 'o1', content: 'Siehe Foto', attachments: [img.d.attachment, foreign] });
  assert.equal(ws.s, 200); assert.equal(ws.d.message.attachments.length, 1);
});
await t('Cron: tägliches Backup (14 Tage), Überwachung mailt nur bei Statuswechsel, Admin-Liste', async () => {
  const run = async (cron) => { const p = []; await worker.scheduled({ cron }, env, { waitUntil: x => p.push(x) }); await Promise.all(p); };
  kv.set('_backup/2020-01-01.json', { v: new Uint8Array([1]), m: {} });
  await run('30 1 * * *');
  const keys = [...kv.keys()].filter(k => k.startsWith('_backup/'));
  assert.equal(keys.length, 1, keys.join()); assert.match(keys[0], /^_backup\/\d{4}-\d{2}-\d{2}\.json$/);
  const plain = JSON.parse(new TextDecoder().decode(kv.get(keys[0]).v));
  assert.ok(Array.isArray(plain.entities.Order) && plain.entities.Order.length >= 2);
  const m0 = mails.length;
  await run('*/15 * * * *'); assert.equal(mails.length, m0, 'Mail obwohl alles ok');
  globalThis.SITE_STATUS = 503;
  await run('*/15 * * * *'); assert.equal(mails.length, m0, 'Alarm schon nach 1 Fehlprüfung');
  await run('*/15 * * * *'); assert.equal(mails.length, m0 + 1); assert.match(mails[m0].subject, /Störung/); assert.match(mails[m0].html, /Tablet-App: HTTP 503/);
  const sDown = await worker.fetch(new Request('https://api.test/status'), env, ctx);
  assert.equal(sDown.status, 503); assert.match(JSON.stringify((await sDown.json()).problems), /Tablet-App: HTTP 503/);
  await run('*/15 * * * *'); assert.equal(mails.length, m0 + 1, 'Alarm doppelt');
  globalThis.SITE_STATUS = 200;
  await run('*/15 * * * *'); assert.equal(mails.length, m0 + 2); assert.match(mails[m0 + 1].subject, /wieder in Ordnung/);
  const h = await (await worker.fetch(new Request('https://api.test/health'), env, ctx)).json();
  assert.equal(h.monitor, 'ok'); assert.match(h.last_backup, /^\d{4}-/); assert.match(h.checked_at, /^\d{4}-/, 'checked_at wird bei jedem Lauf gesetzt');
  const sOk = await worker.fetch(new Request('https://api.test/status'), env, ctx);
  assert.equal(sOk.status, 200, await sOk.clone().text()); assert.equal((await sOk.json()).ok, true);
  // Prüfung läuft nicht mehr (checked_at 2 Std. alt) → 503, obwohl nichts als Störung gespeichert ist
  const stRaw = kv.get('_monitor/state'); const stObj = JSON.parse(typeof stRaw.v === 'string' ? stRaw.v : new TextDecoder().decode(stRaw.v));
  stObj.checked_at = new Date(Date.now() - 2 * 3600_000).toISOString();
  kv.set('_monitor/state', { ...stRaw, v: typeof stRaw.v === 'string' ? JSON.stringify(stObj) : new TextEncoder().encode(JSON.stringify(stObj)) });
  const sStale = await worker.fetch(new Request('https://api.test/status'), env, ctx);
  assert.equal(sStale.status, 503); assert.match(JSON.stringify((await sStale.json()).problems), /Prüfung läuft nicht mehr/);
  await run('*/15 * * * *');
  assert.equal((await worker.fetch(new Request('https://api.test/status'), env, ctx)).status, 200, 'nach neuem Lauf wieder ok');
  const form = k => { const f = new FormData(); f.set('key', k); return f; };
  assert.equal((await worker.fetch(new Request('https://api.test/admin/backups', { method: 'POST', body: form('falsch') }), env, ctx)).status, 401);
  const page = await (await worker.fetch(new Request('https://api.test/admin/backups', { method: 'POST', body: form('x'.repeat(20)) }), env, ctx)).text();
  assert.match(page, /Datensätze/);
  const f2 = form('x'.repeat(20)); f2.set('name', keys[0].slice(8));
  const dl = await worker.fetch(new Request('https://api.test/admin/backup', { method: 'POST', body: f2 }), env, ctx);
  assert.equal(dl.status, 200); assert.ok(JSON.parse(await dl.text()).entities.Order);
});
await t('Dashboard-Ersatz: Kunden-Mails, Bewertungsanfrage, Foto/Video-Upload (ohne Base44-Credits)', async () => {
  const fn = async (name, body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx', extra = {}) => {
    const res = await worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...extra }, body: JSON.stringify(body) }), env, ctx);
    await Promise.all(pending.splice(0));
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  // Status-Mail
  let n = mails.length;
  let r = await fn('notifyCustomer', { action: 'status_update', order_id: 'o1', status_key: 'freigabe_erforderlich' });
  assert.equal(r.status, 200); assert.equal(r.data.delivery_state, 'gesendet');
  let m = mails.at(-1); assert.deepEqual(m.to, ['kunde@example.com']); assert.match(m.subject, /Freigabe erforderlich/); assert.match(m.html, /tok-aaaaaa/);
  r = await fn('notifyCustomer', { action: 'status_update', order_id: 'o1', status_key: 'abholbereit' });
  assert.match(mails.at(-1).subject, /abholbereit/);
  assert.ok(db.Notification.some(x => x.order_id === 'o1' && x.status_text === 'Freigabe erforderlich'));
  // fremde Werkstatt / ohne Login
  assert.equal((await fn('notifyCustomer', { action: 'status_update', order_id: 'o2', status_key: 'abholbereit' })).status, 403);
  assert.equal((await fn('notifyCustomer', { action: 'status_update', order_id: 'o1', status_key: 'abholbereit' }, null)).status, 401);
  // Terminbestätigung
  db.Appointment.push({ id: 'ap9', workshop_code: 'AL-T1', email: 'termin@example.com', customer_name: 'Herr T', appointment_date: '2026-10-20', time_slot: '09:00', service_name: 'Inspektion', vehicle_brand: 'BMW', notification_channel: 'email' });
  r = await fn('notifyCustomer', { action: 'appointment', appointment_id: 'ap9' });
  assert.equal(r.data.delivery_state, 'gesendet'); assert.deepEqual(mails.at(-1).to, ['termin@example.com']); assert.match(mails.at(-1).subject, /Terminbestätigung.*20\.10\.2026/);
  // Bewertungsanfrage
  r = await fn('sendReviewRequest', { order_id: 'o1' });
  assert.equal(r.data.delivery_state, 'gesendet'); assert.match(mails.at(-1).subject, /zufrieden/);
  // Upload Foto + Video (mit Teilabruf)
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  r = await fn('uploadFile', { data_url: png });
  assert.equal(r.status, 200); assert.match(r.data.file_url, /^https:\/\/api\.test\/photo\/AL-T1\/media\/[a-f0-9]{32}\.png$/);
  const vid = 'data:video/mp4;base64,' + Buffer.from('0123456789abcdef').toString('base64');
  r = await fn('uploadFile', { data_url: vid });
  assert.match(r.data.file_url, /\.mp4$/);
  let g = await worker.fetch(new Request(r.data.file_url, { headers: { Range: 'bytes=2-5' } }), env, ctx);
  assert.equal(g.status, 206); assert.equal(g.headers.get('Content-Range'), 'bytes 2-5/16'); assert.equal(await g.text(), '2345');
  g = await worker.fetch(new Request(r.data.file_url), env, ctx); assert.equal(g.status, 200); assert.equal(g.headers.get('Accept-Ranges'), 'bytes'); assert.equal((await g.text()).length, 16);
  assert.equal((await fn('uploadFile', { data_url: 'data:text/html;base64,PGI+' })).status, 400);
  assert.equal((await fn('uploadFile', { data_url: png }, null)).status, 401);
});
await t('Tablet-Support: Ticket direkt an info@, Live-Chat starten/antworten, fremde Chats gesperrt', async () => {
  const n = mails.length;
  let r = await call('/tabletAction', { action: 'support_ticket', subject: 'Foto-Upload', message: 'Fotos laden nicht', device: 'iPad' }, token);
  assert.equal(r.status, 200); assert.equal(r.data.ok, true);
  const m = mails.slice(n).find(x => /\[Support AL-T1\] Foto-Upload/.test(x.subject)); assert.ok(m); assert.deepEqual(m.to, ['info@autoleitwerk.de']); assert.match(m.html, /Fotos laden nicht/);
  assert.ok([...kv.keys()].some(k => k.startsWith('_tickets/')));
  assert.equal((await call('/tabletAction', { action: 'support_ticket', subject: 'x', message: '  ' }, token)).status, 400);
  // Chat starten
  r = await call('/tabletAction', { action: 'chat_send', subject: 'Frage Kalender', content: 'Wie verschiebe ich Termine?' }, token);
  assert.equal(r.data.ok, true); const sid = r.data.id;
  const sess0 = db.ChatSession.find(x => x.id === sid); assert.match(sess0.user_id, /^tablet:AL-T1:/); assert.equal(sess0.unread_admin, true);
  assert.ok(mails.some(x => /Live-Chat AL-T1/.test(x.subject)));
  // Support antwortet (wie aus Base44/CEO) → Tablet sieht ungelesen + Nachricht
  db.ChatMessage.push({ id: 'cmA', session_id: sid, user_id: sess0.user_id, sender: 'admin', author_name: 'Support', content: 'Per Drag & Drop.', created_date: new Date(Date.now() + 1000).toISOString() });
  sess0.unread_user = true; sess0.last_sender = 'admin';
  let list = (await call('/tabletAction', { action: 'chat_list' }, token)).data.sessions;
  assert.ok(list.find(x => x.id === sid && x.unread));
  const g = (await call('/tabletAction', { action: 'chat_get', id: sid }, token)).data;
  assert.equal(g.messages.length, 2); assert.equal(g.messages[1].sender, 'admin'); assert.equal(sess0.unread_user, false);
  // antworten, abgeschlossene Chats öffnen sich wieder
  sess0.status = 'abgeschlossen';
  assert.equal((await call('/tabletAction', { action: 'chat_send', id: sid, content: 'Danke!' }, token)).data.ok, true);
  assert.equal(sess0.status, 'offen'); assert.equal(sess0.last_message, 'Danke!');
  // fremder Chat (anderer Nutzer) nicht lesbar
  db.ChatSession.push({ id: 'csX', subject: 'fremd', status: 'offen', user_id: 'u-anders' });
  assert.equal((await call('/tabletAction', { action: 'chat_get', id: 'csX' }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'chat_send', id: 'csX', content: 'x' }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'chat_get' }, token)).status, 404);
  assert.ok(!(await call('/tabletAction', { action: 'chat_list' }, token)).data.sessions.some(x => x.id === 'csX'));
});
await t('CEO-Konsole: Login nur mit Code an CEO-Adresse, Funktionen sperren, Support bearbeiten', async () => {
  const ceo = async (body, tok, origin) => {
    const res = await worker.fetch(new Request('https://api.test/ceo/api', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx);
    await Promise.all(pending.splice(0));
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const page = await worker.fetch(new Request('https://api.test/ceo'), env, ctx);
  assert.equal(page.status, 200); assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  // ohne Sitzung kein Zugriff, fremde Seiten blockiert
  assert.equal((await ceo({ action: 'overview' })).status, 401);
  assert.equal((await ceo({ action: 'overview' }, 'a'.repeat(64))).status, 401);
  assert.equal((await ceo({ action: 'request_code', email: 'info@autoleitwerk.de' }, null, 'https://evil.test')).status, 403);
  // falsche Adresse: gleiche Antwort, aber keine Mail
  const before = mails.length;
  assert.equal((await ceo({ action: 'request_code', email: 'chef@werkstatt.test' })).data.ok, true);
  assert.equal(mails.length, before);
  assert.equal((await ceo({ action: 'request_code', email: 'Info@AutoLeitwerk.de' })).data.ok, true);
  const mail = mails.at(-1); assert.deepEqual(mail.to, ['info@autoleitwerk.de']);
  const code = /Anmeldecode (\d{6})/.exec(mail.subject)[1];
  // falscher Code zählt mit, richtiger Code danach noch gültig
  assert.equal((await ceo({ action: 'login', email: 'info@autoleitwerk.de', code: code === '000000' ? '111111' : '000000' })).status, 401);
  assert.equal((await ceo({ action: 'login', email: 'chef@werkstatt.test', code })).status, 401);
  const lg = await ceo({ action: 'login', email: 'info@autoleitwerk.de', code });
  assert.equal(lg.status, 200); assert.match(lg.data.token, /^[a-f0-9]{64}$/);
  assert.equal((await ceo({ action: 'login', email: 'info@autoleitwerk.de', code })).status, 401); // Code nur einmal nutzbar
  const tok = lg.data.token;
  const ov = await ceo({ action: 'overview' }, tok);
  assert.equal(ov.status, 200); const w = ov.data.workshops.find(x => x.code === 'AL-T1'); assert.ok(w); assert.ok(ov.data.status);
  // Werkstatt-Nutzer (Base44-Token) kommt nicht rein
  assert.equal((await ceo({ action: 'overview' }, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).status, 401);
  // ALEX abschalten → Tablet bekommt module_disabled
  assert.equal((await ceo({ action: 'workshop_update', id: w.id, modules: { alex: false, unbekannt: false } }, tok)).data.ok, true);
  assert.equal(JSON.parse(db.Workshop.find(x => x.id === w.id).enabled_modules).unbekannt, undefined);
  let r = await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'Hallo' }] }, token);
  assert.equal(r.status, 403); assert.equal(r.data.error, 'module_disabled');
  await ceo({ action: 'workshop_update', id: w.id, modules: { alex: true } }, tok);
  // Werkstatt sperren → Login und Tablet-Daten gesperrt
  await ceo({ action: 'workshop_update', id: w.id, is_active: false }, tok);
  r = await call('/workshopLogin', { workshop_code: 'AL-T1', name: 'erika', pin: '1234' });
  assert.equal(r.status, 403); assert.equal(r.data.error, 'workshop_disabled');
  assert.equal((await call('/getTabletData', null, token, 'GET')).status, 403);
  await ceo({ action: 'workshop_update', id: w.id, is_active: true }, tok);
  assert.equal((await call('/getTabletData', null, token, 'GET')).status, 200);
  // Wartungsmodus + Ankündigung
  assert.equal((await ceo({ action: 'settings_save', maintenance: true, maintenance_message: 'Kurz Pause', announcement: 'Neu: Reifenscan' }, tok)).data.settings.maintenance, true);
  r = await call('/getTabletData', null, token, 'GET'); assert.equal(r.status, 503); assert.equal(r.data.message, 'Kurz Pause');
  await ceo({ action: 'settings_save', maintenance: false }, tok);
  r = await call('/getTabletData', null, token, 'GET'); assert.equal(r.status, 200); assert.equal(r.data.announcement, 'Neu: Reifenscan');
  await ceo({ action: 'settings_save', announcement: '' }, tok);
  // Support-Formular landet als Anfrage, Antwort per Mail
  const sent = await worker.fetch(new Request('https://api.test/fn/sendSupportTicket', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' }, body: JSON.stringify({ subject: 'Drucker', message: 'Rechnung druckt nicht' }) }), env, ctx);
  assert.equal(sent.status, 200);
  let sup = (await ceo({ action: 'support_list' }, tok)).data;
  const tk = sup.tickets.find(x => x.subject === 'Drucker'); assert.ok(tk); assert.equal(tk.status, 'offen'); assert.equal(tk.email, 'chef@werkstatt.test');
  assert.equal((await ceo({ action: 'ticket_reply', id: tk.id, message: 'Bitte Treiber neu installieren' }, tok)).data.ticket.status, 'in_bearbeitung');
  assert.deepEqual(mails.at(-1).to, ['chef@werkstatt.test']); assert.match(mails.at(-1).html, /Treiber/);
  assert.equal((await ceo({ action: 'ticket_status', id: tk.id, status: 'erledigt' }, tok)).data.ok, true);
  assert.equal((await ceo({ action: 'ticket_status', id: '../x', status: 'erledigt' }, tok)).status, 400);
  // Live-Chat beantworten
  db.ChatSession = db.ChatSession || [];
  db.ChatSession.push({ id: 'cs9', subject: 'Frage', status: 'offen', user_id: 'u1', user_name: 'Chef T1', user_email: 'chef@werkstatt.test', unread_admin: true, last_message_at: new Date().toISOString() });
  db.ChatMessage = db.ChatMessage || []; db.ChatMessage.push({ id: 'cm9', session_id: 'cs9', user_id: 'u1', sender: 'user', content: 'Wie geht X?', created_date: new Date().toISOString() });
  sup = (await ceo({ action: 'support_list' }, tok)).data; assert.ok(sup.chats.find(c => c.id === 'cs9' && c.unread));
  const cg = (await ceo({ action: 'chat_get', id: 'cs9' }, tok)).data; assert.equal(cg.messages.length, 1);
  assert.equal(db.ChatSession.find(c => c.id === 'cs9').unread_admin, false);
  assert.equal((await ceo({ action: 'chat_reply', id: 'cs9', content: 'So geht X.' }, tok)).data.ok, true);
  const cs = db.ChatSession.find(c => c.id === 'cs9');
  assert.equal(cs.status, 'in_bearbeitung'); assert.equal(cs.unread_user, true); assert.equal(cs.last_sender, 'admin');
  assert.ok(db.ChatMessage.some(m => m.session_id === 'cs9' && m.sender === 'admin' && m.content === 'So geht X.'));
  // Entwickler-Tools
  const dev = (await ceo({ action: 'dev' }, tok)).data; assert.equal(dev.config.ceo_email, 'info@autoleitwerk.de'); assert.ok(Array.isArray(dev.backups));
  assert.equal((await ceo({ action: 'dev_test_mail' }, tok)).data.ok, true);
  // Verbrauch: KI-Token → Neuronen, ALEX pro Werkstatt, Mails
  env.AI = { run: async () => ({ response: 'Antwort', usage: { prompt_tokens: 2000, completion_tokens: 500 } }) };
  r = await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'Wie wechsle ich Bremsbeläge?' }] }, token);
  assert.equal(r.status, 200);
  delete env.AI;
  const us = (await ceo({ action: 'usage', days: 3 }, tok)).data;
  assert.equal(us.days.length, 3); const today = us.days[0];
  assert.ok(today.neurons >= 88 && today.neurons <= 2000, 'neurons ' + today.neurons); // 2000×31876/1e6 + 500×50488/1e6 ≈ 89
  assert.ok(today.ai_calls >= 1); assert.ok(today.workshops['AL-T1'].alex >= 1);
  assert.ok(today.requests > 0); assert.ok(today.emails > 0); assert.equal(us.limits.neurons.day, 10000);
  // KI-Kontingent erschöpft wird erkannt
  env.AI = { run: async () => { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); } };
  r = await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'Test' }] }, token);
  delete env.AI;
  const us2 = (await ceo({ action: 'usage', days: 1 }, tok)).data.days[0];
  assert.ok(us2.ai_quota_hits >= 1); assert.ok(us2.ai_quota_first);
  // UptimeRobot: ohne Schlüssel Anleitung, mit Schlüssel Monitore (60 s zwischengespeichert)
  assert.equal((await ceo({ action: 'uptime' }, tok)).data.configured, false);
  env.UPTIMEROBOT_API_KEY = 'ur-test';
  globalThis.UR_RESPONSE = { stat: 'ok', monitors: [
    { id: 1, friendly_name: 'Server /health', url: 'https://x/health', interval: 300, status: 2, custom_uptime_ratio: '100.000-99.950-99.800', all_time_uptime_ratio: '99.9', average_response_time: '123.4', response_times: [{ datetime: 1760000000, value: 120 }, { datetime: 1759999700, value: 130 }], logs: [{ type: 1, datetime: 1759990000, duration: 600, reason: { code: '503', detail: 'Service Unavailable' } }, { type: 2, datetime: 1759990600, duration: 0 }] },
    { id: 2, friendly_name: 'Server /status', url: 'https://x/status', interval: 300, status: 9, custom_uptime_ratio: '98.5-99-99.5', logs: [] }] };
  let up = (await ceo({ action: 'uptime' }, tok)).data;
  assert.equal(up.configured, true); assert.equal(up.monitors.length, 2); assert.equal(up.all_up, false);
  const m1 = up.monitors[0]; assert.equal(m1.status, 'up'); assert.equal(m1.uptime_7d, 99.95); assert.equal(m1.avg_response_ms, 123); assert.equal(m1.interval_min, 5);
  assert.equal(m1.logs[0].down, true); assert.equal(m1.logs[0].duration_min, 10); assert.equal(m1.logs[0].reason, 'Service Unavailable');
  assert.equal(m1.response_times[0].ms, 130); // älteste zuerst
  assert.equal(up.monitors[1].status, 'down');
  const calls0 = globalThis.UR_CALLS; await ceo({ action: 'uptime' }, tok); assert.equal(globalThis.UR_CALLS, calls0); // Cache
  globalThis.UR_RESPONSE = { stat: 'fail', error: { type: 'invalid_parameter', message: 'api_key is invalid.' } };
  up = (await ceo({ action: 'uptime', refresh: true }, tok)).data; assert.match(up.error, /api_key is invalid/);
  assert.equal((await ceo({ action: 'dev' }, tok)).data.config.uptimerobot, true);
  delete env.UPTIMEROBOT_API_KEY;
  // Abmelden beendet die Sitzung
  await ceo({ action: 'logout' }, tok);
  assert.equal((await ceo({ action: 'overview' }, tok)).status, 401);
});
await t('Rechnungen GoBD: Server-Nummer, Archiv mit Prüfwert, Storno, Journal, Protokoll, Rechte', async () => {
  const fn = async (name, body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => {
    const res = await worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx);
    await Promise.all(pending.splice(0));
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  db.Order.push({ id: 'o13', order_number: '2003', email: 'kunde3@example.com', workshop_code: 'AL-T1', customer_name: 'Kunde Drei', license_plate: 'MIL-K 3', vehicle_brand: 'Audi', vehicle_model: 'A4', vin: 'WAUZZZ8K9BA000001', mileage: 64800, status: 'abholbereit' },
    { id: 'o14', workshop_code: 'AL-T1', customer_name: 'Kunde Vier', license_plate: 'MIL-K 4', vehicle_brand: 'VW', vehicle_model: 'Polo', status: 'abgeschlossen', invoice_number: 'RE-2026-007', invoice_date: '2026-09-30', total_amount: 119, payment_status: 'bezahlt' });
  db.InvoiceItem = (db.InvoiceItem || []).concat([{ id: 'ii4', order_id: 'o14', workshop_code: 'AL-T1', description: 'Ölwechsel', quantity: 1, unit_price: 100 }]);
  const items = [{ description: 'Inspektion nach Herstellervorgabe inkl. Ölwechsel, Luft- und Innenraumfilter, Bremsflüssigkeit prüfen', item_type: 'leistung', quantity: 1, unit_price: 289.9 }, { description: 'Motoröl 5W-30 „Longlife“', item_type: 'material', quantity: 4.5, unit_price: 14.2 }];
  // Firmendaten unvollständig (Steuernummer fehlt) → abgelehnt
  let r = await fn('invoiceIssue', { order_id: 'o13', items, billing: { street: 'Hauptstr. 5', zip: '63776', city: 'Mömbris' } });
  assert.equal(r.status, 400); assert.match(r.data.message, /Steuernummer/);
  db.WorkshopProfile[0].steuernummer = '204/123/45678'; db.WorkshopProfile[0].bank_iban = 'DE02 1203 0000 0000 2020 51'; db.WorkshopProfile[0].bank_name = 'Testbank';
  // ab 250 € brutto ohne Adresse → abgelehnt
  r = await fn('invoiceIssue', { order_id: 'o13', items, billing: {} });
  assert.equal(r.status, 400); assert.match(r.data.message, /250/);
  // fremde Werkstatt / ohne Login
  assert.equal((await fn('invoiceIssue', { order_id: 'o2', items })).status, 403);
  assert.equal((await fn('invoiceIssue', { order_id: 'o13', items }, null)).status, 401);
  // Ausstellen: höchste Nummer im Jahr ist die Alt-Rechnung RE-2026-007 → RE-2026-008
  r = await fn('invoiceIssue', { order_id: 'o13', items, billing: { street: 'Hauptstr. 5', zip: '63776', city: 'Mömbris' }, service_date: '2026-10-09', payment_method: 'ueberweisung', due_days: 14 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const yr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date()).slice(0, 4);
  const num = r.data.invoice.number;
  assert.equal(num, yr === '2026' ? 'RE-2026-008' : `RE-${yr}-001`);
  assert.equal(r.data.invoice.net, 353.8); assert.equal(r.data.invoice.vat, 67.22); assert.equal(r.data.invoice.gross, 421.02);
  const o13 = db.Order.find(o => o.id === 'o13');
  assert.equal(o13.invoice_number, num); assert.equal(o13.invoice_locked, true); assert.equal(o13.total_amount, 421.02); assert.equal(o13.payment_due_date.length, 10);
  assert.equal(db.InvoiceItem.filter(i => i.order_id === 'o13').length, 2);
  // Archiv: JSON, PDF, XML mit Prüfwert
  for (const ext of ['json', 'pdf', 'xml']) assert.ok(kv.has(`_inv/AL-T1/${num}.${ext}`), ext);
  // zweimal ausstellen → gleiche Rechnung, keine neue Nummer
  r = await fn('invoiceIssue', { order_id: 'o13', items });
  assert.equal(r.data.already, true); assert.equal(r.data.invoice.number, num);
  // Dokumente abrufen + Echtheit
  let d = await fn('invoiceDocument', { number: num, format: 'pdf' });
  assert.equal(d.data.verified, true);
  const pdfBytes = Buffer.from(d.data.data_base64, 'base64');
  assert.equal(pdfBytes.slice(0, 8).toString(), '%PDF-1.4');
  if (process.env.PDF_OUT) (await import('node:fs')).writeFileSync(process.env.PDF_OUT + '/rechnung.pdf', pdfBytes);
  d = await fn('invoiceDocument', { number: num, format: 'xml' });
  const xml = Buffer.from(d.data.data_base64, 'base64').toString();
  assert.match(xml, /<cbc:ID>RE-\d{4}-\d{3}<\/cbc:ID>/); assert.match(xml, /<cbc:PayableAmount currencyID="EUR">421.02</); assert.match(xml, /<cbc:ID>FC<\/cbc:ID>/); assert.match(xml, /DE02120300000000202051/);
  d = await fn('invoiceDocument', { number: num, format: 'json' }); assert.equal(d.data.verified, true);
  // Manipulation im Archiv wird erkannt
  const key = `_inv/AL-T1/${num}.xml`; const orig = kv.get(key); kv.set(key, { v: new TextEncoder().encode(xml.replace('421.02', '1.00')), m: orig.m });
  assert.equal((await fn('invoiceDocument', { number: num, format: 'xml', log: false })).data.verified, false); kv.set(key, orig);
  // fremde Werkstatt kann Dokument nicht abrufen
  assert.equal((await fn('invoiceDocument', { number: num, workshop_code: 'AL-T2' })).status, 403);
  // Zahlungsstatus wird protokolliert
  assert.equal((await fn('invoiceSetPayment', { order_id: 'o13', payment_status: 'bezahlt' })).status, 200);
  assert.equal((await fn('invoiceSetPayment', { order_id: 'o13', payment_status: 'quatsch' })).status, 400);
  // Storno ohne Grund → abgelehnt; mit Grund → eigene Nummer, negative Beträge
  assert.equal((await fn('invoiceCancel', { order_id: 'o13', reason: '' })).status, 400);
  r = await fn('invoiceCancel', { order_id: 'o13', reason: 'Falsche Ölmenge berechnet' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const st = r.data.storno; assert.equal(st.type, 'storno'); assert.equal(st.gross, -421.02); assert.equal(st.cancels, num); assert.notEqual(st.number, num);
  if (process.env.PDF_OUT) (await import('node:fs')).writeFileSync(process.env.PDF_OUT + '/storno.pdf', Buffer.from((await fn('invoiceDocument', { number: st.number, format: 'pdf' })).data.data_base64, 'base64'));
  assert.equal(o13.invoice_number, ''); assert.equal(o13.invoice_locked, false); assert.equal(o13.invoice_history.at(-1).storno_number, st.number);
  assert.equal((await fn('invoiceCancel', { order_id: 'o13', number: num, reason: 'nochmal' })).status, 409);
  // neue korrigierte Rechnung bekommt die nächste Nummer
  r = await fn('invoiceIssue', { order_id: 'o13', items: [{ description: 'Inspektion', quantity: 1, unit_price: 289.9 }], billing: { street: 'Hauptstr. 5', zip: '63776', city: 'Mömbris' } });
  const n3 = r.data.invoice.number; assert.ok(n3 > st.number, n3 + ' > ' + st.number);
  // Alt-Rechnung nachträglich festschreiben (Nummer bleibt)
  let j = await fn('invoiceJournal', {});
  assert.deepEqual(j.data.not_archived.map(x => x.number), ['RE-2026-007']);
  db.WorkshopProfile[0].kleinunternehmer = true; // heute Kleinunternehmer – die Alt-Rechnung hatte aber 19 % USt (119 €)
  r = await fn('invoiceIssue', { order_id: 'o14' }); // 119 € brutto → Kleinbetragsrechnung, Adresse nicht nötig
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.invoice.number, 'RE-2026-007'); assert.equal(r.data.invoice.legacy, true); assert.equal(r.data.invoice.payment_status, 'bezahlt'); assert.equal(r.data.invoice.gross, 119); assert.equal(r.data.invoice.vat, 19);
  db.WorkshopProfile[0].kleinunternehmer = false;
  j = await fn('invoiceJournal', {});
  assert.equal(j.data.entries.length, 4); assert.equal(j.data.not_archived.length, 0); assert.equal(j.data.entries.find(e => e.number === num).status, 'storniert');
  // ZIP-Export des Jahres (Betriebsprüfung)
  const yr2 = j.data.entries[0].invoice_date.slice(0, 4);
  let zr = await worker.fetch(new Request('https://api.test/fn/invoiceExport', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx', Origin: 'https://kabarabusiness-creator.github.io' }, body: JSON.stringify({ year: yr2 }) }), env, ctx);
  await Promise.all(pending.splice(0));
  assert.equal(zr.status, 200); assert.equal(zr.headers.get('Content-Type'), 'application/zip'); assert.match(zr.headers.get('Content-Disposition'), /Rechnungsarchiv_AL-T1_\d{4}\.zip/);
  assert.equal(zr.headers.get('Access-Control-Allow-Origin'), 'https://kabarabusiness-creator.github.io');
  const zipBuf = Buffer.from(await zr.arrayBuffer());
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
  for (const nm of [`Rechnungen-PDF/${num}.pdf`, `XRechnung/${st.number}_Storno.xml`, 'Pruefwerte.sha256', 'LIESMICH.txt']) assert.ok(zipBuf.includes(Buffer.from(nm)), nm);
  if (process.env.PDF_OUT) (await import('node:fs')).writeFileSync(process.env.PDF_OUT + '/archiv.zip', zipBuf);
  // Zweitarchiv R2: Nachtrag aller Belege, danach nur neu anlegen (nie überschreiben)
  const r2 = new Map();
  env.INVOICE_ARCHIVE = {
    async put(k, v, o) { if (o && o.onlyIf && o.onlyIf.get('If-None-Match') === '*' && r2.has(k)) return null; r2.set(k, { v: new Uint8Array(typeof v === 'string' ? new TextEncoder().encode(v) : v), m: o }); return { key: k }; },
    async head(k) { return r2.has(k) ? { key: k } : null; },
  };
  const { syncInvoiceMirror } = await import('../src/invoices.js');
  const sy = await syncInvoiceMirror(env);
  assert.ok(sy.copied >= 12, JSON.stringify(sy));
  assert.ok(r2.has(`AL-T1/${num.slice(3, 7)}/${num}.pdf`), [...r2.keys()].slice(0, 5).join(','));
  assert.ok([...r2.keys()].some(k => k.startsWith('protokoll/AL-T1/')));
  assert.equal((await syncInvoiceMirror(env)).copied, 0);
  // neue Rechnung wird sofort gespiegelt
  db.Order.push({ id: 'o15', workshop_code: 'AL-T1', customer_name: 'Kunde Fünf', license_plate: 'K 5', vehicle_brand: 'BMW', vehicle_model: '1er', status: 'abgeschlossen' });
  r = await fn('invoiceIssue', { order_id: 'o15', items: [{ description: 'Reifenwechsel', quantity: 1, unit_price: 40 }] });
  assert.ok(r2.has(`AL-T1/${r.data.invoice.number.slice(3, 7)}/${r.data.invoice.number}.xml`));
  delete env.INVOICE_ARCHIVE;
  // Protokoll
  const log = (await fn('invoiceLog', {})).data.events.map(e => e.event);
  for (const ev of ['ausgestellt', 'storniert', 'zahlungsstatus', 'abgerufen']) assert.ok(log.includes(ev), ev);
});
await t('Eingangsbeleg per Foto: Werte normalisiert, Netto/MwSt nachgerechnet, nur Bilder, Rechte', async () => {
  const fnU = (n, body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ s: r.status, d: await r.json() }));
  let seen = null;
  env.AI = { async run(m, input) { seen = input; return { response: 'Hier: {"lieferant":"Teilehandel Süd GmbH","belegnummer":"R-2026-4711","datum":"28.10.2026","faellig":"","brutto":"1.190,00 €","netto":"999","mwst":"","mwst_satz":"","beschreibung":"Bremsscheiben und Beläge","kategorie":"ersatzteile","iban":"DE02 1203 0000 0000 2020 51"}' }; } };
  const img = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';
  const r = await fnU('scanReceipt', { images: [img] });
  assert.equal(r.s, 200, JSON.stringify(r.d));
  const x = r.d.result;
  assert.equal(x.supplier_name, 'Teilehandel Süd GmbH'); assert.equal(x.receipt_date, '2026-10-28'); assert.equal(x.gross, 1190);
  assert.equal(x.vat_rate, 19); assert.equal(x.net, 1000); assert.equal(x.vat, 190); assert.equal(x.category, 'Ersatzteile'); assert.equal(x.iban, 'DE02120300000000202051');
  assert.equal(seen.messages[0].content[1].type, 'image_url');
  assert.equal((await fnU('scanReceipt', { images: ['data:application/pdf;base64,JVBERi0='] })).s, 400);
  assert.equal((await fnU('scanReceipt', { images: [img] }, null)).s, 401);
});
await t('Abos: fällige Ausgaben werden als Beleg angelegt, Nachholen, keine Doppelung, Ende', async () => {
  const fnU = (n, body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ s: r.status, d: await r.json() }));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
  const { addMonthsIso } = await import('../src/index.js');
  assert.equal(addMonthsIso('2026-01-31', 1), '2026-02-28'); assert.equal(addMonthsIso('2026-11-15', 3), '2027-02-15');
  const twoAgo = addMonthsIso(today, -2);
  db.Subscription = [
    { id: 'sub1', workshop_code: 'AL-T1', name: 'Werkstattmiete', amount_gross: 1190, vat_rate: 19, category: 'Miete', interval: 'monatlich', next_date: twoAgo, payment_method: 'ueberweisung', active: true },
    { id: 'sub2', workshop_code: 'AL-T1', name: 'Software', amount_gross: 59.5, vat_rate: 19, category: 'Software/EDV', interval: 'jaehrlich', next_date: addMonthsIso(today, 1), active: true },
    { id: 'sub3', workshop_code: 'AL-T2', name: 'Fremd', amount_gross: 10, interval: 'monatlich', next_date: twoAgo, active: true },
  ];
  db.ExpenseReceipt = [];
  let r = await fnU('subscriptionsRun', {});
  assert.equal(r.s, 200, JSON.stringify(r.d)); assert.equal(r.d.created, 3);
  const mine = db.ExpenseReceipt.filter(e => e.subscription_id === 'sub1');
  assert.deepEqual(mine.map(e => e.receipt_date).sort(), [twoAgo, addMonthsIso(today, -1), today].sort());
  assert.equal(mine[0].account, '4210'); assert.equal(mine[0].net, 1000); assert.equal(mine[0].vat, 190); assert.equal(mine[0].payment_status, 'offen'); assert.equal(mine[0].kind, 'abo');
  assert.equal(db.Subscription[0].next_date, addMonthsIso(today, 1)); assert.equal(db.ExpenseReceipt.filter(e => e.subscription_id === 'sub3').length, 0);
  // nochmal → nichts Neues
  r = await fnU('subscriptionsRun', {}); assert.equal(r.d.created, 0);
  // Nachtlauf bucht auch fremde Werkstätten; Lastschrift = gleich bezahlt; Ende beendet das Abo
  db.Subscription[2].payment_method = 'lastschrift'; db.Subscription[2].end_date = twoAgo;
  await worker.scheduled({ cron: '30 1 * * *' }, env, ctx); await Promise.all(pending.splice(0));
  const f = db.ExpenseReceipt.filter(e => e.subscription_id === 'sub3');
  assert.equal(f.length, 1); assert.equal(f[0].payment_status, 'bezahlt'); assert.equal(db.Subscription[2].active, false);
});
await t('Belege: private Ablage mit Prüfwert, nur eigene Werkstatt, PDF erlaubt', async () => {
  const fnU = (n, body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ s: r.status, d: await r.json() }));
  const pdf = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 Beleg').toString('base64');
  const up = await fnU('receiptUpload', { data_url: pdf, name: 'Rechnung Teilehandel.pdf' });
  assert.equal(up.s, 200, JSON.stringify(up.d)); assert.match(up.d.file_url, /^kv:_rcpt\/AL-T1\/\d{4}-\d{2}\/[0-9a-f]{32}\.pdf$/); assert.equal(up.d.sha256.length, 64);
  const got = await fnU('receiptFile', { file_url: up.d.file_url });
  assert.equal(got.s, 200); assert.equal(Buffer.from(got.d.data_base64, 'base64').toString(), '%PDF-1.4 Beleg'); assert.equal(got.d.verified, true); assert.equal(got.d.content_type, 'application/pdf');
  // fremde Werkstatt / ohne Login / Pfad-Tricks
  assert.equal((await fnU('receiptFile', { file_url: up.d.file_url.replace('AL-T1', 'AL-T2') })).s, 403);
  assert.equal((await fnU('receiptFile', { file_url: 'kv:_rcpt/AL-T1/../_inv/AL-T1/_index' })).s, 403);
  assert.equal((await fnU('receiptFile', { file_url: up.d.file_url }, null)).s, 401);
  assert.equal((await fnU('receiptUpload', { data_url: 'data:text/html;base64,PGgxPg==' })).s, 400);
  // über die öffentliche Foto-Adresse nicht abrufbar
  const pub = await worker.fetch(new Request('https://api.test/photo/' + up.d.file_url.slice(3)), env, ctx);
  assert.notEqual(pub.status, 200);
});
await t('Mahnwesen: Zahlungserinnerung und Mahnungen mit PDF-Anhang, Stufen, Gebühren, Rechte', async () => {
  const fn = async (name, body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => {
    const res = await worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx);
    await Promise.all(pending.splice(0));
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  db.Order.push({ id: 'o25', order_number: '2005', email: 'kunde5@example.com', workshop_code: 'AL-T1', customer_name: 'Kunde Fünf', license_plate: 'MIL-K 5', vehicle_brand: 'BMW', vehicle_model: '320d', status: 'abgeschlossen' },
    { id: 'o26', order_number: '2006', workshop_code: 'AL-T1', customer_name: 'Ohne Mail', license_plate: 'MIL-K 6', vehicle_brand: 'VW', vehicle_model: 'Golf', status: 'abgeschlossen' });
  db.WorkshopProfile[0].dunning_fee_2 = 7.5;
  let r = await fn('invoiceIssue', { order_id: 'o25', items: [{ description: 'Bremsen vorne', quantity: 1, unit_price: 100 }], due_days: 14 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const num = r.data.invoice.number;
  // noch nicht fällig
  r = await fn('invoiceDunning', { order_id: 'o25', level: 1 });
  assert.equal(r.status, 400); assert.equal(r.data.error, 'not_due');
  // Fälligkeit in die Vergangenheit setzen
  const ik = '_inv/AL-T1/_index'; const ix = JSON.parse(new TextDecoder().decode(kv.get(ik).v));
  ix.find(e => e.number === num).due_date = '2026-01-15'; kv.set(ik, { v: new TextEncoder().encode(JSON.stringify(ix)), m: kv.get(ik).m });
  const m0 = mails.length;
  r = await fn('invoiceDunning', { order_id: 'o25', level: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.dunning.level, 1); assert.equal(r.data.dunning.fee, 0); assert.equal(r.data.dunning.mailed_to, 'kunde5@example.com');
  const mail = mails[m0]; assert.ok(mail, 'Mail fehlt');
  assert.match(mail.subject, new RegExp('^Zahlungserinnerung zu Rechnung ' + num)); assert.deepEqual(mail.to, ['kunde5@example.com']);
  assert.equal(mail.attachments.length, 1); assert.equal(mail.attachments[0].filename, `Rechnung_${num}.pdf`);
  assert.equal(Buffer.from(mail.attachments[0].content, 'base64').slice(0, 5).toString(), '%PDF-');
  assert.match(mail.html, /DE02 1203 0000 0000 2020 51/); assert.match(mail.html, /119,00/);
  // gleiche Stufe nicht zweimal
  assert.equal((await fn('invoiceDunning', { order_id: 'o25', level: 1 })).status, 409);
  // 1. Mahnung mit Gebühr aus den Firmendaten, Summe offen = Rechnung + Gebühren
  r = await fn('invoiceDunning', { order_id: 'o25', level: 2 });
  assert.equal(r.status, 200); assert.equal(r.data.dunning.fee, 7.5); assert.equal(r.data.dunning.fees_total, 7.5);
  assert.match(mails.at(-1).subject, /^1\. Mahnung/); assert.match(mails.at(-1).html, /126,50/);
  // 2. Mahnung als Brief (ohne Mail), Gebühr manuell
  const m1 = mails.length;
  r = await fn('invoiceDunning', { order_id: 'o25', level: 3, send_mail: false, fee: 10 });
  assert.equal(r.status, 200); assert.equal(r.data.dunning.fees_total, 17.5); assert.equal(r.data.dunning.mailed_to, null); assert.equal(mails.length, m1);
  const j = await fn('invoiceJournal', {});
  const e = j.data.entries.find(x => x.number === num);
  assert.equal(e.dunning.length, 3); assert.equal(e.dunning_level, 3); assert.equal(e.payment_status, 'ueberfaellig');
  assert.equal(db.Order.find(o => o.id === 'o25').payment_status, 'ueberfaellig');
  const log = await fn('invoiceLog', { number: num });
  assert.equal(log.data.events.filter(ev => ev.event === 'mahnung').length, 3);
  // ohne E-Mail-Adresse → Hinweis auf Brief
  r = await fn('invoiceIssue', { order_id: 'o26', items: [{ description: 'Öl', quantity: 1, unit_price: 50 }] });
  const ix2 = JSON.parse(new TextDecoder().decode(kv.get(ik).v)); ix2.find(x => x.number === r.data.invoice.number).due_date = '2026-01-01'; kv.set(ik, { v: new TextEncoder().encode(JSON.stringify(ix2)), m: kv.get(ik).m });
  r = await fn('invoiceDunning', { order_id: 'o26', level: 1 });
  assert.equal(r.status, 400); assert.equal(r.data.error, 'no_email');
  // bezahlt → keine Mahnung
  await fn('invoiceSetPayment', { order_id: 'o26', payment_status: 'bezahlt' });
  assert.equal((await fn('invoiceDunning', { order_id: 'o26', level: 1, send_mail: false })).status, 409);
  // fremde Werkstatt
  assert.equal((await fn('invoiceDunning', { order_id: 'o2', level: 1 })).status, 403);
});
await t('Berichtsheft-Vorschlag: nur eigene Tätigkeiten des Tages, ohne Kundendaten, Fallback ohne KI', async () => {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());
  const now = new Date().toISOString();
  db.Order.push({ id: 'o9', workshop_code: 'AL-T1', status: 'reparatur_laeuft', customer_name: 'Herr Geheim', license_plate: 'AB-CD 123', vehicle_brand: 'VW', vehicle_model: 'Polo' });
  db.OrderTask.push(
    { id: 't9a', order_id: 'o9', workshop_code: 'AL-T1', title: 'Bremsbeläge VA erneuert', status: 'erledigt', completed_by: 'Erika Muster', completed_date: now, estimated_minutes: 60 },
    { id: 't9b', order_id: 'o9', workshop_code: 'AL-T1', title: 'Fremde Arbeit', status: 'erledigt', completed_by: 'Jemand Anders', completed_date: now },
    { id: 't9c', order_id: 'o9', workshop_code: 'AL-T1', title: 'Gestern erledigt', status: 'erledigt', completed_by: 'Erika Muster', completed_date: '2020-01-01T10:00:00Z' },
    { id: 't9d', order_id: 'o9', workshop_code: 'AL-T1', title: 'Klimaservice', status: 'in_arbeit' });
  db.WorkTime.push({ id: 'w9', employee_name: 'Erika Muster', task_id: 't9a', order_id: 'o9', workshop_code: 'AL-T1', start_timestamp: now, duration_minutes: 75 },
    { id: 'w9b', employee_name: 'Erika Muster', task_id: 't9d', order_id: 'o9', workshop_code: 'AL-T1', start_timestamp: now, duration_minutes: 20 });
  db.InternalNote.push({ id: 'n9', order_id: 'o9', task_id: 't9a', workshop_code: 'AL-T1', author_name: 'Erika Muster', content: 'Scheiben unter Verschleißgrenze, Beläge 2 mm', created_date: now });
  const realNow = Date.now; let shift = 0; Date.now = () => realNow() + shift; shift += 60_000; // Server-Cache (30 s) überspringen
  let r = (await call('/tabletAction', { action: 'berichtsheft_draft', date: day }, token)).data;
  assert.equal(r.ok, true); assert.equal(r.ai, false);
  const titles = r.items.map(i => i.title);
  assert.ok(titles.includes('Bremsbeläge VA erneuert') && titles.includes('Klimaservice')); assert.ok(!titles.includes('Fremde Arbeit') && !titles.includes('Gestern erledigt'));
  const bb = r.items.find(i => i.title === 'Bremsbeläge VA erneuert'); assert.equal(bb.minutes, 75); assert.equal(r.items.find(i => i.title === 'Klimaservice').kind, 'mitgearbeitet');
  assert.match(r.text, /- Bremsbeläge VA erneuert \(VW Polo\)/); assert.equal(/Geheim|AB-CD/.test(JSON.stringify(r)), false);
  // mit KI: Prompt ohne Kundendaten, Antwort bereinigt
  let seen;
  env.AI = { async run(m, input) { seen = input; return { response: 'Hier dein Eintrag:\n- Bremsbeläge an der Vorderachse eines VW Polo erneuert (AB-CD 123)\n* Beim Klimaservice mitgearbeitet' }; } };
  r = (await call('/tabletAction', { action: 'berichtsheft_draft', date: day }, token)).data;
  assert.equal(r.ai, true); assert.equal(JSON.stringify(seen).includes('Geheim'), false); assert.equal(JSON.stringify(seen).includes('AB-CD'), false);
  assert.match(JSON.stringify(seen), /Verschleißgrenze/);
  assert.deepEqual(r.text.split('\n'), ['- Bremsbeläge an der Vorderachse eines VW Polo erneuert', '- Beim Klimaservice mitgearbeitet']);
  // KI-Kontingent leer → Vorschlag trotzdem (ohne KI)
  env.AI = { async run() { throw new Error('4006: daily free allocation'); } };
  r = (await call('/tabletAction', { action: 'berichtsheft_draft', date: day }, token)).data;
  assert.equal(r.ai, false); assert.match(r.text, /Bremsbeläge VA erneuert/);
  delete env.AI;
  r = (await call('/tabletAction', { action: 'berichtsheft_draft', date: '2019-05-05' }, token)).data;
  assert.equal(r.items.length, 0); assert.equal(r.text, '');
  Date.now = realNow;
});
await t('Codierungs-Sicherung: speichern, Validierung, nach Auftrag und FIN laden', async () => {
  assert.equal((await call('/tabletAction', { action: 'coding_backup_save', order_id: 'o2', ecus: [{ id: '03', name: 'ABS' }] }, token)).status, 404);
  assert.equal((await call('/tabletAction', { action: 'coding_backup_save', order_id: 'o1', ecus: [] }, token)).status, 400);
  db.Order.push({ id: 'oc1', workshop_code: 'AL-T1', status: 'reparatur_laeuft', vin: 'WVWZZZAUZLW000123' }, { id: 'oc2', workshop_code: 'AL-T1', status: 'fahrzeug_angenommen', vin: 'WVWZZZAUZLW000123' });
  const r = (await call('/tabletAction', { action: 'coding_backup_save', order_id: 'oc1', vin: 'WVWZZZAUZLW000123', voltage: 12.64, ecus: [
    { id: '09', name: 'Zentralelektrik', addr: '70e', part: '5Q0937084BD', sw: '0254', coding: '0a1b2c', evil: 1 },
    { id: '17', name: 'Kombi', coding: 'nicht-hex' }, { id: 'zz', name: 'x' }] }, token)).data;
  assert.equal(r.ok, true); assert.equal(r.entry.ecus.length, 2); assert.equal(r.entry.ecus[0].coding, '0A1B2C'); assert.equal(r.entry.ecus[0].addr, '70E');
  assert.equal(r.entry.ecus[1].coding, ''); assert.equal(r.entry.ecus[0].evil, undefined); assert.equal(r.entry.voltage, 12.6);
  const note = db.InternalNote.filter(n => n.order_id === 'oc1').pop().content;
  assert.match(note, /^Codierungs-Sicherung \(aus dem Fahrzeug gelesen\)/); assert.match(note, /09 Zentralelektrik: Teil 5Q0937084BD, SW 0254, Codierung 0A1B2C/); assert.match(note, /nichts im Fahrzeug geändert/);
  // anderer Auftrag, gleiches Fahrzeug → Sicherung über die FIN sichtbar
  let list = (await call('/tabletAction', { action: 'coding_backup_list', order_id: 'oc2' }, token)).data.items;
  assert.equal(list.length, 1); assert.equal(list[0].order_id, 'oc1');
  // Simulation: nur am Auftrag, nicht an der FIN
  await call('/tabletAction', { action: 'coding_backup_save', order_id: 'oc1', simulated: true, vin: 'WVWZZZAUZLW000123', ecus: [{ id: '01', name: 'Motor', coding: '00' }] }, token);
  assert.equal((await call('/tabletAction', { action: 'coding_backup_list', order_id: 'oc2' }, token)).data.items.length, 1);
  assert.equal((await call('/tabletAction', { action: 'coding_backup_list', order_id: 'oc1' }, token)).data.items.length, 2);
  assert.equal((await call('/tabletAction', { action: 'coding_backup_list', order_id: 'o2' }, token)).status, 404);
});
await t('Dashboard-ALEX über eigenen Server: Antwort, Rückfall ohne KI, Entwürfe, Anlegen nur eigene Werkstatt', async () => {
  const fnU = (n, body, auth = 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  assert.equal((await fnU('alexChat', { messages: [{ role: 'user', content: 'Hallo' }] }, null)).s, 401);
  // Antwort mit KI, ohne Markdown, Quellen mit id
  let seen;
  env.AI = { async run(m, input) { seen = input; return { response: '1. **Ölstand** prüfen\n2. Fehlerspeicher lesen' }; } };
  let r = await fnU('alexChat', { messages: [{ role: 'user', content: 'Was tun bei P0401?' }] });
  assert.equal(r.s, 200); assert.equal(r.d.answer.includes('**'), false); assert.match(r.d.answer, /Ölstand prüfen/);
  assert.match(seen.messages[0].content, /im Dashboard von „AutoLeitwerk“/); assert.match(seen.messages[0].content, /Kein Markdown/);
  // KI-Kontingent leer → trotzdem Antwort statt Fehler
  env.AI = { async run() { throw new Error('4006: daily free allocation of 10,000 neurons'); } };
  r = await fnU('alexChat', { messages: [{ role: 'user', content: 'Was steht heute an?' }] });
  assert.equal(r.s, 200); assert.equal(r.d.fallback, true); assert.match(r.d.answer, /kontingent/i);
  delete env.AI;
  // Entwurf Auftrag: bekanntes Kennzeichen → Kundendaten übernommen, Dienstleistung erkannt
  db.Order.push({ id: 'ok1', workshop_code: 'AL-T1', status: 'abgeschlossen', customer_name: 'Klara Klein', license_plate: 'AB-KK 77', vehicle_brand: 'VW', vehicle_model: 'Polo', phone: '0171', email: 'klara@example.com', created_date: '2026-09-01T10:00:00Z' });
  db.Service.push({ id: 's2', name: 'Ölwechsel', category: 'oel_wartung', is_active: true, workshop_code: 'AL-T1', estimated_duration_minutes: 45, base_price: 89 },
                  { id: 's9', name: 'Ölwechsel Fremd', category: 'oel_wartung', is_active: true, workshop_code: 'AL-T2', estimated_duration_minutes: 45, base_price: 1 });
  db.ServiceTaskTemplate = [{ id: 'tp1', service_id: 's2', title: 'Öl ablassen', order_index: 1, estimated_minutes: 15 }, { id: 'tp2', service_id: 's2', title: 'Filter tauschen', order_index: 2, estimated_minutes: 10 }];
  const realNow = Date.now; Date.now = () => realNow() + 60_000; // Server-Cache überspringen
  r = await fnU('alexChat', { messages: [{ role: 'user', content: 'Neuer Auftrag für AB-KK 77, Ölwechsel' }] });
  Date.now = realNow;
  const dr = r.d.draft;
  assert.equal(dr.type, 'auftrag'); assert.equal(dr.fields.customer_name, 'Klara Klein'); assert.equal(dr.fields.vehicle_model, 'Polo');
  assert.deepEqual(dr.service_ids, ['s2']); assert.match(r.d.answer, /Auftrags-Entwurf/);
  // Anlegen: Auftrag + Aufgaben aus Vorlage + Rechnungsposition, Portal-Mail
  const mails0 = mails.length;
  r = await fnU('alexExecute', { draft: { ...dr, service_ids: ['s2', 's9'] } });
  assert.equal(r.s, 200); assert.equal(r.d.kind, 'auftrag'); assert.match(r.d.order_number, /^\d{4}$/);
  const ord = db.Order.find(o => o.id === r.d.order_id);
  assert.equal(ord.workshop_code, 'AL-T1'); assert.equal(ord.status, 'fahrzeug_angenommen'); assert.match(ord.customer_token, /^wf-/);
  assert.deepEqual(db.OrderTask.filter(x => x.order_id === ord.id).map(x => x.title), ['Öl ablassen', 'Filter tauschen']);
  assert.equal(db.InvoiceItem.filter(x => x.order_id === ord.id).length, 1, 'fremde Dienstleistung ignoriert');
  assert.equal(mails.length, mails0 + 1);
  // Termin: Vorschläge aus freien Zeiten, Anlegen
  r = await fnU('alexChat', { messages: [{ role: 'user', content: 'Termin Ölwechsel für AB-KK 77 nächste Woche' }] });
  assert.equal(r.d.draft.type, 'termin'); assert.ok(r.d.draft.proposals.length >= 1); assert.equal(r.d.draft.fields.estimated_duration, 45);
  const p0 = r.d.draft.proposals[0];
  r = await fnU('alexExecute', { draft: { ...r.d.draft, fields: { ...r.d.draft.fields, appointment_date: p0.date, time_slot: p0.time_slot, end_time: p0.end_time } } });
  assert.equal(r.d.kind, 'termin'); const ap = db.Appointment.find(a => a.id === r.d.appointment_id); assert.equal(ap.workshop_code, 'AL-T1'); assert.equal(ap.customer_name, 'Klara Klein');
  assert.equal((await fnU('alexExecute', { draft: { type: 'termin', fields: { appointment_date: 'morgen' } } })).s, 400);
  // Teilebestellung
  r = await fnU('alexChat', { messages: [{ role: 'user', content: 'Bitte 4 Stück Zündkerzen bestellen' }] });
  assert.equal(r.d.draft.type, 'teilebestellung'); assert.equal(r.d.draft.fields.quantity, 4);
  r = await fnU('alexExecute', { draft: r.d.draft });
  assert.equal(r.d.kind, 'teilebestellung'); const po = db.PartOrder.find(x => x.id === r.d.part_order_id); assert.equal(po.workshop_code, 'AL-T1'); assert.equal(po.status, 'offen');
  assert.equal((await fnU('alexExecute', { draft: { type: 'x' } })).s, 400);
  assert.equal((await fnU('alexExecute', { draft: dr }, null)).s, 401);
});
await t('Offline-Warteschlange: Zeitpunkt vom Tablet + keine Doppelungen beim Nachsenden', async () => {
  const ago = m => new Date(Date.now() - m * 60000).toISOString();
  const nWt = db.WorkTime.length;
  const s1 = await call('/tabletAction', { action: 'worktime_start', order_id: 'o1', task_id: 't1', description: 'Öl', op_id: 'op-start-0001', client_at: ago(30) }, token);
  const wt = db.WorkTime.find(w => w.id === s1.data.worktime_id);
  assert.equal(wt.start_timestamp, ago(30).slice(0, 16) + wt.start_timestamp.slice(16), 'Startzeit = Zeitpunkt am Tablet');
  assert.ok(Math.abs(Date.parse(wt.start_timestamp) - (Date.now() - 30 * 60000)) < 5000);
  const s2 = await call('/tabletAction', { action: 'worktime_start', order_id: 'o1', task_id: 't1', description: 'Öl', op_id: 'op-start-0001', client_at: wt.start_timestamp, replay: true }, token);
  assert.equal(s2.data.worktime_id, wt.id); assert.equal(s2.data.replayed, true); assert.equal(db.WorkTime.length, nWt + 1, 'nicht doppelt');
  const e = await call('/tabletAction', { action: 'worktime_stop', worktime_id: wt.id, op_id: 'op-stop-00001', client_at: ago(10) }, token);
  assert.equal(e.data.duration_minutes, 20);
  // unglaubwürdiger Zeitpunkt (5 Tage alt) → jetzt
  const s3 = await call('/tabletAction', { action: 'worktime_start', order_id: 'o1', task_id: 't1', op_id: 'op-start-0002', client_at: ago(5 * 1440) }, token);
  assert.ok(Date.now() - Date.parse(db.WorkTime.find(w => w.id === s3.data.worktime_id).start_timestamp) < 5000);
  // Notiz
  const nN = db.InternalNote.length;
  await call('/tabletAction', { action: 'note_add', order_id: 'o1', task_id: 't1', content: 'Offline-Bericht', op_id: 'op-note-00001', client_at: ago(3) }, token);
  const n2 = await call('/tabletAction', { action: 'note_add', order_id: 'o1', task_id: 't1', content: 'Offline-Bericht', op_id: 'op-note-00001', client_at: ago(3), replay: true }, token);
  assert.equal(n2.data.replayed, true); assert.equal(db.InternalNote.length, nN + 1);
  // Foto
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const nM = db.MediaItem.length;
  const m1 = await call('/tabletAction', { action: 'media_upload', order_id: 'o1', task_id: 't1', data_url: png, caption: 'Bremse', op_id: 'op-foto-00001' }, token);
  assert.match(m1.data.file_url, /\/AL-T1\/o1\/op-op-foto-00001\.png$/);
  const m2 = await call('/tabletAction', { action: 'media_upload', order_id: 'o1', task_id: 't1', data_url: png, caption: 'Bremse', op_id: 'op-foto-00001', replay: true }, token);
  assert.equal(m2.data.media_id, m1.data.media_id); assert.equal(db.MediaItem.length, nM + 1);
  // Aufgabe erledigt um … ; Auftrag schon abgeschlossen → keine zweite Meldung
  await call('/tabletAction', { action: 'task_update', task_id: 't1', status: 'erledigt', op_id: 'op-task-00001', client_at: ago(7) }, token);
  assert.ok(Math.abs(Date.parse(db.OrderTask.find(x => x.id === 't1').completed_date) - (Date.now() - 7 * 60000)) < 5000);
  db.Order.find(o => o.id === 'o1').status = 'abholbereit'; const nL = db.WorkshopLog.length;
  const c = await call('/tabletAction', { action: 'order_complete', order_id: 'o1', qc: [], op_id: 'op-done-00001', replay: true }, token);
  assert.equal(c.data.replayed, true); assert.equal(db.WorkshopLog.length, nL);
});
await t('Reifenlager: Auslagern, Platz belegt, Wieder einlagern, Umlagern', async () => {
  db.TireSet.push({ id: 'r2', workshop_code: 'AL-T1', customer_name: 'Kunde B', license_plate: 'AB-B 2', season: 'sommer', storage_hall: 'A', storage_rack: '01', storage_level: '01', storage_compartment: '02', storage_location: 'A-01-01-02' });
  db.TireSet.push({ id: 'r3', workshop_code: 'AL-T1', customer_name: 'Kunde C', season: 'winter', storage_hall: 'A', storage_rack: '01', storage_level: '01', storage_compartment: '03', storage_location: 'A-01-01-03' });
  db.TireSet.push({ id: 'r9', workshop_code: 'AL-T2', customer_name: 'Fremd', season: 'winter', storage_location: 'A-01-01-04' });
  // Umlagern auf belegten Platz → 409 mit Namen
  let r = await call('/tabletAction', { action: 'tire_update', id: 'r3', storage_compartment: '02' }, token);
  assert.equal(r.status, 409); assert.equal(r.data.error, 'location_occupied'); assert.match(r.data.message, /A-01-01-02.*Kunde B/);
  // Platz einer fremden Werkstatt zählt nicht
  r = await call('/tabletAction', { action: 'tire_update', id: 'r3', storage_compartment: '04' }, token);
  assert.equal(r.status, 200); const r3 = db.TireSet.find(x => x.id === 'r3');
  assert.equal(r3.storage_location, 'A-01-01-04'); assert.equal(r3.history.at(-1).type, 'umlagerung'); assert.equal(r3.history.at(-1).by, 'Erika Muster');
  // Auslagern gibt den Platz frei
  r = await call('/tabletAction', { action: 'tire_checkout', id: 'r2' }, token);
  const r2 = db.TireSet.find(x => x.id === 'r2');
  assert.equal(r2.status, 'ausgelagert'); assert.match(r2.removal_date, /^\d{4}-\d{2}-\d{2}$/); assert.equal(r2.history.at(-1).type, 'auslagerung'); assert.equal(r2.history.at(-1).location, 'A-01-01-02');
  r = await call('/tabletAction', { action: 'tire_update', id: 'r3', storage_compartment: '02' }, token);
  assert.equal(r.status, 200, 'frei gewordener Platz nutzbar');
  // Wieder einlagern: Platz jetzt belegt → 409, anderer Platz → ok
  r = await call('/tabletAction', { action: 'tire_checkin', id: 'r2' }, token);
  assert.equal(r.status, 409);
  r = await call('/tabletAction', { action: 'tire_checkin', id: 'r2', storage_hall: 'B', storage_rack: '02', storage_level: '01', storage_compartment: '01' }, token);
  assert.equal(r.status, 200); assert.equal(r2.status, 'eingelagert'); assert.equal(r2.storage_location, 'B-02-01-01'); assert.equal(r2.removal_date, null);
  assert.deepEqual(r2.history.map(h => h.type), ['auslagerung', 'einlagerung']);
  // fremder Reifensatz
  assert.equal((await call('/tabletAction', { action: 'tire_checkout', id: 'r9' }, token)).status, 404);
});
await t('Reifenlager: Profil und DOT je Reifen, Fotos am Reifensatz', async () => {
  const r1 = db.TireSet.find(x => x.id === 'r1');
  let r = await call('/tabletAction', { action: 'tire_update', id: 'r1', tires: [{ pos: 'VL', tread_depth: '5,4', dot: '2319' }, { pos: 'VR', tread_depth: 3.1 }, { pos: 'hl', tread_depth: 6 }, { pos: 'HR', dot: '' }] }, token);
  assert.equal(r.status, 200); assert.equal(r1.tread_depth, 3.1, 'Satz = schlechtester Reifen');
  assert.deepEqual(r1.tires, [{ pos: 'VL', tread_depth: 5.4, dot: '2319' }, { pos: 'VR', tread_depth: 3.1 }, { pos: 'HL', tread_depth: 6 }, { pos: 'HR' }]);
  assert.equal((await call('/tabletAction', { action: 'tire_update', id: 'r1', tires: [{ pos: 'VL', dot: '23A9' }] }, token)).status, 400);
  assert.equal((await call('/tabletAction', { action: 'tire_update', id: 'r1', tires: [{ pos: 'XX', tread_depth: 3 }] }, token)).status, 400);
  assert.equal((await call('/tabletAction', { action: 'tire_update', id: 'r1', tires: [{ pos: 'VL', tread_depth: 15 }] }, token)).status, 400);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  r = await call('/tabletAction', { action: 'tire_photo', id: 'r1', data_url: png, caption: 'Flanke VL', op_id: 'op-tirephoto-1' }, token);
  assert.equal(r.status, 200); assert.equal(r1.photos.length, 1); assert.match(r1.photos[0].url, /\/photo\/AL-T1\/tires\/r1\/op-op-tirephoto-1\.png$/);
  assert.equal(r1.photos[0].by, 'Erika Muster'); assert.equal(r1.photos[0].caption, 'Flanke VL');
  r = await call('/tabletAction', { action: 'tire_photo', id: 'r1', data_url: png, op_id: 'op-tirephoto-1', replay: true }, token);
  assert.equal(r1.photos.length, 1, 'keine Doppelung');
  assert.equal((await call('/tabletAction', { action: 'tire_photo', id: 'r9', data_url: png }, token)).status, 404);
});
await t('Reifenlager: Saison-Erinnerung (Vorschau, Versand, keine Doppelung, Abmelden)', async () => {
  const fnU = (n, body, auth = 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  db.Order.push({ id: 'or1', workshop_code: 'AL-T1', customer_name: 'Wilma Winter', license_plate: 'AB-WW 1', email: 'wilma@test.de', customer_token: 'wf-tokwilma', created_date: '2026-03-01T10:00:00Z' });
  db.Order.push({ id: 'or2', workshop_code: 'AL-T2', customer_name: 'Fremd', license_plate: 'AB-FF 9', email: 'fremd@test.de' });
  db.TireSet.push(
    { id: 'w1', workshop_code: 'AL-T1', customer_name: 'Wilma Winter', license_plate: 'AB-WW1', season: 'winter', storage_location: 'W-1', tires: [{ pos: 'VL', tread_depth: 3.2 }] },
    { id: 'w2', workshop_code: 'AL-T1', customer_name: 'Ohne Mail', license_plate: 'AB-OM 2', season: 'winter', storage_location: 'W-2' },
    { id: 'w3', workshop_code: 'AL-T1', customer_name: 'Direkt', customer_email: 'direkt@test.de', season: 'winter', storage_location: 'W-3' },
    { id: 'w4', workshop_code: 'AL-T1', customer_name: 'Abgemeldet', customer_email: 'ab@test.de', season: 'winter', storage_location: 'W-4', reminder_optout: true },
    { id: 'w5', workshop_code: 'AL-T1', customer_name: 'Am Auto', customer_email: 'aa@test.de', season: 'winter', storage_location: 'W-5', status: 'ausgelagert' },
    { id: 's1', workshop_code: 'AL-T1', customer_name: 'Sommer', customer_email: 'so@test.de', season: 'sommer', storage_location: 'S-1' },
    { id: 'x1', workshop_code: 'AL-T2', customer_name: 'Fremd', license_plate: 'AB-FF 9', season: 'winter', storage_location: 'F-1' });
  let r = await fnU('tireReminder', { action: 'preview', season: 'winter' });
  assert.equal(r.s, 200);
  const st = Object.fromEntries(r.d.items.map(i => [i.id, i.status]));
  assert.equal(st.w1, 'bereit'); assert.equal(st.w2, 'keine_email'); assert.equal(st.w3, 'bereit'); assert.equal(st.w4, 'abgemeldet');
  assert.ok(!('w5' in st) && !('s1' in st) && !('x1' in st), 'nur eingelagerte Winterreifen der eigenen Werkstatt');
  assert.equal(r.d.items.find(i => i.id === 'w1').booking, true); assert.equal(r.d.items.find(i => i.id === 'w1').hint, 'wenig Profil');
  const m0 = mails.length;
  r = await fnU('tireReminder', { action: 'send', season: 'winter', ids: ['w1', 'w2', 'w3', 'w4', 'w5'] });
  assert.equal(r.d.sent, 2); assert.equal(r.d.failed, 0);
  const sentMails = mails.slice(m0);
  assert.deepEqual(sentMails.map(m => m.to[0]).sort(), ['direkt@test.de', 'wilma@test.de']);
  const mw = sentMails.find(m => m.to[0] === 'wilma@test.de');
  if (process.env.DUMP_MAIL) (await import('fs')).writeFileSync(process.env.DUMP_MAIL, mw.html);
  assert.match(mw.subject, /Winterreifen/); assert.match(mw.html, /kundenapp\.html\?token=wf-tokwilma/); assert.match(mw.html, /wenig Profil/); assert.match(mw.html, /reifen-abmelden\?id=w1&amp;t=[a-f0-9]{32}/);
  assert.doesNotMatch(sentMails.find(m => m.to[0] === 'direkt@test.de').html, /Termin online buchen/);
  assert.match(db.TireSet.find(x => x.id === 'w1').last_reminder_key, /^winter-\d{4}$/);
  // zweiter Lauf: niemand doppelt
  r = await fnU('tireReminder', { action: 'send', season: 'winter', ids: ['w1', 'w3'] });
  assert.equal(r.d.sent, 0);
  r = await fnU('tireReminder', { action: 'preview', season: 'winter' });
  assert.equal(r.d.items.find(i => i.id === 'w1').status, 'bereits_erinnert');
  // Abmelden per Link
  const link = mw.html.match(/https:\/\/api\.test(\/reifen-abmelden\?id=w1&amp;t=[a-f0-9]{32})/)[1].replace(/&amp;/g, '&');
  let res = await worker.fetch(new Request('https://api.test' + link), env);
  assert.equal(res.status, 200); assert.match(await res.text(), /Abgemeldet/); assert.equal(db.TireSet.find(x => x.id === 'w1').reminder_optout, true);
  res = await worker.fetch(new Request('https://api.test/reifen-abmelden?id=w3&t=' + 'a'.repeat(32)), env);
  assert.match(await res.text(), /ungültig/); assert.ok(!db.TireSet.find(x => x.id === 'w3').reminder_optout);
  assert.equal((await fnU('tireReminder', { action: 'preview', season: 'herbst' })).s, 400);
  assert.equal((await fnU('tireReminder', { action: 'preview', season: 'winter' }, null)).s, 401);
});
await t('HU-/Service-Erinnerung (Vorschau, Fälligkeit, Versand, keine Doppelung, Abmelden)', async () => {
  const fnU = (n, body, auth = 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  db.Customer = (db.Customer || []).concat([
    { id: 'c1', workshop_code: 'AL-T1', name: 'Hanna HU', email: 'hanna@test.de', marketing_consent: true },
    { id: 'c2', workshop_code: 'AL-T1', name: 'Ohne Mail' },
  ]);
  db.Vehicle = (db.Vehicle || []).concat([
    { id: 'v1', workshop_code: 'AL-T1', customer_id: 'c1', license_plate: 'AB-HU 1', vehicle_brand: 'VW', vehicle_model: 'Golf', tuv_next_date: day(20), next_service_date: day(200) },
    { id: 'v2', workshop_code: 'AL-T1', customer_id: 'c2', license_plate: 'AB-OM 3', tuv_next_date: day(10) },
    { id: 'v3', workshop_code: 'AL-T1', customer_id: 'c1', license_plate: 'AB-SP 4', tuv_next_date: day(300) },
    { id: 'v4', workshop_code: 'AL-T2', license_plate: 'AB-FR 5', tuv_next_date: day(5) },
  ]);
  // Fahrzeug nur aus Aufträgen bekannt, HU überfällig; neuerer Auftrag hat Portal-Link
  db.Order.push({ id: 'oh1', workshop_code: 'AL-T1', customer_name: 'Otto Order', license_plate: 'AB-OO 7', email: 'otto@test.de', next_hu: day(-30), created_date: '2026-01-01T10:00:00Z' });
  db.Order.push({ id: 'oh2', workshop_code: 'AL-T1', customer_name: 'Otto Order', license_plate: 'AB OO 7', email: 'otto@test.de', customer_token: 'wf-tokotto', created_date: '2026-06-01T10:00:00Z' });
  db.Order.push({ id: 'oh3', workshop_code: 'AL-T1', customer_name: 'Hanna HU', license_plate: 'AB-HU1', customer_token: 'wf-tokhanna', created_date: '2026-05-01T10:00:00Z' });
  db.Order.push({ id: 'oh4', workshop_code: 'AL-T1', customer_name: 'Uralt', license_plate: 'AB-UA 8', email: 'ua@test.de', next_hu: day(-400) });
  let r = await fnU('vehicleReminder', { action: 'preview', kind: 'hu', days: 60 });
  assert.equal(r.s, 200, JSON.stringify(r.d));
  const st = Object.fromEntries(r.d.items.map(i => [i.id, i]));
  assert.equal(st.ABHU1.status, 'bereit'); assert.equal(st.ABHU1.consent, true); assert.equal(st.ABHU1.booking, true); assert.equal(st.ABHU1.vehicle, 'VW Golf');
  assert.equal(st.ABOM3.status, 'keine_email');
  assert.equal(st.ABOO7.status, 'bereit'); assert.equal(st.ABOO7.overdue, true); assert.equal(st.ABOO7.booking, true);
  assert.ok(!st.ABSP4 && !st.ABFR5 && !st.ABUA8, 'nicht fällig, fremde Werkstatt oder zu lange überfällig');
  assert.equal(r.d.items[0].id, 'ABOO7', 'nach Fälligkeit sortiert');
  const m0 = mails.length;
  r = await fnU('vehicleReminder', { action: 'send', kind: 'hu', days: 60, ids: ['ABHU1', 'ABOO7', 'ABOM3', 'ABFR5'] });
  assert.equal(r.d.sent, 2); assert.equal(r.d.failed, 0);
  const sent = mails.slice(m0);
  assert.deepEqual(sent.map(m => m.to[0]).sort(), ['hanna@test.de', 'otto@test.de']);
  const mo = sent.find(m => m.to[0] === 'otto@test.de');
  assert.match(mo.subject, /HU\/AU ist überfällig/); assert.match(mo.html, /kundenapp\.html\?token=wf-tokotto/); assert.match(mo.html, /erinnerung-abmelden\?id=n\d+&amp;t=[a-f0-9]{32}/);
  assert.equal(mo.reply_to, 'a@b.de');
  assert.match(sent.find(m => m.to[0] === 'hanna@test.de').subject, /bald fällig/);
  assert.equal(db.ReminderLog.filter(l => l.status === 'gesendet').length, 2);
  assert.ok(db.ReminderLog.every(l => l.workshop_code === 'AL-T1'));
  r = await fnU('vehicleReminder', { action: 'send', kind: 'hu', days: 60 });
  assert.equal(r.d.sent, 0, 'keine Doppelung');
  r = await fnU('vehicleReminder', { action: 'preview', kind: 'hu', days: 60 });
  assert.equal(r.d.items.find(i => i.id === 'ABHU1').status, 'bereits_erinnert');
  // neues HU-Datum = neue Erinnerung möglich
  db.Vehicle.find(v => v.id === 'v1').tuv_next_date = day(25);
  r = await fnU('vehicleReminder', { action: 'preview', kind: 'hu', days: 60 });
  assert.equal(r.d.items.find(i => i.id === 'ABHU1').status, 'bereit');
  // Service-Erinnerung getrennt
  r = await fnU('vehicleReminder', { action: 'preview', kind: 'service', days: 90 });
  assert.equal(r.d.items.length, 0);
  // Abmelden gilt für alle Erinnerungen an diese Adresse
  const link = mo.html.match(/https:\/\/api\.test(\/erinnerung-abmelden\?id=n\d+&amp;t=[a-f0-9]{32})/)[1].replace(/&amp;/g, '&');
  let res = await worker.fetch(new Request('https://api.test' + link), env);
  assert.equal(res.status, 200); assert.match(await res.text(), /Abgemeldet/);
  await worker.fetch(new Request('https://api.test' + link), env);
  assert.equal(db.ReminderLog.filter(l => l.kind === 'optout').length, 1, 'nur einmal');
  db.Order.find(o => o.id === 'oh2').next_hu = day(40);
  r = await fnU('vehicleReminder', { action: 'preview', kind: 'hu', days: 60 });
  assert.equal(r.d.items.find(i => i.id === 'ABOO7').status, 'abgemeldet');
  res = await worker.fetch(new Request('https://api.test/erinnerung-abmelden?id=n1&t=' + 'a'.repeat(32)), env);
  assert.match(await res.text(), /ungültig/);
  assert.equal((await fnU('vehicleReminder', { action: 'preview', kind: 'tuev' })).s, 400);
  assert.equal((await fnU('vehicleReminder', { action: 'preview', kind: 'hu' }, null)).s, 401);
});
await t('Einladungscode: anlegen (nur Admin), prüfen, einlösen, nur einmal, nur passende E-Mail', async () => {
  const fnT = async (name, body, tok) => { const r = await worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx); await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; };
  assert.equal((await fnT('inviteCreate', { workshop_code: 'AL-T1' }, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).s, 403, 'kein Admin');
  const m0 = mails.length;
  const c = await fnT('inviteCreate', { workshop_code: 'AL-T1', email: 'Neu@Test.de', role_label: 'inhaber', send: true }, 'USER-ADMIN-xxxxxxxxxxxxxxxx');
  assert.equal(c.s, 200, JSON.stringify(c.d)); assert.match(c.d.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/); assert.equal(c.d.sent, true);
  assert.equal(mails.length, m0 + 1); assert.deepEqual(mails.at(-1).to, ['neu@test.de']); assert.ok(mails.at(-1).html.includes(c.d.code));
  const inv = db.WorkshopInvite.at(-1); assert.ok(!JSON.stringify(inv).includes(c.d.code.replace(/-/g, '')), 'Code nur als Hash gespeichert');
  const chk = await fnT('inviteCheck', { code: c.d.code.toLowerCase() });
  assert.equal(chk.s, 200); assert.equal(chk.d.workshop_name, 'Testwerkstatt');
  assert.equal((await fnT('inviteCheck', { code: 'AAAA-BBBB-CCCC' })).d.error, 'invalid_code');
  const red = await fnT('inviteRedeem', { code: c.d.code }, 'USER-NOCODE-xxxxxxxxxxxxxxx');
  assert.equal(red.s, 200, JSON.stringify(red.d)); assert.equal(db.User.find(u => u.id === 'u7').workshop_code, 'AL-T1');
  assert.equal(db.Workshop.find(w => w.code === 'AL-T1').owner_user_id, 'u7'); assert.equal(db.WorkshopInvite.at(-1).used_count, 1);
  assert.equal((await fnT('inviteCheck', { code: c.d.code })).d.error, 'used', 'nur einmal');
  const c2 = await fnT('inviteCreate', { workshop_code: 'AL-T1', email: 'andere@test.de' }, 'USER-ADMIN-xxxxxxxxxxxxxxxx');
  assert.equal((await fnT('inviteRedeem', { code: c2.d.code }, 'USER-NOCODE-xxxxxxxxxxxxxxx')).d.error, 'email_mismatch');
  const l = await fnT('inviteList', { workshop_code: 'AL-T1' }, 'USER-ADMIN-xxxxxxxxxxxxxxxx');
  assert.equal(l.d.invites.length, 2); assert.equal(l.d.invites.find(i => i.id === inv.id).state, 'eingelöst'); assert.equal(l.d.invites[0].code_hash, undefined);
  assert.equal((await fnT('inviteRevoke', { id: c2.d.invite.id }, 'USER-ADMIN-xxxxxxxxxxxxxxxx')).s, 200);
  assert.equal((await fnT('inviteCheck', { code: c2.d.code })).d.error, 'revoked');
  const w = await fnT('workshopCreate', { name: 'Neue Werkstatt' }, 'USER-ADMIN-xxxxxxxxxxxxxxxx');
  assert.equal(w.s, 200); assert.match(w.d.workshop.code, /^AL-[A-Z2-9]{6}$/);
  db.User.find(u => u.id === 'u7').workshop_code = undefined; db.Workshop.find(x => x.code === 'AL-T1').owner_user_id = undefined;
});
await t('Mitarbeiterwechsel mit PIN im Dashboard (ohne Base44-Funktion)', async () => {
  const sw = (body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/employeeSwitch', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ s: r.status, d: await r.json() }));
  const sessions = db.WorkshopSession.length;
  const ok = await sw({ employee_id: 'e1', pin: '1234' });
  assert.equal(ok.s, 200, JSON.stringify(ok.d)); assert.equal(ok.d.employee.name, 'Erika Muster');
  assert.equal(db.WorkshopSession.length, sessions, 'keine Tablet-Sitzung');
  assert.equal((await sw({ employee_id: 'e1', pin: '1234' }, null)).s, 401, 'ohne Anmeldung');
  assert.equal((await sw({ employee_id: 'e2', pin: '1111' })).d.error, 'invalid', 'fremde Werkstatt');
  assert.equal((await sw({ employee_id: 'e1', pin: '12' })).s, 400);
  for (let i = 0; i < 4; i++) assert.equal((await sw({ employee_id: 'e1', pin: '9999' })).d.error, 'invalid');
  const locked = await sw({ employee_id: 'e1', pin: '9999' });
  assert.equal(locked.s, 423); assert.equal(locked.d.error, 'locked');
  assert.equal((await sw({ employee_id: 'e1', pin: '1234' })).d.error, 'locked', 'gesperrt trotz richtiger PIN');
  db.Employee[0].locked_until = null; db.Employee[0].failed_attempts = 0;
  db.Employee.push({ id: 'e9', name: 'Ohne Pin', role: 'mechaniker', is_active: true, workshop_code: 'AL-T1' });
  assert.equal((await sw({ employee_id: 'e9', pin: '1234' })).d.error, 'no_pin');
  db.Employee.pop();
});
await t('Kassenbuch: fortlaufende Nummer, Bestand, kein Minus, Storno, Abschluss, fremde Kasse', async () => {
  const fnU = (n, body, auth = 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/' + n, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { s: r.status, d: await r.json() }; });
  const day = n => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(Date.now() + n * 864e5));
  db.BankAccount = (db.BankAccount || []).concat([
    { id: 'k1', workshop_code: 'AL-T1', name: 'Barkasse', kind: 'kasse', opening_balance: 100, opening_date: day(-60) },
    { id: 'k2', workshop_code: 'AL-T2', name: 'Fremd', kind: 'kasse', opening_balance: 0 },
    { id: 'b1', workshop_code: 'AL-T1', name: 'Giro', kind: 'bank', opening_balance: 0 },
  ]);
  db.CashEntry = db.CashEntry || [];
  db.ExpenseReceipt = (db.ExpenseReceipt || []).concat([{ id: 'er1', workshop_code: 'AL-T1', gross: 30 }, { id: 'er2', workshop_code: 'AL-T2', gross: 5 }]);
  let r = await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: '59,50', vat_rate: 19, description: 'Barverkauf Wischer', invoice_number: 'RE-2026-0001' });
  assert.equal(r.s, 200, JSON.stringify(r.d)); assert.equal(r.d.entry.number, 1); assert.equal(r.d.entry.amount, 59.5); assert.equal(r.d.balance, 159.5);
  assert.equal(r.d.entry.workshop_code, 'AL-T1'); assert.equal(r.d.entry.by, 'Chef T1'); assert.ok(r.d.entry.recorded_at);
  r = await fnU('cashEntry', { account_id: 'k1', kind: 'ausgabe', amount: 30, vat_rate: 19, description: 'Tanken', receipt_id: 'er1', by: 'Max (Kasse)' });
  assert.equal(r.d.entry.number, 2); assert.equal(r.d.entry.amount, -30); assert.equal(r.d.entry.receipt_id, 'er1');
  const er1 = db.ExpenseReceipt.find(x => x.id === 'er1'); assert.equal(er1.payment_status, 'bezahlt'); assert.equal(er1.cash_entry_id, r.d.entry.id); assert.equal(er1.payment_method, 'bar');
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'ausgabe', amount: 30, description: 'doppelt', receipt_id: 'er1' })).s, 400, 'Beleg nur einmal bezahlen'); assert.equal(r.d.entry.by, 'Max (Kasse)'); assert.equal(r.d.balance, 129.5);
  r = await fnU('cashEntry', { account_id: 'k1', kind: 'ausgabe', amount: 1, vat_rate: 19, description: 'Porto', account: '4910' });
  assert.equal(r.d.entry.account, '4910'); assert.equal(r.d.entry.number, 3);
  r = await fnU('cashEntry', { account_id: 'k1', action: 'storno', id: r.d.entry.id }); assert.equal(r.d.entry.account, '4910');
  r = await fnU('cashEntry', { account_id: 'k1', kind: 'entnahme', amount: 500, description: 'zu viel' });
  assert.equal(r.s, 400); assert.match(r.d.message, /unter 0/);
  // rückdatiert: am Tag vor der Einnahme waren nur 100 € da
  r = await fnU('cashEntry', { account_id: 'k1', kind: 'bank_einzahlung', amount: 120, description: 'zur Bank', entry_date: day(-2) });
  assert.equal(r.s, 400, 'Bestand darf auch rückwirkend nicht unter 0 fallen');
  r = await fnU('cashEntry', { account_id: 'k1', kind: 'bank_einzahlung', amount: 80, description: 'zur Bank', entry_date: day(-2) });
  assert.equal(r.s, 200); assert.equal(r.d.entry.balance_after, 20); assert.equal(r.d.entry.number, 5); assert.equal(r.d.balance, 49.5);
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: 5, description: 'x', entry_date: day(1) })).s, 400, 'keine Zukunft');
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: 5, description: 'x', entry_date: day(-40) })).s, 400, 'nicht zu alt');
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: 0, description: 'x' })).s, 400);
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: 5, description: '' })).s, 400);
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'storno', amount: 5, description: 'x' })).s, 400, 'Storno nur über action');
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'ausgabe', amount: 5, description: 'x', receipt_id: 'er2' })).s, 403, 'fremder Beleg');
  assert.equal((await fnU('cashEntry', { account_id: 'k2', kind: 'einnahme', amount: 5, description: 'x' })).s, 403, 'fremde Kasse');
  assert.equal((await fnU('cashEntry', { account_id: 'b1', kind: 'einnahme', amount: 5, description: 'x' })).s, 400, 'nur Kassen');
  assert.equal((await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: 5, description: 'x' }, null)).s, 401);
  // Abschluss sperrt den Zeitraum
  db.WorkshopProfile[0].books_closed_until = day(-1);
  assert.match((await fnU('cashEntry', { account_id: 'k1', kind: 'einnahme', amount: 5, description: 'x', entry_date: day(-1) })).d.message, /abgeschlossen/);
  // Storno
  const first = db.CashEntry.find(e => e.number === 1);
  r = await fnU('cashEntry', { account_id: 'k1', action: 'storno', id: first.id });
  assert.equal(r.s, 400, 'Storno der Einnahme würde den Bestand unter 0 bringen'); 
  const second = db.CashEntry.find(e => e.number === 2);
  r = await fnU('cashEntry', { account_id: 'k1', action: 'storno', id: second.id });
  assert.equal(r.s, 200, JSON.stringify(r.d)); assert.equal(r.d.entry.kind, 'storno'); assert.equal(r.d.entry.amount, 30); assert.equal(r.d.entry.storno_of, 2); assert.equal(r.d.entry.number, 6);
  assert.equal(r.d.entry.receipt_id, 'er1'); assert.equal(second.cancelled_by, 6); assert.equal(er1.payment_status, 'offen'); assert.equal(er1.cash_entry_id, ''); assert.equal(r.d.balance, 79.5);
  assert.equal((await fnU('cashEntry', { account_id: 'k1', action: 'storno', id: second.id })).d.message, 'Diese Buchung ist bereits storniert.');
  assert.equal((await fnU('cashEntry', { account_id: 'k1', action: 'storno', id: r.d.entry.id })).s, 400, 'Storno vom Storno');
  db.WorkshopProfile[0].books_closed_until = undefined;
});
await t('Fahrzeugschein: Prüfziffer zur FIN (Feld 3) und typische Lesefehler', async () => {
  assert.equal(finCheckDigit('A1BS31Z0430336179'), '4'); // Rechenbeispiel des KBA
  assert.equal(finCheckDigit('ZU KURZ'), null);
  const scan = (fin, pz, extra = {}) => normalizeRegistration({ fin: { value: fin, confidence: 0.9 }, pruefziffer: { value: pz, confidence: 0.9 }, ...extra });
  const ok = 'WVWZZZ1KZAW123456'; const pz = finCheckDigit(ok);
  assert.equal(scan(ok, pz).fin_pruefung.status, 'ok');
  let r = scan('WVWZZZ1K2AW123456', pz); assert.equal(r.fin.value, ok); assert.equal(r.fin_pruefung.status, 'korrigiert');
  r = scan('WVWZZZ1KZAW1234S6', pz); assert.equal(r.fin.value, ok);
  r = scan('WVW2ZZ1KZAW123456', pz); assert.equal(r.fin_pruefung.status, 'abweichend', 'mehrdeutig → nicht raten'); assert.ok(r.fin.confidence <= 0.3);
  assert.equal(scan(ok, '-').fin_pruefung.status, 'ohne');
  r = normalizeRegistration({ tsn: { value: 'BMS00011', confidence: 0.9 }, naechste_hu: { value: '05/2027', confidence: 0.9 }, reifen_achse1: { value: '205/55 r16 91v', confidence: 0.9 }, emissionsschluessel: { value: '0 4 5 5', confidence: 0.9 } });
  assert.equal(r.tsn.value, 'BMS'); assert.equal(r.naechste_hu.value, '2027-05'); assert.equal(r.reifen_achse1.value, '205/55 R16 91V'); assert.equal(r.emissionsschluessel.value, '0455');
});
await t('Fahrzeugschein: Abschrift schlägt falsche KI-Zuordnung (HSN nicht aus F.1, Erstzulassung nicht aus Feld 6)', async () => {
  const zeilen = ['AB MK4545', 'KABARA', 'MERT', '11.2025', '01.07.2025', '16.10.2006 | 0005 | AAM00001 9', 'M1 | AB', 'WBAUF11030PT77446 | X', 'BMW', 'EURO 4', 'Benzin', '0001 | 0462 | 1596',
    '2 | 1 | 85/6000 | 200', '4227-4227 | 1751-1751', '181 | 1745 | 1745', '195/55 R16 87H', '195/55 R16 87H', 'Blau | 5', '17.10.2005 | K | GX112510'];
  const r = normalizeRegistration({ hsn: { value: '1745', confidence: 1 }, tsn: { value: '175', confidence: 1 }, erstzulassung: { value: '2005-10-17', confidence: 1 }, leistung_kw: { value: 181, confidence: 1 }, hubraum_ccm: { value: 1955, confidence: 1 }, fin: { value: 'WBAUF11030PT77446', confidence: 1 }, pruefziffer: { value: 'X', confidence: 1 }, zeilen });
  assert.equal(r.hsn.value, '0005'); assert.equal(r.tsn.value, 'AAM'); assert.equal(r.erstzulassung.value, '2006-10-16');
  assert.equal(r.leistung_kw.value, 85); assert.equal(r.hubraum_ccm.value, 1596); assert.equal(r.naechste_hu.value, '2025-11'); assert.equal(r.fin_pruefung.status, 'ok');
  assert.equal(r.reifen_achse2.value, '195/55 R16 87H'); assert.equal(r.emissionsschluessel.value, '0462');
  // mit Feldcodes in der Abschrift
  const p = parseRegistrationLines(['B 16.10.2006 (2.1) 0005 (2.2) AAM00001 9', 'E WBAUF11030PT77446 (3) X', '(10) 0001 (14.1) 0462 P.1 1596']);
  assert.equal(p.hsn, '0005'); assert.equal(p.pruefziffer, 'X'); assert.equal(p.hubraum_ccm, 1596);
  assert.deepEqual(parseRegistrationLines(null), {});
});
await t('Fahrzeugschein Live-Scan am Handy: sofort auswerten, nichts speichern, bestes Ergebnis an den Bildschirm', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const U = { Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' };
  const fn = (name, body, headers) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(headers || {}) }, body: JSON.stringify(body) }), env, ctx).then(async r => ({ status: r.status, data: await r.json() }));
  const tk = await fn('createRegistrationScanToken', {}, U);
  const fin = 'WVWZZZ1KZAW123456'; const pz = finCheckDigit(fin);
  const answers = [
    { kennzeichen: { value: 'AB-C 1', confidence: 0.9 }, hsn: { value: '0603', confidence: 0.9 } }, // unvollständig
    { kennzeichen: { value: 'AB-C 1', confidence: 0.9 }, fin: { value: fin, confidence: 0.9 }, pruefziffer: { value: pz, confidence: 0.9 }, zeilen: ['01.03.2015 | 0603 | BJM00012 3', `${fin} | ${pz}`] },
  ];
  let call = 0;
  env.AI = { async run() { return { response: JSON.stringify(answers[Math.min(call++, answers.length - 1)]) }; } };
  const before = [...kv.keys()].length;
  let r = await fn('registrationScanPublic', { token: tk.data.token, action: 'scan', data_url: png });
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.complete, false); assert.equal(r.data.attempts, 1);
  let st = await fn('registrationScanPublic', { token: tk.data.token, action: 'status' });
  assert.equal(st.data.has_photo, true); assert.equal(st.data.ready, false); assert.equal(st.data.live, true);
  r = await fn('registrationScanPublic', { token: tk.data.token, action: 'scan', data_url: png });
  assert.equal(r.data.complete, true); assert.equal(r.data.result.hsn.value, '0603'); assert.equal(r.data.result.tsn.value, 'BJM'); assert.equal(r.data.result.fin_pruefung.status, 'ok');
  st = await fn('registrationScanPublic', { token: tk.data.token, action: 'status' });
  assert.equal(st.data.ready, true, 'vollständig → automatisch fertig');
  assert.equal([...kv.keys()].filter(k => k.startsWith('regtmp/')).length, 0, 'kein Foto gespeichert');
  assert.equal([...kv.keys()].length, before + 1, 'nur das Ergebnis liegt kurz bereit');
  const d = await fn('scanRegistration', { token: tk.data.token }, U);
  assert.equal(d.status, 200, JSON.stringify(d.data)); assert.equal(d.data.result.tsn.value, 'BJM');
  assert.equal([...kv.keys()].length, before, 'Ergebnis nach Abholung gelöscht');
  assert.equal(call, 2, 'Bildschirm wertet nicht erneut aus');
  // nach 8 Versuchen ist Schluss
  const tk2 = await fn('createRegistrationScanToken', {}, U);
  for (let i = 0; i < 8; i++) assert.equal((await fn('registrationScanPublic', { token: tk2.data.token, action: 'scan', data_url: png })).status, 200);
  assert.equal((await fn('registrationScanPublic', { token: tk2.data.token, action: 'scan', data_url: png })).status, 429);
  delete env.AI;
});
await t('Browser-Erweiterung: verbinden, Aufträge, Teile an Auftrag und ins Lager, trennen', async () => {
  const U = 'USER-AL-T1-xxxxxxxxxxxxxxxx';
  const fn = (name, body, tok) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Chrome/130', Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { status: r.status, data: await r.json() }; });
  db.PartOrder = db.PartOrder || []; db.InvoiceItem = db.InvoiceItem || [];
  db.WorkshopProfile[0].parts_markup_percent = 30;
  db.Order.push({ id: 'oz9', order_number: '2009', workshop_code: 'AL-T1', customer_name: 'Kunde Z', license_plate: 'AB-Z 9', vehicle_brand: 'Audi', vehicle_model: 'R8', status: 'abgeschlossen' });
  const c = await fn('extConnect', { device: 'Chrome · Test' }, U);
  assert.equal(c.status, 200, JSON.stringify(c.data)); assert.match(c.data.token, /^alx_[a-f0-9]{48}$/);
  const T = c.data.token;
  assert.ok(![...kv.values()].some(v => String(v.v || v.value || v).includes(T)), 'Schlüssel nur als Prüfwert gespeichert');
  assert.equal((await fn('extMe', {}, 'alx_' + 'a'.repeat(48))).status, 401);
  assert.equal((await fn('extMe', {}, U)).status, 401, 'Dashboard-Login gilt nicht als Erweiterungs-Schlüssel');
  const me = await fn('extMe', {}, T); assert.equal(me.data.workshop_code, 'AL-T1'); assert.equal(me.data.markup_percent, 30);
  const ol = await fn('extOrders', {}, T);
  const ids = ol.data.orders.map(o => o.id);
  assert.ok(ids.includes('o1') && !ids.includes('o2') && !ids.includes('oz9'), 'nur offene Aufträge der eigenen Werkstatt: ' + ids);
  assert.equal((await fn('extImport', { order_id: 'o2', items: [{ part_name: 'X' }] }, T)).status, 404, 'fremder Auftrag');
  const before = db.PartOrder.length;
  const im = await fn('extImport', { order_id: 'o1', supplier_key: 'stakis', to_invoice: true, items: [
    { part_name: 'Bremsbelagsatz vorne', part_number: '0 986 494 812', quantity: 1, unit_price: '42,90' },
    { part_name: 'Bremsscheibe', part_number: '09.C394.13', quantity: 2, unit_price: 31.5, sale_price: 49 },
    { part_name: '' } ] }, T);
  assert.equal(im.status, 200, JSON.stringify(im.data)); assert.equal(im.data.parts, 2); assert.equal(im.data.invoiced, 2);
  const np = db.PartOrder.slice(before);
  assert.equal(np[0].sale_price, 55.77, 'VK = EK + 30 % Aufschlag'); assert.equal(np[0].supplier_name, 'Stahlgruber STAkis'); assert.equal(np[0].related_order_id, 'o1');
  assert.equal(np[1].sale_price, 49); assert.equal(np[1].total_cost, 63);
  assert.ok(np.every(p => p.invoice_item_id));
  db.InventoryItem.push({ id: 'i1', workshop_code: 'AL-T1', name: 'Ölfilter', part_number: 'HU 719/7 x', stock_quantity: 2, min_stock: 4 });
  const lg = await fn('extImport', { target: 'lager', supplier_key: 'wm', items: [{ part_name: 'Ölfilter', part_number: 'HU719/7X', quantity: 5, unit_price: 6.2 }, { part_name: 'Zündkerze', part_number: 'FR7DCX', quantity: 4 }] }, T);
  assert.equal(lg.data.updated, 1); assert.equal(lg.data.created, 1);
  assert.equal(db.InventoryItem.find(i => i.id === 'i1').stock_quantity, 7);
  const dev = await fn('extList', {}, U); assert.equal(dev.data.devices.length, 1); assert.equal(dev.data.devices[0].name, 'Chrome · Test');
  await fn('extRevoke', { id: dev.data.devices[0].id }, U);
  assert.equal((await fn('extOrders', {}, T)).status, 401, 'nach dem Trennen gesperrt');
});
await t('Reifen-Warenwirtschaft: Preisliste, Suche nach Größe, Angebot per Mail, Kunde nimmt an, Erweiterung bucht Neureifen ein', async () => {
  const U = 'USER-AL-T1-xxxxxxxxxxxxxxxx';
  const fn = (name, body, tok) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }), env, ctx).then(async r => { await Promise.all(pending.splice(0)); return { status: r.status, data: await r.json() }; });
  db.WorkshopProfile[0].tire_markup_percent = 25;
  assert.equal((await fn('tirePriceLists', {}, 'x')).status, 401);
  const up = await fn('tirePriceListUpload', { supplier_key: 'tyre24', rows: [
    { name: 'Continental PremiumContact 6 205/55 R16 91V', ek: '71,40', stock: 40, ean: '4019238791234', fuel: 'C', wet: 'A', noise: 71 },
    { brand: 'Hankook', profile: 'Kinergy Eco 2', dim: '205/55R16 91H', ek: 52.1, stock: 0, season: 'S' },
    { name: 'Michelin Alpin 6 205/55 R16 91H', ek: 88, stock: 8 },
    { name: 'Bremsbelag vorne', ek: 30 }, { name: '225/45 R17 94Y XL Goodyear Eagle F1', ek: '' } ] }, U);
  assert.equal(up.status, 200, JSON.stringify(up.data)); assert.equal(up.data.count, 3); assert.equal(up.data.skipped, 2);
  await fn('tirePriceListUpload', { supplier_key: 'interpneu', rows: [{ name: 'Bridgestone Turanza 6 205/55 R16 91V', ek: 66 }, { name: 'Falken 195/65 R15 91H', ek: 40 }] }, U);
  assert.equal((await fn('tirePriceListUpload', { supplier_key: 'goeggel', rows: [{ name: 'Ölfilter', ek: 3 }] }, U)).status, 400, 'ohne Reifen nichts speichern');
  const lists = await fn('tirePriceLists', {}, U);
  assert.deepEqual(lists.data.lists.map(l => l.supplier_key).sort(), ['interpneu', 'tyre24']); assert.equal(lists.data.markup_percent, 25);
  const sr = await fn('tirePriceSearch', { dim: '205/55 R16 91V' }, U);
  assert.equal(sr.status, 200); assert.deepEqual(sr.data.results.map(r => r.brand || r.name.split(' ')[0]), ['Bridgestone', 'Continental'], 'nur passende Tragfähigkeit/Geschwindigkeit (V), günstigster zuerst');
  assert.equal(sr.data.results[1].vk, 89.25, 'VK = EK + 25 %'); assert.equal(sr.data.results[1].supplier_name, 'Tyre24 / Alzura');
  const win = await fn('tirePriceSearch', { dim: '2055516', season: 'winter' }, U);
  assert.deepEqual(win.data.results.map(r => r.ek), [88]);
  // fremde Werkstatt sieht nichts
  db.Workshop.push({ id: 'w9', code: 'AL-T9', name: 'Andere', subscription_status: 'active' });
  // Angebot senden
  db.TireOffer = [{ id: 'to1', workshop_code: 'AL-T1', status: 'entwurf', customer_name: 'Kunde A', email: 'kunde@example.com', license_plate: 'AB-C-1', dimension: '205/55 R16', reason: 'Ihre Winterreifen haben nur noch 3 mm Profil.', options: [
    { label: 'Michelin Alpin 6', detail: '205/55 R16 91H', qty: 4, season: 'winter', fuel: 'C', wet: 'B', noise: 70, total: 500 },
    { label: 'Hankook Winter i*cept RS3', detail: '205/55 R16 91H', qty: 4, total: 400 } ] },
    { id: 'to2', workshop_code: 'AL-T2', status: 'entwurf', customer_name: 'Fremd', email: 'f@x.de', options: [{ label: 'X', total: 1 }] }];
  assert.equal((await fn('tireOfferSend', { offer_id: 'to2' }, U)).status, 403, 'fremdes Angebot');
  const before = mails.length;
  const snd = await fn('tireOfferSend', { offer_id: 'to1' }, U);
  assert.equal(snd.status, 200, JSON.stringify(snd.data)); assert.equal(mails.length, before + 1);
  const link = mails.at(-1).html.match(/https:\/\/api\.test\/angebot\?t=([a-f0-9]{48})/);
  assert.ok(link, 'Link in der Mail'); assert.match(mails.at(-1).html, /nur noch 3 mm Profil/);
  const off = db.TireOffer[0]; assert.equal(off.status, 'gesendet'); assert.ok(off.token_hash && off.token_hash !== link[1], 'nur Prüfwert gespeichert');
  const page = await worker.fetch(new Request('https://api.test/angebot?t=' + link[1]), env, ctx);
  const html = await page.text();
  assert.equal(page.status, 200); assert.match(html, /Michelin Alpin 6/); assert.match(html, /595,00/, 'Bruttopreis 500 € + 19 %'); assert.match(html, /inkl\. 19 % MwSt/);
  assert.equal((await worker.fetch(new Request('https://api.test/angebot?t=' + 'a'.repeat(48)), env, ctx)).status, 404);
  const xss = db.TireOffer[0].options[1].label; db.TireOffer[0].options[1].label = '<script>alert(1)</script>';
  assert.ok(!(await (await worker.fetch(new Request('https://api.test/angebot?t=' + link[1]), env, ctx)).text()).includes('<script>alert'), 'Text wird maskiert');
  db.TireOffer[0].options[1].label = xss;
  const form = new URLSearchParams({ t: link[1], choice: '1', wish: '2026-12-03', msg: 'Gern vormittags', answer: 'yes' });
  const mb = mails.length;
  const ans = await worker.fetch(new Request('https://api.test/angebot', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form }), env, ctx);
  await Promise.all(pending.splice(0));
  const ah = await ans.text();
  assert.equal(ans.status, 200); assert.match(ah, /Hankook Winter i\*cept RS3/); assert.match(ah, /03\.12\.2026/);
  assert.equal(off.status, 'angenommen'); assert.equal(off.chosen_option, 1); assert.equal(off.appointment_wish, '2026-12-03'); assert.equal(off.customer_note, 'Gern vormittags');
  assert.equal(mails.length, mb + 1); assert.equal(mails.at(-1).to[0], 'a@b.de', 'Werkstatt wird informiert');
  // zweites Absenden ändert nichts mehr
  await worker.fetch(new Request('https://api.test/angebot', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ t: link[1], answer: 'no' }) }), env, ctx);
  assert.equal(off.status, 'angenommen');
  assert.equal((await fn('tireOfferSend', { offer_id: 'to1' }, U)).status, 409, 'beantwortet → nicht erneut senden');
  // Erweiterung: Neureifen einbuchen
  const c = await fn('extConnect', { device: 'Reifen' }, U); const T = c.data.token;
  db.TireArticle = [{ id: 'ta1', workshop_code: 'AL-T1', kind: 'reifen', ean: '4019238791234', brand: 'Continental', profile: 'PremiumContact 6', width: 205, ratio: 55, rim: 16, stock_quantity: 2, dots: [{ dot: '1224', qty: 2 }] }];
  db.TireStockMove = [];
  const im = await fn('extImport', { target: 'reifen', supplier_key: 'tyre24', items: [
    { part_name: 'Continental PremiumContact 6 205/55 R16 91V', part_number: '4019238791234', quantity: 4, unit_price: '71,40' },
    { part_name: 'Michelin Alpin 6 205/55 R16 91H XL', part_number: '', quantity: 2, unit_price: 88 },
    { part_name: 'Ventil', part_number: 'V1', quantity: 4 } ] }, T);
  assert.equal(im.status, 200, JSON.stringify(im.data)); assert.equal(im.data.updated, 1); assert.equal(im.data.created, 1); assert.equal(im.data.skipped, 1);
  assert.equal(db.TireArticle[0].stock_quantity, 6); assert.equal(db.TireArticle[0].purchase_price, 71.4);
  const neu = db.TireArticle[1]; assert.equal(neu.brand, 'Michelin'); assert.equal(neu.profile, 'Alpin 6'); assert.equal(neu.season, 'winter'); assert.equal(neu.xl, true); assert.equal(neu.supplier_name, 'Tyre24 / Alzura');
  assert.equal(db.TireStockMove.length, 2); assert.equal(db.TireStockMove[0].stock_after, 6);
  await fn('tirePriceListDelete', { supplier_key: 'interpneu' }, U);
  assert.deepEqual((await fn('tirePriceLists', {}, U)).data.lists.map(l => l.supplier_key), ['tyre24']);
});

await t('Online-Termin für Neukunden: nur freigeschaltet, freie Zeiten, Pflichtfelder, Spam-Schutz, Mails', async () => {
  const ws = db.Workshop.find(w => w.code === 'AL-T1'); const before = ws.enabled_modules;
  const key = await bookingKey(env, 'AL-T1', s => Promise.resolve(sha(s)));
  const page = async (q, form, ip = '10.0.0.1') => {
    const r = await worker.fetch(new Request('https://api.test/termin' + (q || ''), form
      ? { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip }, body: new URLSearchParams(form) }
      : { headers: { 'CF-Connecting-IP': ip } }), env, ctx);
    await Promise.all(pending.splice(0));
    return { status: r.status, html: await r.text(), frame: r.headers.get('X-Frame-Options') };
  };
  const U = { Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' };
  const link = () => worker.fetch(new Request('https://api.test/fn/bookingLink', { method: 'POST', headers: { 'Content-Type': 'application/json', ...U }, body: '{}' }), env, ctx).then(r => r.json());
  // Standardmäßig aus
  ws.enabled_modules = undefined;
  assert.equal((await page('?k=' + key)).status, 404);
  assert.equal((await link()).enabled, false);
  ws.enabled_modules = JSON.stringify({ onlinetermin: true });
  // Werkstatt-Code im Link funktioniert nicht, nur der Schlüssel
  assert.equal((await page('?k=AL-T1')).status, 404);
  assert.equal((await page('?k=' + 'a'.repeat(24))).status, 404);
  const l = await link(); assert.equal(l.enabled, true); assert.ok(l.url.endsWith('/termin?k=' + key)); assert.ok(!l.url.includes('AL-T1'));
  // Tag wählen: Sonntage fehlen, ein Werktag in einer Woche
  const start = await page('?k=' + key); assert.equal(start.status, 200); assert.match(start.html, /Testwerkstatt GmbH/); assert.ok(!/<option value="\d{4}-\d{2}-\d{2}"[^>]*>So,/.test(start.html), 'kein Sonntag');
  let day = new Date(Date.now() + 7 * 86400_000); while (day.getUTCDay() === 0) day = new Date(day.getTime() + 86400_000);
  const date = day.toISOString().slice(0, 10);
  db.Appointment = db.Appointment.filter(x => !(x.workshop_code === 'AL-T1' && x.appointment_date === date)); // frische Ausgangslage für diesen Tag
  db.Appointment.push({ id: 'ap-busy', workshop_code: 'AL-T1', appointment_date: date, time_slot: '09:00', status: 'offen' });
  db.Appointment.push({ id: 'ap-other', workshop_code: 'AL-T2', appointment_date: date, time_slot: '10:00', status: 'offen' });
  const dayPage = await page(`?k=${key}&d=${date}`);
  assert.match(dayPage.html, /value="08:00"/); assert.ok(!dayPage.html.includes('value="09:00"'), 'vergebene Zeit fehlt'); assert.match(dayPage.html, /value="10:00"/, 'fremde Werkstatt blockiert nicht');
  assert.match(dayPage.html, /value="s:s1"/, 'eigene Dienstleistung wählbar');
  const base = { k: key, d: date, slot: '08:00', anliegen: 's:s1', name: 'Nina Neu', phone: '0171 1234567', email: 'Nina@Example.com', plate: 'ab-cd 12', vehicle: 'Skoda Octavia Combi', msg: 'Bremsen quietschen', consent: '1' };
  const n0 = db.Appointment.length; const m0 = mails.length;
  // Fehlerfälle legen nichts an
  for (const [bad, re] of [[{ consent: '' }, /Einwilligung/], [{ phone: '', email: '' }, /Telefon oder E-Mail/], [{ email: 'kaputt@' }, /E-Mail-Adresse/], [{ slot: '09:00' }, /nicht \(mehr\) frei/], [{ name: 'X' }, /Namen/]]) {
    const r = await page('', { ...base, ...bad }); assert.equal(r.status, 400); assert.match(r.html, re);
  }
  assert.match((await page('', { ...base, name: '<script>alert(1)</script>', consent: '' })).html, /&lt;script&gt;/, 'Eingaben werden maskiert');
  // Honeypot: Bot bekommt „Danke“, aber nichts wird gespeichert
  const bot = await page('', { ...base, website: 'http://spam' }); assert.equal(bot.status, 200); assert.equal(db.Appointment.length, n0); assert.equal(mails.length, m0);
  // Gültige Anfrage
  const ok = await page('', base, '10.0.0.2'); assert.equal(ok.status, 200, ok.html); assert.match(ok.html, /Vielen Dank, Nina Neu/);
  const a = db.Appointment.at(-1);
  assert.equal(a.workshop_code, 'AL-T1'); assert.equal(a.status, 'offen'); assert.equal(a.time_slot, '08:00'); assert.equal(a.appointment_date, date);
  assert.equal(a.service_id, 's1'); assert.equal(a.estimated_duration, 60); assert.equal(a.email, 'nina@example.com'); assert.equal(a.license_plate, 'AB-CD 12');
  assert.equal(a.vehicle_brand, 'Skoda'); assert.equal(a.vehicle_model, 'Octavia Combi'); assert.match(a.notes, /Neukunde/); assert.match(a.notes, /Bremsen quietschen/);
  { const o = db.Order.find(x => x.id === a.order_id); assert.ok(o, 'Auftrag aus Online-Buchung'); assert.equal(o.license_plate, 'AB-CD 12'); assert.equal(o.status, 'termin_geplant'); assert.match(o.description, /online gebucht[\s\S]*Bremsen quietschen/); assert.equal(a.customer_token, o.customer_token); assert.ok(!ok.html.includes(o.customer_token), 'kein Portal-Schlüssel auf der Seite');
    const items = (db.InvoiceItem || []).filter(x => x.order_id === o.id); assert.equal(items.length, db.Service.find(x => x.id === 's1').base_price != null ? 1 : 0);
    assert.equal(db.Order.filter(x => x.workshop_code === 'AL-T1' && String(x.description || '').includes('online gebucht')).length, 1, 'abgelehnte Eingaben erzeugen keinen Auftrag'); }
  assert.equal(mails.length, m0 + 2); assert.deepEqual(mails.slice(-2).map(m => m.to[0]).sort(), ['a@b.de', 'nina@example.com']);
  // Gleiche Uhrzeit ist danach weg
  const again = await page('', { ...base, name: 'Zweiter Kunde' }, '10.0.0.3'); assert.equal(again.status, 400); assert.match(again.html, /nicht \(mehr\) frei/);
  // Höchstens 5 Anfragen pro Stunde und Anschluss
  const slots = ['10:00', '10:30', '11:00', '11:30', '13:00', '13:30'];
  const res = []; for (const sl of slots) res.push((await page('', { ...base, slot: sl }, '10.0.0.9')).status);
  assert.deepEqual(res, [200, 200, 200, 200, 200, 400]);
  // Gesperrte Werkstatt → aus
  // (Sperre wirkt nach spätestens 30 s Zwischenspeicher; hier direkt über die frische Abfrage, weil der Zwischenspeicher noch „aus“ kennt)
  ws.is_active = false; assert.equal((await page('?k=' + key)).status, 404); ws.is_active = undefined;
  ws.enabled_modules = before;
});

await t('WhatsApp-Aktivierung: nur Admin, registrieren, Webhook, Vorlagen, Zuordnung; Fehler bleiben sichtbar', async () => {
  const kv = new Map();
  const PHOTOS = { get: async (k, o) => kv.has(k) ? (o && o.type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null, put: async (k, v) => { kv.set(k, v); }, delete: async k => { kv.delete(k); } };
  const E = { ...env, PHOTOS, WA_TOKEN: 'WA-TOKEN', WA_APP_SECRET: 'app-secret', ALLOWED_ORIGINS: env.ALLOWED_ORIGINS + ',https://autoleitwerk.base44.app' };
  const ws = db.Workshop.find(w => w.code === 'AL-T1'); const before = ws.enabled_modules; ws.enabled_modules = JSON.stringify({ onlinetermin: true });
  const fn = (body, tok = 'USER-ADMIN-xxxxxxxxxxxxxxxx', e = E) => worker.fetch(new Request('https://api.test/fn/waConfig', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://autoleitwerk.base44.app', Authorization: 'Bearer ' + tok }, body: JSON.stringify({ action: 'activate', ...body }) }), e, ctx).then(async r => ({ status: r.status, data: await r.json() }));
  const calls = []; let status = 'PENDING', failRegister = true, verify = '';
  globalThis.WA_META = async (u, init) => {
    const p = u.pathname.replace(/^\/v[\d.]+\//, ''); const m = init.method; calls.push(m + ' ' + p);
    const ok = x => new Response(JSON.stringify(x), { status: 200 });
    if (p === '900000001/phone_numbers') return ok({ data: [{ id: '2220002', display_phone_number: '+49 1520 0000000', verified_name: 'Test', status }] });
    if (p === '2220002/register') { assert.equal(JSON.parse(init.body).pin, '123456'); return failRegister ? new Response('{"error":{"message":"PIN falsch"}}', { status: 400 }) : ok({ success: true }); }
    if (p === '900000001/subscribed_apps') return ok({ success: true });
    if (p === 'app') return ok({ id: '555' });
    if (p === '555/subscriptions') { const f = new URLSearchParams(init.body); assert.equal(f.get('access_token'), '555|app-secret'); assert.equal(f.get('callback_url'), 'https://api.test/wa/webhook'); assert.equal(f.get('fields'), 'messages'); verify = f.get('verify_token'); return ok({ success: true }); }
    if (p === '900000001/message_templates' && m === 'GET') return ok({ data: [{ name: 'al_hu_erinnerung', status: 'APPROVED' }] });
    if (p === '900000001/message_templates') { const b = JSON.parse(init.body); assert.equal(b.name, 'al_service_erinnerung'); assert.ok(!/\}\}\s*$/.test(b.components[0].text) && !/^\{\{/.test(b.components[0].text)); assert.equal(b.components[0].example.body_text[0].length, 4); return ok({ status: 'PENDING' }); }
    throw new Error('unerwartet ' + m + ' ' + p);
  };
  try {
    const body = { workshop_code: 'al-t1', waba_id: '900000001', pin: '123456' };
    assert.equal((await fn(body, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).status, 403);
    assert.equal((await fn(body, undefined, { ...E, WA_APP_SECRET: undefined })).status, 503);
    assert.equal((await fn({ ...body, pin: '' })).status, 400, 'PIN nötig');
    assert.equal((await fn({ ...body, phone_number_id: '9999999' })).status, 400, 'fremde Nummer');
    // Registrierung scheitert → Rest läuft, aber keine Zuordnung
    let r = await fn(body);
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.ok, false); assert.equal(r.data.steps[0].detail, 'PIN falsch');
    assert.equal(kv.has('wa:cfg:AL-T1'), false);
    failRegister = false; r = await fn(body);
    assert.equal(r.data.ok, true, JSON.stringify(r.data)); assert.equal(r.data.steps.length, 5);
    assert.equal(JSON.parse(kv.get('wa:pn:2220002')), 'AL-T1');
    assert.deepEqual(JSON.parse(ws.enabled_modules), { onlinetermin: true, whatsapp: true });
    assert.ok(![...kv.values()].some(v => v.includes('123456')), 'PIN nicht gespeichert');
    // abgeleitetes Bestätigungs-Wort passt zum Webhook
    assert.ok(verify.length >= 32);
    const v = await worker.fetch(new Request('https://api.test/wa/webhook?hub.mode=subscribe&hub.challenge=7&hub.verify_token=' + verify), E, ctx);
    assert.equal(v.status, 200);
    // schon verbunden → nicht erneut registrieren
    status = 'CONNECTED'; calls.length = 0; r = await fn({ ...body, pin: '' });
    assert.equal(r.data.ok, true); assert.ok(!calls.some(c => c.endsWith('/register')));
    assert.equal((await fn({ ...body, workshop_code: 'AL-T2' })).status, db.Workshop.some(w => w.code === 'AL-T2') ? 409 : 404);
  } finally { delete globalThis.WA_META; ws.enabled_modules = before; }
});

await t('WhatsApp-Assistent: Webhook-Signatur, Zuordnung, Auftragsstand nur eigene Nummer, Termin, Übergabe, STOP, Erinnerungen', async () => {
  const E = { ...env, WA_TOKEN: 'WA-TOKEN', WA_APP_SECRET: 'app-secret', WA_VERIFY_TOKEN: 'verify-me', ALLOWED_ORIGINS: env.ALLOWED_ORIGINS + ',https://autoleitwerk.base44.app' };
  const ws = db.Workshop.find(w => w.code === 'AL-T1'); const before = ws.enabled_modules;
  globalThis.WA_SENT = [];
  const hook = async (payload, sig) => {
    const raw = JSON.stringify(payload);
    const r = await worker.fetch(new Request('https://api.test/wa/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + (sig || createHmac('sha256', 'app-secret').update(raw).digest('hex')) }, body: raw }), E, ctx);
    await Promise.all(pending.splice(0));
    return r.status;
  };
  let mid = 0;
  const msg = (text, from = '491715550001', pn = '1110001') => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { metadata: { phone_number_id: pn }, contacts: [{ wa_id: from, profile: { name: 'Kunde A' } }], messages: [{ id: 'wamid.in' + (++mid), from, type: 'text', text: { body: text } }] } }] }] });
  const texts = () => WA_SENT.filter(x => x.body.type === 'text' || x.body.type === 'interactive').map(x => x.body.type === 'text' ? x.body.text.body : x.body.interactive.body.text);
  const fn = (name, body, tok) => worker.fetch(new Request('https://api.test/fn/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://autoleitwerk.base44.app', Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }), E, ctx).then(async r => ({ status: r.status, data: await r.json() }));
  // Webhook-Bestätigung
  const v = await worker.fetch(new Request('https://api.test/wa/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=4711'), E, ctx);
  assert.equal(v.status, 200); assert.equal(await v.text(), '4711');
  assert.equal((await worker.fetch(new Request('https://api.test/wa/webhook?hub.mode=subscribe&hub.verify_token=falsch&hub.challenge=1'), E, ctx)).status, 403);
  // Falsche Signatur
  assert.equal(await hook(msg('Hallo'), 'a'.repeat(64)), 401);
  // Nummer noch keiner Werkstatt zugeordnet → keine Antwort
  assert.equal(await hook(msg('Hallo')), 200); assert.equal(texts().length, 0);
  // Zuordnen nur als Plattform-Admin
  assert.equal((await fn('waConfig', { workshop_code: 'AL-T1', phone_number_id: '1110001' }, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).status, 403);
  const c = await fn('waConfig', { workshop_code: 'AL-T1', phone_number_id: '1110001', display_phone: '+49 6021 123' }, 'USER-ADMIN-xxxxxxxxxxxxxxxx');
  assert.equal(c.status, 200, JSON.stringify(c.data)); assert.equal(c.data.config.templates.hu, 'al_hu_erinnerung');
  assert.equal((await fn('waConfig', { workshop_code: 'AL-T2', phone_number_id: '1110001' }, 'USER-ADMIN-xxxxxxxxxxxxxxxx')).status, 409, 'Nummer nur einmal');
  // Modul aus → keine Antwort
  ws.enabled_modules = undefined;
  await hook(msg('Hallo')); assert.equal(texts().length, 0);
  ws.enabled_modules = JSON.stringify({ whatsapp: true });
  assert.equal((await fn('waStatus', {}, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).data.ready, true);
  // Daten: Kunde mit dieser Nummer, ein eigener und ein fremder Auftrag
  db.Customer = [...(db.Customer || []).filter(x => !String(x.id).startsWith('cwa')),
    { id: 'cwa1', workshop_code: 'AL-T1', name: 'Kunde A', mobile: '0171 5550001', email: 'kunde@example.com', marketing_consent: true },
    { id: 'cwa2', workshop_code: 'AL-T1', name: 'Ohne Einwilligung', mobile: '0171 5550002', marketing_consent: false }];
  db.Order.push({ id: 'owa1', workshop_code: 'AL-T1', customer_name: 'Kunde A', phone: '+49 171 5550001', license_plate: 'AB-WA-1', vehicle_brand: 'VW', vehicle_model: 'Golf', status: 'reparatur_laeuft', estimated_completion_text: 'heute 16 Uhr' });
  db.Order.push({ id: 'owa2', workshop_code: 'AL-T2', customer_name: 'Fremd', phone: '0171 5550001', license_plate: 'XX-FREMD-9', status: 'abholbereit' });
  let prompts = [];
  env.AI = E.AI = { async run(model, input) {
    const sys = input.messages[0].content; prompts.push(sys); const last = input.messages.at(-1).content;
    if (/kaputt/.test(last)) throw new Error('upstream 500');
    if (/Stand/.test(last)) return { response: '{"reply":"Ihr VW Golf (AB-WA-1) ist in Reparatur, voraussichtlich heute 16 Uhr fertig.","action":"none"}' };
    if (/Mensch/.test(last)) return { response: '{"reply":"Ich gebe Sie an das Team weiter.","action":"handoff","reason":"Kunde will Mitarbeiter"}' };
    if (/belegt/.test(last)) return { response: '{"reply":"Eingetragen!","action":"book","date":"2000-01-01","time":"08:00","name":"Kunde A"}' };
    if (/passt/.test(last)) { const m = sys.match(/- (\d{4}-\d{2}-\d{2}) \([^)]*\): (\d{2}:\d{2})/); return { response: JSON.stringify({ reply: 'Eingetragen!', action: 'book', date: m[1], time: m[2], anliegen: 'Ölwechsel', name: 'Kunde A' }) }; }
    return { response: '{"reply":"Gern, wie kann ich helfen?","action":"none"}' };
  } };
  const tap = (id, from) => { const p = msg('x', from); p.entry[0].changes[0].value.messages[0] = { id: 'wamid.tap' + (++mid), from: from || '491715550001', type: 'interactive', interactive: { list_reply: { id, title: id } } }; return hook(p); };
  await hook(msg('Was ist der Stand bei meinem Auto?'));
  assert.match(texts().at(-1), /in Reparatur/); assert.match(texts().at(-1), /^Hallo! Ich bin Alex, der digitale Assistent \(KI\)/, 'KI wird offengelegt');
  await hook(msg('Danke')); assert.ok(!/digitale Assistent/.test(texts().at(-1)), 'nur beim ersten Mal');
  assert.match(prompts.at(-1), /AB-WA-1/); assert.ok(!prompts.at(-1).includes('XX-FREMD-9'), 'fremde Werkstatt bleibt draußen');
  assert.match(prompts.at(-1), /Freie Termine/); assert.match(prompts.at(-1), /Inspektion/, 'Leistungen im Wissen');
  // Unbekannte Nummer sieht keinen Auftrag
  await hook(msg('Stand?', '491709999999'));
  assert.ok(!prompts.at(-1).includes('AB-WA-1'));
  // Doppelte Zustellung → nur eine Antwort
  const dup = msg('Hallo'); const n0 = texts().length; await hook(dup); await hook(dup); assert.equal(texts().length, n0 + 1);
  // Termin: nicht freier Termin wird nicht eingetragen
  const a0 = db.Appointment.length;
  await hook(msg('Der Termin der belegt ist')); assert.equal(db.Appointment.length, a0); assert.match(texts().at(-1), /nicht frei/);
  // Termin bestätigt → Anfrage im Dashboard + Mail an Werkstatt
  const m0 = mails.length;
  await hook(msg('Ja, das passt'));
  assert.equal(db.Appointment.length, a0, 'erst bestätigen lassen'); assert.match(texts().at(-1), /VW Golf · AB-WA-1/); await tap('confirm');
  const ap = db.Appointment.at(-1);
  assert.equal(db.Appointment.length, a0 + 1); assert.equal(ap.workshop_code, 'AL-T1'); assert.equal(ap.phone, '+491715550001'); assert.equal(ap.status, 'offen'); assert.equal(ap.notification_channel, 'whatsapp'); assert.equal(ap.customer_id, 'cwa1');
  assert.match(texts().at(-1), /Terminanfrage für .* ist eingetragen/); assert.equal(mails.length, m0 + 1); assert.equal(mails.at(-1).to[0], 'a@b.de');
  { const o = db.Order.find(x => x.id === ap.order_id); assert.ok(o, 'Auftrag automatisch angelegt'); assert.equal(o.workshop_code, 'AL-T1'); assert.equal(o.license_plate, 'AB-WA-1'); assert.equal(o.customer_name, ap.customer_name); assert.equal(o.customer_id, 'cwa1');
    assert.match(o.order_number, /^\d{4}$/); assert.match(o.customer_token, /^wf-[a-f0-9]{20}$/); assert.equal(o.status, 'termin_geplant'); assert.match(o.description, /^Termin: \w\w, \d\d\.\d\d\.\d{4}, \d\d:\d\d Uhr – .*über WhatsApp/); assert.equal(db.Order.filter(x => x.customer_token === o.customer_token).length, 1);
    await tap('status'); assert.match(texts().at(-1), /Termin am .* um .* Uhr angefragt/); 
    // Abgesagt → geplanter Auftrag samt Aufgaben fällt weg; abgeschlossen → angenommen
    const mdb = { list: async (e, q) => (db[e] || []).filter(x => Object.entries(q || {}).every(([k, v]) => x[k] === v)),
      remove: async (e, id) => { db[e] = db[e].filter(x => x.id !== id); }, update: async (e, id, v) => Object.assign(db[e].find(x => x.id === id), v) };
    db.OrderTask = db.OrderTask || []; db.OrderTask.push({ id: 'tp1', order_id: o.id, workshop_code: 'AL-T1', title: 'x', status: 'offen' });
    assert.deepEqual(await reconcilePlanned(mdb), { removed: 0, accepted: 0 });
    ap.status = 'storniert'; assert.deepEqual(await reconcilePlanned(mdb), { removed: 1, accepted: 0 });
    assert.ok(!db.Order.some(x => x.id === o.id)); assert.ok(!db.OrderTask.some(x => x.id === 'tp1'));
    db.Order.push({ id: 'op-keep', workshop_code: 'AL-T1', status: 'termin_geplant', invoice_number: 'R-1' }, { id: 'op-done', workshop_code: 'AL-T1', status: 'termin_geplant' }, { id: 'op-manual', workshop_code: 'AL-T1', status: 'termin_geplant' });
    db.Appointment.push({ id: 'apk', workshop_code: 'AL-T1', order_id: 'op-keep', status: 'storniert' }, { id: 'apd', workshop_code: 'AL-T1', order_id: 'op-done', status: 'abgeschlossen' });
    assert.deepEqual(await reconcilePlanned(mdb), { removed: 0, accepted: 1 });
    assert.ok(db.Order.some(x => x.id === 'op-keep'), 'mit Rechnung bleibt'); assert.ok(db.Order.some(x => x.id === 'op-manual'), 'ohne Termin bleibt');
    assert.equal(db.Order.find(x => x.id === 'op-done').status, 'fahrzeug_angenommen');
    db.Order = db.Order.filter(x => !x.id.startsWith('op-')); db.Appointment = db.Appointment.filter(x => !['apk', 'apd'].includes(x.id)); ap.status = 'offen'; }
  assert.equal(ap.license_plate, 'AB-WA-1'); assert.equal(ap.vehicle_brand, 'VW');
  // Übergabe an das Team → Mail mit Verlauf (höchstens einmal in 2 Stunden)
  await hook(msg('Ich will einen Mensch sprechen')); assert.equal(mails.length, m0 + 2); assert.match(mails.at(-1).subject, /braucht Ihr Team/);
  await hook(msg('Mensch bitte!')); assert.equal(mails.length, m0 + 2, 'keine Mail-Flut');
  // KI fällt aus → freundliche Antwort, kein Absturz
  await hook(msg('kaputt', '491709999998')); assert.match(texts().at(-1), /an das Team .* weitergegeben/);
  // Erinnerungen per WhatsApp: nur mit Einwilligung und Nummer
  const soon = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  db.Vehicle = [...(db.Vehicle || []).filter(x => !String(x.id).startsWith('vwa')),
    { id: 'vwa1', workshop_code: 'AL-T1', license_plate: 'AB-WA-1', customer_id: 'cwa1', vehicle_brand: 'VW', vehicle_model: 'Golf', tuv_next_date: soon },
    { id: 'vwa2', workshop_code: 'AL-T1', license_plate: 'AB-WA-2', customer_id: 'cwa2', tuv_next_date: soon }];
  const pv = await fn('waReminder', { kind: 'hu', days: 30 }, 'USER-AL-T1-xxxxxxxxxxxxxxxx');
  assert.equal(pv.status, 200, JSON.stringify(pv.data));
  const st = Object.fromEntries(pv.data.items.map(i => [i.license_plate, i.status]));
  assert.equal(st['AB-WA-1'], 'bereit'); assert.equal(st['AB-WA-2'], 'keine_einwilligung');
  const s0 = WA_SENT.length;
  const sent = await fn('waReminder', { kind: 'hu', days: 30, action: 'send' }, 'USER-AL-T1-xxxxxxxxxxxxxxxx');
  assert.equal(sent.data.sent, 1); const tpl = WA_SENT.at(-1).body;
  assert.equal(WA_SENT.length, s0 + 1); assert.equal(tpl.type, 'template'); assert.equal(tpl.template.name, 'al_hu_erinnerung'); assert.equal(tpl.to, '491715550001');
  assert.deepEqual(tpl.template.components[0].parameters.map(p => p.text).slice(0, 2), ['Kunde A', 'AB-WA-1']);
  assert.equal((await fn('waReminder', { kind: 'hu', days: 30 }, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).data.items.find(i => i.license_plate === 'AB-WA-1').status, 'bereits_erinnert');
  // Begrüßung: Werkstattname, Alex, Menü – ohne KI
  const last = () => WA_SENT.filter(x => x.body.type === 'text' || x.body.type === 'interactive').at(-1).body;
  assert.equal((await fn('waStatus', { action: 'save', offer: 'Wintercheck 29 €', hours: 'Mo-Fr 8-17 Uhr' }, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).data.offer, 'Wintercheck 29 €');
  const pc = prompts.length, NEU = '491708880001';
  await hook(msg('Hallo!', NEU));
  assert.equal(prompts.length, pc, 'Begrüßung braucht keine KI');
  assert.match(texts().at(-1), /Willkommen bei .+\nIch bin Alex/); assert.match(texts().at(-1), /Wintercheck 29 €/); assert.equal(last().interactive.type, 'list');
  assert.deepEqual(last().interactive.action.sections[0].rows.map(r => r.id), ['book', 'prices', 'offers', 'status', 'info', 'team']);
  for (const r of last().interactive.action.sections[0].rows) assert.ok(r.title.length <= 24);
  await tap('offers', NEU); assert.match(texts().at(-1), /Wintercheck/);
  await tap('prices', NEU); assert.match(texts().at(-1), /Inspektion/);
  await tap('info', NEU); assert.match(texts().at(-1), /Mo-Fr 8-17 Uhr/);
  // Geführte Buchung: Leistung → Tag → Uhrzeit → Name → Kennzeichen → bestätigen
  const rows = () => last().interactive.action.sections[0].rows;
  const b0 = db.Appointment.length;
  await tap('book', NEU); assert.ok(rows().some(r => r.id === 'svc:other'));
  const svc = rows()[0].id; await tap(svc, NEU); const day = rows()[0].id; assert.match(day, /^day:/);
  await tap(day, NEU); const time = rows()[0].id; assert.match(time, /^time:/);
  await tap(time, NEU); assert.match(texts().at(-1), /Namen/);
  await hook(msg('Nina Neu', NEU)); assert.match(texts().at(-1), /Marke und Modell/);
  await hook(msg('Skoda', NEU)); assert.match(texts().at(-1), /welches Modell/);
  await hook(msg('Octavia', NEU)); assert.match(texts().at(-1), /Kennzeichen/);
  await hook(msg('AB-CD 12', NEU)); assert.match(texts().at(-1), /Bitte kurz prüfen/); assert.match(texts().at(-1), /Skoda Octavia · AB-CD 12/);
  assert.equal(db.Appointment.length, b0, 'erst nach Bestätigung');
  await tap('confirm', NEU);
  const g = db.Appointment.at(-1);
  assert.equal(db.Appointment.length, b0 + 1); assert.equal(g.customer_name, 'Nina Neu'); assert.equal(g.license_plate, 'AB-CD 12'); assert.equal(g.vehicle_brand, 'Skoda'); assert.equal(g.vehicle_model, 'Octavia'); assert.match(g.notes, /nicht in der Kundenkartei/); assert.equal(g.appointment_date, day.slice(4)); assert.equal(g.time_slot, time.slice(5)); assert.equal(g.status, 'offen'); assert.ok(g.service_id);
  await tap('confirm', NEU); assert.equal(db.Appointment.length, b0 + 1, 'alter Button bucht nicht doppelt');
  await hook(msg('abbrechen', NEU)); assert.match(texts().at(-1), /nichts eingetragen/);
  // Ein bekanntes Fahrzeug → keine Auswahl; über „Ändern“ ein anderes angeben
  await tap('book', NEU); await tap('svc:other', NEU); await tap(rows()[0].id, NEU); await tap(rows()[0].id, NEU);
  assert.match(texts().at(-1), /Skoda Octavia · AB-CD 12/);
  await tap('edit', NEU); await tap('chcar', NEU); assert.match(texts().at(-1), /Marke und Modell/);
  await hook(msg('Mercedes Benz A 180, AB-XY 99', NEU)); assert.match(texts().at(-1), /Mercedes Benz A 180 · AB-XY 99/); await tap('confirm', NEU);
  // Mehrere eigene Fahrzeuge → Auswahl
  await tap('book', NEU); await tap('svc:other', NEU); await tap(rows()[0].id, NEU); await tap(rows()[0].id, NEU);
  assert.deepEqual(rows().map(r => r.id), ['veh:0', 'veh:1', 'veh:new']); await tap('cancel', NEU);
  // Erst nur das Kennzeichen → Marke/Modell wird nachgefragt, Kennzeichen bleibt
  await tap('book', NEU); await tap('svc:other', NEU); await tap(rows()[0].id, NEU); await tap(rows()[0].id, NEU); await tap('veh:new', NEU);
  await hook(msg('AB-ZZ-77', NEU)); assert.match(texts().at(-1), /Marke und welches Modell/);
  await hook(msg('Opel Corsa', NEU)); assert.match(texts().at(-1), /Opel Corsa · AB-ZZ-77/); await tap('cancel', NEU);
  // Datenschutz: dieselbe Nummer bei einem fremden Auftrag oder Fahrzeug gibt nichts preis
  { const saved = { c: db.Customer.length, o: db.Order.length, a: db.Appointment.length };
    const P = '491707770001', N = '01707770001';
    db.Customer.push({ id: 'cp1', workshop_code: 'AL-T1', name: 'Erik Eigen', mobile: N }, { id: 'cp2', workshop_code: 'AL-T1', name: 'Fritz Fremd', mobile: '01700000009' });
    db.Order.push({ id: 'op1', workshop_code: 'AL-T1', customer_name: 'Sascha Anders', phone: N, license_plate: 'GE-HE 1', vehicle_brand: 'BMW', vehicle_model: '116i', status: 'reparatur_laeuft' },
      { id: 'op2', workshop_code: 'AL-T1', customer_name: 'Erik Eigen', customer_id: 'cp2', phone: N, license_plate: 'GE-HE 2', vehicle_brand: 'Audi', vehicle_model: 'A3', status: 'abholbereit' },
      { id: 'op3', workshop_code: 'AL-T1', customer_name: 'Eigen, Erik', phone: N, license_plate: 'EI-GE 3', vehicle_brand: 'Seat', vehicle_model: 'Leon', status: 'abholbereit' });
    db.Appointment.push({ id: 'ap1', workshop_code: 'AL-T1', customer_name: 'Erik Eigen', phone: '+' + P, license_plate: 'GE-HE 1', vehicle_brand: 'BMW', vehicle_model: '116i', appointment_date: '2001-01-01', status: 'offen' });
    const secret = /GE-HE|Sascha|Anders|BMW|Audi|Fritz/;
    const from = () => WA_SENT.length; let n = from(); const pi = prompts.length;
    await hook(msg('Hallo', P)); await tap('status', P); assert.match(texts().at(-1), /EI-GE 3/);
    await tap('book', P); await tap('svc:other', P); await tap(rows()[0].id, P); await tap(rows()[0].id, P);
    assert.match(texts().at(-1), /Seat Leon · EI-GE 3/); await tap('cancel', P); await hook(msg('Was ist der Stand?', P));
    assert.ok(!secret.test(JSON.stringify(WA_SENT.slice(n).filter(x => x.body.to === P))), 'keine fremden Daten in Antworten');
    assert.ok(prompts.length > pi && !/GE-HE|Sascha|Audi/.test(prompts.at(-1)), 'keine fremden Daten an die KI');
    // Zwei verschiedene Namen unter einer Nummer → gar nichts
    db.Customer.push({ id: 'cp3', workshop_code: 'AL-T1', name: 'Zweite Person', phone: N }); n = from();
    await hook(msg('Hallo', P)); await tap('status', P); assert.match(texts().at(-1), /keinen offenen Auftrag/);
    assert.ok(!/Erik|EI-GE|Seat|Zweite/.test(JSON.stringify(WA_SENT.slice(n).filter(x => x.body.to === P))));
    // Unbekannte Nummer mit zwei Namen in Aufträgen → ebenfalls nichts
    const U = '491707770002'; db.Order.push({ id: 'ou1', workshop_code: 'AL-T1', customer_name: 'Uwe Eins', phone: '01707770002', license_plate: 'UW-E 1', status: 'abholbereit' }, { id: 'ou2', workshop_code: 'AL-T1', customer_name: 'Vera Zwei', phone: '01707770002', license_plate: 'VE-RA 2', status: 'abholbereit' });
    n = from(); await hook(msg('Hallo', U)); await tap('status', U); assert.ok(!/Uwe|Vera|UW-E|VE-RA/.test(JSON.stringify(WA_SENT.slice(n).filter(x => x.body.to === U))));
    db.Customer.length = saved.c; db.Order.length = saved.o; db.Appointment.length = saved.a; }
  // Gesprächsstand im Durable Object: schreiben, lesen, Löschfrist
  { const mem = new Map(); let alarm = 0;
    const o = new WaChat({ storage: { get: async k => mem.get(k), put: async (k, v) => { mem.set(k, v); }, setAlarm: async t => { alarm = t; }, deleteAll: async () => mem.clear() } });
    const objs = new Map(); env.WA_CHAT = E.WA_CHAT = { idFromName: n => n, get: n => { if (!objs.has(n)) objs.set(n, new WaChat({ storage: (m => ({ get: async k => m.get(k), put: async (k, v) => { m.set(k, v); }, setAlarm: async () => {}, deleteAll: async () => m.clear() }))(new Map()) })); return { fetch: (u, i) => objs.get(n).fetch(new Request(u, i)) }; } };
    await tap('book', '491708880002'); await tap(rows()[0].id, '491708880002'); const dd = rows()[0].id; await tap(dd, '491708880002'); await tap(rows()[0].id, '491708880002');
    assert.match(texts().at(-1), /Namen/, 'Auswahl bleibt erhalten'); assert.equal(objs.size, 1);
    await o.fetch(new Request('https://chat/', { method: 'PUT', body: '{"msgs":[]}' })); assert.ok(alarm > Date.now() + 29 * 864e5); await o.alarm(); assert.equal(mem.size, 0);
    delete env.WA_CHAT; delete E.WA_CHAT; }
  // KI-Antwort ohne JSON wird als Text genutzt, statt weiterzuleiten
  const keep = E.AI; env.AI = E.AI = { async run() { return { response: 'Ja, wir prüfen auch Ihre Batterie.' }; } };
  const mb = mails.length; await hook(msg('Prüft ihr Batterien?', NEU)); assert.match(texts().at(-1), /Batterie/); assert.equal(mails.length, mb); env.AI = E.AI = keep;
  // Frei getippte Terminwünsche: sofort und ohne KI
  { const Q = '491708880077', pq = prompts.length, real = Date.now;
    const btn = () => last().interactive.action.buttons.map(b => b.reply);
    const day = n => { let x = new Date(Date.now() + n * 864e5); while (x.getUTCDay() !== 3) x = new Date(x.getTime() + 864e5); return x.toISOString().slice(0, 10); };
    const wed = day(7), de = i => `${i.slice(8)}.${i.slice(5, 7)}.${i.slice(2, 4)}`;
    const nextYear = new Date().getUTCFullYear() + 1;
    await hook(msg(`Buch mal ein Termin am Dienstag den 31.11.${nextYear} um 15 Uhr für Inspektion`, Q));
    assert.match(texts().at(-1), /gibt es nicht – der November hat nur 30 Tage/); assert.ok(!/geschlossen/.test(texts().at(-1)));
    await tap('cancel', Q);
    await hook(msg('Ich will einen Termin zur Inspektion, 31.11. um 15 Uhr', Q)); assert.match(texts().at(-1), /gibt es nicht/);
    await hook(msg(`${de(wed)}*`, Q)); assert.match(texts().at(-1), /Namen/, 'Leistung und Uhrzeit 15:00 bleiben erhalten');
    await hook(msg('Tim Test', Q)); await hook(msg('VW Polo, AB-TT 1', Q)); assert.match(texts().at(-1), /15:00 Uhr/); assert.match(texts().at(-1), /Inspektion/);
    await tap('cancel', Q);
    await hook(msg(`Mittwoch ${de(wed)} 14:35 Inspektion`, Q));
    assert.match(texts().at(-1), /Um 14:35 Uhr vergeben wir keine Termine/); assert.match(texts().at(-1), /14:30 Uhr/); assert.match(btn()[0].id, new RegExp(`^slot:${wed}\\|14:30$`));
    for (const b of btn()) assert.ok(b.title.length <= 20, b.title);
    await hook(msg('Wann ist der nächste zu dem Datum?', Q)); assert.match(texts().at(-1), /Am nächsten passen/); assert.match(texts().at(-1), /14:30 Uhr/);
    await tap(btn()[0].id, Q); assert.match(texts().at(-1), /Namen/);
    await tap('cancel', Q);
    await hook(msg('Ich brauche einen Termin für eine Inspektion', Q)); assert.equal(last().interactive.type, 'list'); assert.match(texts().at(-1), /an welchem Tag/);
    await tap('cancel', Q);
    // Reifenwechsel „für morgen“ mit Fahrzeug, Uhrzeit mit Komma, Mittagspause
    await hook(msg(`Ich brauch eine Inspektion für ${de(wed)} bmw 116d e85`, Q)); assert.match(texts().at(-1), /Welche Uhrzeit/);
    await hook(msg('12,30uhr', Q)); assert.match(texts().at(-1), /Um 12:30 Uhr vergeben wir keine Termine – online buchbar sind 08:00–11:30 und 13:00–15:30/); assert.match(texts().at(-1), /11:30 Uhr/); assert.match(texts().at(-1), /13:00 Uhr/);
    await hook(msg(`${de(wed)} 13,00`, Q)); assert.match(texts().at(-1), /Namen/);
    await hook(msg('Tim Test', Q)); assert.match(texts().at(-1), /Kennzeichen/, 'Fahrzeug aus der ersten Nachricht übernommen');
    await hook(msg('AB-TT 2', Q)); assert.match(texts().at(-1), /BMW 116d E85 · AB-TT 2/); assert.match(texts().at(-1), /13:00 Uhr/);
    // KI-Ausfall mitten in der Buchung → Schritt wiederholen statt ans Team
    { const keepAi = E.AI; env.AI = E.AI = { async run() { throw new Error('aus'); } }; const n = mails.length;
      await hook(msg('blubb blubb?', Q)); assert.match(texts().at(-1), /Bitte kurz prüfen/); assert.equal(mails.length, n); env.AI = E.AI = keepAi; }
    await tap('cancel', Q);
    assert.equal(prompts.length, pq, 'Terminwünsche brauchen keine KI');
    // Fragen mit Zeitangabe bleiben Sache der KI
    await hook(msg('Mein Auto macht seit Montag komische Geräusche beim Bremsen, was kann das sein?', Q));
    await hook(msg('Danke, bis morgen', Q));
    assert.equal(prompts.length, pq + 2); }
  // Uhrzeit ohne Zusammenhang: darauf eingehen
  { const n = texts().length; await hook(msg('12,30', '491708880099'));
    assert.match(texts()[n], /Um 12:30 Uhr vergeben wir keine Termine/); assert.match(texts().at(-1), /Worum geht es/); }
  // Langsames erstes Modell: das zweite springt ein
  { const keepAi = E.AI; env.AI = E.AI = { run: m => m.includes('llama') ? new Promise(() => {}) : Promise.resolve({ response: '{"reply":"Vom Ersatzmodell","action":"none"}' }) };
    await hook(msg('Erzählt mir etwas über Zündkerzen?', '491708880098')); assert.match(texts().at(-1), /Vom Ersatzmodell/); env.AI = E.AI = keepAi; }
  // Hängt oder scheitert die Verarbeitung, kommt trotzdem eine Nachricht
  { const keepAi = E.AI; env.AI = E.AI = { run: () => new Promise(() => {}) }; env.WA_DEADLINE_MS = E.WA_DEADLINE_MS = '60';
    const n = texts().length; await hook(msg('Erzählt mir etwas über Zahnriemen?', '491708880088'));
    assert.equal(texts().length, n + 1); assert.match(texts().at(-1), /noch einmal/);
    env.AI = E.AI = keepAi; delete env.WA_DEADLINE_MS; delete E.WA_DEADLINE_MS; }
  // STOP → abgemeldet, Einwilligung entfernt
  await hook(msg('STOP'));
  assert.match(texts().at(-1), /keine Erinnerungen mehr/); assert.equal(db.Customer.find(x => x.id === 'cwa1').marketing_consent, false);
  assert.ok(db.ReminderLog.some(l => l.kind === 'wa_optout' && l.phone === '491715550001'));
  db.ReminderLog = db.ReminderLog.filter(l => !(l.channel === 'whatsapp' && l.kind === 'hu')); db.Customer.find(x => x.id === 'cwa1').marketing_consent = true;
  assert.equal((await fn('waReminder', { kind: 'hu', days: 30 }, 'USER-AL-T1-xxxxxxxxxxxxxxxx')).data.items.find(i => i.license_plate === 'AB-WA-1').status, 'abgemeldet', 'STOP gilt auch bei späterer Einwilligung, bis die Werkstatt es zurücknimmt');
  ws.enabled_modules = before; delete env.AI;
});

await t('Belege per WhatsApp: nur verbundene Nummern, Tarif, Foto/PDF, Doppelung, Zahlung nur eindeutig, Abmelden', async () => {
  const stored = new Map();
  const E = { ...env, WA_TOKEN: 'WA-TOKEN', WA_APP_SECRET: 'app-secret', RECEIPT_WA_NUMBER: '4915200000000', ALLOWED_ORIGINS: env.ALLOWED_ORIGINS + ',https://autoleitwerk.base44.app' };
  const objs = new Map();
  E.WA_CHAT = { idFromName: n => n, get: n => { if (!objs.has(n)) { const m = new Map(); objs.set(n, new WaChat({ storage: { get: async k => m.get(k), put: async (k, v) => { m.set(k, v); }, setAlarm: async () => {}, deleteAll: async () => m.clear() } })); } const o = objs.get(n); return { fetch: (u, i) => o.fetch(new Request(u, i)) }; } };
  const ws = db.Workshop.find(w => w.code === 'AL-T1'); const before = { ...ws };
  Object.assign(ws, { plan: 'start', subscription_status: 'active', enabled_modules: undefined });
  db.ExpenseReceipt = (db.ExpenseReceipt || []).filter(x => x.workshop_code !== 'AL-T1');
  db.BankTransaction = [
    { id: 'bt1', workshop_code: 'AL-T1', booking_date: '2026-03-12', amount: -119, counterparty: 'Teile Wagner', purpose: 'RE 2026-7781', status: 'offen' },
    { id: 'bt2', workshop_code: 'AL-T2', booking_date: '2026-03-12', amount: -119, counterparty: 'Teile Wagner', purpose: 'RE 2026-7781', status: 'offen' },
    { id: 'bt3', workshop_code: 'AL-T1', booking_date: '2026-03-11', amount: -50, counterparty: 'Kraus', purpose: 'Abschlag', status: 'offen' },
    { id: 'bt4', workshop_code: 'AL-T1', booking_date: '2026-03-13', amount: -50, counterparty: 'Kraus', purpose: 'Abschlag', status: 'offen' }];
  let scan = { lieferant: 'Teile Wagner GmbH', belegnummer: '2026-7781', datum: '2026-03-10', brutto: 119, netto: 100, mwst: 19, mwst_satz: 19, kategorie: 'Ersatzteile' };
  E.AI = { run: async () => ({ response: JSON.stringify(scan) }), toMarkdown: async () => [{ data: 'Rechnung Kraus Nr. K-100234 vom 10.03.2026 Gesamtbetrag 50,00 EUR inkl. MwSt' }] };
  const oldAI = env.AI; env.AI = E.AI;
  const realFetch = globalThis.fetch; const sent = []; let file = { type: 'image/jpeg', bytes: new Uint8Array([1, 2, 3, 4]) };
  globalThis.fetch = async (u, i) => {
    const s = String(u && u.url || u);
    if (/graph\.facebook\.com.*\/messages$/.test(s)) { const b = JSON.parse(i.body); if (b.type) sent.push(b); return Response.json({ messages: [{ id: 'x' }] }); }
    if (/graph\.facebook\.com.*MEDIA/.test(s) && (i.method || 'GET') !== 'GET') return Response.json({ error: { message: 'Unsupported post request' } }, { status: 400 });
    if (/graph\.facebook\.com.*MEDIA/.test(s)) return Response.json({ url: 'https://lookaside.fbsbx.com/m', mime_type: file.type, file_size: file.bytes.length });
    if (s === 'https://lookaside.fbsbx.com/m') return new Response(file.bytes);
    return realFetch(u, i);
  };
  try {
    let n = 0;
    const hook = async (message, from = '491715559999', display = '49 1520 0000000') => {
      const raw = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '9990001', display_phone_number: display }, messages: [{ id: 'wamid.r' + (++n), from, ...message }] } }] }] });
      const rr = await worker.fetch(new Request('https://api.test/wa/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex') }, body: raw }), E, ctx);
      await Promise.all(pending.splice(0));
    };
    const say = body => ({ type: 'text', text: { body } });
    const image = { type: 'image', image: { id: 'MEDIA1' } };
    const fn = (body, tok = 'USER-AL-T1-xxxxxxxxxxxxxxxx') => worker.fetch(new Request('https://api.test/fn/waBelege', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://autoleitwerk.base44.app', Authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }), E, ctx).then(async r => ({ status: r.status, data: await r.json() }));
    const reactions = () => sent.filter(x => x.type === 'reaction').map(x => x.reaction.emoji);
    const mine = () => db.ExpenseReceipt.filter(x => x.workshop_code === 'AL-T1');
    // Tarif Start: kein Link
    assert.equal((await fn({ action: 'link' })).status, 403);
    ws.plan = 'professional';
    const viaStatus = await worker.fetch(new Request('https://api.test/fn/waStatus', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://autoleitwerk.base44.app', Authorization: 'Bearer USER-AL-T1-xxxxxxxxxxxxxxxx' }, body: JSON.stringify({ belege: 'status' }) }), E, ctx).then(r => r.json());
    assert.equal(viaStatus.allowed, true); assert.deepEqual(viaStatus.uploaders, []);
    const link = await fn({ action: 'link' });
    assert.equal(link.status, 200, JSON.stringify(link.data));
    const text = new URL(link.data.link).searchParams.get('text');
    // Unbekannte Nummer: Datei wird nicht angenommen
    await hook(image); assert.equal(mine().length, 0); assert.equal(reactions().length, 0);
    // Falscher Code
    await hook(say('Belege aktivieren ABCDEFGHJK')); assert.match(sent.at(-1).text.body, /ungültig/);
    // Code an eine andere Nummer geschickt (nicht die AutoLeitwerk-Nummer) → nichts
    await hook(say(text), '491715559999', '49 30 111'); assert.equal((await fn({})).data.uploaders.length, 0);
    await hook(say(text)); assert.match(sent.at(-1).text.body, /Verbunden/);
    assert.equal((await fn({})).data.uploaders[0].phone, '491715559999');
    // Code ist verbraucht – eine zweite Person kommt damit nicht rein
    await hook(say(text), '491715558888'); assert.match(sent.at(-1).text.body, /ungültig/);
    await hook(image, '491715558888'); assert.equal(mine().length, 0);
    // Andere Werkstatt sieht die Nummer nicht und kann sie nicht trennen
    const other = await fn({ action: 'remove', phone: '491715559999' }, 'USER-AL-T2-xxxxxxxxxxxxxxxx');
    assert.ok(!(other.data.uploaders || []).length);
    sent.length = 0;
    await hook(image);
    assert.deepEqual(reactions(), ['⏳', '✅'], JSON.stringify(sent));
    assert.equal(mine().length, 1);
    const r = mine()[0];
    assert.equal(r.status, 'zu_pruefen'); assert.match(r.file_url, /^kv:_rcpt\/AL-T1\//); assert.equal(r.gross, 119);
    assert.equal(r.payment_status, 'bezahlt'); assert.equal(r.bank_transaction_id, 'bt1');
    assert.equal(db.BankTransaction.find(x => x.id === 'bt1').status, 'zugeordnet');
    assert.equal(db.BankTransaction.find(x => x.id === 'bt2').status, 'offen', 'fremde Werkstatt unberührt');
    // Dieselbe Datei noch einmal → kein zweiter Beleg
    await hook(image); assert.equal(mine().length, 1); assert.match(sent.at(-1).text.body, /schon gesendet/);
    // PDF mit zwei gleich passenden Zahlungen → nicht zuordnen
    scan = { lieferant: 'Kraus', belegnummer: 'K-100234', datum: '2026-03-10', brutto: 50, netto: 42.02, mwst: 7.98 };
    file = { type: 'application/pdf', bytes: new Uint8Array([9, 9, 9]) };
    await hook({ type: 'document', document: { id: 'MEDIA2', filename: 'kraus.pdf' } });
    assert.equal(mine().length, 2); assert.equal(mine()[1].payment_status, 'offen'); assert.equal(mine()[1].gross, 50);
    // Falsches Format
    file = { type: 'text/plain', bytes: new Uint8Array([7]) }; sent.length = 0;
    await hook({ type: 'document', document: { id: 'MEDIA3' } }); assert.deepEqual(reactions(), ['⏳', '❌']); assert.equal(mine().length, 2);
    // Unlesbar → trotzdem hochgeladen, von Hand ergänzen
    file = { type: 'image/png', bytes: new Uint8Array([5, 5]) }; scan = { brutto: 0 };
    await hook(image); assert.equal(mine().length, 3); assert.equal(mine()[2].gross, 0); assert.match(sent.at(-1).text.body, /ergänzen/);
    // Abo abgelaufen → nichts mehr
    ws.subscription_status = 'expired'; file = { type: 'image/png', bytes: new Uint8Array([6, 6]) };
    await hook(image); assert.equal(mine().length, 3); ws.subscription_status = 'active';
    // Abmelden
    await hook(say('Belege abmelden')); assert.match(sent.at(-1).text.body, /keine Belege/);
    await hook(image); assert.equal(mine().length, 3);
    assert.equal((await fn({})).data.uploaders.length, 0);
  } finally { globalThis.fetch = realFetch; env.AI = oldAI; for (const k of Object.keys(ws)) if (!(k in before)) delete ws[k]; Object.assign(ws, before); }
});

await t('Teil anfordern (ALEX): PartOrder „offen“ am Auftrag, nur eigene Aufträge, Eingaben bereinigt', async () => {
  const before = (db.PartOrder || []).length;
  let r = await call('/tabletAction', { action: 'part_request', order_id: 'o1', part_name: '  Zündkerzen\n NGK ', quantity: '2' }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const p = db.PartOrder.find(x => x.id === r.data.part_order_id);
  assert.equal(p.part_name, 'Zündkerzen NGK'); assert.equal(p.quantity, 2); assert.equal(p.status, 'offen'); assert.equal(p.related_order_id, 'o1'); assert.equal(p.workshop_code, 'AL-T1');
  assert.match(p.notes, /Angefordert am Tablet von Erika Muster/);
  r = await call('/tabletAction', { action: 'part_request', order_id: 'o2', part_name: 'X' }, token);
  assert.equal(r.status, 404, 'fremder Auftrag');
  r = await call('/tabletAction', { action: 'part_request', order_id: 'o1', part_name: '   ' }, token);
  assert.equal(r.status, 400);
  r = await call('/tabletAction', { action: 'part_request', order_id: 'o1', part_name: 'Öl', quantity: 99999 }, token);
  assert.equal(db.PartOrder.find(x => x.id === r.data.part_order_id).quantity, 999);
  assert.equal(db.PartOrder.length, before + 2);
});
// Letzter Test: verschiebt die Uhr, um den Server-Cache zu umgehen
await t('ALEX im Auftrag: Verlauf, Notizen, Mängel, abgelehnte Arbeiten, Reifen, Checkliste, Fahrzeugdaten der Werkstatt', async () => {
  const saved = { Order: db.Order, InternalNote: db.InternalNote, ApprovalRequest: db.ApprovalRequest, DefectReport: db.DefectReport, Vehicle: db.Vehicle, TireSet: db.TireSet };
  db.Order = [...db.Order.map(o => o.id === 'o1' ? { ...o, qc_checklist: [{ label: 'Ölstand', status: 'ok' }, { label: 'Bremsflüssigkeit', status: '' }, { label: 'AU', status: 'nm' }] } : o),
    { id: 'o0', order_number: '1800', workshop_code: 'AL-T1', customer_name: 'Kunde A', license_plate: 'AB C 1', status: 'abgeschlossen', completed_date: '2026-06-02', mileage: 81000, description: 'Inspektion, Bremsbeläge HA 3 mm notiert' },
    { id: 'ox', order_number: '9', workshop_code: 'AL-T2', customer_name: 'Fremd', license_plate: 'AB-C-1', status: 'abgeschlossen', description: 'FREMDER AUFTRAG' }];
  db.InternalNote = [{ id: 'n1', order_id: 'o1', workshop_code: 'AL-T1', author_name: 'Erika Muster', content: 'Diagnose: P0401 gespeichert, AGR verkokt', created_date: '2026-12-30T08:00:00Z' },
    { id: 'n2', order_id: 'ox', workshop_code: 'AL-T2', content: 'FREMDE NOTIZ' }];
  db.ApprovalRequest = [...saved.ApprovalRequest, { id: 'a0', order_id: 'o0', workshop_code: 'AL-T1', status: 'abgelehnt', title: 'Stoßdämpfer HA', license_plate: 'AB-C-1', customer_response_date: '2026-06-03' },
    { id: 'a9', order_id: 'ox', workshop_code: 'AL-T2', status: 'abgelehnt', title: 'FREMD ABGELEHNT', license_plate: 'AB-C-1' }];
  db.DefectReport = [{ id: 'd1', order_id: 'o1', workshop_code: 'AL-T1', title: 'Querlenker links', priority: 'rot', status: 'erfasst', estimated_cost: 280 },
    { id: 'd0', order_id: 'o0', workshop_code: 'AL-T1', title: 'Auspuff undicht', priority: 'gelb', status: 'abgelehnt', license_plate: 'AB-C-1' }];
  db.Vehicle = [{ id: 'v1', workshop_code: 'AL-T1', license_plate: 'AB-C-1', oil_capacity: '4,3 l', oil_spec: 'VW 504 00', torque_specs: [{ part: 'Radschrauben', value: '120 Nm' }], specs_updated_by: 'Erika Muster' }];
  db.TireSet = [...saved.TireSet, { id: 'r2', workshop_code: 'AL-T1', customer_name: 'Kunde A', license_plate: 'AB-C-1', season: 'sommer', storage_location: 'A-01-02-03', tires: [{ pos: 'VL', tread_depth: 4.2 }, { pos: 'VR', tread_depth: 3.9 }] }];
  const realNow = Date.now; let shift = 120_000; Date.now = () => realNow() + shift; // Server-Cache überspringen
  let seen;
  env.AI = { async run(model, input) { seen = input; return { response: 'Letzter Besuch Juni.' }; } };
  const r = await call('/tabletAction', { action: 'alex_ask', order_id: 'o1', messages: [{ role: 'user', content: 'Was wurde beim letzten Mal gemacht?' }] }, token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const sys = seen.messages[0].content;
  for (const x of [/FRÜHERE AUFTRÄGE[\s\S]*02\.06\.2026 #1800, 81000 km: Inspektion, Bremsbeläge HA 3 mm/, /VOM KUNDEN FRÜHER ABGELEHNT[\s\S]*Stoßdämpfer HA/, /MÄNGEL VON FRÜHEREN BESUCHEN[\s\S]*Auspuff undicht/,
    /ZUSATZMÄNGEL IN DIESEM AUFTRAG[\s\S]*Querlenker links \(rot, erfasst, ca\. 280 €\)/, /Diagnose: P0401 gespeichert, AGR verkokt/, /Sommer .*Lagerplatz A-01-02-03, kleinstes Profil 3,9 mm/,
    /CHECKLISTE: 2 von 3 .*Offen: Bremsflüssigkeit.*Nicht möglich: AU/, /FAHRZEUGDATEN DER WERKSTATT[\s\S]*Ölmenge 4,3 l; Ölspezifikation VW 504 00[\s\S]*Radschrauben: 120 Nm/, /laut Fahrzeugdaten der Werkstatt/])
    assert.match(sys, x);
  assert.ok(!/FREMD/.test(sys), 'Daten anderer Werkstätten im Prompt');
  // ohne Auftrag kein Fahrzeugkontext
  await call('/tabletAction', { action: 'alex_ask', messages: [{ role: 'user', content: 'Hallo' }] }, token);
  assert.ok(!/FRÜHERE AUFTRÄGE/.test(seen.messages[0].content));
  Object.assign(db, saved); Date.now = realNow; // läuft als letzter Test: Cache-Stand danach egal
});
console.log(results.join('\n'));
if (results.some(r => r.startsWith('✗'))) process.exit(1);
