// Online-Terminbuchung für Neukunden (ohne Auftrag, ohne Anmeldung).
// Die Werkstatt schaltet sie in der CEO-Konsole frei (Modul „onlinetermin“, standardmäßig AUS) und
// bindet den Link auf ihrer Website ein. Der Link enthält nicht den Werkstatt-Code (der dient auch dem
// Tablet-Login), sondern einen daraus abgeleiteten Schlüssel.
// Ablauf: Tag wählen → freie Uhrzeit + Kontaktdaten → Termin entsteht mit Status „offen“,
// die Werkstatt bekommt eine Mail und bestätigt im Dashboard.

import { tryOrderFromAppointment } from './auto_order.js';

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[0-9 ()/-]{6,25}$/;
export const BOOKING_TYPES = [
  ['fahrzeugabgabe', 'Reparatur / Fahrzeugabgabe'], ['inspektion', 'Inspektion / Wartung'],
  ['reifenwechsel', 'Reifenwechsel'], ['sonstiges', 'Sonstiges / Beratung'],
];
const DAYS_AHEAD = 30;
const WEEKDAY = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

export async function bookingKey(env, code, sha256Hex) {
  return (await sha256Hex(`${env.ADMIN_KEY || 'al'}|online-termin|${code}`)).slice(0, 24);
}
export const bookingEnabled = (ws, parseModules) => !!ws && ws.is_active !== false && parseModules(ws).onlinetermin === true;

const keyCache = new Map();
async function workshopByKey(d, env, key) {
  if (!/^[a-f0-9]{24}$/.test(key)) return null;
  const list = await d.cachedList(d.db, 'Workshop');
  for (const w of list) {
    if (!w.code) continue;
    let k = keyCache.get(w.code);
    if (!k) { k = await bookingKey(env, w.code, d.sha256Hex); keyCache.set(w.code, k); }
    if (k === key) return w;
  }
  return null;
}

