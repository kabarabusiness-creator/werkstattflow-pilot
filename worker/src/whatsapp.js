// WhatsApp-Agent für Kfz-Werkstätten (Meta WhatsApp Cloud API, ohne Zwischenanbieter).
//
// 1) Kunde schreibt der Werkstatt-Nummer → Meta ruft /wa/webhook → die KI (Cloudflare Workers AI)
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

import { runAi, parseJsonLoose, TEXT_MODEL } from './ai.js';

export const WA_FUNCTIONS = new Set(['waStatus', 'waConfig', 'waActivate', 'waReminder']);
const GRAPH = env => `https://graph.facebook.com/${env.WA_GRAPH_VERSION || 'v23.0'}`;
const CONV_TTL = 30 * 86400;
const MAX_HISTORY = 20;
const MAX_PER_RUN = 50;
const HANDOFF_PAUSE_MS = 2 * 3600_000;
const STATUS_DE = {
  fahrzeug_angenommen: 'Fahrzeug angenommen', diagnose_laeuft: 'Diagnose läuft', kostenvoranschlag: 'Kostenvoranschlag wird erstellt',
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
const convKey = (code, id) => `wa:conv:${code}:${id}`;
async function kvJson(env, key) { try { return env.PHOTOS ? await env.PHOTOS.get(key, { type: 'json' }) : null; } catch { return null; } }
async function kvPut(env, key, val, ttl) { if (env.PHOTOS) await env.PHOTOS.put(key, JSON.stringify(val), ttl ? { expirationTtl: ttl } : undefined); }
export const waConfigOf = (env, code) => kvJson(env, cfgKey(code));

/* ---------- Meta Cloud API ---------- */
async function graph(env, path, payload, { method = 'POST', form } = {}) {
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
const sendTemplate = (env, pn, to, name, params, lang = 'de') => graph(env, `${pn}/messages`, { messaging_product: 'whatsapp', to, type: 'template',
  template: { name, language: { code: lang }, components: [{ type: 'body', parameters: params.map(t => ({ type: 'text', text: clean(t, 200) || '–' })) }] } });
const markRead = (env, pn, id) => graph(env, `${pn}/messages`, { messaging_product: 'whatsapp', status: 'read', message_id: id }).catch(() => {});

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
      for (const m of v.messages) await handleMessage(d, env, pn, m, names.get(m.from) || '');
    }
  }
}

function messageText(m) {
  if (m.type === 'text') return m.text && m.text.body;
  if (m.type === 'button') return m.button && (m.button.text || m.button.payload);
  if (m.type === 'interactive') { const i = m.interactive || {}; return (i.button_reply && i.button_reply.title) || (i.list_reply && i.list_reply.title); }
  return null;
}

