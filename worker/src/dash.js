/**
 * Ersatz für Base44-Backend-Funktionen des Dashboards (ohne Integrations-Credits).
 * Gleiche Namen, gleiche Request-/Response-Formate wie die Base44-Funktionen, damit das
 * Dashboard nur die Adresse wechseln muss:  POST /fn/<funktionsname>
 *
 * Mit Login (Bearer = Base44-Zugangstoken des Dashboard-Nutzers):
 *   scanTire, scanRegistration, createTireScanToken, createRegistrationScanToken, createPhotoUploadToken
 * Öffentlich (Handy-Seiten, geprüft über Einmal-Token):
 *   tireScanPublic, registrationScanPublic, uploadVehiclePhotoByToken
 *
 * Fotos: Cloudflare KV (statt Base44 UploadFile). Fahrzeugschein-Fotos: nur temporär (30 Min.),
 * nie öffentlich abrufbar, nach der Auswertung gelöscht. KI: Cloudflare Workers AI.
 */
import { count as countUsage } from './usage.js';
import { handleInvoice, INVOICE_FUNCTIONS } from './invoices.js';
import { tireScanImages, registrationScan, registrationScore, receiptScan, capacityDays, alexDashboard } from './ai.js';
import { handleMail, MAIL_FUNCTIONS } from './mail.js';
import { handleInvite, INVITE_FUNCTIONS } from './invites.js';
import { TIRE_SUPPLIERS, PL_PREFIX, priceListPut, priceListMetas, priceSearch, tireFromText } from './tires.js';
import { planTasks } from './tasks.js';
import { bookingKey, bookingEnabled } from './booking.js';
import { parseModules } from './ceo.js';
import { WA_FUNCTIONS } from './whatsapp.js';

const TOKEN_TTL_MIN = 30;
const SLOT_LABELS = { 1: 'Reifenflanke', 2: 'Lauffläche', 3: 'Felge' };
const userCache = new Map();
const cashLocks = new Map();
function withCashLock(key, fn) { const prev = cashLocks.get(key) || Promise.resolve(); const p = prev.catch(() => {}).then(fn); cashLocks.set(key, p.catch(() => {})); return p; }
const recCache = new Map();
const OPEN_DONE = ['termin_geplant', 'abholbereit', 'abgeschlossen'];
const fmtDT = iso => { const d = new Date(iso); if (isNaN(d)) return ''; return new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d).replace(',', ''); };
const fmtD = iso => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return d && m ? `${d}.${m}.` : ''; };
const euro = n => Number(n || 0).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const berlinIso = (offsetDays = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(Date.now() + offsetDays * 86400_000));

// „ALEX empfiehlt“ – feste Regeln, keine KI. Gleiches Format wie die Base44-Funktion alexRecommendations.
export function computeRecommendations({ orders, approvals, appointments, inventory, tires, employees }) {
  const now = Date.now(); const today = berlinIso(0); const in30 = berlinIso(30);
  const recs = [];
  const ref = o => [`#${o.order_number || '?'}`, [o.vehicle_brand, o.vehicle_model].filter(Boolean).join(' '), o.license_plate].filter(Boolean).join(' · ');
  const open = orders.filter(o => !OPEN_DONE.includes(o.status));
  for (const o of open) {
    const due = o.planned_completion ? new Date(o.planned_completion).getTime() : null;
    if (due && due < now) recs.push({ type: 'overdue', priority: 3, sort: due, title: `Überfällig: ${ref(o)}`, detail: `Fertig geplant ${fmtDT(o.planned_completion)} · Kunde ${o.customer_name || '–'} informieren`, action: { kind: 'open_order', order_id: o.id } });
    else if (o.priority === 'eilig') recs.push({ type: 'urgent', priority: 3, sort: due || now, title: `Eilig: ${ref(o)}`, detail: `${o.description || 'Eilauftrag'}${o.assigned_mechanic ? ' · ' + o.assigned_mechanic : ' · noch niemand zugewiesen'}`, action: { kind: 'open_order', order_id: o.id } });
    else if (o.planned_completion && String(o.planned_completion).slice(0, 10) === today) recs.push({ type: 'due_today', priority: 2, sort: due, title: `Heute fertig: ${ref(o)}`, detail: `bis ${fmtDT(o.planned_completion).split(' ')[1] || ''} Uhr · ${o.assigned_mechanic || 'kein Mechaniker zugewiesen'}`, action: { kind: 'open_order', order_id: o.id } });
    if (o.next_hu && o.next_hu >= today && o.next_hu <= in30) recs.push({ type: 'hu_due', priority: 1, sort: now, title: `HU fällig: ${ref(o)}`, detail: `Nächste HU am ${fmtD(o.next_hu)} – gleich mit anbieten`, action: { kind: 'open_order', order_id: o.id } });
  }
  const orderById = Object.fromEntries(orders.map(o => [o.id, o]));
  for (const a of approvals.filter(a => a.status === 'ausstehend')) {
    const o = orderById[a.order_id];
    recs.push({ type: 'stuck_approval', priority: 3, sort: now - 1, title: `Freigabe offen: ${a.title || 'Zusatzarbeit'} (${euro(a.additional_cost)})`, detail: `${a.customer_name || (o && o.customer_name) || 'Kunde'} · ${[a.vehicle_brand, a.license_plate].filter(Boolean).join(' ') || (o ? ref(o) : '')} – nachfassen`, action: o ? { kind: 'open_order', order_id: o.id } : null });
  }
  const waiting = orders.filter(o => ['warte_auf_ersatzteile', 'ersatzteile_bestellt'].includes(o.status));
  if (waiting.length) recs.push({ type: 'stuck_parts', priority: 1, sort: now, title: waiting.length === 1 ? '1 Auftrag wartet auf Teile' : `${waiting.length} Aufträge warten auf Teile`, detail: waiting.slice(0, 3).map(ref).join(' · '), action: { kind: 'open_order', order_id: waiting[0].id } });
  for (const i of inventory.filter(i => Number(i.min_stock) > 0 && Number(i.stock_quantity || 0) <= Number(i.min_stock)).slice(0, 2)) {
    recs.push({ type: 'part_low', priority: 2, sort: now, title: `Nachbestellen: ${i.name}`, detail: `Bestand ${i.stock_quantity || 0} ${i.unit || 'Stück'} (Mindestbestand ${i.min_stock})${i.supplier_name ? ' · ' + i.supplier_name : ''}`, action: { kind: 'part_order', part_name: i.name, part_number: i.part_number || '', supplier_name: i.supplier_name || '' } });
  }
  const cap = capacityDays(appointments, employees.length ? employees : [{}], 6).filter(c => c.status === 'rot');
  if (cap.length) recs.push({ type: 'overbooked', priority: 2, sort: now, title: `Werkstatt voll: ${cap.map(c => fmtD(c.datum)).join(', ')}`, detail: `Auslastung ${cap.map(c => c.pct + ' %').join(' / ')} – keine weiteren Termine annehmen oder umplanen`, action: { kind: 'capacity' } });
  const todays = appointments.filter(a => a.appointment_date === today && a.status !== 'storniert').sort((a, b) => String(a.time_slot).localeCompare(String(b.time_slot)));
  if (todays.length) recs.push({ type: 'today_apts', priority: 1, sort: now, title: `Heute ${todays.length} Termin${todays.length > 1 ? 'e' : ''}`, detail: todays.slice(0, 3).map(a => `${a.time_slot || ''} ${a.customer_name || ''} (${a.service_name || a.appointment_type || 'Termin'})`.trim()).join(' · '), action: { kind: 'capacity' } });
  const worn = tires.filter(t => (Number(t.tread_depth) > 0 && Number(t.tread_depth) < 3) || t.condition === 'abgefahren');
  if (worn.length) recs.push({ type: 'tire_profile', priority: 1, sort: now, title: `${worn.length} eingelagerte Reifensätze abgefahren`, detail: `${worn.slice(0, 3).map(t => `${t.customer_name || ''} ${t.tread_depth ? t.tread_depth + ' mm' : ''}`.trim()).join(' · ')} – neue Reifen anbieten`, action: { kind: 'tire_list' } });
  return recs.sort((a, b) => b.priority - a.priority || a.sort - b.sort).slice(0, 5).map(({ sort, ...r }) => (r.action ? r : { ...r, action: undefined }));
}

async function bytesHash(bytes) { const d = await crypto.subtle.digest('SHA-256', bytes); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }
function b64(bytes) {
  let s = ''; const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(s);
}

