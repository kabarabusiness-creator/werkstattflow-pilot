// WhatsApp-Agent für Kfz-Werkstätten (Meta WhatsApp Cloud API, ohne Zwischenanbieter).
//
// 1) Kunde schreibt der Werkstatt-Nummer → Meta ruft /wa/webhook → Assistent „Alex“: Begrüßung mit Menü und
//    geführte Terminbuchung laufen fest programmiert, freie Fragen beantwortet die KI (Cloudflare Workers AI). Sie
//    beantwortet Fragen zur Werkstatt, nennt den Stand des eigenen Auftrags, fragt Termine an und
//    übergibt schwierige Fälle per Mail an die Werkstatt. Nur Werkstatt-Themen (Meta verbietet
//    allgemeine KI-Assistenten auf der Business-Plattform).
// 2) HU-/Service-Erinnerungen als von Meta freigegebene Vorlagen – nur an Kunden mit Werbe-Einwilligung,
//    Abmeldung per „STOP“. Antworten darauf landen wieder bei der KI (z. B. Termin vereinbaren).
//
// Einrichtung: Secrets WA_TOKEN (System-User-Token) und WA_APP_SECRET (Signaturprüfung); WA_VERIFY_TOKEN
// ist optional. Je Werkstatt ein Aufruf von waActivate (Dashboard): Nummer registrieren, Webhook,
// Vorlagen, Modul „whatsapp“ und Zuordnung. waConfig ändert/entfernt nur die Zuordnung.
// Gespräche liegen 30 Tage im KV-Speicher (nur letzte 20 Nachrichten), danach automatisch gelöscht.

import { receiptMessage, receiptFunction, receiptNumber } from './wa_receipts.js';
import { runAi, parseJsonLoose, withTimeout, TEXT_MODEL, CHAT_MODEL } from './ai.js';
import { tryOrderFromAppointment } from './auto_order.js';
import { parseWhen, findService, findCar, MONTH_NAME } from './wa_dates.js';

export const WA_FUNCTIONS = new Set(['waStatus', 'waConfig', 'waActivate', 'waReminder', 'waBelege']);
const GRAPH = env => `https://graph.facebook.com/${env.WA_GRAPH_VERSION || 'v23.0'}`;
const CONV_TTL = 30 * 86400;
const MAX_HISTORY = 20;
const MAX_PER_RUN = 50;
const HANDOFF_PAUSE_MS = 2 * 3600_000;
const STATUS_DE = {
  termin_geplant: 'Termin geplant', fahrzeug_angenommen: 'Fahrzeug angenommen', diagnose_laeuft: 'Diagnose läuft', kostenvoranschlag: 'Kostenvoranschlag wird erstellt',
  freigabe_erforderlich: 'Ihre Freigabe wird benötigt', ersatzteile_bestellt: 'Ersatzteile bestellt', warte_auf_ersatzteile: 'Wartet auf Ersatzteile',
  reparatur_laeuft: 'Reparatur läuft', qualitaetspruefung: 'Qualitätsprüfung', abholbereit: 'Abholbereit', abgeschlossen: 'Abgeschlossen',
};
const WEEKDAY = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const OPTOUT_RE = /^\s*(stop+|abmelden|abbestellen|keine\s+(werbung|erinnerungen?|nachrichten))\s*[.!]?\s*$/i;
export const DEFAULT_TEMPLATES = { hu: 'al_hu_erinnerung', service: 'al_service_erinnerung' };
// Texte der Erinnerungs-Vorlagen (Meta erlaubt keinen Platzhalter am Anfang oder Ende des Textes)
const TEMPLATE_FOOTER = 'Keine Erinnerungen mehr? Antworten Sie STOP.';
export const TEMPLATE_TEXTS = {
  hu: 'Hallo {{1}}, die Hauptuntersuchung (HU/AU) für Ihr Fahrzeug {{2}} ist am {{3}} fällig. Sollen wir einen Termin für Sie eintragen? Antworten Sie einfach hier. Viele Grüße von {{4}}, Ihrer Kfz-Werkstatt.',
  service: 'Hallo {{1}}, der nächste Service für Ihr Fahrzeug {{2}} ist am {{3}} fällig. Regelmäßige Wartung schützt vor teuren Schäden. Wann passt es Ihnen? Antworten Sie einfach hier. Viele Grüße von {{4}}, Ihrer Kfz-Werkstatt.',
};
const TEMPLATE_EXAMPLE = ['Frau Muster', 'AB-CD 123', '15.01.2027', 'Autohaus Beispiel'];

// Telefonnummer → WhatsApp-ID (nur Ziffern, mit Ländervorwahl, deutsche Nummern ohne Vorwahl → 49…)
export function waId(s) {
  let d = String(s || '').replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (d.startsWith('0')) d = '49' + d.slice(1);
  return /^\d{8,15}$/.test(d) ? d : '';
}
const addDays = (iso, n) => { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const dow = iso => new Date(iso + 'T12:00:00Z').getUTCDay();
const dayLabel = iso => { const [y, m, dd] = iso.split('-'); return `${WEEKDAY[dow(iso)]}, ${dd}.${m}.${y}`; };
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- Speicher (KV) ---------- */
const cfgKey = code => `wa:cfg:${code}`;
const pnKey = id => `wa:pn:${id}`;
const convKey = (code, id) => `wa:conv2:${code}:${id}`;
async function kvJson(env, key) { try { return env.PHOTOS ? await env.PHOTOS.get(key, { type: 'json' }) : null; } catch { return null; } }
async function kvPut(env, key, val, ttl) { if (env.PHOTOS) await env.PHOTOS.put(key, JSON.stringify(val), ttl ? { expirationTtl: ttl } : undefined); }
export const waConfigOf = (env, code) => kvJson(env, cfgKey(code));
const contentKey = code => `wa:content:${code}`;

/* ---------- Meta Cloud API ---------- */
export async function graph(env, path, payload, { method = 'POST', form } = {}) {
  if (!env.WA_TOKEN) throw new Error('wa_not_configured');
  const init = form
    ? { method, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }
    : { method, headers: { Authorization: `Bearer ${env.WA_TOKEN}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}) };
  const res = await fetch(`${GRAPH(env)}/${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const er = (data && data.error) || {};
    const msg = er.error_user_msg || er.message || `HTTP ${res.status}`; console.log('wa_error', res.status, String(msg).slice(0, 300));
    const e = new Error(msg); e.status = res.status; e.code = er.code; throw e;
  }
  return data;
}
export const sendText = (env, pn, to, text) => graph(env, `${pn}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { preview_url: false, body: String(text).slice(0, 1500) } });
// Auswahlliste bzw. Antwort-Buttons (nur innerhalb von 24 h nach der Kundennachricht erlaubt – also bei Antworten)
async function sendReply(env, pn, to, text, ui) {
  if (!ui) return sendText(env, pn, to, text);
  const body = { text: String(text).slice(0, 1024) };
  const interactive = ui.rows
    ? { type: 'list', body, action: { button: ui.button.slice(0, 20), sections: [{ title: 'Auswahl', rows: ui.rows.slice(0, 10).map(r => ({ id: r.id, title: String(r.title).slice(0, 24), ...(r.description ? { description: String(r.description).slice(0, 72) } : {}) })) }] } }
    : { type: 'button', body, action: { buttons: ui.buttons.slice(0, 3).map(([id, title]) => ({ type: 'reply', reply: { id, title: String(title).slice(0, 20) } })) } };
  try { return await graph(env, `${pn}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'interactive', interactive }); }
  catch (e) { return sendText(env, pn, to, text); }
}
const sendTemplate = (env, pn, to, name, params, lang = 'de') => graph(env, `${pn}/messages`, { messaging_product: 'whatsapp', to, type: 'template',
  template: { name, language: { code: lang }, components: [{ type: 'body', parameters: params.map(t => ({ type: 'text', text: clean(t, 200) || '–' })) }] } });
// Gelesen-Haken und „schreibt …“, damit der Kunde sofort sieht, dass etwas passiert
const markRead = (env, pn, id) => {
  const body = { messaging_product: 'whatsapp', status: 'read', message_id: id };
  return graph(env, `${pn}/messages`, { ...body, typing_indicator: { type: 'text' } }).catch(() => graph(env, `${pn}/messages`, body)).catch(() => {});
};