async function handleMessage(d, env, pn, m, profileName) {
  const { db } = d;
  if (!m || !m.id || !/^\d{8,15}$/.test(String(m.from || ''))) return;
  // Meta stellt manchmal doppelt zu → jede Nachricht nur einmal beantworten
  if (await kvJson(env, `wa:seen:${m.id}`)) return;
  await kvPut(env, `wa:seen:${m.id}`, 1, 86400);
  const code = await kvJson(env, pnKey(pn));
  if (!code) return;
  const st = await d.readSettings(env);
  const on = w => !!w && w.is_active !== false && d.parseModules(w).whatsapp === true;
  let ws = (await d.cachedList(db, 'Workshop')).find(w => w.code === code);
  if (!on(ws)) ws = (await db.list('Workshop', { code }, { limit: 1 }).catch(() => []))[0]; // gerade erst freigeschaltet?
  if (st.maintenance || !on(ws)) return;
  const from = String(m.from);
  markRead(env, pn, m.id);
  const conv = (await kvJson(env, convKey(code, from))) || { msgs: [] };
  const save = () => { conv.msgs = conv.msgs.slice(-MAX_HISTORY); return kvPut(env, convKey(code, from), conv, CONV_TTL); };
  const info = await d.workshopInfo(db, code);
  // Beim ersten Kontakt offenlegen, dass hier eine KI antwortet
  const reply = async text => {
    if (!conv.disclosed) { text = `Hallo! Hier antwortet der digitale Assistent (KI) von ${info.name}. ${text}`; conv.disclosed = true; }
    conv.msgs.push({ r: 'a', t: text, at: d.nowIso() }); await save(); await sendText(env, pn, from, text);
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
    await optOut(d, code, from);
    return reply(`Erledigt – Sie erhalten von ${info.name} keine Erinnerungen mehr per WhatsApp. Fragen beantworte ich Ihnen hier natürlich weiterhin.`);
  }
  try { d.rateLimit(`wa:${code}:${from}`, 30, 3600_000); }
  catch { if (!conv.limited) { conv.limited = true; await save(); await handoff(d, env, code, info, from, conv, 'Sehr viele Nachrichten in kurzer Zeit'); } return; }

  const ctx = await customerContext(d, code, from);
  ctx.services = (await d.cachedList(db, 'Service')).filter(x => x.workshop_code === code && x.is_active !== false).slice(0, 25)
    .map(x => `${x.name}${x.base_price ? ' ab ' + x.base_price + ' €' : x.price_range_min ? ' ab ' + x.price_range_min + ' €' : ''}${x.estimated_duration_minutes ? ' (ca. ' + x.estimated_duration_minutes + ' Min.)' : ''}`);
  if (!conv.name && ctx.customerName) conv.name = ctx.customerName;
  const slots = await freeSlotsAhead(d, code, 6);
  let out;
  try {
    const r = await runAi(env, TEXT_MODEL, { messages: buildPrompt(info, ctx, slots, conv, d), max_tokens: 400, temperature: 0.2 });
    out = parseJsonLoose(typeof r === 'string' ? r : r && (typeof r.response === 'string' ? r.response : r.response || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content)));
  } catch (e) { out = null; }
  if (!out || typeof out.reply !== 'string' || !out.reply.trim()) {
    await handoff(d, env, code, info, from, conv, 'Die KI konnte gerade nicht antworten');
    return reply(`Danke für Ihre Nachricht! Ich habe sie an das Team von ${info.name} weitergegeben – wir melden uns schnellstmöglich.${info.phone ? ' Eilig? Telefon: ' + info.phone : ''}`);
  }
  const answer = clean(out.reply, 1200);
  if (out.action === 'book') {
    const date = String(out.date || ''), time = String(out.time || '').slice(0, 5);
    const day = slots.find(s => s.date === date);
    if (!day || !day.times.includes(time)) {
      const alt = slots.filter(s => s.times.length).slice(0, 3).map(s => `${dayLabel(s.date)}: ${s.times.slice(0, 3).join(', ')}`).join('\n');
      return reply(`Dieser Termin ist leider nicht frei. Frei wären zum Beispiel:\n${alt || '– gerade keine Online-Termine, bitte rufen Sie uns an.'}`);
    }
    const name = clean(out.name, 80) || conv.name || ctx.customerName || '';
    if (name.length < 2) return reply('Gern! Auf welchen Namen darf ich den Termin eintragen?');
    const appt = await db.create('Appointment', {
      workshop_code: code, owner_user_id: ws.owner_user_id || undefined, customer_id: ctx.customerId || undefined,
      customer_name: name, phone: '+' + from, email: ctx.email || '', license_plate: ctx.plate || '', vehicle_brand: ctx.brand || '', vehicle_model: ctx.model || '',
      appointment_type: 'sonstiges', appointment_date: date, time_slot: time, status: 'offen', estimated_duration: 30,
      notification_channel: 'whatsapp', notification_sent: true, notes: `Über WhatsApp angefragt${out.anliegen ? ': ' + clean(out.anliegen, 300) : ''}`,
    });
    d.invalidate('Appointment');
    if (info.email) await d.sendMail(env, db, { to: info.email, code, statusText: 'WhatsApp-Terminanfrage',
      subject: `Neue WhatsApp-Terminanfrage: ${name} · ${d.fmtDate(date)} ${time}`,
      html: d.mailHtml({ title: 'Neue Terminanfrage per WhatsApp', intro: `${esc(name)} hat per WhatsApp einen Termin angefragt. Bitte im Dashboard bestätigen.`,
        rows: [['Datum', dayLabel(date)], ['Uhrzeit', time + ' Uhr'], ['Anliegen', clean(out.anliegen, 200) || '–'], ['WhatsApp', '+' + from]],
        button: { label: 'Termine öffnen', href: `${d.DASHBOARD_URL}/appointments` }, footer: 'Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) }).catch(() => {});
    return reply(`Danke${name ? ', ' + name.split(' ')[0] : ''}! Ihre Terminanfrage für ${dayLabel(date)}, ${time} Uhr ist eingetragen. ${info.name} bestätigt sie kurzfristig. (Ref. ${String(appt.id || '').slice(-6).toUpperCase()})`);
  }
  if (out.action === 'handoff') await handoff(d, env, code, info, from, conv, clean(out.reason || out.anliegen || 'Kunde braucht das Team', 200));
  return reply(answer);
}

async function handoff(d, env, code, info, from, conv, reason) {
  const now = Date.now();
  if (conv.handoff_at && now - new Date(conv.handoff_at).getTime() < HANDOFF_PAUSE_MS) return;
  conv.handoff_at = new Date(now).toISOString();
  await kvPut(env, convKey(code, from), conv, CONV_TTL);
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

// Was der Assistent über diesen Absender wissen darf: nur Aufträge/Kunden mit genau dieser (von WhatsApp bestätigten) Nummer
async function customerContext(d, code, from) {
  const { db } = d;
  const [customers, orders] = await Promise.all([
    db.list('Customer', { workshop_code: code }, { limit: 5000 }).catch(() => []),
    db.list('Order', { workshop_code: code }, { limit: 3000 }).catch(() => []),
  ]);
  const c = customers.find(x => waId(x.mobile) === from || waId(x.phone) === from) || null;
  const mine = orders.filter(o => waId(o.phone) === from || (c && o.customer_id === c.id))
    .sort((a, b) => String(b.created_date || '').localeCompare(String(a.created_date || '')));
  const open = mine.filter(o => o.status !== 'abgeschlossen').slice(0, 3);
  const last = mine[0] || null;
  return {
    customerId: c ? c.id : null, customerName: (c && (c.name || [c.first_name, c.last_name].filter(Boolean).join(' '))) || (last && last.customer_name) || '',
    email: (c && c.email) || (last && last.email) || '', plate: last ? last.license_plate : '', brand: last ? last.vehicle_brand : '', model: last ? last.vehicle_model : '',
    orders: open.map(o => ({ plate: o.license_plate || '', car: [o.vehicle_brand, o.vehicle_model].filter(Boolean).join(' '), status: STATUS_DE[o.status] || o.status || '',
      ready: o.estimated_completion_text || (o.planned_completion ? String(o.planned_completion).slice(0, 10) : '') })),
  };
}

async function freeSlotsAhead(d, code, workdays) {
  const today = d.berlinToday(); const nowMin = d.berlinNowMinutes();
  const days = []; for (let i = 0; days.length < workdays && i < 21; i++) { const x = addDays(today, i); if (dow(x) !== 0) days.push(x); }
  const appts = await d.db.list('Appointment', { workshop_code: code }, { limit: 3000 }).catch(() => []);
  return days.map(date => {
    const taken = new Set(appts.filter(a => a.appointment_date === date && a.status !== 'storniert').map(a => String(a.time_slot || '').slice(0, 5)));
    return { date, times: d.TIME_SLOTS.filter(s => !taken.has(s) && (date !== today || (+s.slice(0, 2)) * 60 + (+s.slice(3)) - nowMin >= 60)) };
  });
}

function buildPrompt(info, ctx, slots, conv, d) {
  const services = (ctx.services || []);
  const facts = [
    `Werkstatt: ${info.name}${info.address ? ', ' + info.address : ''}${info.phone ? ', Telefon ' + info.phone : ''}`,
    `Heute: ${dayLabel(d.berlinToday())}`,
    ...(ctx.customerName ? [`Kunde: ${ctx.customerName}`] : ['Kunde: unbekannt (Name erfragen, bevor ein Termin eingetragen wird)']),
    ctx.orders.length ? `Offene Aufträge dieses Kunden:\n${ctx.orders.map(o => `- ${o.plate} ${o.car}: ${o.status}${o.ready ? ', voraussichtlich fertig ' + o.ready : ''}`).join('\n')}` : 'Offene Aufträge dieses Kunden: keine',
    `Freie Termine (nur diese anbieten):\n${slots.map(s => `- ${s.date} (${dayLabel(s.date)}): ${s.times.join(', ') || 'ausgebucht'}`).join('\n')}`,
    ...(services.length ? [`Leistungen: ${services.join('; ')}`] : []),
  ].join('\n');
  const system = `Du bist der WhatsApp-Assistent der Kfz-Werkstatt "${info.name}". Du hilfst nur bei Anliegen rund um diese Werkstatt: Termine, Stand des eigenen Auftrags, Leistungen, Öffnungs-/Kontaktinfos, erste Einordnung von Auto-Problemen mit Empfehlung zur Prüfung in der Werkstatt.
Regeln:
- Kurz und freundlich (höchstens 3 Sätze), per Sie, in der Sprache des Kunden. Keine Emojis außer gelegentlich 👍.
- Erfinde nichts: keine Preise, Zeiten, Diagnosen oder Zusagen, die nicht in den FAKTEN stehen. Preise immer unverbindlich ("ab"). Keine Ferndiagnose – biete eine Prüfung vor Ort an.
- Themen ohne Bezug zur Werkstatt höflich ablehnen.
- action "handoff", wenn: Beschwerde, Unfall/Versicherung, Rechnung/Zahlung, Kunde will einen Menschen, Freigabe von Zusatzkosten, oder du dir unsicher bist. Sage dann, dass das Team sich meldet.
- action "book" NUR, wenn der Kunde ein Datum UND eine Uhrzeit aus den freien Terminen ausdrücklich bestätigt hat und sein Name bekannt ist. Vorher Termin vorschlagen und nachfragen.
- Antworte ausschließlich mit JSON: {"reply":"…","action":"none|handoff|book","date":"YYYY-MM-DD","time":"HH:MM","anliegen":"…","name":"…","reason":"…"}
FAKTEN:
${facts}`;
  const hist = conv.msgs.slice(-12).map(x => ({ role: x.r === 'u' ? 'user' : 'assistant', content: x.r === 'u' ? x.t : JSON.stringify({ reply: x.t, action: 'none' }) }));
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
  if (name === 'waStatus') return { ok: true, workshop_code: code, enabled, connected: !!cfg, display_phone: cfg ? cfg.display_phone : '', ready: enabled && !!cfg && !!env.WA_TOKEN && !!env.WA_APP_SECRET };
  if (name === 'waReminder') {
    const kind = DEFAULT_TEMPLATES[body.kind] ? body.kind : null;
    if (!kind) throw new HttpError(400, 'params');
    const days = [30, 60, 90].includes(Number(body.days)) ? Number(body.days) : 60;
    const [list, logs] = await Promise.all([d.vehicleReminderList(d.db, code, kind, days), d.db.list('ReminderLog', { workshop_code: code, kind: 'wa_optout' }, { limit: 10000 }).catch(() => [])]);
    const optout = new Set(logs.map(l => l.phone));
    const items = list.map(x => {
      const phone = waId((x.customer && (x.customer.mobile || x.customer.phone)) || (x.order && x.order.phone));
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
        const conv = (await kvJson(env, convKey(code, phone))) || { msgs: [] };
        conv.msgs.push({ r: 'a', t: `(Erinnerung gesendet: ${kind === 'hu' ? 'HU/AU' : 'Service'} für ${car} fällig am ${d.fmtDate(x.due)}. Angebot: Termin vereinbaren.)`, at: d.nowIso() });
        if (!conv.name && x.name) conv.name = x.name;
        conv.msgs = conv.msgs.slice(-MAX_HISTORY); await kvPut(env, convKey(code, phone), conv, CONV_TTL);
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