export async function handleFunction(name, body, c) {
  const { db, env, request, origin, h } = c;
  const { HttpError, sha256Hex, randomHex, decodeDataUrl, rateLimit } = h;
  const bg = p => { const q = Promise.resolve(p).catch(e => console.log('bg', String(e))); if (c.ctx && c.ctx.waitUntil) c.ctx.waitUntil(q); return q; };
  const ip = request.headers.get('CF-Connecting-IP') || 'x';

  /* ---- Hilfen ---- */
  async function authUser() {
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (token.length < 20) throw new HttpError(401, 'unauthorized');
    const key = await sha256Hex(token);
    const hit = userCache.get(key);
    if (hit && Date.now() - hit.ts < 300_000) return (authed = hit.user);
    const res = await fetch(`${env.BASE44_API_BASE || 'https://app.base44.com'}/api/apps/${env.BASE44_APP_ID}/entities/User/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new HttpError(401, 'unauthorized');
    const u = await res.json().catch(() => null);
    if (!u || !u.id) throw new HttpError(401, 'unauthorized');
    const user = { id: u.id, role: u.role, workshop_code: u.workshop_code || '', email: u.email || '', name: u.full_name || '' };
    userCache.set(key, { ts: Date.now(), user }); authed = user;
    if (userCache.size > 2000) userCache.clear();
    return user;
  }
  // Nutzer ohne eigene Werkstatt dürfen keine Werkstatt-Datensätze anfassen (vorher lief der Vergleich bei leerem Code durch)
  let authed = null;
  function sameWorkshop(rec, code) {
    if (authed && authed.role === 'admin') return;
    if (!code) throw new HttpError(403, 'no_workshop');
    if (rec.workshop_code && rec.workshop_code !== code) throw new HttpError(403, 'forbidden');
  }
  async function getRec(entity, id) {
    try { return await db.get(entity, id); } catch (e) { if (e.extra && e.extra.upstream === 404) return null; throw e; }
  }
  async function resolveToken(entity, token) {
    if (!token || typeof token !== 'string' || token.length < 20) throw new HttpError(401, 'unauthorized');
    const rows = await db.list(entity, { token_hash: await sha256Hex(token) }, { limit: 5 });
    const tok = rows.find(t => t.expires_at && new Date(t.expires_at) > new Date());
    if (!tok) throw new HttpError(401, 'unauthorized');
    return tok;
  }
  function needKv() { if (!env.PHOTOS) throw new HttpError(503, 'not_available', { message: 'Foto-Speicher ist noch nicht eingerichtet.' }); }
  async function storePhoto(code, folder, dataUrl, meta) {
    needKv();
    const { bytes, contentType, ext } = decodeDataUrl(dataUrl);
    const key = `${(code || 'ALLGEMEIN').toUpperCase()}/${folder}/${randomHex(16)}.${ext}`;
    await env.PHOTOS.put(key, bytes, { metadata: { contentType, uploaded_at: new Date().toISOString(), ...(meta || {}) } });
    countUsage('photos', 1, code || undefined); countUsage('kv_writes');
    return `${origin}/photo/${key}`;
  }
  async function photoUrlToDataUrl(url) {
    needKv();
    const prefix = `${origin}/photo/`;
    if (typeof url !== 'string' || !url.startsWith(prefix)) throw new HttpError(400, 'invalid_image_url');
    const obj = await env.PHOTOS.getWithMetadata(decodeURIComponent(url.slice(prefix.length)), { type: 'arrayBuffer' });
    if (!obj || !obj.value) throw new HttpError(404, 'not_found');
    return `data:${(obj.metadata && obj.metadata.contentType) || 'image/jpeg'};base64,${b64(new Uint8Array(obj.value))}`;
  }
  async function newToken(entity, data) {
    const token = randomHex(24);
    const expires = new Date(Date.now() + TOKEN_TTL_MIN * 60_000).toISOString();
    await db.create(entity, { token_hash: await sha256Hex(token), expires_at: expires, ...data });
    return { token, expires_at: expires };
  }
  const readJson = (s, d) => { try { return s ? (typeof s === 'string' ? JSON.parse(s) : s) : d; } catch { return d; } };

  /* ---- Mitarbeiterwechsel im Dashboard: PIN prüfen, ohne Base44-Funktion (keine Credits) ----
   * Angemeldeter Nutzer wechselt oben rechts auf einen Mitarbeiter seiner Werkstatt. Gleiche Sperre wie am Tablet:
   * 5 Fehlversuche → 15 Minuten gesperrt. Es entsteht keine Tablet-Sitzung. */
  // Link zur Online-Terminbuchung für Neukunden (zum Einbinden auf der Website der Werkstatt)
  if (name === 'bookingLink') {
    const user = await authUser();
    const code = user.role === 'admin' && typeof body.workshop_code === 'string' && body.workshop_code ? body.workshop_code : user.workshop_code;
    if (!code) throw new HttpError(403, 'no_workshop');
    const ws = (await db.list('Workshop', { code }, { limit: 1 }))[0];
    if (!bookingEnabled(ws, parseModules)) return { ok: true, enabled: false };
    return { ok: true, enabled: true, url: `${origin}/termin?k=${await bookingKey(env, code, sha256Hex)}` };
  }
  if (name === 'employeeSwitch') {
    const user = await authUser();
    rateLimit('empswitch:' + user.id, 20, 60_000);
    const empId = String(body.employee_id || '').trim();
    const pin = String(body.pin || '').trim();
    if (!empId || !/^\d{4,8}$/.test(pin)) throw new HttpError(400, 'invalid', { message: 'Bitte die PIN (4–8 Ziffern) eingeben.' });
    const emp = await getRec('Employee', empId);
    if (!emp || emp.is_active === false) throw new HttpError(401, 'invalid');
    if (user.role !== 'admin' && (!user.workshop_code || emp.workshop_code !== user.workshop_code)) throw new HttpError(401, 'invalid');
    if (emp.locked_until && new Date(emp.locked_until) > new Date()) throw new HttpError(423, 'locked', { retry_at: emp.locked_until });
    if (!emp.pin_salt || !emp.pin) throw new HttpError(409, 'no_pin', { message: 'Für diesen Mitarbeiter ist noch keine PIN hinterlegt.' });
    const calc = await sha256Hex(`${emp.pin_salt}:${pin}`); const want = String(emp.pin);
    let diff = calc.length ^ want.length; for (let i = 0; i < Math.min(calc.length, want.length); i++) diff |= calc.charCodeAt(i) ^ want.charCodeAt(i);
    if (diff) {
      const failed = (Number(emp.failed_attempts) || 0) + 1;
      const upd = { failed_attempts: failed };
      if (failed >= 5) { upd.locked_until = new Date(Date.now() + 15 * 60_000).toISOString(); upd.failed_attempts = 0; }
      await db.update('Employee', emp.id, upd);
      if (upd.locked_until) throw new HttpError(423, 'locked', { retry_at: upd.locked_until });
      throw new HttpError(401, 'invalid');
    }
    if (emp.failed_attempts || emp.locked_until) await db.update('Employee', emp.id, { failed_attempts: 0, locked_until: null });
    return { ok: true, employee: { id: emp.id, name: emp.name, role: emp.role } };
  }

  /* ---- Einladungscodes (Registrierung nur mit Code) ---- */
  if (INVITE_FUNCTIONS.has(name)) {
    const user = name === 'inviteCheck' ? null : await authUser();
    return handleInvite(name, body, { db, user, HttpError, sha256Hex, rateLimit, ip, sendMail: h.sendMail, mailHtml: h.mailHtml, dashboardUrl: h.dashboardUrl,
      invalidate: (...e) => h.invalidate(...e), onUserChanged: () => { userCache.clear(); h.invalidate('_users'); } });
  }

  /* ---- Rechnungen (GoBD: Server vergibt Nummern, Archiv, Storno, Protokoll) ---- */
  if (INVOICE_FUNCTIONS.has(name)) {
    const user = await authUser();
    rateLimit('inv:' + user.id, 300, 3600_000);
    return handleInvoice(name, body, { db, env, user, HttpError, sendMail: h.sendMail, mailHtml: h.mailHtml, contactFooter: h.contactFooter, workshopInfo: h.workshopInfo });
  }

  /* ---- Mit Login ---- */
  if (name === 'sendSupportTicket') {
    const user = await authUser();
    rateLimit('support:' + user.id, 5, 3600_000);
    const subject = String(body.subject || '').trim().slice(0, 200);
    const message = String(body.message || '').trim().slice(0, 5000);
    if (!subject || !message) throw new HttpError(400, 'params');
    // auch in der CEO-Konsole ablegen (dort beantworten und Status pflegen)
    await h.storeTicket(env, { source: 'Support-Formular (Dashboard)', subject, message, name: user.name, email: user.email, workshop_code: user.workshop_code }).catch(err => console.log('ticket_store', String(err)));
    if (!env.RESEND_API_KEY) throw new HttpError(503, 'not_available', { message: 'E-Mail-Versand ist noch nicht eingerichtet.' });
    const e = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const html = `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;font-size:15px;color:#1a1a2e">
<h2 style="margin:0 0 12px">Support-Anfrage aus dem Dashboard</h2>
<p style="margin:0 0 4px"><b>Von:</b> ${e(user.name || '–')} &lt;${e(user.email || '–')}&gt;</p>
<p style="margin:0 0 4px"><b>Werkstatt-Code:</b> ${e(user.workshop_code || '–')}</p>
<p style="margin:0 0 14px"><b>Betreff:</b> ${e(subject)}</p>
<div style="white-space:pre-wrap;background:#f7f6fb;border-radius:10px;padding:12px 14px">${e(message)}</div></div>`;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'AutoLeitwerk <noreply@autoleitwerk.de>', to: [env.SUPPORT_EMAIL || 'info@autoleitwerk.de'],
        subject: `[Support ${user.workshop_code || '–'}] ${subject}`, html, reply_to: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email) ? user.email : undefined }),
    });
    countUsage(res.ok ? 'emails' : 'emails_failed', 1, user.workshop_code || undefined);
    if (!res.ok) { console.log('support_mail', res.status, (await res.text()).slice(0, 200)); throw new HttpError(502, 'mail_failed', { message: 'Anfrage konnte nicht gesendet werden. Bitte per E-Mail an info@autoleitwerk.de.' }); }
    return { ok: true };
  }

  /* ---- Ersatz für Base44-Funktionen mit Integrations-Credits ---- */
  // Kunden-Mail bei Statuswechsel / Terminbestätigung (Base44 notifyCustomer)
  if (name === 'notifyCustomer') {
    const user = await authUser();
    rateLimit('notify:' + user.id, 200, 3600_000);
    if (body.action === 'status_update') {
      const order = await getRec('Order', String(body.order_id || ''));
      if (!order) throw new HttpError(404, 'order_not_found');
      sameWorkshop(order, user.workshop_code);
      const r = await h.mailStatusUpdate(env, db, order, String(body.status_key || order.status || ''));
      return { ok: true, delivery_state: r.sent ? 'gesendet' : (r.reason === 'no_email' ? 'fehlgeschlagen' : r.reason === 'unknown_status' ? 'geplant' : 'fehlgeschlagen') };
    }
    if (body.action === 'appointment') {
      const appt = await getRec('Appointment', String(body.appointment_id || ''));
      if (!appt) throw new HttpError(404, 'appointment_not_found');
      sameWorkshop(appt, user.workshop_code);
      if (appt.notification_channel && appt.notification_channel !== 'email') return { ok: true, delivery_state: 'geplant' };
      const r = await h.mailAppointmentConfirm(env, db, appt);
      return { ok: true, delivery_state: r.sent ? 'gesendet' : 'fehlgeschlagen' };
    }
    throw new HttpError(400, 'unknown_action');
  }
  // Bewertungsanfrage an den Kunden (Base44 sendReviewRequest)
  if (name === 'sendReviewRequest') {
    const user = await authUser();
    rateLimit('review:' + user.id, 50, 3600_000);
    const order = await getRec('Order', String(body.order_id || ''));
    if (!order) throw new HttpError(404, 'not_found');
    sameWorkshop(order, user.workshop_code);
    if (!order.email) return { ok: true, delivery_state: 'geplant', channel: order.phone ? 'sms' : 'email' };
    const r = await h.mailReviewRequest(env, db, order);
    return { ok: true, delivery_state: r.sent ? 'gesendet' : 'fehlgeschlagen', channel: 'email' };
  }
  // Foto/Video hochladen (Base44 UploadPublicFile) – liefert dieselbe Antwort { file_url }
  if (name === 'uploadFile') {
    const user = await authUser();
    rateLimit('upload:' + user.id, 120, 3600_000);
    const r = await h.storeMedia(env, origin, user.workshop_code || 'ALLGEMEIN', body.data_url, 'media');
    return { ok: true, ...r };
  }

  // Live-Chat (Support): nach jeder Nachricht aufgerufen – Mail an info@ bzw. an den Nutzer
  if (name === 'chatNotify') {
    const user = await authUser();
    rateLimit('chatnotify:' + user.id, 60, 3600_000);
    const session = await getRec('ChatSession', String(body.session_id || ''));
    if (!session) throw new HttpError(404, 'not_found');
    const isAdmin = user.role === 'admin';
    if (!isAdmin && session.user_id !== user.id) throw new HttpError(403, 'forbidden');
    const msgs = await db.list('ChatMessage', { session_id: session.id }, { limit: 200 });
    const own = isAdmin ? 'admin' : 'user';
    const last = msgs.filter(m => m.sender === own).sort((a, b) => String(b.created_date).localeCompare(String(a.created_date)))[0];
    if (!last) return { ok: true, sent: false };
    const atts = Array.isArray(last.attachments) ? last.attachments.filter(a => a && typeof a.url === 'string' && a.url.startsWith(origin + '/photo/')).slice(0, 5) : [];
    await bg(h.mailSupportChat(env, { toAdmin: !isAdmin, session, content: last.content, user, attachments: atts }));
    return { ok: true };
  }

  // Datei/Foto für den Chat hochladen (Support-Chat oder Kundennachricht)
  if (name === 'chatAttachmentUpload') {
    const user = await authUser();
    rateLimit('chatfile:' + user.id, 60, 3600_000);
    let code = user.workshop_code || 'SUPPORT';
    if (body.order_id) {
      const order = await getRec('Order', String(body.order_id));
      if (!order) throw new HttpError(404, 'not_found');
      if (user.role !== 'admin' && order.workshop_code !== user.workshop_code) throw new HttpError(403, 'forbidden');
      code = order.workshop_code;
    }
    return { ok: true, attachment: await h.storeAttachment(env, origin, code, body.data_url, body.name) };
  }

  // Kundennachricht aus dem Dashboard (Werkstatt → Kunde), Kunde bekommt Mail mit Portal-Link
  if (name === 'orderMessageSend') {
    const user = await authUser();
    rateLimit('ordermsg:' + user.id, 120, 3600_000);
    const order = await getRec('Order', String(body.order_id || ''));
    if (!order) throw new HttpError(404, 'not_found');
    if (user.role !== 'admin') {
      if (!user.workshop_code || order.workshop_code !== user.workshop_code) throw new HttpError(403, 'forbidden');
    }
    if (!order.customer_token) throw new HttpError(400, 'no_portal', { message: 'Für diesen Auftrag gibt es noch keinen Kundenportal-Zugang.' });
    const attachments = h.cleanAttachments(body.attachments, origin, order.workshop_code);
    const content = String(body.content || '').trim().slice(0, 2000) || (attachments.length ? h.ATTACH_MARK : '');
    if (!content) throw new HttpError(400, 'params');
    const created = await db.create('OrderMessage', {
      order_id: order.id, workshop_code: order.workshop_code, sender: 'werkstatt',
      sender_name: String(body.sender_name || '').trim().slice(0, 80),
      content, attachments, read_by_customer: false, read_by_workshop: true,
    });
    bg(h.mailWorkshopMessage(env, db, order, content, attachments));
    return { ok: true, message: created, email: !!(env.RESEND_API_KEY && order.email) };
  }

  /* ---- ALEX im Dashboard (vorher Base44 InvokeLLM = Integrations-Credits) ---- */
  async function workshopOf(user) {
    let code = user.workshop_code;
    if (!code) { const ws = await db.list('Workshop', { owner_user_id: user.id }, { limit: 1 }); code = ws[0] ? ws[0].code : ''; }
    return code;
  }
  // WhatsApp-Assistent: Status, Nummer verbinden (nur Plattform-Admin), HU-/Service-Erinnerungen per WhatsApp
  if (WA_FUNCTIONS.has(name)) {
    const user = await authUser();
    const code = await workshopOf(user);
    if (name !== 'waConfig' && name !== 'waActivate') { if (!code) throw new HttpError(403, 'no_workshop'); await h.gate(code); }
    rateLimit('wa:' + name + ':' + user.id + ':' + (body.action === 'send' ? 's' : 'p'), body.action === 'send' ? 6 : 60, 3600_000);
    return h.wa(name, body, user, code);
  }
  if (name === 'alexChat') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code, 'alex');
    const [data, inventory, services] = await Promise.all([h.getData(code), db.list('InventoryItem', { workshop_code: code }).catch(() => []),
      db.list('Service', null, { limit: 500 }).catch(() => [])]);
    const res = await alexDashboard(db, { employee_id: 'u:' + user.id, workshop_code: code },
      { messages: body.messages, order_id: body.order_id && data.orders.some(o => o.id === body.order_id) ? body.order_id : undefined, model_test: code === 'AL-DEMO' ? body.model_test : undefined }, env,
      { ...data, inventory, services: services.filter(x => !x.workshop_code || x.workshop_code === code), loadReceipts: () => db.list('ExpenseReceipt', { workshop_code: code }, { limit: 2000 }) });
    countUsage('alex', 1, code);
    return res;
  }
  // Reifenlager: Saison-Erinnerung (Vorschau / Versand – wird von der Werkstatt im Dashboard ausgelöst)
  if (name === 'tireReminder') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code);
    rateLimit('tirerem:' + user.id + ':' + (body.action === 'send' ? 's' : 'p'), body.action === 'send' ? 6 : 60, 3600_000);
    return h.tireReminder(code, body);
  }
  // Fahrzeuge: HU-/Service-Erinnerung (Vorschau / Versand – wird von der Werkstatt im Dashboard ausgelöst)
  if (name === 'vehicleReminder') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code);
    rateLimit('vehrem:' + user.id + ':' + (body.action === 'send' ? 's' : 'p'), body.action === 'send' ? 6 : 60, 3600_000);
    return h.vehicleReminder(code, body);
  }
  // Kassenbuch: Einträge nur über den Server (fortlaufende Nummer, Bestand, kein Minus, keine Änderung – nur Storno)
  if (name === 'cashEntry') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code);
    rateLimit('cash:' + user.id, 300, 3600_000);
    const bad = (msg) => new HttpError(400, 'invalid', { message: msg });
    const acc = await getRec('BankAccount', String(body.account_id || ''));
    if (!acc || acc.kind !== 'kasse') throw bad('Bitte eine Kasse auswählen.');
    sameWorkshop(acc, code);
    if (!acc.workshop_code && !(authed && authed.role === 'admin')) throw new HttpError(403, 'forbidden');
    return withCashLock(acc.id, async () => {
      const prof = (await db.list('WorkshopProfile', { workshop_code: code }, { limit: 5 }))[0] || {};
      const closed = String(prof.books_closed_until || '').slice(0, 10);
      const today = berlinIso(0);
      const entries = await db.list('CashEntry', { account_id: acc.id }, { limit: 10000 });
      const opening = Math.round(Number(acc.opening_balance || 0) * 100);
      const openDate = String(acc.opening_date || '').slice(0, 10);
      const cents = (x) => Math.round(Number(x || 0) * 100);
      // Bestand in zeitlicher Reihenfolge – darf an keinem Tag unter 0 fallen
      const check = (list) => {
        const sorted = [...list].sort((a, b) => (String(a.entry_date) < String(b.entry_date) ? -1 : String(a.entry_date) > String(b.entry_date) ? 1 : (a.number || 0) - (b.number || 0)));
        let bal = opening; const after = new Map();
        for (const e of sorted) { bal += cents(e.amount); after.set(e, bal); if (bal < 0) return { ok: false, day: e.entry_date }; }
        return { ok: true, after, end: bal };
      };
      const nextNo = entries.reduce((m, e) => Math.max(m, Number(e.number) || 0), 0) + 1;
      const by = String(body.by || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80) || user.name || user.email || 'Dashboard';
      const fmt = (c) => (c / 100).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });

      if (body.action === 'storno') {
        const orig = entries.find((e) => e.id === body.id);
        if (!orig) throw new HttpError(404, 'not_found', { message: 'Kassenbuchung nicht gefunden.' });
        if (orig.kind === 'storno') throw bad('Ein Storno kann nicht storniert werden.');
        if (orig.cancelled_by || entries.some((e) => e.kind === 'storno' && Number(e.storno_of) === Number(orig.number))) throw bad('Diese Buchung ist bereits storniert.');
        const rec = { workshop_code: code, account_id: acc.id, account: orig.account || undefined, number: nextNo, entry_date: today, kind: 'storno', amount: -Number(orig.amount || 0),
          vat_rate: Number(orig.vat_rate || 0), description: `Storno Nr. ${orig.number}: ${String(orig.description || '').slice(0, 150)}`, storno_of: Number(orig.number),
          invoice_number: orig.invoice_number || undefined, receipt_id: orig.receipt_id || undefined, by, recorded_at: new Date().toISOString() };
        const r = check([...entries, rec]);
        if (!r.ok) throw bad(`Storno nicht möglich: der Kassenbestand würde am ${fmtD(r.day)} unter 0 € fallen.`);
        rec.balance_after = r.after.get(rec) / 100;
        const created = await db.create('CashEntry', Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== undefined)));
        await db.update('CashEntry', orig.id, { cancelled_by: created.number });
        if (orig.receipt_id && orig.kind === 'ausgabe') {
          const rc = await getRec('ExpenseReceipt', orig.receipt_id);
          if (rc && rc.cash_entry_id === orig.id) await db.update('ExpenseReceipt', rc.id, { cash_entry_id: '', payment_status: 'offen', paid_date: null });
        }
        return { ok: true, entry: created, balance: r.end / 100 };
      }

      const SIGN = { einnahme: 1, einlage: 1, bank_abhebung: 1, ausgabe: -1, entnahme: -1, bank_einzahlung: -1 };
      const kind = String(body.kind || '');
      if (!SIGN[kind]) throw bad('Unbekannte Buchungsart.');
      const amt = Math.round(Number(String(body.amount).replace(',', '.')) * 100);
      if (!Number.isFinite(amt) || amt <= 0 || amt > 10_000_000) throw bad('Bitte einen Betrag über 0 € eingeben.');
      const date = String(body.entry_date || today).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > today) throw bad('Das Datum darf nicht in der Zukunft liegen.');
      if (closed && date <= closed) throw bad(`Der Zeitraum bis ${fmtD(closed)}${closed.slice(0, 4)} ist abgeschlossen.`);
      if (openDate && date < openDate) throw bad('Das Datum liegt vor dem Anfangsbestand der Kasse.');
      if (date < berlinIso(-31)) throw bad('Kassenbuchungen bitte zeitnah erfassen (höchstens 31 Tage zurück).');
      const description = String(body.description || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      if (!description) throw bad('Bitte einen Buchungstext eingeben.');
      const vat = ['einnahme', 'ausgabe'].includes(kind) ? Number(body.vat_rate || 0) : 0;
      if (![0, 7, 19].includes(vat)) throw bad('Steuersatz 0, 7 oder 19 %.');
      const rec = { workshop_code: code, account_id: acc.id, number: nextNo, entry_date: date, kind, amount: (SIGN[kind] * amt) / 100, vat_rate: vat,
        description, by, recorded_at: new Date().toISOString() };
      // Gegenkonto (SKR03) für Einnahmen/Ausgaben ohne Rechnung bzw. Beleg
      const gk = String(body.account || '').replace(/\D/g, '').slice(0, 5);
      if (gk && ['einnahme', 'ausgabe'].includes(kind)) rec.account = gk;
      if (kind === 'einnahme' && body.invoice_number) rec.invoice_number = String(body.invoice_number).slice(0, 40);
      if (kind === 'ausgabe' && body.receipt_id) {
        const rc = await getRec('ExpenseReceipt', String(body.receipt_id));
        if (!rc) throw bad('Beleg nicht gefunden.');
        sameWorkshop(rc, code);
        if (rc.cash_entry_id || rc.bank_transaction_id) throw bad('Dieser Beleg ist bereits einer Zahlung zugeordnet.');
        rec.receipt_id = rc.id; delete rec.account;
      }
      if (rec.invoice_number) delete rec.account;
      const r = check([...entries, rec]);
      if (!r.ok) throw bad(`Nicht möglich: der Kassenbestand würde am ${fmtD(r.day)} unter 0 € fallen (Bestand jetzt ${fmt(check(entries).end ?? opening)}).`);
      rec.balance_after = r.after.get(rec) / 100;
      const created = await db.create('CashEntry', rec);
      if (rec.receipt_id) await db.update('ExpenseReceipt', rec.receipt_id, { cash_entry_id: created.id, payment_status: 'bezahlt', payment_method: 'bar', paid_date: date });
      return { ok: true, entry: created, balance: r.end / 100 };
    });
  }
  if (name === 'alexExecute') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    rateLimit('alexexec:' + user.id, 60, 3600_000);
    const d = body.draft || {};
    const f = d.fields && typeof d.fields === 'object' ? d.fields : {};
    const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const actor = user.name || user.email || 'Dashboard';
    const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));
    if (d.type === 'auftrag') {
      const plate = str(f.license_plate, 20).toUpperCase();
      if (!plate && !str(f.customer_name, 120)) throw new HttpError(400, 'params', { message: 'Bitte Kennzeichen oder Kunde angeben.' });
      const existing = await db.list('Order', { workshop_code: code }, { limit: 5000 });
      const used = new Set(existing.map(o => String(o.order_number)));
      let nr = ''; for (let i = 0; i < 50 && (!nr || used.has(nr)); i++) nr = String(1000 + Math.floor(Math.random() * 9000));
      const num = v => { const n = Number(v); return v !== '' && v != null && Number.isFinite(n) && n >= 0 && n < 5e6 ? Math.round(n) : undefined; };
      const date = v => /^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : undefined;
      const order = await db.create('Order', clean({
        workshop_code: code, order_number: nr, customer_token: 'wf-' + randomHex(10), status: 'fahrzeug_angenommen',
        customer_name: str(f.customer_name, 120), license_plate: plate, vehicle_brand: str(f.vehicle_brand, 60), vehicle_model: str(f.vehicle_model, 80),
        mileage: num(f.mileage), phone: str(f.phone, 40), email: str(f.email, 120), vin: str(f.vin, 20).toUpperCase(), hsn: str(f.hsn, 8), tsn: str(f.tsn, 12),
        next_hu: date(f.next_hu), description: str(f.description, 1000), priority: f.priority === 'eilig' ? 'eilig' : 'normal',
        assigned_mechanic: str(f.assigned_mechanic || d.suggested_mechanic, 80),
        planned_completion: d.planned_completion && !isNaN(new Date(d.planned_completion)) ? new Date(d.planned_completion).toISOString() : undefined,
      }));
      // Dienstleistungen: Aufgaben aus Vorlage + Rechnungsposition (wie „Neuer Auftrag“ im Dashboard)
      let tasks = 0;
      const svcIds = (Array.isArray(d.service_ids) ? d.service_ids : []).slice(0, 10);
      if (svcIds.length) {
        const all = await db.list('Service', null, { limit: 500 });
        const chosen = [];
        for (const id of svcIds) {
          const sv = all.find(x => x.id === id && (!x.workshop_code || x.workshop_code === code)); if (!sv) continue;
          const tpl = (await db.list('ServiceTaskTemplate', { service_id: id }, { limit: 200 })).sort((a, b) => (a.order_index || 0) - (b.order_index || 0));
          chosen.push({ service_id: id, templates: tpl });
          if (sv.base_price != null && sv.base_price >= 0) await db.create('InvoiceItem', { order_id: order.id, service_id: id, description: sv.name, item_type: 'leistung', quantity: 1, unit_price: sv.base_price, total: sv.base_price, workshop_code: code });
        }
        // Vorlagen aller Leistungen zusammenführen: gemeinsame Rüstarbeiten (aufbocken, Räder ab/an, Probefahrt …) nur einmal
        for (const t of planTasks(chosen)) { await db.create('OrderTask', { order_id: order.id, ...(t.service_id ? { service_id: t.service_id } : {}), title: t.title, description: t.description || '', estimated_minutes: t.estimated_minutes || 0, order_index: t.order_index, status: 'offen', assigned_employee: order.assigned_mechanic || '', workshop_code: code }); tasks++; }
      }
      if (order.email) bg(h.mailPortalLink(order));
      return { ok: true, kind: 'auftrag', order_id: order.id, order_number: order.order_number, tasks_created: tasks };
    }
    if (d.type === 'termin') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(f.appointment_date || '')) || !/^\d{2}:\d{2}$/.test(String(f.time_slot || ''))) throw new HttpError(400, 'params', { message: 'Bitte einen Terminvorschlag wählen.' });
      const appt = await db.create('Appointment', clean({
        workshop_code: code, status: 'bestaetigt', appointment_date: f.appointment_date, time_slot: f.time_slot, end_time: /^\d{2}:\d{2}$/.test(String(f.end_time || '')) ? f.end_time : undefined,
        customer_name: str(f.customer_name, 120), license_plate: str(f.license_plate, 20).toUpperCase(), vehicle_brand: str(f.vehicle_brand, 60), vehicle_model: str(f.vehicle_model, 80),
        phone: str(f.phone, 40), email: str(f.email, 120), service_name: str(f.service_name, 120), service_id: str(f.service_id, 40),
        appointment_type: ['fahrzeugabgabe', 'reifenwechsel', 'inspektion', 'sonstiges'].includes(f.appointment_type) ? f.appointment_type : 'fahrzeugabgabe',
        estimated_duration: Math.min(600, Math.max(15, Number(f.estimated_duration) || 30)),
      }));
      return { ok: true, kind: 'termin', appointment_id: appt.id };
    }
    if (d.type === 'teilebestellung') {
      const part = str(f.part_name, 160); if (!part) throw new HttpError(400, 'params', { message: 'Bitte die Teilebezeichnung angeben.' });
      const po = await db.create('PartOrder', clean({
        workshop_code: code, status: 'offen', part_name: part, part_number: str(f.part_number, 60), quantity: Math.min(999, Math.max(1, Math.round(Number(f.quantity) || 1))),
        supplier_name: str(f.supplier_name, 120), inventory_item_id: str(f.inventory_item_id, 40), related_order_id: str(f.related_order_id, 40),
        order_date: berlinIso(0), ordered_by: actor,
      }));
      return { ok: true, kind: 'teilebestellung', part_order_id: po.id };
    }
    throw new HttpError(400, 'params');
  }

  /* ---- Browser-Erweiterung „AutoLeitwerk Teile-Import“ ----
   * Verbinden: Das Dashboard (angemeldet) holt per extConnect einen eigenen Schlüssel für die Erweiterung und reicht ihn
   * an die Erweiterung weiter. Der Schlüssel liegt nur als Prüfwert im Speicher, darf nur Aufträge lesen und Teile anlegen
   * und kann im Dashboard jederzeit getrennt werden. Teile landen als Teilebestellung am Auftrag (wie „Warenkorb einfügen“)
   * oder als Wareneingang im Lager. */
  if (name === 'extConnect' || name === 'extList' || name === 'extRevoke') {
    const user = await authUser();
    needKv();
    let code = user.workshop_code;
    if (!code) { const ws = await db.list('Workshop', { owner_user_id: user.id }, { limit: 1 }); code = ws[0] ? ws[0].code : ''; }
    if (!code) throw new HttpError(403, 'no_workshop');
    if (name === 'extList') {
      const l = await env.PHOTOS.list({ prefix: `extidx/${code}/` });
      const rows = (await Promise.all(l.keys.map(k => env.PHOTOS.get(k.name, { type: 'json' })))).filter(Boolean);
      return { ok: true, devices: rows.map(r => ({ id: r.id, name: r.name, user: r.user_name, created_at: r.created_at, last_used: r.last_used || null })).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))) };
    }
    if (name === 'extRevoke') {
      const id = String(body.id || '');
      if (!/^[a-f0-9]{12}$/.test(id)) throw new HttpError(400, 'params');
      const idx = await env.PHOTOS.get(`extidx/${code}/${id}`, { type: 'json' });
      if (idx) { await env.PHOTOS.delete('exttok/' + idx.hash); await env.PHOTOS.delete(`extidx/${code}/${id}`); }
      return { ok: true };
    }
    rateLimit('extc:' + user.id, 10, 3600_000);
    const token = 'alx_' + randomHex(24); const hash = await sha256Hex(token); const id = randomHex(6);
    const ua = String(request.headers.get('User-Agent') || '');
    const devName = String(body.device || '').slice(0, 60) || (/Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : 'Browser') + (/Windows/.test(ua) ? ' · Windows' : /Mac OS/.test(ua) ? ' · Mac' : '');
    const rec = { id, hash, workshop_code: code, user_id: user.id, user_name: user.name || user.email, email: user.email, name: devName, created_at: new Date().toISOString() };
    await env.PHOTOS.put('exttok/' + hash, JSON.stringify(rec));
    await env.PHOTOS.put(`extidx/${code}/${id}`, JSON.stringify(rec));
    const ws = (await db.list('Workshop', { code }, { limit: 1 }).catch(() => []))[0];
    return { ok: true, token, workshop_code: code, workshop_name: ws ? ws.name : code, user_name: rec.user_name };
  }
  if (name === 'extMe' || name === 'extOrders' || name === 'extImport') {
    needKv();
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!/^alx_[a-f0-9]{48}$/.test(token)) throw new HttpError(401, 'unauthorized');
    rateLimit('ext:' + token.slice(4, 16), 120, 60_000);
    const hash = await sha256Hex(token);
    const ext = await env.PHOTOS.get('exttok/' + hash, { type: 'json' });
    if (!ext) throw new HttpError(401, 'unauthorized', { message: 'Die Erweiterung ist nicht mehr verbunden. Bitte im Dashboard neu verbinden.' });
    const code = ext.workshop_code;
    await h.gate(code);
    // „zuletzt benutzt“ höchstens alle 10 Minuten schreiben
    if (!ext.last_used || Date.now() - new Date(ext.last_used).getTime() > 600_000) {
      const upd = { ...ext, last_used: new Date().toISOString() };
      bg(Promise.all([env.PHOTOS.put('exttok/' + hash, JSON.stringify(upd)), env.PHOTOS.put(`extidx/${code}/${ext.id}`, JSON.stringify(upd))]));
    }
    const prof = (await db.list('WorkshopProfile', { workshop_code: code }, { limit: 1 }).catch(() => []))[0] || null;
    const markup = Number(prof && prof.parts_markup_percent) || 0;
    if (name === 'extMe') {
      const ws = (await db.list('Workshop', { code }, { limit: 1 }).catch(() => []))[0];
      return { ok: true, workshop_code: code, workshop_name: ws ? ws.name : code, user_name: ext.user_name, markup_percent: markup };
    }
    const DONE = ['abgeschlossen', 'abgeholt', 'storniert', 'erledigt'];
    if (name === 'extOrders') {
      const orders = await db.list('Order', { workshop_code: code }, { limit: 500 });
      const open = orders.filter(o => !DONE.includes(o.status)).sort((a, b) => String(b.updated_date || b.created_date).localeCompare(String(a.updated_date || a.created_date)));
      return { ok: true, orders: open.slice(0, 150).map(o => ({
        id: o.id, number: o.order_number || '', plate: o.license_plate || '', vehicle: [o.vehicle_brand, o.vehicle_model].filter(Boolean).join(' '),
        customer: o.customer_name || '', status: o.status, vin: o.vin || '', hsn: o.hsn || '', tsn: o.tsn || '', locked: !!o.invoice_locked,
      })) };
    }
    // extImport: Positionen übernehmen
    const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const money = v => { if (v == null || v === '') return null; const n = typeof v === 'number' ? v : Number(String(v).replace(/[€\s]|EUR/gi, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')); return Number.isFinite(n) && n >= 0 && n < 1e6 ? Math.round(n * 100) / 100 : null; };
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 100).map(it => ({
      part_name: str(it.part_name, 160), part_number: str(it.part_number, 60), quantity: Math.min(999, Math.max(1, Math.round(Number(String(it.quantity || 1).replace(',', '.')) || 1))),
      unit_price: money(it.unit_price), sale_price: money(it.sale_price),
    })).filter(it => it.part_name || it.part_number);
    if (!items.length) throw new HttpError(400, 'params', { message: 'Keine Positionen zum Übernehmen.' });
    const SUP = { stakis: 'Stahlgruber STAkis', wm: 'WM SE / Trost', coparts: 'PV Automotive / Coparts', autodoc: 'Autodoc', kfzteile24: 'kfzteile24', tyre24: 'Tyre24 / Alzura', interpneu: 'Interpneu', goeggel: 'Reifen Göggel', gundlach: 'Reifen Gundlach' };
    const supplierKey = SUP[body.supplier_key] ? body.supplier_key : 'sonstige';
    const supplierName = SUP[supplierKey] || str(body.supplier_name, 120) || 'Sonstiger Lieferant';
    const actor = `${ext.user_name || 'Browser-Erweiterung'} (Erweiterung)`;
    if (body.target === 'reifen') {
      // Neureifen-Wareneingang: gleiche EAN bzw. Größe + Profil → Bestand erhöhen, sonst Reifen-Artikel anlegen
      const arts = await db.list('TireArticle', { workshop_code: code }, { limit: 3000 });
      const low = v => String(v || '').toLowerCase();
      let created = 0, updated = 0, skipped = 0;
      for (const it of items) {
        const t = tireFromText(it.part_name, it.part_number);
        if (!t) { skipped++; continue; }
        const hit = (t.ean && arts.find(a => a.ean && a.ean === t.ean))
          || arts.find(a => a.kind !== 'felge' && +a.width === t.width && +a.ratio === t.ratio && +a.rim === t.rim && low(a.brand) === low(t.brand) && a.profile && low(a.profile) === low(t.profile));
        const dots = n => [...(Array.isArray(n) ? n : [])];
        let rec, after;
        if (hit) {
          after = (Number(hit.stock_quantity) || 0) + it.quantity;
          const ds = dots(hit.dots); const blank = ds.find(x => !x.dot); if (blank) blank.qty = (Number(blank.qty) || 0) + it.quantity; else ds.push({ dot: '', qty: it.quantity });
          await db.update('TireArticle', hit.id, { stock_quantity: after, dots: ds, ...(it.unit_price != null ? { purchase_price: it.unit_price } : {}), ...(hit.supplier_name ? {} : { supplier_name: supplierName, supplier_key: supplierKey }) });
          Object.assign(hit, { stock_quantity: after, dots: ds }); rec = hit; updated++;
        } else {
          after = it.quantity;
          rec = await db.create('TireArticle', Object.fromEntries(Object.entries({ workshop_code: code, kind: 'reifen', ...t, stock_quantity: it.quantity, min_stock: 0, dots: [{ dot: '', qty: it.quantity }], purchase_price: it.unit_price ?? undefined, supplier_key: supplierKey, supplier_name: supplierName, active: true }).filter(([, v]) => v !== undefined && v !== '')));
          arts.push(rec); created++;
        }
        await db.create('TireStockMove', { workshop_code: code, article_id: rec.id, article_label: `${t.brand} ${t.profile} ${t.size}`.replace(/\s+/g, ' ').trim(), type: 'wareneingang', qty: it.quantity, by: actor, note: `Browser-Erweiterung (${supplierName})`, stock_after: after }).catch(() => {});
      }
      if (!created && !updated) throw new HttpError(400, 'params', { message: 'In den Positionen wurde keine Reifengröße erkannt. Für Teile bitte „Lager“ oder einen Auftrag wählen.' });
      return { ok: true, target: 'reifen', created, updated, skipped };
    }
    if (body.target === 'lager') {
      // Wareneingang: Bestand erhöhen (gleiche Teilenummer), sonst neuen Artikel anlegen
      const inv = await db.list('InventoryItem', { workshop_code: code }, { limit: 2000 });
      const key = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      let created = 0, updated = 0;
      for (const it of items) {
        const hit = it.part_number ? inv.find(x => key(x.part_number) && key(x.part_number) === key(it.part_number)) : inv.find(x => String(x.name || '').toLowerCase() === it.part_name.toLowerCase());
        if (hit) {
          const qty = (Number(hit.stock_quantity) || 0) + it.quantity;
          await db.update('InventoryItem', hit.id, { stock_quantity: qty, ...(it.unit_price != null ? { price_per_unit: it.unit_price } : {}), ...(hit.supplier_name ? {} : { supplier_name: supplierName }) });
          hit.stock_quantity = qty; updated++;
        } else {
          const rec = await db.create('InventoryItem', Object.fromEntries(Object.entries({ workshop_code: code, name: it.part_name || it.part_number, part_number: it.part_number || undefined, stock_quantity: it.quantity, min_stock: 0, unit: 'Stück', supplier_name: supplierName, price_per_unit: it.unit_price ?? undefined, category: 'sonstiges' }).filter(([, v]) => v !== undefined)));
          inv.push(rec); created++;
        }
      }
      return { ok: true, target: 'lager', created, updated };
    }
    const order = await getRec('Order', String(body.order_id || ''));
    if (!order || order.workshop_code !== code) throw new HttpError(404, 'not_found', { message: 'Auftrag nicht gefunden.' });
    const toInvoice = !!body.to_invoice && !order.invoice_locked;
    let parts = 0, invoiced = 0;
    for (const it of items) {
      const vk = it.sale_price != null ? it.sale_price : (it.unit_price != null && markup ? Math.round(it.unit_price * (1 + markup / 100) * 100) / 100 : null);
      const po = await db.create('PartOrder', Object.fromEntries(Object.entries({
        workshop_code: code, related_order_id: order.id, status: 'offen', part_name: it.part_name || it.part_number, part_number: it.part_number || undefined,
        quantity: it.quantity, unit_price: it.unit_price ?? undefined, sale_price: vk ?? undefined, total_cost: it.unit_price != null ? Math.round(it.unit_price * it.quantity * 100) / 100 : undefined,
        supplier_key: supplierKey, supplier_name: supplierName, ordered_by: actor,
      }).filter(([, v]) => v !== undefined)));
      parts++;
      if (toInvoice && vk) {
        const ii = await db.create('InvoiceItem', { order_id: order.id, description: [po.part_name, po.part_number ? `(${po.part_number})` : ''].filter(Boolean).join(' '), item_type: 'ersatzteil', quantity: it.quantity, unit_price: vk, total: Math.round(vk * it.quantity * 100) / 100, ...(it.unit_price != null ? { cost_price: it.unit_price } : {}), workshop_code: code });
        await db.update('PartOrder', po.id, { invoice_item_id: ii.id }); invoiced++;
      }
    }
    return { ok: true, target: 'auftrag', order_id: order.id, order_number: order.order_number || '', parts, invoiced, invoice_locked: !!order.invoice_locked && !!body.to_invoice };
  }

  /* ---- Reifen-Warenwirtschaft: Preislisten der Großhändler (KV), Suche nach Größe, Angebot per Mail ---- */
  if (name === 'tirePriceListUpload' || name === 'tirePriceLists' || name === 'tirePriceListDelete' || name === 'tirePriceSearch' || name === 'tireOfferSend') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code);
    needKv();
    const prof = (await db.list('WorkshopProfile', { workshop_code: code }, { limit: 1 }).catch(() => []))[0] || null;
    const markup = Number(prof && prof.tire_markup_percent != null && prof.tire_markup_percent !== '' ? prof.tire_markup_percent : prof && prof.parts_markup_percent) || 0;
    if (name === 'tirePriceLists') return { ok: true, lists: await priceListMetas(env, code), markup_percent: markup };
    if (name === 'tirePriceSearch') {
      rateLimit('tps:' + user.id, 120, 60_000);
      const season = ['sommer', 'winter', 'ganzjahr'].includes(body.season) ? body.season : '';
      return { ok: true, markup_percent: markup, ...(await priceSearch(env, code, { dim: String(body.dim || '').slice(0, 80), season, markup })) };
    }
    if (name === 'tireOfferSend') {
      rateLimit('tos:' + user.id, 40, 3600_000);
      const offer = await getRec('TireOffer', String(body.offer_id || ''));
      if (!offer) throw new HttpError(404, 'not_found', { message: 'Angebot nicht gefunden.' });
      sameWorkshop(offer, code);
      const to = String(body.email || offer.email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new HttpError(400, 'params', { message: 'Bitte eine gültige E-Mail-Adresse des Kunden eintragen.' });
      if (!Array.isArray(offer.options) || !offer.options.length) throw new HttpError(400, 'params', { message: 'Das Angebot hat noch keine Variante.' });
      if (offer.status === 'angenommen' || offer.status === 'abgelehnt') throw new HttpError(409, 'answered', { message: 'Der Kunde hat bereits geantwortet.' });
      const token = randomHex(24);
      const validUntil = offer.valid_until && String(offer.valid_until).slice(0, 10) >= new Date().toISOString().slice(0, 10) ? String(offer.valid_until).slice(0, 10) : new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
      await db.update('TireOffer', offer.id, { token_hash: await sha256Hex(token), status: 'gesendet', sent_at: new Date().toISOString(), valid_until: validUntil, email: to });
      const ws = await h.workshopInfo(code);
      const link = `${origin}/angebot?t=${token}`;
      const escH = v => String(v == null ? '' : v).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
      const [y, m, d] = validUntil.split('-');
      const res = await h.sendMail({
        to, replyTo: ws.email, orderId: offer.order_id || null, code, statusText: 'Reifenangebot',
        subject: `Ihr Reifenangebot – ${ws.name}`,
        html: h.mailHtml({ title: `Hallo ${offer.customer_name || ''},`,
          intro: `${offer.reason ? escH(offer.reason) + '<br><br>' : ''}wir haben Ihnen ein Angebot für neue Reifen zusammengestellt${offer.options.length > 1 ? ` – mit ${offer.options.length} Varianten zur Auswahl` : ''}. Wählen Sie online Ihre Variante und einen Wunschtermin für den Wechsel.`,
          rows: [['Kennzeichen', offer.license_plate || '–'], ['Reifengröße', offer.dimension || '–'], ['Gültig bis', `${d}.${m}.${y}`]],
          button: { label: 'Angebot ansehen', href: link }, footer: h.contactFooter(ws) }),
      });
      if (!res.sent) {
        await db.update('TireOffer', offer.id, { status: offer.status || 'entwurf', token_hash: '' }).catch(() => {});
        throw new HttpError(502, 'mail_failed', { message: res.reason === 'not_configured' ? 'Der E-Mail-Versand ist noch nicht eingerichtet.' : 'Die E-Mail konnte nicht gesendet werden.' });
      }
      return { ok: true, sent: true, valid_until: validUntil };
    }
    const sk = String(body.supplier_key || '');
    if (!/^[a-z0-9-]{2,30}$/.test(sk)) throw new HttpError(400, 'params', { message: 'Bitte einen Lieferanten wählen.' });
    if (name === 'tirePriceListDelete') { await env.PHOTOS.delete(`${PL_PREFIX}${code}/${sk}`); return { ok: true }; }
    rateLimit('tpu:' + user.id, 30, 3600_000);
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 40000) : [];
    if (!rows.length) throw new HttpError(400, 'params', { message: 'Die Preisliste enthält keine Zeilen.' });
    const r = await priceListPut(env, code, sk, String(body.supplier_name || TIRE_SUPPLIERS[sk] || sk).slice(0, 80), rows);
    if (!r.count) { await env.PHOTOS.delete(`${PL_PREFIX}${code}/${sk}`); throw new HttpError(400, 'params', { message: 'In der Datei wurden keine Reifen mit Größe und Einkaufspreis erkannt.' }); }
    return { ok: true, ...r };
  }

  if (name === 'alexRecommendations') {
    const user = await authUser();
    let code = user.workshop_code;
    if (!code) { const ws = await db.list('Workshop', { owner_user_id: user.id }, { limit: 1 }); code = ws[0] ? ws[0].code : ''; }
    if (!code) return { recommendations: [] };
    const hit = recCache.get(code);
    if (hit && Date.now() - hit.ts < 60_000) return { recommendations: hit.recs };
    const q = { workshop_code: code };
    const [orders, approvals, appointments, inventory, tires, employees] = await Promise.all(
      ['Order', 'ApprovalRequest', 'Appointment', 'InventoryItem', 'TireSet', 'Employee'].map(e => db.list(e, q)));
    const recs = computeRecommendations({ orders, approvals, appointments, inventory, tires, employees: employees.filter(e => e.is_active !== false) });
    recCache.set(code, { ts: Date.now(), recs });
    return { recommendations: recs };
  }

  if (name === 'scanTire') {
    const user = await authUser();
    const dataUrls = (Array.isArray(body.images) ? body.images : []).slice(0, 3);
    const existing = (Array.isArray(body.image_urls) ? body.image_urls : []).slice(0, 3);
    if (!dataUrls.length && !existing.length) throw new HttpError(400, 'params');
    const imageUrls = [...existing];
    const forAi = [];
    for (const u of existing) forAi.push(await photoUrlToDataUrl(u));
    for (const d of dataUrls) { decodeDataUrl(d); forAi.push(d); imageUrls.push(await storePhoto(user.workshop_code, 'reifenscan', d)); }
    const result = await tireScanImages('u:' + user.id, forAi.slice(0, 3), env);
    countUsage('scans', 1, user.workshop_code || undefined);
    return { ok: true, result, image_urls: imageUrls };
  }

  if (name === 'scanRegistration') {
    const user = await authUser();
    let images = [];
    let tempKey = null;
    if (body.token) {
      const tok = await resolveToken('RegistrationScanToken', body.token);
      sameWorkshop(tok, user.workshop_code);
      const photo = readJson(tok.photo, null);
      if (photo && photo.res) {
        // Live-Scan am Handy: Ergebnis liegt schon vor (kein Foto gespeichert) – einmal abholen, dann löschen
        needKv();
        const stored = await env.PHOTOS.get(photo.res, { type: 'json' });
        await env.PHOTOS.delete(photo.res).catch(() => {});
        await db.update('RegistrationScanToken', tok.id, { photo: '' });
        if (!stored) throw new HttpError(410, 'expired', { message: 'Das Scan-Ergebnis ist abgelaufen. Bitte noch einmal scannen.' });
        return { ok: true, result: stored };
      }
      if (!photo || !photo.kv) throw new HttpError(400, 'no_photo');
      needKv();
      const obj = await env.PHOTOS.getWithMetadata(photo.kv, { type: 'arrayBuffer' });
      if (!obj || !obj.value) throw new HttpError(400, 'no_photo');
      images = [`data:${(obj.metadata && obj.metadata.contentType) || 'image/jpeg'};base64,${b64(new Uint8Array(obj.value))}`];
      tempKey = photo.kv;
    } else {
      images = (Array.isArray(body.images) ? body.images : []).slice(0, 2);
      images.forEach(d => decodeDataUrl(d));
    }
    if (!images.length) throw new HttpError(400, 'upload_failed');
    const result = await registrationScan('u:' + user.id, images, env);
    if (tempKey) await env.PHOTOS.delete(tempKey).catch(() => {}); // Datenschutz: Foto sofort löschen
    return { ok: true, result };
  }

  // E-Mail-Postfach der Werkstatt (IMAP/SMTP, Zugangsdaten verschlüsselt im Speicher)
  if (MAIL_FUNCTIONS.has(name)) {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code);
    const storeReceipt = async ({ bytes, contentType, filename, source }) => {
      const ext = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[contentType] || (/\.pdf$/i.test(filename) ? 'pdf' : null);
      if (!ext) throw new HttpError(400, 'invalid_file', { message: 'Nur PDF- und Bilddateien (JPG, PNG) können als Beleg übernommen werden.' });
      if (bytes.length > 15 * 1024 * 1024) throw new HttpError(413, 'too_large', { message: 'Datei ist zu groß (max. 15 MB).' });
      const ct = ext === 'pdf' ? 'application/pdf' : ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
      const key = `_rcpt/${code}/${new Date().toISOString().slice(0, 7)}/${h.randomHex(16)}.${ext}`;
      const hash = await bytesHash(bytes);
      const fname = String(filename || '').replace(/[^\w.\- äöüÄÖÜß()]/g, '').slice(0, 100);
      await env.PHOTOS.put(key, bytes, { metadata: { contentType: ct, name: fname, sha256: hash, uploaded_at: new Date().toISOString(), by: user.email || user.id, source: String(source || '').slice(0, 200) } });
      countUsage('photos', 1, code);
      return { file_url: 'kv:' + key, file_name: fname, content_type: ct, size: bytes.length, sha256: hash };
    };
    return handleMail(name, body, { env, db, user, code, h: { HttpError, rateLimit }, storeReceipt, bg });
  }

  // Belege (Eingangsrechnungen, Quittungen) privat ablegen: nur die eigene Werkstatt kann sie abrufen, nie überschrieben
  if (name === 'receiptUpload') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    needKv();
    rateLimit('rcptup:' + user.id, 200, 3600_000);
    const m = /^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(body.data_url || ''));
    if (!m) throw new HttpError(400, 'invalid_file', { message: 'Bitte ein Foto (JPG, PNG) oder eine PDF-Datei hochladen.' });
    const bin = atob(m[2].replace(/\s+/g, ''));
    if (bin.length > 15 * 1024 * 1024) throw new HttpError(413, 'too_large', { message: 'Datei ist zu groß (max. 15 MB).' });
    const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' }[m[1]];
    const key = `_rcpt/${code}/${new Date().toISOString().slice(0, 7)}/${h.randomHex(16)}.${ext}`;
    const hash = await bytesHash(bytes);
    const name = String(body.name || '').replace(/[^\w.\- äöüÄÖÜß()]/g, '').slice(0, 100);
    await env.PHOTOS.put(key, bytes, { metadata: { contentType: m[1], name, sha256: hash, uploaded_at: new Date().toISOString(), by: user.email || user.id } });
    countUsage('photos', 1, code);
    return { ok: true, file_url: 'kv:' + key, file_name: name, content_type: m[1], size: bytes.length, sha256: hash };
  }
  if (name === 'receiptFile') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    needKv();
    const key = String(body.file_url || '').replace(/^kv:/, '');
    if (!key.startsWith(`_rcpt/${code}/`) || key.includes('..')) throw new HttpError(403, 'forbidden');
    const obj = await env.PHOTOS.getWithMetadata(key, { type: 'arrayBuffer' });
    if (!obj || !obj.value) throw new HttpError(404, 'not_found', { message: 'Beleg-Datei nicht gefunden.' });
    const bytes = new Uint8Array(obj.value);
    const md = obj.metadata || {};
    return { ok: true, content_type: md.contentType || 'application/octet-stream', file_name: md.name || key.split('/').pop(), data_base64: b64(bytes), verified: !md.sha256 || md.sha256 === await bytesHash(bytes) };
  }

  // Fällige Abos der eigenen Werkstatt sofort buchen (sonst jede Nacht automatisch)
  if (name === 'subscriptionsRun') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    rateLimit('subs:' + user.id, 30, 3600_000);
    return { ok: true, ...(await h.runSubscriptions(code)) };
  }

  // Eingangsbeleg per Foto auslesen (Buchhaltung → Eingang). Das Foto wird hier nicht gespeichert.
  if (name === 'scanReceipt') {
    const user = await authUser();
    const code = await workshopOf(user);
    if (!code) throw new HttpError(403, 'no_workshop');
    await h.gate(code);
    const images = (Array.isArray(body.images) ? body.images : []).slice(0, 2);
    images.forEach(d => { const x = decodeDataUrl(d); if (!/^image\//.test(x.contentType || x.type || '')) throw new HttpError(400, 'image_only', { message: 'Bitte ein Foto (JPG/PNG) verwenden. PDFs bitte von Hand erfassen.' }); });
    if (!images.length) throw new HttpError(400, 'upload_failed');
    const result = await receiptScan('u:' + user.id, images, env);
    countUsage('scans', 1, code);
    return { ok: true, result };
  }

  if (name === 'createTireScanToken') {
    const user = await authUser();
    let label = 'Reifenscan – neuer Reifen';
    if (body.order_id) {
      const o = await getRec('Order', body.order_id); if (!o) throw new HttpError(404, 'not_found'); sameWorkshop(o, user.workshop_code);
      label = `Reifenscan – ${o.vehicle_brand || ''} ${o.vehicle_model || ''} · ${o.license_plate || ''}`.replace(/\s+/g, ' ').trim();
    } else if (body.tire_set_id) {
      const t = await getRec('TireSet', body.tire_set_id); if (!t) throw new HttpError(404, 'not_found'); sameWorkshop(t, user.workshop_code);
      label = `Reifenscan – ${t.brand || ''} ${t.model || ''} · ${t.license_plate || t.customer_name || ''}`.replace(/\s+/g, ' ').trim();
    }
    const r = await newToken('TireScanToken', { order_id: body.order_id || '', tire_set_id: body.tire_set_id || '', workshop_code: user.workshop_code, context_label: label, photos: '[]', ready: false });
    return { ...r, context_label: label };
  }

  if (name === 'createRegistrationScanToken') {
    const user = await authUser();
    let label = 'Fahrzeugschein scannen';
    if (body.order_id) {
      const o = await getRec('Order', body.order_id); if (!o) throw new HttpError(404, 'not_found'); sameWorkshop(o, user.workshop_code);
      label = `Fahrzeugschein – ${o.license_plate || o.customer_name || ''}`.trim();
    }
    const r = await newToken('RegistrationScanToken', { order_id: body.order_id || '', workshop_code: user.workshop_code, context_label: label, photo: '', ready: false });
    return { ...r, context_label: label };
  }

  if (name === 'createPhotoUploadToken') {
    const user = await authUser();
    if (!body.order_id && !body.draft_key) throw new HttpError(400, 'params');
    if (body.order_id) { const o = await getRec('Order', body.order_id); if (!o) throw new HttpError(404, 'not_found'); sameWorkshop(o, user.workshop_code); }
    return newToken('PhotoUploadToken', { order_id: body.order_id || '', draft_key: String(body.draft_key || '').slice(0, 80), workshop_code: user.workshop_code, used_count: 0, photo_url: '' });
  }

  /* ---- Öffentlich (Handy) ---- */
  if (name === 'tireScanPublic') {
    rateLimit('pub:' + ip, 60, 60_000);
    const tok = await resolveToken('TireScanToken', body.token);
    const photos = readJson(tok.photos, []);
    if (body.action === 'context') return { label: tok.context_label || 'Reifenscan', order_id: tok.order_id, tire_set_id: tok.tire_set_id, photos };
    if (body.action === 'status') return { photos, ready: !!tok.ready };
    if (body.action === 'finish') { await db.update('TireScanToken', tok.id, { ready: true }); return { ok: true }; }
    if (!body.data_url) throw new HttpError(400, 'params');
    if (photos.length >= 6) throw new HttpError(400, 'too_many_photos');
    const url = await storePhoto(tok.workshop_code, tok.order_id && /^[a-z0-9]+$/.test(tok.order_id) ? tok.order_id : 'reifenscan', body.data_url);
    const slot = Number(body.slot) || 0;
    photos.push({ url, slot, caption: SLOT_LABELS[slot] || 'Reifenscan' });
    await db.update('TireScanToken', tok.id, { photos: JSON.stringify(photos) });
    return { ok: true, file_url: url, photos };
  }

  if (name === 'registrationScanPublic') {
    rateLimit('pub:' + ip, 60, 60_000);
    const tok = await resolveToken('RegistrationScanToken', body.token);
    const photo = readJson(tok.photo, null);
    if (body.action === 'context') return { label: tok.context_label || 'Fahrzeugschein scannen' };
    if (body.action === 'status') return { has_photo: !!(photo && (photo.kv || photo.res)), ready: !!tok.ready, live: !!(photo && photo.res) };
    if (body.action === 'finish') { await db.update('RegistrationScanToken', tok.id, { ready: true }); return { ok: true }; }
    if (!body.data_url) throw new HttpError(400, 'params');
    needKv();
    if (body.action === 'scan') {
      // Live-Scan: sofort auswerten, Foto nie speichern; das beste Ergebnis bleibt 30 Min. für den Bildschirm liegen
      const attempts = (photo && Number(photo.attempts)) || 0;
      if (attempts >= 8) throw new HttpError(429, 'too_many', { message: 'Zu viele Versuche mit diesem Code. Bitte am Bildschirm einen neuen Code erzeugen.' });
      rateLimit('regw:' + tok.workshop_code, 80, 3600_000);
      decodeDataUrl(body.data_url);
      const result = await registrationScan('t:' + tok.id, [body.data_url], env);
      countUsage('scans', 1, tok.workshop_code || undefined);
      const { score, complete } = registrationScore(result);
      let key = photo && photo.res; let best = (photo && Number(photo.score)) || -1;
      if (score > best) {
        if (!key) key = `regres/${randomHex(16)}`;
        await env.PHOTOS.put(key, JSON.stringify(result), { expirationTtl: TOKEN_TTL_MIN * 60 });
        best = score;
      }
      if (photo && photo.kv) await env.PHOTOS.delete(photo.kv).catch(() => {});
      await db.update('RegistrationScanToken', tok.id, { photo: JSON.stringify({ res: key, score: best, attempts: attempts + 1 }), ...(complete ? { ready: true } : {}) });
      return { ok: true, result, complete, attempts: attempts + 1 };
    }
    const { bytes, contentType } = decodeDataUrl(body.data_url);
    if (photo && photo.kv) await env.PHOTOS.delete(photo.kv).catch(() => {});
    const key = `regtmp/${randomHex(16)}`; // nie über /photo/ abrufbar, verfällt nach 30 Min.
    await env.PHOTOS.put(key, bytes, { metadata: { contentType }, expirationTtl: TOKEN_TTL_MIN * 60 });
    await db.update('RegistrationScanToken', tok.id, { photo: JSON.stringify({ kv: key }) });
    return { ok: true };
  }

  if (name === 'uploadVehiclePhotoByToken') {
    rateLimit('pub:' + ip, 60, 60_000);
    const tok = await resolveToken('PhotoUploadToken', body.token);
    if (body.action === 'context') {
      if (tok.order_id) {
        const o = await getRec('Order', tok.order_id); if (!o) throw new HttpError(404, 'not_found');
        return { order: { vehicle_brand: o.vehicle_brand || '', vehicle_model: o.vehicle_model || '', license_plate: o.license_plate || '' } };
      }
      return { draft: true, label: 'Fahrzeugfoto' };
    }
    if (body.action === 'status') return { photo_url: tok.photo_url || '', order_id: tok.order_id || '' };
    if (body.action === 'bind') {
      if (!tok.draft_key) throw new HttpError(400, 'not_draft');
      if (!body.order_id) throw new HttpError(400, 'params');
      if (!tok.photo_url) throw new HttpError(400, 'no_photo');
      const o = await getRec('Order', body.order_id); if (!o) throw new HttpError(404, 'not_found');
      if (o.workshop_code && tok.workshop_code && o.workshop_code !== tok.workshop_code) throw new HttpError(403, 'forbidden');
      await db.create('MediaItem', { order_id: o.id, file_url: tok.photo_url, media_type: 'foto', caption: 'Fahrzeugfoto', uploaded_by_name: 'Handy-Upload', workshop_code: tok.workshop_code });
      await db.update('Order', o.id, { vehicle_photo: tok.photo_url });
      await db.remove('PhotoUploadToken', tok.id).catch(() => {});
      return { ok: true, file_url: tok.photo_url };
    }
    if (body.action === 'discard') { await db.remove('PhotoUploadToken', tok.id).catch(() => {}); return { ok: true }; }
    if (!body.data_url) throw new HttpError(400, 'params');
    if ((Number(tok.used_count) || 0) >= 10) throw new HttpError(429, 'too_many_uploads');
    const url = await storePhoto(tok.workshop_code, tok.order_id && /^[a-z0-9]+$/.test(tok.order_id) ? tok.order_id : 'fahrzeugfoto', body.data_url);
    if (tok.order_id) {
      await db.create('MediaItem', { order_id: tok.order_id, file_url: url, media_type: 'foto', caption: 'Fahrzeugfoto', uploaded_by_name: 'Handy-Upload', workshop_code: tok.workshop_code });
      await db.update('Order', tok.order_id, { vehicle_photo: url });
      await db.update('PhotoUploadToken', tok.id, { used_count: (Number(tok.used_count) || 0) + 1 });
    } else {
      await db.update('PhotoUploadToken', tok.id, { photo_url: url, used_count: (Number(tok.used_count) || 0) + 1 });
    }
    return { ok: true, file_url: url };
  }

  throw new HttpError(404, 'unknown_function');
}