async function hmacHex(secret, body) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// Bestätigungs-Wort für den Webhook: eigenes Secret, sonst aus dem Admin-Schlüssel abgeleitet
export async function waVerifyToken(env) {
  if (env.WA_VERIFY_TOKEN) return env.WA_VERIFY_TOKEN;
  if (!env.ADMIN_KEY) return '';
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${env.ADMIN_KEY}|wa-verify`));
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}
function sameHex(a, b) { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }

/* ---------- Webhook ---------- */
export async function waWebhook(d, env, request, ctx) {
  const url = new URL(request.url);
  if (request.method === 'GET') {
    // Bestätigung beim Einrichten des Webhooks in der Meta-App
    const token = await waVerifyToken(env);
    const ok = !!token && url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === token;
    return new Response(ok ? String(url.searchParams.get('hub.challenge') || '') : 'forbidden', { status: ok ? 200 : 403 });
  }
  if (request.method !== 'POST') return new Response('method', { status: 405 });
  const raw = await request.text();
  if (raw.length > 512_000) return new Response('too_large', { status: 413 });
  if (!env.WA_APP_SECRET) return new Response('not_configured', { status: 503 });
  const sig = String(request.headers.get('X-Hub-Signature-256') || '').replace(/^sha256=/, '');
  if (!/^[a-f0-9]{64}$/.test(sig) || !sameHex(sig, await hmacHex(env.WA_APP_SECRET, raw))) return new Response('bad_signature', { status: 401 });
  let payload; try { payload = JSON.parse(raw); } catch { return new Response('bad_json', { status: 400 }); }
  // Sofort 200 an Meta (sonst wiederholt Meta die Zustellung); Verarbeitung im Hintergrund
  const work = processPayload(d, env, payload).catch(e => { console.log('wa_process', String(e && e.stack || e)); d.logError && d.logError('wa_webhook', e); });
  if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
  return new Response('ok', { status: 200 });
}

async function processPayload(d, env, payload) {
  for (const entry of (payload && payload.entry) || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      const pn = v.metadata && v.metadata.phone_number_id;
      if (!pn || !Array.isArray(v.messages)) continue; // Zustellstatus u. Ä. ignorieren
      const names = new Map((v.contacts || []).map(c => [c.wa_id, c.profile && c.profile.name]));
      const platform = !!receiptNumber(env) && String(v.metadata.display_phone_number || '').replace(/\D/g, '') === receiptNumber(env);
      for (const m of v.messages) await answerSafely(d, env, pn, m, names.get(m.from) || '', platform);
    }
  }
}

// Nie stumm bleiben: Bricht die Verarbeitung ab oder dauert sie zu lange (Cloudflare beendet sie nach ~30 s), bekommt der Kunde trotzdem eine Nachricht
async function answerSafely(d, env, pn, m, profileName, platform) {
  const state = {};
  try { await withTimeout(handleMessage(d, env, pn, m, profileName, platform, state), Number(env.WA_DEADLINE_MS) || DEADLINE_MS); }
  catch (e) {
    console.log('wa_failed', String((e && e.stack) || e).slice(0, 600));
    if (d.logError) d.logError('wa_message', e);
    if (state.active && !state.answered) await sendText(env, pn, String(m.from), 'Entschuldigung, das hat gerade nicht geklappt. Bitte schreiben Sie mir Ihre Nachricht in einer Minute noch einmal.').catch(() => {});
  }
}

function messageText(m) {
  if (m.type === 'text') return m.text && m.text.body;
  if (m.type === 'button') return m.button && (m.button.text || m.button.payload);
  if (m.type === 'interactive') { const i = m.interactive || {}; return (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title); }
  return null;
}
// ID eines angetippten Menüpunkts bzw. Buttons
function messageChoice(m) {
  const i = m.type === 'interactive' ? m.interactive || {} : {};
  return String((i.button_reply && i.button_reply.id) || (i.list_reply && i.list_reply.id) || '').slice(0, 200);
}

const ASSISTANT = 'Alex';
const FLOW_TTL_MS = 3600_000;
const DEADLINE_MS = 25_000;
const AI_TIMEOUT_MS = 15_000; // je Modell; die gesamte Verarbeitung muss vor DEADLINE_MS fertig sein
const AI_HEDGE_MS = 4000;
const HORIZON = 45; // so viele Werktage im Voraus sind per WhatsApp buchbar
const MAX_OPEN_REQUESTS = 3;
const GREETING_RE = /^\s*(hallo+|hi|hey|huhu|moin( moin)?|servus|grü(ß|ss) (gott|dich)|guten (morgen|tag|abend)|men(ü|ue|u)|start)([ ,]+(zusammen|alex|team))?[\s!.,👋🙂😊]*$/iu;
const BOOK_RE = /^\s*(termin(e)?|termin (buchen|vereinbaren|machen|anfragen)|ich (möchte|will|brauche|hätte gern(e)?)( gern(e)?)? einen termin( (buchen|vereinbaren|machen))?)[\s!.?]*$/i;
const PRICES_RE = /^\s*(preise?|leistungen|preisliste|leistungen ?(&|und) ?preise)[\s!.?]*$/i;
const OFFERS_RE = /^\s*(angebote?|aktionen?|rabatte?)[\s!.?]*$/i;
const CANCEL_RE = /^\s*(abbrechen|abbruch|doch nicht|stornieren)[\s!.]*$/i;

const price = x => x.base_price ? `ab ${x.base_price} €` : x.price_range_min ? `ab ${x.price_range_min} €` : '';
const duration = x => x.estimated_duration_minutes ? `ca. ${x.estimated_duration_minutes} Min.` : '';
const cut = (s, n) => { const t = String(s || ''); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

const MENU = {
  button: 'Menü öffnen',
  rows: [
    { id: 'book', title: 'Termin buchen', description: 'Freien Tag und Uhrzeit wählen' },
    { id: 'prices', title: 'Leistungen & Preise', description: 'Was wir anbieten' },
    { id: 'offers', title: 'Aktuelle Angebote', description: 'Aktionen und Tipps zur Saison' },
    { id: 'status', title: 'Stand meines Autos', description: 'Wie weit ist der Auftrag?' },
    { id: 'info', title: 'Kontakt & Zeiten', description: 'Adresse, Telefon, Öffnungszeiten' },
    { id: 'team', title: 'Mitarbeiter sprechen', description: 'Das Team meldet sich bei Ihnen' },
  ],
};

/* Gesprächsstand. KV liefert bis zu ~60 s alte Werte – bei schnell angetippten Menüs ging so die Auswahl verloren.
 * Deshalb liegt jedes Gespräch in einem eigenen Durable Object (immer aktuell, löscht sich nach CONV_TTL selbst). */
export class WaChat {
  constructor(state) { this.state = state; }
  async fetch(request) {
    if (request.method !== 'PUT') return Response.json((await this.state.storage.get('conv')) || null);
    await this.state.storage.put('conv', await request.json());
    // Gespräche löschen sich selbst; Verknüpfungen („keep“) bleiben, bis sie entfernt werden
    if (!request.headers.get('x-keep')) await this.state.storage.setAlarm(Date.now() + CONV_TTL * 1000);
    return Response.json(true);
  }
  async alarm() { await this.state.storage.deleteAll(); }
}
// Gespräche in der EU speichern, wo die Plattform das anbietet
function objStub(env, name) {
  let ns = env.WA_CHAT;
  try { if (ns.jurisdiction) ns = ns.jurisdiction('eu'); } catch { /* lokal nicht verfügbar */ }
  return ns.get(ns.idFromName(name));
}
const chatStub = (env, code, from) => objStub(env, convKey(code, from));
// Dauerhafte Einträge (ohne Rückfall: Berechtigungen dürfen nie aus veralteten Daten kommen)
export async function stateGet(env, key) {
  if (!env.WA_CHAT) return kvJson(env, key);
  return (await objStub(env, key).fetch('https://chat/')).json();
}
export async function statePut(env, key, value) {
  if (!env.WA_CHAT) return value == null ? env.PHOTOS.delete(key) : kvPut(env, key, value);
  const r = await objStub(env, key).fetch('https://chat/', { method: 'PUT', headers: { 'x-keep': '1' }, body: JSON.stringify(value) });
  if (!r.ok) throw new Error('state_write');
}
// Fällt das Durable Object aus, antwortet der Assistent trotzdem (dann über KV)
async function loadConv(env, code, from) {
  if (env.WA_CHAT) try { return await (await chatStub(env, code, from).fetch('https://chat/')).json(); }
  catch (e) { console.log('wa_chat_load', String(e.message || e).slice(0, 200)); }
  return kvJson(env, convKey(code, from));
}
async function saveConv(env, code, from, conv) {
  if (env.WA_CHAT) try { const r = await chatStub(env, code, from).fetch('https://chat/', { method: 'PUT', body: JSON.stringify(conv) }); if (r.ok) return; }
  catch (e) { console.log('wa_chat_save', String(e.message || e).slice(0, 200)); }
  await kvPut(env, convKey(code, from), conv, CONV_TTL);
}

async function handleMessage(d, env, pn, m, profileName, platform, state) {
  const { db } = d;
  if (!m || !m.id || !/^\d{8,15}$/.test(String(m.from || ''))) return;
  // Meta stellt manchmal doppelt zu → jede Nachricht nur einmal beantworten
  if (await kvJson(env, `wa:seen:${m.id}`)) return;
  await kvPut(env, `wa:seen:${m.id}`, 1, 86400);
  const st = await d.readSettings(env);
  // Belege vom Werkstatt-Team (nur an die AutoLeitwerk-Nummer, nur verbundene Absender)
  if (platform && !st.maintenance && await receiptMessage(d, env, pn, m, messageText(m))) { markRead(env, pn, m.id); return; }
  const code = await kvJson(env, pnKey(pn));
  if (!code) return;
  const on = w => !!w && w.is_active !== false && d.parseModules(w).whatsapp === true;
  let ws = (await d.cachedList(db, 'Workshop')).find(w => w.code === code);
  if (!on(ws)) ws = (await db.list('Workshop', { code }, { limit: 1 }).catch(() => []))[0]; // gerade erst freigeschaltet?
  if (st.maintenance || !on(ws)) return;
  const from = String(m.from);
  state.active = true;
  markRead(env, pn, m.id);
  const conv = (await loadConv(env, code, from)) || { msgs: [] };
  if (conv.flow && Date.now() - new Date(conv.flow.at).getTime() > FLOW_TTL_MS) delete conv.flow;
  const save = () => { conv.msgs = conv.msgs.slice(-MAX_HISTORY); return saveConv(env, code, from, conv); };
  const info = await d.workshopInfo(db, code);
  // ui: { rows, button } = Auswahlliste, { buttons: [[id, Titel]] } = bis zu 3 Antwort-Buttons
  const reply = async (text, ui) => {
    // Beim ersten Kontakt vorstellen und offenlegen, dass hier eine KI antwortet
    if (!conv.disclosed) { text = `Hallo! Ich bin ${ASSISTANT}, der digitale Assistent (KI) von ${info.name}.\n\n${text}`; conv.disclosed = true; }
    conv.msgs.push({ r: 'a', t: text, at: d.nowIso() }); await save();
    await sendReply(env, pn, from, text, ui);
    state.answered = true;
  };
  const text = clean(messageText(m), 1000);
  if (!text) {
    conv.msgs.push({ r: 'u', t: `[${m.type || 'Anhang'}]`, at: d.nowIso() });
    return reply(m.type === 'audio' ? 'Sprachnachrichten kann ich leider noch nicht anhören – schreiben Sie mir Ihr Anliegen bitte kurz als Text.' : `Danke! Anhänge gebe ich an das Team von ${info.name} weiter. Schreiben Sie mir gern kurz dazu, worum es geht.`);
  }
  conv.msgs.push({ r: 'u', t: text, at: d.nowIso() });
  if (profileName && !conv.name) conv.name = clean(profileName, 80);

  // Abmeldung von Erinnerungen
  if (OPTOUT_RE.test(text)) {
    delete conv.flow;
    await optOut(d, code, from);
    return reply(`Erledigt – Sie erhalten von ${info.name} keine Erinnerungen mehr per WhatsApp. Fragen beantworte ich Ihnen hier natürlich weiterhin.`);
  }
  try { d.rateLimit(`wa:${code}:${from}`, 40, 3600_000); }
  catch { if (!conv.limited) { conv.limited = true; await save(); await handoff(d, env, code, info, from, conv, 'Sehr viele Nachrichten in kurzer Zeit'); } return; }

  const [ctx, allServices, stored] = await Promise.all([customerContext(d, code, from), d.cachedList(db, 'Service'), kvJson(env, contentKey(code))]);
  const services = allServices.filter(x => x.workshop_code === code && x.is_active !== false);
  const content = stored || {};
  const s = { d, env, ws, code, from, conv, info, ctx, services, content, reply, text, save };

  const choice = messageChoice(m);
  if (choice) return onChoice(s, choice);
  if (CANCEL_RE.test(text) && conv.flow) return cancelBooking(s);
  if (GREETING_RE.test(text)) { delete conv.flow; return welcome(s); }
  if (BOOK_RE.test(text)) return startBooking(s);
  if (PRICES_RE.test(text)) return showPrices(s);
  if (OFFERS_RE.test(text)) return showOffers(s);
  if (await onWhen(s)) return;
  if (conv.flow && await onFlowText(s)) return;
  return answerWithAi(s);
}

function welcome(s) {
  const { conv, info, ctx, content, reply } = s;
  conv.disclosed = true;
  const hello = ctx.customerName ? `Hallo ${ctx.customerName}! 👋` : 'Hallo! 👋';
  return reply(`${hello} Willkommen bei ${info.name}.\nIch bin ${ASSISTANT}, Ihr digitaler Assistent (KI).\n\nIch kann für Sie:\n• einen Termin buchen\n• Leistungen, Preise und Angebote zeigen\n• den Stand Ihres Fahrzeugs nennen\n• Fragen rund ums Auto und unsere Werkstatt beantworten${content.offer ? `\n\n🔧 Aktuell: ${cut(content.offer, 200)}` : ''}\n\nWie kann ich Ihnen weiterhelfen?`, MENU);
}

function onChoice(s, id) {
  const [cmd, ...rest] = id.split(':'); const arg = rest.join(':');
  const flow = s.conv.flow;
  if (cmd === 'menu') { delete s.conv.flow; return s.reply('Gern. Was möchten Sie tun?', MENU); }
  if (cmd === 'book') return startBooking(s);
  if (cmd === 'prices') return showPrices(s);
  if (cmd === 'offers') return showOffers(s);
  if (cmd === 'status') return showStatus(s);
  if (cmd === 'info') return showInfo(s);
  if (cmd === 'team') return toTeam(s);
  if (cmd === 'cancel') return cancelBooking(s);
  if (cmd === 'svc') return startBooking(s, arg);
  // Schritte der Buchung – ein alter Button ohne laufende Buchung startet sie neu
  if (!flow) return startBooking(s);
  if (cmd === 'slot') { [flow.date, flow.time] = arg.split('|'); return proceed(s); }
  if (cmd === 'pick') { delete flow.date; delete flow.time; delete flow.wantTime; return askDay(s); }
  if (cmd === 'day') { flow.date = arg; delete flow.time; if (flow.wantTime) { flow.time = flow.wantTime; return nextStep(s); } return askTime(s, 0); }
  if (cmd === 'more') return askTime(s, Number(arg) || 0);
  if (cmd === 'time') { flow.time = arg; return nextStep(s); }
  if (cmd === 'skip' && flow.car) { flow.car.plate = ''; flow.plateAsked = true; return nextStep(s); }
  if (cmd === 'veh') {
    const car = s.ctx.cars.find((v, i) => String(i) === arg);
    if (car) flow.car = { ...car }; else { delete flow.car; flow.newCar = true; }
    delete flow.keepPlate; delete flow.brandOnly;
    delete flow.plateAsked; return nextStep(s);
  }
  if (cmd === 'edit') return s.reply('Was möchten Sie ändern?', { buttons: [['change', 'Termin'], ['chcar', 'Fahrzeug'], ['cancel', 'Abbrechen']] });
  if (cmd === 'chcar') { delete flow.car; delete flow.newCar; delete flow.plateAsked; delete flow.brandOnly; delete flow.keepPlate; if (s.ctx.cars.length < 2) flow.newCar = true; return nextStep(s); }
  if (cmd === 'change') { delete flow.date; delete flow.time; delete flow.wantTime; return askDay(s); }
  if (cmd === 'confirm') return finishBooking(s);
  return s.reply('Wie kann ich Ihnen weiterhelfen?', MENU);
}

// Freitext während einer Buchung; false = keine passende Eingabe, die KI antwortet
async function onFlowText(s) {
  const { conv, text, services } = s; const flow = conv.flow;
  if (text.includes('?')) return false;
  if (flow.step === 'service') {
    const hit = services.find(x => String(x.name).toLowerCase() === text.toLowerCase());
    if (!hit) return false;
    await startBooking(s, hit.id); return true;
  }
  if (flow.step === 'time') {
    const t = text.match(/^\s*(\d{1,2})(?:[:.](\d{2}))?\s*(uhr)?\s*$/i);
    if (!t) return false;
    flow.time = `${t[1].padStart(2, '0')}:${t[2] || '00'}`; await nextStep(s); return true;
  }
  if (flow.step === 'name') {
    if (text.length < 2 || text.length > 60 || /\d{3,}/.test(text)) return false;
    flow.name = clean(text, 80); await nextStep(s); return true;
  }
  if (flow.step === 'vehicle' || flow.step === 'car') {
    if (!looksLikeCar(text)) return false;
    const norm = v => String(v).toUpperCase().replace(/[^A-Z0-9ÄÖÜ]/g, '');
    const known = flow.step === 'vehicle' && s.ctx.cars.find(v => [v.plate, carName(v)].some(x => x && norm(x) === norm(text)));
    if (known) flow.car = { ...known };
    else {
      const car = parseCar(flow.brandOnly ? `${flow.brandOnly} ${text}` : text);
      if (!car.brand && !car.plate) return false;
      // Nur ein Wort → einmal nach dem Modell fragen
      if (car.brand && !car.model && !flow.brandOnly) { flow.brandOnly = text; flow.step = 'car'; flow.newCar = true; await s.reply(`Und welches Modell ist Ihr ${car.brand}?`); return true; }
      flow.car = car; flow.plateAsked = !!car.plate; delete flow.brandOnly;
    }
    await nextStep(s); return true;
  }
  if (flow.step === 'plate' && flow.car) {
    if (/^(weiter|nein|keins?|überspringen|-)[\s.!]*$/i.test(text)) { flow.car.plate = ''; flow.plateAsked = true; await nextStep(s); return true; }
    if (text.length > 14 || !/\d/.test(text)) return false;
    flow.car.plate = text.toUpperCase(); flow.plateAsked = true; await nextStep(s); return true;
  }
  if (flow.step === 'confirm') {
    if (/^\s*(ja|jap|passt|ok|okay|gerne?|bitte buchen|buchen)[\s.!👍]*$/iu.test(text)) { await finishBooking(s); return true; }
    if (/^\s*(nein|nee)[\s.!]*$/i.test(text)) { await cancelBooking(s); return true; }
  }
  return false;
}

/* ---------- Termin buchen (geführt, ohne KI) ---------- */
function startBooking(s, serviceId, note) {
  const { conv, services, ctx, d } = s;
  const prev = conv.flow && (!conv.flow.step || conv.flow.step === 'service') ? conv.flow : {};
  const kept = Object.fromEntries(['date', 'time', 'wantDate', 'wantTime', 'car'].filter(k => prev[k]).map(k => [k, prev[k]]));
  const flow = conv.flow = { ...kept, name: ctx.customerName || '', ...(note ? { note } : (conv.flow && conv.flow.note ? { note: conv.flow.note } : {})), at: d.nowIso() };
  if (serviceId) {
    const x = services.find(y => String(y.id) === serviceId);
    flow.serviceId = x ? x.id : ''; flow.serviceName = x ? x.name : 'Anderes Anliegen';
    flow.minutes = (x && x.estimated_duration_minutes) || 30; flow.category = (x && x.category) || '';
    return continueBooking(s);
  }
  if (!services.length) { flow.serviceName = ''; return continueBooking(s); }
  return askService(s);
}
const continueBooking = s => s.conv.flow.date ? (s.conv.flow.time ? nextStep(s) : askTime(s, 0)) : askDay(s);
function askService(s) {
  const { services } = s;
  s.conv.flow.step = 'service';
  return s.reply('Gern! Worum geht es bei Ihrem Termin?', { button: 'Leistung wählen', rows: [
    ...services.slice(0, 9).map(x => ({ id: `svc:${x.id}`, title: cut(x.name, 24), description: [String(x.name).length > 24 ? x.name : '', price(x), duration(x)].filter(Boolean).join(' · ') })),
    { id: 'svc:other', title: 'Anderes Anliegen', description: 'Wir besprechen es vor Ort' },
  ] });
}

// Fragen, die trotz Datum keine Buchung sind, beantwortet die KI
const NOT_BOOKING_RE = /kostet|kosten|preis|wie lange|dauert|geöffnet|öffnungszeit|(habt|haben)\b.{0,25}\b(offen|auf)\b|fertig|abhol|absag|verschieb|stornier|rechnung|zugelassen|baujahr/i;
const BOOK_WORD_RE = /termin|buch|reservier|vorbei ?(komm|bring)|einplanen|eintragen|(?<![a-zäöüß])(frei|zeit|passt|geht)(?![a-zäöüß])/i;
const WISH_RE = /brauch|möcht|hätte gern|würde gern|wollte|(?<![a-zäöüß])will(?![a-zäöüß])|machen lassen/i;
const NEXT_RE = /(nächste[rnms]?|früheste[rnms]?|frühestens|alternativ|ander(e|en|er) (termin|zeit|uhrzeit)|was (ist|wäre) (sonst )?(noch )?frei|wann (ist|wäre|habt|haben|geht|ginge|kann|könnte))/i;
const toMin = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const short = iso => `${WEEKDAY[dow(iso)]} ${iso.slice(8)}.${iso.slice(5, 7)}.`;

// true = Nachricht war ein Terminwunsch und ist beantwortet
async function onWhen(s) {
  const { conv, text, services, d } = s; const flow = conv.flow;
  if (NOT_BOOKING_RE.test(text) || /danke|tschüss|bis (dann|bald|morgen|später)/i.test(text)) return false;
  const today = d.berlinToday(); const when = parseWhen(text, today);
  const found = findService(text, services);
  const hasWhen = !!(when.date || when.invalid || when.time);
  const next = NEXT_RE.test(text) && !when.week && (flow || /termin/i.test(text)) && (/termin|frei|zeit|datum|dazu|danach|später|früher/i.test(text) || /(nächste|früheste|alternativ)/i.test(text));
  if (!hasWhen && !next) {
    // „Ich brauche einen Termin für Reifenwechsel“ bzw. Antwort auf die Frage nach der Leistung
    const answers = flow && flow.step === 'service' && text.length < 60 && !text.includes('?');
    if (found.service && (answers || (!flow && !text.includes('?') && (/termin/i.test(text) || WISH_RE.test(text))))) { rememberCar(s, conv.flow = conv.flow || { at: d.nowIso() }, true); await startBooking(s, found.service.id); return true; }
    return false;
  }
  // Zeitangabe in einer längeren Nachricht ohne Buchungswunsch („seit Montag quietscht es“) ist kein Termin
  const wishLike = text.length < 45 && !text.includes('?') && !/seit|gestern|letzte/i.test(text);
  if (!next && !flow && !BOOK_WORD_RE.test(text) && when.rest.length > 6 && !((wishLike || WISH_RE.test(text)) && (found.service || found.note))) return false;
  if (!next && flow && ['name', 'car', 'plate', 'vehicle'].includes(flow.step) && !BOOK_WORD_RE.test(text) && when.rest.length > 6) return false;

  const f = conv.flow = conv.flow || { name: s.ctx.customerName || '' };
  f.at = d.nowIso();
  if (found.service) Object.assign(f, { serviceId: found.service.id, serviceName: found.service.name, minutes: found.service.estimated_duration_minutes || 30, category: found.service.category || '' });
  else if (found.note && !f.serviceName) Object.assign(f, { serviceName: found.note, category: found.note === 'Reifenwechsel' ? 'reifen' : found.note === 'Inspektion' ? 'inspektion' : '' });
  if (when.time) f.wantTime = when.time;
  rememberCar(s, f);
  const days = await freeSlotsAhead(d, s.code, HORIZON);

  if (when.invalid) {
    const v = when.invalid;
    const after = addDays(`${v.year}-${String(v.month).padStart(2, '0')}-${String(v.days).padStart(2, '0')}`, 1);
    delete f.date; delete f.time; f.wantDate = after; f.step = 'when';
    return offer(s, days, after, f.wantTime, `Den ${v.day}.${v.month}. gibt es nicht – der ${MONTH_NAME(v.month)} hat nur ${v.days} Tage.`), true;
  }
  const date = when.date || f.wantDate || f.date;
  if (next && !when.date) return offer(s, days, date || today, f.wantTime, '', true), true;
  if (!date) {
    // Auf die genannte Uhrzeit eingehen, bevor nach Leistung bzw. Tag gefragt wird
    if (when.time) {
      const ok = d.TIME_SLOTS.includes(when.time);
      if (!ok) delete f.wantTime;
      await s.reply(ok ? `${when.time} Uhr habe ich notiert.` : `Um ${when.time} Uhr vergeben wir keine Termine – online buchbar sind ${slotRanges(d.TIME_SLOTS)} Uhr.`);
    }
    await (f.serviceName === undefined && services.length ? askService(s) : askDay(s)); return true;
  }
  f.wantDate = date; delete f.date; delete f.time; f.step = 'when';
  const hint = when.wrongWeekday ? `Kurzer Hinweis: Der ${date.slice(8)}.${date.slice(5, 7)}. ist ein ${['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'][dow(date)]}. ` : '';
  if (date < today) return offer(s, days, today, f.wantTime, 'Dieses Datum liegt in der Vergangenheit.'), true;
  if (when.week) return offer(s, days, date, f.wantTime, ''), true;
  const day = days.find(x => x.date === date);
  if (!day) {
    if (dow(date) === 0) return offer(s, days, addDays(date, 1), f.wantTime, 'Sonntags haben wir keine Termine.'), true;
    const last = days.length ? days[days.length - 1].date : today;
    await s.reply(`Per WhatsApp kann ich Termine bis ${dayLabel(last)} anfragen. Für spätere Wünsche gebe ich gern dem Team Bescheid.`, { buttons: [['pick', 'Früherer Tag'], ['team', 'Team fragen'], ['cancel', 'Abbrechen']] });
    return true;
  }
  if (!day.times.length) return offer(s, days, date, f.wantTime, `Am ${dayLabel(date)} ist leider alles ausgebucht.`), true;
  if (f.wantTime) {
    if (day.times.includes(f.wantTime) && !hint) { f.date = date; f.time = f.wantTime; await proceed(s); return true; }
    const why = day.times.includes(f.wantTime) ? 'Soll ich diesen Termin nehmen?'
      : d.TIME_SLOTS.includes(f.wantTime) ? `Am ${dayLabel(date)} um ${f.wantTime} Uhr ist nichts frei.`
      : `Um ${f.wantTime} Uhr vergeben wir keine Termine – online buchbar sind ${slotRanges(d.TIME_SLOTS)} Uhr.`;
    return offer(s, days, date, f.wantTime, hint + why), true;
  }
  f.date = date;
  if (f.serviceName === undefined && services.length) { await askService(s); return true; }
  await askTime(s, when.part === 'pm' ? Math.max(0, day.times.findIndex(t => t >= '13:00')) : 0);
  return true;
}
// Im Satz genanntes Fahrzeug übernehmen; passt genau ein eigenes dazu, wird dieses verwendet
function rememberCar(s, f, force) {
  if (!force && ['name', 'plate'].includes(f.step)) return;
  const car = findCar(s.text);
  if (!car) return;
  const norm = v => String(v).toLowerCase().replace(/[^a-z0-9äöü]/g, '');
  const own = s.ctx.cars.filter(v => norm(carName(v)) && norm(carName(car)).startsWith(norm(carName(v))));
  f.car = own.length === 1 ? { ...own[0] } : car;
}
// Datum und Uhrzeit stehen: noch fehlende Angaben erfragen, dann bestätigen lassen
function proceed(s) {
  const f = s.conv.flow;
  if (f.serviceName === undefined && s.services.length) return askService(s);
  return nextStep(s);
}
// ['08:00', …, '11:30', '13:00', …] → „08:00–11:30 und 13:00–15:30“
function slotRanges(slots) {
  const ranges = [];
  for (const t of slots) { const r = ranges.at(-1); if (r && toMin(t) - toMin(r[1]) <= 30) r[1] = t; else ranges.push([t, t]); }
  return ranges.map(r => r.join('–')).join(' und ');
}
// Die nächstliegenden freien Termine zum Antippen anbieten
function offer(s, days, from, time, lead, asked) {
  const picks = [];
  for (const day of days.filter(x => x.date >= from)) {
    const times = time ? [...day.times].sort((a, b) => Math.abs(toMin(a) - toMin(time)) - Math.abs(toMin(b) - toMin(time))) : day.times;
    for (const t of times.slice(0, 2 - picks.length)) picks.push([day.date, t]);
    if (picks.length >= 2) break;
  }
  if (!picks.length) { delete s.conv.flow; return s.reply(`${lead ? lead + ' ' : ''}In nächster Zeit ist online kein Termin frei.${s.info.phone ? ' Bitte rufen Sie uns an: ' + s.info.phone : ''}`); }
  picks.sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
  const head = asked || !lead ? `Am nächsten ${time ? 'passen' : 'sind frei'}:` : 'Frei wären:';
  const list = picks.map(([day, t]) => `• ${dayLabel(day)} um ${t} Uhr`).join('\n');
  return s.reply(`${lead ? lead.trim() + '\n\n' : ''}${head}\n${list}\n\nWelcher Termin passt Ihnen? Sie können auch ein anderes Datum schreiben.`,
    { buttons: [...picks.map(([day, t]) => [`slot:${day}|${t}`, `${short(day)} ${t}`]), ['pick', 'Anderer Tag']] });
}

async function askDay(s) {
  const { conv, d, code, info } = s;
  const days = (await freeSlotsAhead(d, code, 12)).filter(x => x.times.length).slice(0, 10);
  if (!days.length) { delete conv.flow; return s.reply(`Online ist gerade kein Termin frei.${info.phone ? ' Bitte rufen Sie uns an: ' + info.phone : ' Das Team meldet sich bei Ihnen.'}`); }
  conv.flow.step = 'day';
  return s.reply(`${conv.flow.serviceName ? conv.flow.serviceName + ' – ' : ''}an welchem Tag passt es Ihnen?`, { button: 'Tag wählen',
    rows: days.map(x => ({ id: `day:${x.date}`, title: dayLabel(x.date), description: `${x.times.length} Uhrzeiten frei` })) });
}

async function askTime(s, offset) {
  const { conv, d, code } = s;
  const day = (await freeSlotsAhead(d, code, HORIZON)).find(x => x.date === conv.flow.date);
  if (!day || !day.times.length) return askDay(s);
  conv.flow.step = 'time';
  const rest = day.times.slice(offset >= day.times.length ? 0 : offset);
  const page = rest.length > 10 ? rest.slice(0, 9) : rest;
  const rows = page.map(t => ({ id: `time:${t}`, title: `${t} Uhr` }));
  if (rest.length > 10) rows.push({ id: `more:${offset + 9}`, title: 'Weitere Uhrzeiten' });
  return s.reply(`Welche Uhrzeit am ${dayLabel(day.date)}?`, { button: 'Uhrzeit wählen', rows });
}

async function nextStep(s) {
  const { conv, d, code, ctx } = s; const flow = conv.flow;
  if (!flow.date) return askDay(s);
  const day = (await freeSlotsAhead(d, code, HORIZON)).find(x => x.date === flow.date);
  if (!day || !day.times.includes(flow.time)) { delete flow.time; return askTime(s, 0); }
  if (!flow.name) { flow.step = 'name'; return s.reply('Auf welchen Namen darf ich den Termin eintragen?'); }
  // Fahrzeug: bekannte Fahrzeuge zur Auswahl anbieten, sonst erfragen – nie ungefragt übernehmen
  if (!flow.car && !flow.newCar && ctx.cars.length === 1) flow.car = { ...ctx.cars[0] }; // nur eines bekannt → keine Auswahl nötig
  if (!flow.car && !flow.newCar && ctx.cars.length > 1) {
    flow.step = 'vehicle';
    return s.reply('Um welches Fahrzeug geht es?', { button: 'Fahrzeug wählen', rows: [
      ...ctx.cars.slice(0, 9).map((v, i) => ({ id: `veh:${i}`, title: cut(carName(v) || v.plate, 24), description: v.plate || 'ohne Kennzeichen' })),
      { id: 'veh:new', title: 'Anderes Fahrzeug', description: 'Neu angeben' },
    ] });
  }
  if (!flow.car) { flow.step = 'car'; return s.reply('Um welches Fahrzeug geht es? Bitte nennen Sie Marke und Modell, zum Beispiel „VW Golf 7“.'); }
  if (!carName(flow.car)) {
    // Kennzeichen bekannt, Marke/Modell fehlen
    const plate = flow.car.plate; flow.car = null; flow.newCar = true; flow.keepPlate = plate; flow.step = 'car';
    return s.reply(`Welche Marke und welches Modell hat das Fahrzeug${plate ? ' ' + plate : ''}?`);
  }
  if (!flow.car.plate && flow.keepPlate) flow.car.plate = flow.keepPlate;
  if (!flow.car.plate && !flow.plateAsked) { flow.step = 'plate'; return s.reply('Wie lautet das Kennzeichen?', { buttons: [['skip', 'Kein Kennzeichen']] }); }
  flow.step = 'confirm';
  return s.reply(`Bitte kurz prüfen:\n\n${flow.serviceName ? '🔧 ' + flow.serviceName + '\n' : flow.note ? '🔧 ' + flow.note + '\n' : ''}📅 ${dayLabel(flow.date)}, ${flow.time} Uhr\n👤 ${flow.name}\n🚗 ${carLabel(flow.car)}\n\nSoll ich den Termin anfragen?`,
    { buttons: [['confirm', 'Ja, anfragen'], ['edit', 'Ändern'], ['cancel', 'Abbrechen']] });
}

function cancelBooking(s) {
  delete s.conv.flow;
  return s.reply('Alles klar, ich habe nichts eingetragen. Kann ich sonst noch helfen?', MENU);
}

async function finishBooking(s) {
  const { conv, d, code } = s; const flow = conv.flow;
  if (!flow || !flow.date || !flow.time || !flow.name || !flow.car || !carName(flow.car)) return flow ? nextStep(s) : startBooking(s);
  const day = (await freeSlotsAhead(d, code, HORIZON)).find(x => x.date === flow.date);
  if (!day || !day.times.includes(flow.time)) { delete flow.time; await s.reply('Diese Uhrzeit wurde gerade vergeben.'); return askTime(s, 0); }
  delete conv.flow;
  return createAppointment(s, { date: flow.date, time: flow.time, name: flow.name, car: flow.car, serviceId: flow.serviceId, serviceName: flow.serviceName, minutes: flow.minutes, category: flow.category, note: flow.note });
}

async function createAppointment(s, a) {
  const { d, env, ws, code, from, conv, info, ctx } = s; const { db } = d;
  const mine = (await db.list('Appointment', { workshop_code: code }, { limit: 3000 }).catch(() => []))
    .filter(x => x.phone === '+' + from && x.status === 'offen' && x.appointment_date >= d.berlinToday());
  if (mine.length >= MAX_OPEN_REQUESTS) {
    await handoff(d, env, code, info, from, conv, 'Mehrere offene Terminanfragen – bitte persönlich abstimmen');
    return s.reply(`Sie haben bereits ${mine.length} offene Terminanfragen. Das Team von ${info.name} stimmt weitere Termine direkt mit Ihnen ab.`);
  }
  const type = a.category === 'reifen' ? 'reifenwechsel' : a.category === 'inspektion' ? 'inspektion' : 'sonstiges';
  const appt = await db.create('Appointment', {
    workshop_code: code, owner_user_id: ws.owner_user_id || undefined, customer_id: ctx.customerId || undefined,
    customer_name: a.name, phone: '+' + from, email: ctx.email || '', vehicle_id: a.car.vehicleId || undefined, license_plate: a.car.plate || '', vehicle_brand: a.car.brand || '', vehicle_model: a.car.model || '',
    appointment_type: type, service_id: a.serviceId || undefined, service_name: a.serviceName || undefined,
    appointment_date: a.date, time_slot: a.time, status: 'offen', estimated_duration: a.minutes || 30,
    notification_channel: 'whatsapp', notification_sent: true, notes: `Über WhatsApp angefragt${a.note ? ': ' + clean(a.note, 300) : ''}${ctx.customerId ? '' : ' (Nummer nicht in der Kundenkartei)'}`,
  });
  d.invalidate('Appointment');
  if (info.email) await d.sendMail(env, db, { to: info.email, code, statusText: 'WhatsApp-Terminanfrage',
    subject: `Neue WhatsApp-Terminanfrage: ${a.name} · ${d.fmtDate(a.date)} ${a.time}`,
    html: d.mailHtml({ title: 'Neue Terminanfrage per WhatsApp', intro: `${esc(a.name)} hat per WhatsApp einen Termin angefragt. Bitte im Dashboard bestätigen.`,
      rows: [['Datum', dayLabel(a.date)], ['Uhrzeit', a.time + ' Uhr'], ['Anliegen', a.serviceName || clean(a.note, 200) || '–'], ['Fahrzeug', esc(carLabel(a.car))], ['WhatsApp', '+' + from]],
      button: { label: 'Termine öffnen', href: `${d.DASHBOARD_URL}/appointments` }, footer: 'Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) }).catch(() => {});
  await s.reply(`Danke, ${a.name}! ✅ Ihre Terminanfrage für ${dayLabel(a.date)}, ${a.time} Uhr ist eingetragen. ${info.name} bestätigt sie kurzfristig. (Ref. ${String(appt.id || '').slice(-6).toUpperCase()})`, { buttons: [['menu', 'Zum Menü']] });
  // Erst antworten, dann den Auftrag anlegen
  await tryOrderFromAppointment(d, appt, 'über WhatsApp angefragt', clean(a.note, 300));
}

/* ---------- Infos, Preise, Angebote ---------- */
function showPrices(s) {
  const { services, info } = s;
  if (!services.length) return s.reply(`Eine Preisliste ist noch nicht hinterlegt. ${info.name} nennt Ihnen die Kosten gern persönlich.`, { buttons: [['book', 'Termin buchen'], ['team', 'Team fragen']] });
  return s.reply(`Unsere Leistungen:\n\n${services.slice(0, 12).map(x => `• ${x.name}${price(x) ? ' – ' + price(x) : ''}`).join('\n')}\n\nAlle Preise sind unverbindliche Richtwerte.`, { buttons: [['book', 'Termin buchen'], ['offers', 'Angebote'], ['menu', 'Menü']] });
}

// Passende vorhandene Leistung zur Jahreszeit (keine erfundenen Rabatte)
function seasonal(s) {
  const month = Number(s.d.berlinToday().slice(5, 7));
  const [match, line] = [10, 11].includes(month) ? [/reifen/i, 'Zeit für den Wechsel auf Winterreifen.']
    : [3, 4].includes(month) ? [/reifen/i, 'Zeit für den Wechsel auf Sommerreifen.']
    : [5, 6, 7, 8].includes(month) ? [/klima/i, 'Damit die Klimaanlage im Sommer kühlt.']
    : [/inspektion|diagnose|batterie/i, 'Gut vorbereitet durch die kalte Jahreszeit.'];
  const x = s.services.find(y => match.test(`${y.name} ${y.category || ''}`));
  return x ? { x, line } : null;
}

function showOffers(s) {
  const { content } = s; const tip = seasonal(s);
  const parts = [];
  if (content.offer) parts.push(`🔥 Aktuelles Angebot:\n${content.offer}`);
  if (tip) parts.push(`💡 Tipp zur Saison: ${tip.line}\n${tip.x.name}${price(tip.x) ? ' ' + price(tip.x) : ''}`);
  if (!parts.length) parts.push('Gerade gibt es keine besondere Aktion. Gern zeige ich Ihnen unsere Leistungen.');
  return s.reply(parts.join('\n\n'), { buttons: [tip ? [`svc:${tip.x.id}`, 'Termin sichern'] : ['book', 'Termin buchen'], ['prices', 'Alle Leistungen'], ['menu', 'Menü']] });
}

function showStatus(s) {
  const { ctx, info } = s;
  if (!ctx.orders.length) return s.reply(`Zu Ihrer Nummer finde ich gerade keinen offenen Auftrag bei ${info.name}.`, { buttons: [['book', 'Termin buchen'], ['team', 'Team fragen']] });
  return s.reply(`Der aktuelle Stand:\n\n${ctx.orders.map(o => `🚗 ${[o.plate, o.car].filter(Boolean).join(' · ') || 'Ihr Fahrzeug'}\n${o.status}${o.ready ? ', voraussichtlich fertig ' + o.ready : ''}`).join('\n\n')}`, { buttons: [['team', 'Rückfrage ans Team'], ['menu', 'Menü']] });
}

function showInfo(s) {
  const { info, content } = s;
  const lines = [info.address ? `📍 ${info.address}` : '', info.phone ? `📞 ${info.phone}` : '', info.email ? `✉️ ${info.email}` : '', content.hours ? `🕒 ${content.hours}` : ''].filter(Boolean);
  return s.reply(`${info.name}\n${lines.join('\n') || 'Die Kontaktdaten nennt Ihnen das Team gern.'}`, { buttons: [['book', 'Termin buchen'], ['menu', 'Menü']] });
}

async function toTeam(s) {
  const { d, env, code, info, from, conv } = s;
  delete conv.flow;
  await handoff(d, env, code, info, from, conv, 'Kunde möchte einen Mitarbeiter sprechen');
  return s.reply(`Gern. Ich habe das Team von ${info.name} informiert, es meldet sich bei Ihnen. Schreiben Sie mir ruhig schon, worum es geht.${info.phone ? '\nEilig? 📞 ' + info.phone : ''}`);
}

/* ---------- Freie Fragen (KI) ---------- */
// Auch leicht kaputtes JSON (echte Zeilenumbrüche, abgeschnitten) liefert noch die Antwort
function looseReply(text) {
  const m = typeof text === 'string' && text.match(/"reply"\s*:\s*"((?:[^"\\]|\\[\s\S])*)"?/);
  const reply = m && m[1].replace(/\\n/g, '\n').replace(/\\(["\\/])/g, '$1').trim();
  return reply ? { reply, action: 'none' } : null;
}
// Antwortet das erste Modell nicht rasch, läuft das zweite parallel mit – die erste brauchbare Antwort gewinnt
async function askAi(d, env, messages, fails = []) {
  const ask = async model => {
    const name = model.split('/').pop(); const start = Date.now();
    try {
      const r = await withTimeout(runAi(env, model, { messages, max_tokens: 400, temperature: 0.4 }), AI_TIMEOUT_MS);
      const raw = typeof r === 'string' ? r : (r && (r.response || (r.choices && r.choices[0] && ((r.choices[0].message && r.choices[0].message.content) || r.choices[0].text)))) || '';
      const text = typeof raw === 'string' ? raw.replace(/<think>[\s\S]*?<\/think>/g, '').trim() : raw;
      const out = parseJsonLoose(text);
      console.log('wa_ai_time', name, Date.now() - start);
      if (out && typeof out.reply === 'string' && out.reply.trim()) return out;
      // Antwort ohne JSON: als reine Textantwort verwenden (löst nie eine Aktion aus)
      if (typeof text === 'string' && text && !/[{}]/.test(text)) return { reply: text, action: 'none' };
      const saved = looseReply(text); if (saved) return saved;
      console.log('wa_ai_unreadable', name, String(typeof text === 'string' ? text : JSON.stringify(text)).slice(0, 200));
      throw new Error('unlesbar');
    } catch (e) {
      const why = String((e && e.extra && e.extra.message) || (e && e.message) || e).slice(0, 120);
      fails.push(`${name}: ${why}`); console.log('wa_ai_error', name, Date.now() - start, why);
      throw e;
    }
  };
  const first = ask(CHAT_MODEL);
  let timer;
  const second = Promise.race([first.then(() => true, () => false), new Promise(ok => { timer = setTimeout(ok, AI_HEDGE_MS, false); })])
    .then(done => { clearTimeout(timer); return done ? first : ask(TEXT_MODEL); });
  return Promise.any([first, second]).catch(() => null);
}
async function answerWithAi(s) {
  const { d, env, code, from, conv, info, ctx, reply, services, content } = s;
  const slots = await freeSlotsAhead(d, code, 6);
  const fails = [];
  const out = await askAi(d, env, buildPrompt(info, ctx, slots, conv, d, services, content), fails);
  if (!out) {
    if (d.logError) d.logError('wa_ai', new Error(`KI ohne Antwort (${code}) – ${fails.join(' | ')}`));
    // Läuft eine Buchung, nicht ans Team abgeben, sondern beim offenen Schritt weitermachen
    if (conv.flow) { await reply('Das habe ich nicht ganz verstanden.'); return proceed(s); }
    await handoff(d, env, code, info, from, conv, 'Die KI konnte gerade nicht antworten');
    return reply(`Das konnte ich gerade nicht beantworten. Ich habe Ihre Nachricht an das Team von ${info.name} weitergegeben. Hier können Sie direkt weitermachen:`, MENU);
  }
  const answer = clean(out.reply, 1000);
  if (out.action === 'book') {
    const date = String(out.date || ''), time = String(out.time || '').slice(0, 5);
    const day = slots.find(x => x.date === date);
    if (!day || !day.times.includes(time)) {
      const alt = slots.filter(x => x.times.length).slice(0, 3).map(x => `${dayLabel(x.date)}: ${x.times.slice(0, 3).join(', ')}`).join('\n');
      return reply(`Dieser Termin ist leider nicht frei. Frei wären zum Beispiel:\n${alt || '– gerade keine Online-Termine, bitte rufen Sie uns an.'}`, { buttons: [['book', 'Termin wählen']] });
    }
    // Auch hier: erst Name und Fahrzeug klären und bestätigen lassen
    const wanted = String(out.service || out.anliegen || '').toLowerCase();
    const hit = wanted && services.find(x => String(x.name).toLowerCase() === wanted);
    conv.flow = { date, time, name: ctx.customerName || clean(out.name, 80), note: clean(out.anliegen, 300), at: d.nowIso(),
      ...(hit ? { serviceId: hit.id, serviceName: hit.name, minutes: hit.estimated_duration_minutes || 30, category: hit.category || '' } : { serviceName: '' }) };
    return nextStep(s);
  }
  if (out.action === 'book_flow') {
    const wanted = String(out.service || '').toLowerCase();
    const hit = wanted && services.find(x => String(x.name).toLowerCase() === wanted);
    await reply(answer);
    return startBooking(s, hit ? hit.id : undefined, clean(out.anliegen, 300));
  }
  if (out.action === 'handoff') { await handoff(d, env, code, info, from, conv, clean(out.reason || out.anliegen || 'Kunde braucht das Team', 200)); return reply(answer); }
  // Normale Antworten ohne Knöpfe; läuft eine Buchung oder geht es um einen Termin, gibt es den nächsten Schritt zum Antippen
  return reply(answer, conv.flow ? { buttons: [['change', 'Weiter buchen'], ['cancel', 'Abbrechen']] } : /termin/i.test(answer) ? { buttons: [['book', 'Termin buchen'], ['menu', 'Menü']] } : undefined);
}

async function handoff(d, env, code, info, from, conv, reason) {
  const now = Date.now();
  if (conv.handoff_at && now - new Date(conv.handoff_at).getTime() < HANDOFF_PAUSE_MS) return;
  conv.handoff_at = new Date(now).toISOString();
  await saveConv(env, code, from, conv);
  if (!info.email) return;
  const last = conv.msgs.slice(-10).map(x => [x.r === 'u' ? (conv.name || 'Kunde') : 'Assistent', x.t]);
  await d.sendMail(env, d.db, { to: info.email, code, statusText: 'WhatsApp-Übergabe',
    subject: `WhatsApp: ${conv.name || '+' + from} braucht Ihr Team`,
    html: d.mailHtml({ title: 'Bitte übernehmen: WhatsApp-Gespräch', intro: `Grund: ${esc(reason)}.<br>Bitte antworten Sie dem Kunden direkt in WhatsApp oder rufen Sie an: <b>+${esc(from)}</b>`,
      rows: last, footer: 'Der Assistent antwortet in diesem Gespräch weiter, bis Sie übernehmen. Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) }).catch(() => {});
}

async function optOut(d, code, from) {
  const { db } = d;
  const logs = await db.list('ReminderLog', { workshop_code: code, kind: 'wa_optout' }, { limit: 10000 }).catch(() => []);
  if (!logs.some(l => l.phone === from)) await db.create('ReminderLog', { workshop_code: code, kind: 'wa_optout', phone: from, channel: 'whatsapp', status: 'abgemeldet', sent_at: d.nowIso() });
  const customers = await db.list('Customer', { workshop_code: code }, { limit: 5000 }).catch(() => []);
  for (const c of customers) if ((waId(c.mobile) === from || waId(c.phone) === from) && c.marketing_consent) await db.update('Customer', c.id, { marketing_consent: false }).catch(() => {});
}

/* Was der Assistent über diesen Absender wissen darf – im Zweifel nichts.
 * Die von WhatsApp bestätigte Nummer allein reicht nicht: In der Werkstatt steht dieselbe Nummer schnell mal beim falschen Auftrag.
 * Deshalb zählt ein Datensatz nur, wenn auch der Name zu diesem Kunden passt. Teilen sich mehrere Namen eine Nummer,
 * wird gar nichts angezeigt. */
const nameKey = n => String(n || '').toLowerCase().replace(/(^|\s)(herr|frau|dr\.?|prof\.?)(?=\s)/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean).sort().join(' ');
const custName = c => c.name || [c.first_name, c.last_name].filter(Boolean).join(' ');
const plateKey = v => String(v || '').toUpperCase().replace(/[^A-Z0-9ÄÖÜ]/g, '');
async function customerContext(d, code, from) {
  const { db } = d;
  const none = { customerId: null, customerName: '', email: '', cars: [], orders: [] };
  const load = (entity, limit) => db.list(entity, { workshop_code: code }, { limit }).catch(() => []);
  const [customers, orders, vehicles, appts] = await Promise.all([load('Customer', 5000), load('Order', 3000), load('Vehicle', 5000), load('Appointment', 3000)]);
  const matches = customers.filter(x => waId(x.mobile) === from || waId(x.phone) === from);
  if (new Set(matches.map(c => nameKey(custName(c)))).size > 1) return none;
  const c = matches[0] || null; const ids = new Set(matches.map(x => x.id));
  const newest = (a, b) => String(b.created_date || '').localeCompare(String(a.created_date || ''));
  const byPhone = x => waId(x.phone) === from;
  let owner = c ? nameKey(custName(c)) : '';
  if (!c) {
    // Nicht in der Kartei: nur Einträge ohne Verknüpfung zu einem anderen Kunden, und nur bei eindeutigem Namen
    const names = new Set([...orders, ...appts.filter(a => a.status !== 'storniert')].filter(x => byPhone(x) && !x.customer_id).map(x => nameKey(x.customer_name)).filter(Boolean));
    if (names.size !== 1) return none;
    owner = [...names][0];
  }
  const own = x => {
    if (x.customer_id && !ids.has(x.customer_id)) return false;
    const n = nameKey(x.customer_name);
    if (x.customer_id) return !n || n === owner;
    return byPhone(x) && !!n && n === owner;
  };
  const mine = orders.filter(own).sort(newest);
  const booked = appts.filter(a => a.status !== 'storniert' && own(a)).sort(newest);
  const ownVehicles = vehicles.filter(v => v.is_active !== false && v.customer_id && ids.has(v.customer_id) && (!v.customer_name || nameKey(v.customer_name) === owner));
  // Kennzeichen, die auch bei jemand anderem stehen, werden nicht aus Aufträgen/Terminen übernommen
  const foreign = new Set([...orders, ...vehicles].filter(x => (x.customer_id && !ids.has(x.customer_id)) || (nameKey(x.customer_name) && nameKey(x.customer_name) !== owner)).map(x => plateKey(x.license_plate)).filter(Boolean));
  // Bekannte Fahrzeuge ohne Doppelungen: Stammdaten zuerst, dann eigene Aufträge und Termine
  const cars = [];
  const add = (x, vehicleId) => {
    const car = { plate: String(x.license_plate || '').trim(), brand: String(x.vehicle_brand || '').trim(), model: String(x.vehicle_model || '').trim(), ...(vehicleId ? { vehicleId } : {}) };
    if (/^(—|-|ohne kennzeichen)?$/i.test(car.plate)) car.plate = '';
    if (!car.plate && !car.brand && !car.model) return;
    if (!vehicleId && car.plate && foreign.has(plateKey(car.plate))) return;
    const same = cars.find(y => car.plate && y.plate ? plateKey(y.plate) === plateKey(car.plate) : plateKey(y.brand + y.model) === plateKey(car.brand + car.model));
    if (!same) cars.push(car); else for (const k of ['plate', 'brand', 'model']) same[k] = same[k] || car[k];
  };
  ownVehicles.forEach(v => add(v, v.id));
  mine.forEach(o => add(o)); booked.forEach(a => add(a));
  // Automatisch aus einem Termin angelegt und noch nicht angenommen → Termin nennen
  const planned = o => {
    const a = (o.status === 'termin_geplant' || (o.status === 'fahrzeug_angenommen' && String(o.description || '').startsWith('GEPLANT'))) && appts.find(x => x.order_id === o.id);
    return a ? (a.status === 'storniert' ? 'Termin abgesagt' : `Termin am ${dayLabel(a.appointment_date)} um ${a.time_slot} Uhr ${a.status === 'bestaetigt' ? 'bestätigt' : 'angefragt'}`) : '';
  };
  const open = mine.filter(o => o.status !== 'abgeschlossen' && planned(o) !== 'Termin abgesagt').slice(0, 3);
  const last = mine[0] || booked[0] || null;
  return {
    customerId: c ? c.id : null, customerName: (c && custName(c)) || (last && last.customer_name) || '',
    email: (c && c.email) || (last && last.email) || '', cars: cars.slice(0, 8),
    orders: open.map(o => ({ plate: o.license_plate === '—' ? '' : o.license_plate || '', car: [o.vehicle_brand, o.vehicle_model].filter(x => x && x !== '—').join(' '), status: planned(o) || STATUS_DE[o.status] || o.status || '',
      ready: o.estimated_completion_text || (o.planned_completion ? String(o.planned_completion).slice(0, 10) : '') })),
  };
}

const carName = v => [v.brand, v.model].filter(Boolean).join(' ');
const carLabel = v => [carName(v), v.plate].filter(Boolean).join(' · ');
const TWO_WORD_BRANDS = /^(alfa romeo|aston martin|land rover|range rover|mercedes benz|rolls royce)\b/i;
// Freitext wie „VW Golf 7, AB-MK 123“ in Marke, Modell, Kennzeichen zerlegen
function parseCar(text) {
  let t = String(text).trim(); let plate = '';
  // Kennzeichen mit Bindestrich, ohne Bindestrich nur hinter einem Komma (sonst würde „BMW M 135“ als Kennzeichen gelten)
  const m = t.match(/(?:^|[\s,;])([A-ZÄÖÜ]{1,3}-[A-Z]{1,2}[- ]?\d{1,4}[EH]?)(?=$|[\s,;.])/i) || t.match(/[,;]\s*([A-ZÄÖÜ]{1,3} [A-Z]{1,2} ?\d{1,4}[EH]?)(?=$|[\s,;.])/i);
  if (m) { plate = m[1].toUpperCase(); t = t.replace(m[1], ' '); }
  t = t.replace(/^(es ist |ich (habe|fahre) )?(ein(en)? |mein(en)? )?/i, '').replace(/[,;]+/g, ' ').replace(/\s+/g, ' ').trim();
  const two = t.match(TWO_WORD_BRANDS);
  const brand = two ? two[0] : t.split(' ')[0] || '';
  return { brand: clean(brand, 40), model: clean(t.slice(brand.length), 60), plate };
}
const looksLikeCar = text => text.length >= 2 && text.length <= 60 && /[a-zäöü]/i.test(text) && !/^(ja|nein|ok(ay)?|danke|passt|weiter|egal|keine ahnung)[\s.!]*$/i.test(text);

async function freeSlotsAhead(d, code, workdays) {
  const today = d.berlinToday(); const nowMin = d.berlinNowMinutes();
  const days = []; for (let i = 0; days.length < workdays && i < 63; i++) { const x = addDays(today, i); if (dow(x) !== 0) days.push(x); }
  const appts = await d.db.list('Appointment', { workshop_code: code }, { limit: 3000 }).catch(() => []);
  return days.map(date => {
    const taken = new Set(appts.filter(a => a.appointment_date === date && a.status !== 'storniert').map(a => String(a.time_slot || '').slice(0, 5)));
    return { date, times: d.TIME_SLOTS.filter(s => !taken.has(s) && (date !== today || (+s.slice(0, 2)) * 60 + (+s.slice(3)) - nowMin >= 60)) };
  });
}

function buildPrompt(info, ctx, slots, conv, d, services, content) {
  const facts = [
    `Werkstatt: ${info.name}${info.address ? ', ' + info.address : ''}${info.phone ? ', Telefon ' + info.phone : ''}`,
    ...(content.hours ? [`Öffnungszeiten: ${content.hours}`] : []),
    ...(content.offer ? [`Aktuelles Angebot: ${content.offer}`] : []),
    `Heute: ${dayLabel(d.berlinToday())}`,
    ...(ctx.customerName ? [`Kunde: ${ctx.customerName}`] : ['Kunde: unbekannt (Name erfragen, bevor ein Termin eingetragen wird)']),
    ctx.cars.length ? `Bekannte Fahrzeuge dieses Kunden: ${ctx.cars.map(carLabel).join('; ')}` : 'Fahrzeug des Kunden: unbekannt',
    ctx.orders.length ? `Offene Aufträge dieses Kunden:\n${ctx.orders.map(o => `- ${o.plate} ${o.car}: ${o.status}${o.ready ? ', voraussichtlich fertig ' + o.ready : ''}`).join('\n')}` : 'Offene Aufträge dieses Kunden: keine',
    `Freie Termine (nur diese anbieten):\n${slots.map(s => `- ${s.date} (${dayLabel(s.date)}): ${s.times.join(', ') || 'ausgebucht'}`).join('\n')}`,
    ...(services.length ? [`Leistungen: ${services.slice(0, 25).map(x => `${x.name}${price(x) ? ' ' + price(x) : ''}${duration(x) ? ' (' + duration(x) + ')' : ''}`).join('; ')}`] : []),
  ].join('\n');
  const system = `Du bist ${ASSISTANT}, der digitale Assistent der Kfz-Werkstatt "${info.name}" auf WhatsApp. Du berätst wie ein guter Serviceberater: freundlich, konkret, lösungsorientiert. Du hilfst nur bei Anliegen rund um diese Werkstatt und rund ums Auto: Termine, Stand des eigenen Auftrags, Leistungen, Preise, Angebote, Öffnungs-/Kontaktinfos, erste Einordnung von Auto-Problemen mit Empfehlung zur Prüfung in der Werkstatt.
Regeln:
- Schreib natürlich wie ein aufmerksamer Mensch im Chat: Geh genau auf das Gesagte ein, beziehe dich auf den bisherigen Verlauf, keine Floskeln, keine Wiederholungen. Per Sie, in der Sprache des Kunden, meist 1–4 Sätze, höchstens ein Emoji. Stelle dich nicht erneut vor.
- Beantworte zuerst die Frage selbst. Allgemeine Fragen rund ums Auto darfst du mit deinem Fachwissen erklären. Kurzen Smalltalk erwiderst du freundlich. Stelle eine Rückfrage, wenn etwas unklar ist.
- Biete einen Termin nur an, wenn es zum Gespräch passt, nicht nach jeder Antwort. Das aktuelle Angebot höchstens einmal erwähnen.
- Behaupte nie, die Werkstatt sei geschlossen oder ausgebucht, wenn das nicht in den FAKTEN steht. Prüfe, ob es ein genanntes Datum überhaupt gibt.
- Erfinde nichts: keine Preise, Rabatte, Zeiten, Diagnosen oder Zusagen, die nicht in den FAKTEN stehen. Preise immer unverbindlich ("ab"). Keine Ferndiagnose – biete eine Prüfung vor Ort an. Bei Sicherheitsrisiken (Bremsen, Lenkung, rote Warnleuchte, Überhitzung) rate, nicht weiterzufahren.
- Aufgaben ohne jeden Bezug zu Auto oder Werkstatt (z. B. Hausaufgaben, Politik) freundlich ablehnen.
- action "book_flow", wenn der Kunde einen Termin möchte, aber Datum oder Uhrzeit noch fehlen. Er bekommt dann eine Auswahl zum Antippen; "reply" ist nur ein kurzer Einleitungssatz. "service" = exakter Name einer Leistung, falls erkennbar.
- action "book" NUR, wenn der Kunde ein Datum UND eine Uhrzeit aus den freien Terminen ausdrücklich genannt oder bestätigt hat.
- action "handoff", wenn: Beschwerde, Unfall/Versicherung, Rechnung/Zahlung, Kunde will einen Menschen, Freigabe von Zusatzkosten, oder die FAKTEN reichen für eine wichtige Antwort nicht. Sage dann, dass das Team sich meldet. Eine Begrüßung oder allgemeine Frage ist KEIN handoff.
- Antworte ausschließlich mit JSON: {"reply":"…","action":"none|book_flow|book|handoff","service":"…","date":"YYYY-MM-DD","time":"HH:MM","anliegen":"…","name":"…","reason":"…"}
FAKTEN:
${facts}`;
  // Gleiche Rollen hintereinander zusammenfassen (manche Modelle verlangen Abwechslung)
  const hist = [];
  for (const x of conv.msgs.slice(-12)) {
    const role = x.r === 'u' ? 'user' : 'assistant';
    const content = x.r === 'u' ? x.t : JSON.stringify({ reply: x.t, action: 'none' });
    const prev = hist[hist.length - 1];
    if (prev && prev.role === role) prev.content += '\n' + content; else hist.push({ role, content });
  }
  while (hist.length && hist[0].role === 'assistant') hist.shift();
  return [{ role: 'system', content: system }, ...hist];
}

/* ---------- Aktivierung: alle Meta-Schritte für eine Nummer ---------- */
// Jeder Schritt wird einzeln gemeldet; erneutes Ausführen ist unschädlich. Die PIN wird nicht gespeichert.
async function waActivate(body, d) {
  const { env, HttpError, db } = d;
  const fail = (status, error, message) => { throw new HttpError(status, error, { message }); };
  if (!env.PHOTOS) fail(503, 'not_available', 'Der Speicher des Servers ist nicht verfügbar.');
  const missing = ['WA_TOKEN', 'WA_APP_SECRET'].filter(k => !env[k]);
  if (missing.length) fail(503, 'not_available', `In Cloudflare fehlt noch: ${missing.join(' und ')}.`);
  const code = String(body.workshop_code || '').trim().toUpperCase();
  const waba = String(body.waba_id || '').trim();
  const pin = String(body.pin || '').trim();
  let pn = String(body.phone_number_id || '').trim();
  if (!/^[A-Z0-9-]{3,20}$/.test(code)) fail(400, 'params', 'Bitte den Werkstatt-Code angeben.');
  if (!/^\d{6,25}$/.test(waba)) fail(400, 'params', 'Bitte die WhatsApp-Business-Account-ID (nur Ziffern) angeben.');
  if (pn && !/^\d{6,25}$/.test(pn)) fail(400, 'params', 'Die Phone-Number-ID besteht nur aus Ziffern.');
  if (pin && !/^\d{6}$/.test(pin)) fail(400, 'params', 'Die PIN muss aus genau 6 Ziffern bestehen.');
  const ws = (await db.list('Workshop', { code }, { limit: 1 }).catch(() => []))[0];
  if (!ws) fail(404, 'not_found', `Werkstatt ${code} nicht gefunden.`);
  let numbers;
  try { numbers = (await graph(env, `${waba}/phone_numbers?fields=id,display_phone_number,verified_name,status,code_verification_status&limit=100`, null, { method: 'GET' })).data || []; }
  catch (e) { fail(502, 'meta', `Meta lehnt den Zugriff auf dieses WhatsApp-Konto ab: ${String(e.message).slice(0, 200)}`); }
  if (!pn && numbers.length === 1) pn = String(numbers[0].id);
  const num = numbers.find(n => String(n.id) === pn);
  if (!num) fail(400, 'params', numbers.length ? `Bitte die Phone-Number-ID angeben. In diesem Konto: ${numbers.map(n => `${n.display_phone_number} = ${n.id}`).join(', ')}` : 'In diesem WhatsApp-Konto ist keine Nummer angelegt.');
  const other = await kvJson(env, pnKey(pn));
  if (other && other !== code) fail(409, 'in_use', `Diese Nummer ist schon ${other} zugeordnet.`);
  const connected = String(num.status || '').toUpperCase() === 'CONNECTED';
  if (!connected && !pin) fail(400, 'params', 'Die Nummer ist noch nicht registriert. Bitte eine 6-stellige PIN eingeben.');

  const steps = [];
  const step = async (label, fn) => {
    try { const detail = await fn(); steps.push({ label, ok: true, detail: detail || 'erledigt' }); return true; }
    catch (e) { steps.push({ label, ok: false, detail: String(e.message || e).slice(0, 240) }); return false; }
  };
  const registered = await step('Nummer registrieren', async () => {
    if (connected) return 'war schon registriert';
    await graph(env, `${pn}/register`, { messaging_product: 'whatsapp', pin });
  });
  await step('App mit dem WhatsApp-Konto verbinden', async () => { await graph(env, `${waba}/subscribed_apps`); });
  await step('Webhook für eingehende Nachrichten', async () => {
    const app = await graph(env, 'app', null, { method: 'GET' });
    if (!app.id) throw new Error('App-ID nicht ermittelbar.');
    await graph(env, `${app.id}/subscriptions`, null, { form: { object: 'whatsapp_business_account', callback_url: `${d.origin}/wa/webhook`, fields: 'messages', verify_token: await waVerifyToken(env), access_token: `${app.id}|${env.WA_APP_SECRET}` } });
  });
  const old = await waConfigOf(env, code);
  const templates = { ...DEFAULT_TEMPLATES, ...((old && old.templates) || {}) };
  await step('Erinnerungs-Vorlagen', async () => {
    const have = (await graph(env, `${waba}/message_templates?fields=name,status,language&limit=200`, null, { method: 'GET' })).data || [];
    const out = [];
    for (const kind of Object.keys(DEFAULT_TEMPLATES)) {
      const name = templates[kind];
      const found = have.find(t => t.name === name);
      if (found) { out.push(`${name}: vorhanden (${found.status})`); continue; }
      const r = await graph(env, `${waba}/message_templates`, { name, language: 'de', category: 'MARKETING', components: [
        { type: 'BODY', text: TEMPLATE_TEXTS[kind], example: { body_text: [TEMPLATE_EXAMPLE] } }, { type: 'FOOTER', text: TEMPLATE_FOOTER }] });
      out.push(`${name}: eingereicht (${r.status || 'PENDING'})`);
    }
    return out.join(', ');
  });
  // Zuordnen erst, wenn die Nummer wirklich registriert ist
  if (registered) {
    await step(`Werkstatt ${code} verbinden und freischalten`, async () => {
      const cfg = { phone_number_id: pn, waba_id: waba, display_phone: clean(num.display_phone_number, 30), templates, lang: (old && old.lang) || 'de', updated_at: d.nowIso() };
      if (old && old.phone_number_id !== pn) await env.PHOTOS.delete(pnKey(old.phone_number_id));
      await kvPut(env, cfgKey(code), cfg); await kvPut(env, pnKey(pn), code);
      const m = d.parseModules(ws); m.whatsapp = true;
      await db.update('Workshop', ws.id, { enabled_modules: JSON.stringify(m) }); d.invalidate('Workshop');
    });
  }
  return { ok: steps.every(s => s.ok), steps, display_phone: num.display_phone_number || '', verified_name: num.verified_name || '' };
}

/* ---------- Dashboard-Funktionen ---------- */
export async function waFunction(name, body, user, code, d) {
  const { env, HttpError } = d;
  // Das Dashboard ruft den Beleg-Eingang über „waStatus“ auf (body.belege = status | link | mail | remove)
  if (name === 'waBelege' || (name === 'waStatus' && body.belege)) return receiptFunction(d, env, name === 'waStatus' ? { ...body, action: body.belege } : body, user, code);
  if (name === 'waActivate' || (name === 'waConfig' && body.action === 'activate')) {
    if (user.role !== 'admin') throw new HttpError(403, 'forbidden');
    return waActivate(body, d);
  }
  if (name === 'waConfig') {
    // Nur Plattform-Admins (AutoLeitwerk) verbinden eine Nummer mit einer Werkstatt
    if (user.role !== 'admin') throw new HttpError(403, 'forbidden');
    const target = String(body.workshop_code || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{3,20}$/.test(target)) throw new HttpError(400, 'params');
    if (!env.PHOTOS) throw new HttpError(503, 'not_available');
    const old = await waConfigOf(env, target);
    if (body.remove) { if (old) { await env.PHOTOS.delete(cfgKey(target)); await env.PHOTOS.delete(pnKey(old.phone_number_id)); } return { ok: true, removed: true }; }
    const pn = String(body.phone_number_id || '').trim();
    if (!/^\d{6,25}$/.test(pn)) throw new HttpError(400, 'params', { message: 'Phone-Number-ID (nur Ziffern) aus dem Meta-WhatsApp-Manager angeben.' });
    const other = await kvJson(env, pnKey(pn));
    if (other && other !== target) throw new HttpError(409, 'in_use', { message: `Diese Nummer ist schon ${other} zugeordnet.` });
    const templates = { ...DEFAULT_TEMPLATES, ...((old && old.templates) || {}) };
    for (const k of Object.keys(DEFAULT_TEMPLATES)) if (body.templates && /^[a-z0-9_]{1,512}$/.test(String(body.templates[k] || ''))) templates[k] = body.templates[k];
    const cfg = { phone_number_id: pn, display_phone: clean(body.display_phone, 30), templates, lang: /^[a-z]{2}(_[A-Z]{2})?$/.test(String(body.lang || '')) ? body.lang : ((old && old.lang) || 'de'), updated_at: d.nowIso() };
    if (old && old.phone_number_id !== pn) await env.PHOTOS.delete(pnKey(old.phone_number_id));
    await kvPut(env, cfgKey(target), cfg); await kvPut(env, pnKey(pn), target);
    return { ok: true, config: cfg };
  }
  if (!code) throw new HttpError(403, 'no_workshop');
  const ws = (await d.db.list('Workshop', { code }, { limit: 1 }).catch(() => []))[0];
  const enabled = !!ws && d.parseModules(ws).whatsapp === true;
  const cfg = await waConfigOf(env, code);
  if (name === 'waStatus') {
    let content = (await kvJson(env, contentKey(code))) || {};
    // Die Werkstatt pflegt selbst, was der Assistent als Angebot und Öffnungszeiten nennt
    if (body.action === 'save') {
      if (!env.PHOTOS) throw new HttpError(503, 'not_available');
      const block = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
      content = { offer: block(body.offer, 500), hours: block(body.hours, 200), updated_at: d.nowIso() };
      await kvPut(env, contentKey(code), content);
    }
    return { ok: true, workshop_code: code, enabled, connected: !!cfg, display_phone: cfg ? cfg.display_phone : '', ready: enabled && !!cfg && !!env.WA_TOKEN && !!env.WA_APP_SECRET, offer: content.offer || '', hours: content.hours || '' };
  }
  if (name === 'waReminder') {
    const kind = DEFAULT_TEMPLATES[body.kind] ? body.kind : null;
    if (!kind) throw new HttpError(400, 'params');
    const days = [30, 60, 90].includes(Number(body.days)) ? Number(body.days) : 60;
    const [list, logs] = await Promise.all([d.vehicleReminderList(d.db, code, kind, days), d.db.list('ReminderLog', { workshop_code: code, kind: 'wa_optout' }, { limit: 10000 }).catch(() => [])]);
    const optout = new Set(logs.map(l => l.phone));
    const items = list.map(x => {
      const phone = waId(x.customer && (x.customer.mobile || x.customer.phone));
      const consent = !!(x.customer && x.customer.marketing_consent === true);
      const status = x.status === 'bereits_erinnert' || x.status === 'abgemeldet' ? x.status : optout.has(phone) ? 'abgemeldet' : !phone ? 'keine_nummer' : !consent ? 'keine_einwilligung' : 'bereit';
      return { x, phone, status };
    });
    const counts = items.reduce((a, i) => { a[i.status] = (a[i.status] || 0) + 1; return a; }, {});
    const ready = enabled && !!cfg && !!env.WA_TOKEN;
    if (body.action !== 'send') {
      return { ok: true, kind, days, counts, ready, template: cfg ? cfg.templates[kind] : DEFAULT_TEMPLATES[kind], max_per_run: MAX_PER_RUN,
        cost_hint: 'ca. 0,11 € je Nachricht (Meta-Kategorie Marketing, Deutschland)',
        items: items.map(({ x, phone, status }) => ({ id: x.plate, customer_name: x.name, license_plate: x.display, due: x.due, overdue: x.overdue, phone: phone ? '+' + phone : '', status })) };
    }
    if (!ready) throw new HttpError(503, 'not_available', { message: 'WhatsApp ist für diese Werkstatt noch nicht eingerichtet.' });
    const only = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
    const todo = items.filter(i => i.status === 'bereit' && (!only || only.has(i.x.plate)));
    const batch = todo.slice(0, MAX_PER_RUN);
    const info = await d.workshopInfo(d.db, code);
    let sent = 0, failed = 0;
    for (const { x, phone } of batch) {
      const log = await d.db.create('ReminderLog', { workshop_code: code, kind, channel: 'whatsapp', phone, plate: x.plate, license_plate: x.display, due_date: x.due, reminder_key: x.key,
        customer_name: x.name, vehicle_id: x.vehicle ? x.vehicle.id : undefined, status: 'geplant' });
      const car = x.display || [x.brand, x.model].filter(Boolean).join(' ') || 'Ihr Fahrzeug';
      try {
        await sendTemplate(env, cfg.phone_number_id, phone, cfg.templates[kind], [x.name || 'Kundin, Kunde', car, d.fmtDate(x.due), info.name], cfg.lang || 'de');
        await d.db.update('ReminderLog', log.id, { status: 'gesendet', sent_at: d.nowIso() }).catch(() => {});
        // Antwortet der Kunde, weiß der Assistent, worum es geht
        const conv = (await loadConv(env, code, phone)) || { msgs: [] };
        conv.msgs.push({ r: 'a', t: `(Erinnerung gesendet: ${kind === 'hu' ? 'HU/AU' : 'Service'} für ${car} fällig am ${d.fmtDate(x.due)}. Angebot: Termin vereinbaren.)`, at: d.nowIso() });
        if (!conv.name && x.name) conv.name = x.name;
        conv.msgs = conv.msgs.slice(-MAX_HISTORY); await saveConv(env, code, phone, conv);
        sent++;
      } catch (e) {
        await d.db.update('ReminderLog', log.id, { status: 'fehlgeschlagen', error: String(e.message || e).slice(0, 200) }).catch(() => {});
        failed++;
      }
    }
    return { ok: true, kind, sent, failed, remaining: todo.length - batch.length };
  }
  throw new HttpError(404, 'unknown_function');
}