function addDays(iso, n) { const t = new Date(iso + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }
const dow = iso => new Date(iso + 'T12:00:00Z').getUTCDay();
const dayLabel = iso => { const [y, m, dd] = iso.split('-'); return `${WEEKDAY[dow(iso)]}, ${dd}.${m}.${y}`; };

function bookableDays(today) {
  const out = [];
  for (let i = 0; i <= DAYS_AHEAD; i++) { const d = addDays(today, i); if (dow(d) !== 0) out.push(d); }
  return out;
}
// Freie Uhrzeiten: nicht vergeben, nicht vorbei (mind. 60 Minuten Vorlauf)
function freeSlots(d, date, appts) {
  const taken = new Set(appts.filter(a => a.status !== 'storniert' && a.appointment_date === date).map(a => String(a.time_slot || '').slice(0, 5)));
  const today = d.berlinToday(); const nowMin = d.berlinNowMinutes();
  return d.TIME_SLOTS.filter(s => {
    if (taken.has(s)) return false;
    if (date !== today) return true;
    const [h, m] = s.split(':').map(Number); return h * 60 + m - nowMin >= 60;
  });
}

const CSS = 'body{margin:0;background:#f4f4f7;font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#1a1a2e}main{max-width:620px;margin:0 auto;padding:24px 16px 48px}.card{background:#fff;border-radius:16px;box-shadow:0 2px 14px #0000000f;padding:20px;margin-top:14px}h1{font-size:22px;margin:6px 0 4px}h2{font-size:17px;margin:0 0 6px}.muted{color:#5b5b76;font-size:14px}label.f{display:block;font-size:13px;font-weight:600;margin:14px 0 4px}input[type=text],input[type=email],input[type=tel],select,textarea{width:100%;box-sizing:border-box;border:1px solid #d6d6e2;border-radius:10px;padding:10px;font:inherit;background:#fff}.slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(88px,1fr));gap:8px;margin-top:8px}.slot{display:block;border:2px solid #e4e4ee;border-radius:10px;padding:9px 0;text-align:center;font-weight:600;cursor:pointer}.slot:has(input:checked){border-color:#7c3aed;background:#f7f3ff;color:#5b21b6}.slot input{position:absolute;opacity:0}.btn{display:block;width:100%;border:0;border-radius:12px;padding:14px;font:600 16px inherit;cursor:pointer;margin-top:16px;background:#7c3aed;color:#fff}.btn2{background:#fff;color:#5b5b76;border:1px solid #d6d6e2;margin-top:10px}.ok{background:#ecfdf3;color:#05603a;border-radius:12px;padding:14px}.warn{background:#fff7e6;color:#8a5300;border-radius:12px;padding:14px;margin-top:12px}.chk{display:flex;gap:10px;align-items:flex-start;font-size:14px;margin-top:16px}.chk input{width:20px;height:20px;margin-top:2px;accent-color:#7c3aed;flex:none}.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}.row{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}@media(max-width:480px){.row{grid-template-columns:1fr}}';

function shell(ws, inner) {
  return `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Termin anfragen – ${esc(ws.name)}</title><style>${CSS}</style></head><body><main>${inner}<p class="muted" style="margin-top:22px;text-align:center">${esc(ws.name)}${ws.address ? ' · ' + esc(ws.address) : ''}${ws.phone ? '<br>Telefon ' + esc(ws.phone) : ''}<br><span style="font-size:12px">Terminbuchung über AutoLeitwerk</span></p></main></body></html>`;
}

function formHtml({ ws, key, days, date, slots, services, v = {}, error }) {
  const dayOpts = days.map(d => `<option value="${d}" ${d === date ? 'selected' : ''}>${dayLabel(d)}</option>`).join('');
  let inner = `<div class="card"><p class="muted">${esc(ws.name)}</p><h1>Termin online anfragen</h1><p class="muted">Wählen Sie einen Tag und eine freie Uhrzeit. Die Werkstatt bestätigt Ihren Termin danach per E-Mail oder Telefon.</p>
<form method="get" action="/termin"><input type="hidden" name="k" value="${esc(key)}"><label class="f" for="d">Tag</label><select id="d" name="d" onchange="this.form.submit()">${date ? '' : '<option value="">Bitte wählen …</option>'}${dayOpts}</select><noscript><button class="btn btn2" type="submit">Freie Zeiten anzeigen</button></noscript></form></div>`;
  if (!date) return shell(ws, inner);
  if (!slots.length) return shell(ws, inner + `<div class="card"><div class="warn" style="margin-top:0">Am ${dayLabel(date)} ist leider nichts mehr frei. Bitte wählen Sie einen anderen Tag.</div></div>`);
  const typeOpts = [...BOOKING_TYPES.map(([k, l]) => `<option value="t:${k}" ${v.anliegen === 't:' + k ? 'selected' : ''}>${esc(l)}</option>`),
    ...services.map(s => `<option value="s:${esc(s.id)}" ${v.anliegen === 's:' + s.id ? 'selected' : ''}>${esc(s.name)}</option>`)].join('');
  inner += `<form class="card" method="post" action="/termin"><input type="hidden" name="k" value="${esc(key)}"><input type="hidden" name="d" value="${date}">
<h2>${dayLabel(date)}</h2>${error ? `<div class="warn">${esc(error)}</div>` : ''}
<div class="slots">${slots.map(s => `<label class="slot"><input type="radio" name="slot" value="${s}" ${v.slot === s ? 'checked' : ''} required>${s}</label>`).join('')}</div>
<label class="f" for="anliegen">Anliegen</label><select id="anliegen" name="anliegen">${typeOpts}</select>
<label class="f" for="name">Ihr Name *</label><input id="name" type="text" name="name" autocomplete="name" maxlength="80" required value="${esc(v.name)}">
<div class="row"><div><label class="f" for="phone">Telefon</label><input id="phone" type="tel" name="phone" autocomplete="tel" maxlength="25" value="${esc(v.phone)}"></div>
<div><label class="f" for="email">E-Mail</label><input id="email" type="email" name="email" autocomplete="email" maxlength="120" value="${esc(v.email)}"></div></div>
<p class="muted" style="margin:6px 0 0">Bitte Telefon oder E-Mail angeben, damit wir Sie erreichen.</p>
<div class="row"><div><label class="f" for="plate">Kennzeichen</label><input id="plate" type="text" name="plate" maxlength="12" value="${esc(v.plate)}"></div>
<div><label class="f" for="vehicle">Fahrzeug (Marke, Modell)</label><input id="vehicle" type="text" name="vehicle" maxlength="60" value="${esc(v.vehicle)}"></div></div>
<label class="f" for="msg">Was ist zu tun? (optional)</label><textarea id="msg" name="msg" rows="3" maxlength="500">${esc(v.msg)}</textarea>
<div class="hp" aria-hidden="true"><label>Website <input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
<label class="chk"><input type="checkbox" name="consent" value="1" required ${v.consent ? 'checked' : ''}><span>Ich bin einverstanden, dass ${esc(ws.name)} meine Angaben zur Bearbeitung dieser Terminanfrage speichert und mich dazu kontaktiert. *</span></label>
<button class="btn" type="submit">Termin verbindlich anfragen</button></form>`;
  return shell(ws, inner);
}

export async function publicBookingPage(d, env, request, url) {
  const { db, HttpError } = d;
  const ip = request.headers.get('CF-Connecting-IP') || 'x';
  const page = (body, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
  const blank = { name: 'Online-Terminbuchung' };
  const notice = (ws, title, text, status) => page(shell(ws, `<div class="card"><h1>${esc(title)}</h1><p class="muted">${esc(text)}</p></div>`), status);
  try { d.rateLimit('termin:' + ip, 120, 15 * 60_000); } catch { return notice(blank, 'Zu viele Aufrufe', 'Bitte versuchen Sie es in ein paar Minuten erneut.', 429); }

  let form = null;
  if (request.method === 'POST') { try { form = await request.formData(); } catch { form = new FormData(); } }
  const get = k => (form ? form.get(k) : url.searchParams.get(k)) || '';
  const key = String(get('k'));
  const st = await d.readSettings(env);
  if (st.maintenance) return notice(blank, 'Kurze Wartungspause', st.maintenance_message || 'Bitte versuchen Sie es gleich noch einmal.', 503);
  let w = await workshopByKey(d, env, key);
  // Zwischenspeicher sagt „aus“ → einmal frisch nachsehen (gerade erst freigeschaltet); „an“ bleibt zwischengespeichert (schont das Base44-Limit)
  if (w && !bookingEnabled(w, d.parseModules)) w = (await db.list('Workshop', { code: w.code }, { limit: 1 }).catch(() => []))[0] || null;
  if (!w || !bookingEnabled(w, d.parseModules)) return notice(blank, 'Online-Buchung nicht verfügbar', 'Dieser Link ist ungültig oder die Werkstatt bietet die Online-Buchung derzeit nicht an. Bitte rufen Sie direkt an.', 404);
  const code = w.code;
  const ws = await d.workshopInfo(db, code);
  const today = d.berlinToday();
  const days = bookableDays(today);
  const dateIn = String(get('d'));
  const date = days.includes(dateIn) ? dateIn : '';
  const [appts, services] = await Promise.all([
    date ? db.list('Appointment', { workshop_code: code, appointment_date: date }) : Promise.resolve([]),
    d.cachedList(db, 'Service').then(l => l.filter(s => s.workshop_code === code && s.is_active !== false)),
  ]);
  const slots = date ? freeSlots(d, date, appts) : [];
  const render = (extra = {}) => page(formHtml({ ws, key, days, date, slots, services, ...extra }));
  if (!form) return render();

  const v = { slot: clean(form.get('slot'), 5), anliegen: clean(form.get('anliegen'), 80), name: clean(form.get('name'), 80), phone: clean(form.get('phone'), 25),
    email: clean(form.get('email'), 120).toLowerCase(), plate: clean(form.get('plate'), 12).toUpperCase(), vehicle: clean(form.get('vehicle'), 60), msg: clean(form.get('msg'), 500), consent: form.get('consent') === '1' };
  const fail = msg => page(formHtml({ ws, key, days, date, slots, services, v, error: msg }), 400);
  // Honeypot: Bots füllen das versteckte Feld aus → so tun, als sei alles gut, aber nichts speichern
  if (clean(form.get('website'), 200)) return page(shell(ws, `<div class="card"><div class="ok">Vielen Dank! Ihre Anfrage ist eingegangen.</div></div>`));
  if (!date) return fail('Bitte wählen Sie einen Tag.');
  if (!slots.includes(v.slot)) return fail('Diese Uhrzeit ist leider nicht (mehr) frei. Bitte wählen Sie eine andere.');
  if (v.name.length < 2) return fail('Bitte geben Sie Ihren Namen an.');
  if (!v.phone && !v.email) return fail('Bitte geben Sie Telefon oder E-Mail an, damit die Werkstatt Sie erreicht.');
  if (v.email && !EMAIL_RE.test(v.email)) return fail('Die E-Mail-Adresse sieht nicht vollständig aus.');
  if (v.phone && !PHONE_RE.test(v.phone)) return fail('Die Telefonnummer sieht nicht vollständig aus.');
  if (!v.consent) return fail('Bitte bestätigen Sie die Einwilligung zur Verarbeitung Ihrer Angaben.');
  try { d.rateLimit('terminpost:' + ip, 5, 3600_000); d.rateLimit('terminws:' + code, 60, 24 * 3600_000); }
  catch { return fail('Es wurden gerade sehr viele Anfragen gesendet. Bitte rufen Sie die Werkstatt direkt an.'); }

  let type = 'sonstiges', service = null;
  if (v.anliegen.startsWith('s:')) service = services.find(s => s.id === v.anliegen.slice(2)) || null;
  else if (BOOKING_TYPES.some(([k]) => 't:' + k === v.anliegen)) type = v.anliegen.slice(2);
  if (service) type = /reifen/i.test(service.category || service.name || '') ? 'reifenwechsel' : /inspekt|wartung|service/i.test(service.category || service.name || '') ? 'inspektion' : 'fahrzeugabgabe';
  const [brand, ...model] = v.vehicle.split(' ');
  // Kurz vor dem Anlegen erneut prüfen, ob die Uhrzeit inzwischen vergeben wurde
  const again = await db.list('Appointment', { workshop_code: code, appointment_date: date });
  if (!freeSlots(d, date, again).includes(v.slot)) return fail('Diese Uhrzeit wurde gerade vergeben. Bitte wählen Sie eine andere.');
  const created = await db.create('Appointment', {
    workshop_code: code, owner_user_id: w.owner_user_id || undefined,
    customer_name: v.name, phone: v.phone, email: v.email, license_plate: v.plate,
    vehicle_brand: brand || '', vehicle_model: model.join(' '),
    appointment_type: type, service_id: service ? service.id : undefined, service_name: service ? service.name : undefined,
    estimated_duration: service ? Number(service.estimated_duration_minutes) || 30 : 30,
    appointment_date: date, time_slot: v.slot, status: 'offen', notification_channel: 'email', notification_sent: false,
    notes: ['Online gebucht (Neukunde über Website)', v.msg && `Kunde: ${v.msg}`, `Einwilligung erteilt am ${d.nowIso()}`].filter(Boolean).join('\n'),
  });
  d.invalidate('Appointment');
  await tryOrderFromAppointment(d, created, 'online gebucht', v.msg);
  const label = service ? service.name : (BOOKING_TYPES.find(([k]) => k === type) || [0, type])[1];
  const rows = [['Datum', dayLabel(date)], ['Uhrzeit', v.slot + ' Uhr'], ['Anliegen', label], ['Fahrzeug', [v.plate, v.vehicle].filter(Boolean).join(' · ') || '–']];
  const mails = [];
  if (v.email) mails.push(d.sendMail(env, db, { to: v.email, replyTo: ws.email, code, statusText: 'Terminanfrage (Neukunde)',
    subject: `Ihre Terminanfrage bei ${ws.name}: ${d.fmtDate(date)}, ${v.slot} Uhr`,
    html: d.mailHtml({ title: 'Ihre Terminanfrage ist eingegangen', intro: `Vielen Dank, ${esc(v.name)}! Ihr Wunschtermin ist bei <b>${esc(ws.name)}</b> eingegangen. Die Werkstatt bestätigt ihn in Kürze.`, rows,
      footer: `${esc(ws.name)}${ws.address ? ' · ' + esc(ws.address) : ''}${ws.phone ? '<br>Telefon: ' + esc(ws.phone) : ''}<br>Termin verschieben oder absagen? Antworten Sie einfach auf diese Mail oder rufen Sie an.` }) }));
  if (ws.email) mails.push(d.sendMail(env, db, { to: ws.email, code, statusText: 'Online-Terminanfrage',
    subject: `Neue Online-Terminanfrage (Neukunde): ${v.name} · ${d.fmtDate(date)} ${v.slot}`,
    html: d.mailHtml({ title: 'Neue Terminanfrage über die Website', intro: `${esc(v.name)} hat online einen Termin angefragt. Bitte im Dashboard bestätigen oder ablehnen.`,
      rows: [...rows, ['Telefon', v.phone || '–'], ['E-Mail', v.email || '–'], ...(v.msg ? [['Nachricht', v.msg]] : [])],
      button: { label: 'Termine öffnen', href: `${d.DASHBOARD_URL}/appointments` }, footer: 'Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) }));
  await Promise.all(mails.map(p => Promise.resolve(p).catch(e => console.log('mail', String(e)))));
  return page(shell(ws, `<div class="card"><p class="muted">${esc(ws.name)}</p><h1>Vielen Dank, ${esc(v.name)}!</h1><div class="ok" style="margin-top:12px">Ihre Anfrage für <b>${dayLabel(date)}, ${v.slot} Uhr</b> ist eingegangen. Die Werkstatt meldet sich zur Bestätigung${v.email ? ' – eine Eingangsbestätigung haben wir an ' + esc(v.email) + ' geschickt' : ''}.</div><p class="muted" style="margin-top:14px">Referenz: ${esc(String(created.id || '').slice(-6).toUpperCase())}</p></div>`));
}
