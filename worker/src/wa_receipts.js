/* Belege per WhatsApp: Werkstatt-Team schickt Fotos/PDFs von Lieferantenrechnungen an die AutoLeitwerk-Nummer.
 * - Nur Nummern, die jemand aus der Werkstatt mit einem Einmal-Code verbunden hat (Link/QR aus dem Dashboard).
 * - Beleg landet zur Prüfung in Buchhaltung → Eingang (status zu_pruefen), Datei privat wie beim Hochladen.
 * - Zahlung wird nur bei eindeutigem Treffer zugeordnet (Betrag UND Belegnummer bzw. Lieferant, genau ein Umsatz).
 * - Tarif: ab Professional oder mit ALEX-Paket; wird bei jedem Beleg neu geprüft. */
import { receiptScan, receiptFromText } from './ai.js';
import { graph, sendText, stateGet, statePut } from './whatsapp.js';

const CODE_HOURS = 24;
const MAX_BYTES = 15 * 1024 * 1024;
const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const ACTIVATE_RE = /^\s*belege?\s+(?:aktivieren\s+)?([A-HJ-NP-Z2-9]{10})\s*$/i;
const LEAVE_RE = /^\s*belege?\s*(abmelden|trennen|stopp?)\s*[.!]*$/i;
const upKey = phone => `wa:up:${phone}`;
const listKey = code => `wa:ups:${code}`;
const actKey = token => `wa:act:${token}`;
const digits = v => String(v || '').replace(/\D/g, '');
export const receiptNumber = env => digits(env.RECEIPT_WA_NUMBER);

export function receiptPlan(d, ws) {
  if (!ws || ws.is_active === false) return { allowed: false, reason: 'Die Werkstatt ist nicht aktiv.' };
  const trialOver = ws.subscription_status === 'trial' && ws.trial_ends_at && String(ws.trial_ends_at).slice(0, 10) < d.berlinToday();
  if (ws.subscription_status === 'expired' || trialOver) return { allowed: false, reason: 'Das Abo bzw. die Testphase ist abgelaufen.' };
  if (['professional', 'enterprise'].includes(ws.plan) || d.parseModules(ws).alex === true) return { allowed: true };
  return { allowed: false, reason: 'Belege per WhatsApp gibt es ab dem Tarif Professional oder mit dem ALEX-Paket.' };
}
const workshop = async (d, code) => (await d.db.list('Workshop', { code }, { limit: 1 }))[0];

// Wer die Nummer verbunden hat, muss weiterhin zur Werkstatt gehören
async function stillMember(d, ws, userId) {
  if (ws.owner_user_id === userId) return true;
  const users = await d.userDirectory(d.db);
  if (!users) return true; // Nutzerliste gerade nicht lesbar (wird protokolliert)
  const u = users.get(userId);
  return !!u && (u.workshop_code === ws.code || u.role === 'admin');
}

async function removeUploader(env, code, phone) {
  const up = await stateGet(env, upKey(phone));
  if (up && up.code === code) await statePut(env, upKey(phone), null);
  await statePut(env, listKey(code), ((await stateGet(env, listKey(code))) || []).filter(x => x.phone !== phone));
}

/* ---------- Dashboard ---------- */
export async function receiptFunction(d, env, body, user, code) {
  const ws = await workshop(d, code);
  const plan = receiptPlan(d, ws);
  const number = receiptNumber(env);
  const ready = !!(number && env.WA_TOKEN && env.PHOTOS);
  if (body.action === 'remove') await removeUploader(env, code, digits(body.phone));
  if (body.action === 'link' || body.action === 'mail') {
    if (!plan.allowed) throw new d.HttpError(403, 'plan', { message: plan.reason });
    if (!ready) throw new d.HttpError(503, 'not_available', { message: 'Der Beleg-Eingang per WhatsApp ist noch nicht eingerichtet.' });
    if (body.action === 'mail') d.rateLimit('wabel:mail:' + user.id, 5, 3600_000);
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const token = [...crypto.getRandomValues(new Uint8Array(10))].map(b => abc[b % 32]).join('');
    await statePut(env, actKey(token), { code, user_id: user.id, email: user.email || '', name: user.name || user.email || '', until: Date.now() + CODE_HOURS * 3600_000 });
    const link = `https://wa.me/${number}?text=${encodeURIComponent('Belege aktivieren ' + token)}`;
    if (body.action === 'link') return { ok: true, link, hours: CODE_HOURS };
    if (!user.email) throw new d.HttpError(400, 'params', { message: 'Für Ihr Konto ist keine E-Mail-Adresse hinterlegt.' });
    await d.sendMail(env, d.db, { to: user.email, code, statusText: 'WhatsApp-Belege Aktivierung', subject: 'Belege per WhatsApp aktivieren',
      html: d.mailHtml({ title: 'Belege per WhatsApp aktivieren', intro: `Öffnen Sie den Link <b>auf dem Handy, das Belege senden soll</b>, und schicken Sie die vorbereitete Nachricht in WhatsApp ab. Der Link gilt ${CODE_HOURS} Stunden und nur einmal. Bitte nicht weiterleiten.`,
        rows: [['Werkstatt', ws.name || code]], button: { label: 'In WhatsApp aktivieren', href: link }, footer: 'Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) });
    return { ok: true, sent_to: user.email, hours: CODE_HOURS };
  }
  const uploaders = (await stateGet(env, listKey(code))) || [];
  return { ok: true, allowed: plan.allowed, reason: plan.reason || '', ready, number: number ? '+' + number : '', uploaders: uploaders.map(x => ({ phone: x.phone, by: x.by, at: x.at })) };
}

/* ---------- WhatsApp ---------- */
const react = (env, pn, to, id, emoji) => graph(env, `${pn}/messages`, { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'reaction', reaction: { message_id: id, emoji } }).catch(() => {});

// true = Nachricht gehörte zum Beleg-Eingang und ist erledigt
export async function receiptMessage(d, env, pn, m, text) {
  const from = String(m.from);
  const say = t => sendText(env, pn, from, t).catch(() => {});
  const act = ACTIVATE_RE.exec(text || '');
  if (act) { await activate(d, env, from, act[1].toUpperCase(), say); return true; }
  const up = await stateGet(env, upKey(from));
  if (!up) return false;
  if (LEAVE_RE.test(text || '')) {
    await removeUploader(env, up.code, from);
    await say('Erledigt – diese Nummer sendet keine Belege mehr an AutoLeitwerk. Neu aktivieren können Sie jederzeit unter Einstellungen → Belege per WhatsApp.');
    return true;
  }
  if (m.type !== 'image' && m.type !== 'document') return false;
  await react(env, pn, from, m.id, '⏳');
  try {
    const result = await takeReceipt(d, env, from, up, m);
    await react(env, pn, from, m.id, result.ok ? '✅' : '❌');
    if (result.text) await say(result.text);
  } catch (e) {
    console.log('wa_receipt', String((e && e.message) || e).slice(0, 300)); if (d.logError) d.logError('wa_receipt', e);
    await react(env, pn, from, m.id, '❌');
    await say('Der Beleg konnte nicht verarbeitet werden. Bitte senden Sie ihn noch einmal.');
  }
  return true;
}

async function activate(d, env, from, token, say) {
  try { d.rateLimit('wact:' + from, 8, 3600_000); } catch { return; }
  const a = await stateGet(env, actKey(token));
  if (!a || a.until < Date.now()) return say('Dieser Aktivierungscode ist ungültig oder abgelaufen. Bitte erzeugen Sie in AutoLeitwerk unter Einstellungen → Belege per WhatsApp einen neuen.');
  const ws = await workshop(d, a.code); const plan = receiptPlan(d, ws);
  if (!plan.allowed) return say(plan.reason);
  await statePut(env, actKey(token), null); // nur einmal verwendbar
  const old = await stateGet(env, upKey(from));
  if (old && old.code !== a.code) await removeUploader(env, old.code, from);
  const at = d.nowIso();
  await statePut(env, upKey(from), { code: a.code, user_id: a.user_id, by: a.name, at });
  await statePut(env, listKey(a.code), [...((await stateGet(env, listKey(a.code))) || []).filter(x => x.phone !== from), { phone: from, by: a.name, at }]);
  if (a.email) await d.sendMail(env, d.db, { to: a.email, code: a.code, statusText: 'WhatsApp-Belege verbunden', subject: 'Neue Nummer für Belege per WhatsApp verbunden',
    html: d.mailHtml({ title: 'Nummer verbunden', intro: `Die Nummer <b>+${from}</b> kann jetzt Belege an Ihre Werkstatt senden. Waren Sie das nicht, trennen Sie die Nummer sofort unter Einstellungen → Belege per WhatsApp.`, rows: [], footer: 'Diese Nachricht kommt automatisch aus AutoLeitwerk.' }) }).catch(() => {});
  return say(`✅ Verbunden mit ${ws.name || a.code}.\n\nSenden Sie hier Fotos oder PDFs von Rechnungen und Belegen – einen Beleg pro Datei. Sie erscheinen in AutoLeitwerk unter Buchhaltung → Eingang zur Prüfung.\n\n⏳ wird verarbeitet · ✅ hochgeladen · ❌ bitte erneut senden\n\nAbmelden: „Belege abmelden“.`);
}

async function download(env, mediaId) {
  const meta = await graph(env, encodeURIComponent(mediaId), undefined, { method: 'GET' });
  if (Number(meta.file_size) > MAX_BYTES) return { tooBig: true };
  const url = new URL(meta.url);
  if (url.protocol !== 'https:' || !/(^|\.)(fbsbx\.com|facebook\.com|fbcdn\.net|whatsapp\.net)$/.test(url.hostname)) throw new Error('media_host');
  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + env.WA_TOKEN, 'User-Agent': 'AutoLeitwerk' } });
  if (!res.ok) throw new Error('media_' + res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return bytes.length > MAX_BYTES ? { tooBig: true } : { bytes, type: String(meta.mime_type || '').split(';')[0].trim() };
}
const toBase64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

async function takeReceipt(d, env, from, up, m) {
  const { db } = d; const code = up.code;
  const ws = await workshop(d, code);
  const plan = receiptPlan(d, ws);
  if (!plan.allowed) return { ok: false, text: plan.reason };
  if (!(await stillMember(d, ws, up.user_id))) {
    await removeUploader(d.env || env, code, from);
    return { ok: false, text: 'Diese Nummer ist nicht mehr freigegeben, weil der zugehörige Benutzer keinen Zugriff mehr auf die Werkstatt hat. Bitte in AutoLeitwerk neu aktivieren.' };
  }
  try { d.rateLimit('warc:' + from, 60, 3600_000); } catch { return { ok: false, text: 'Das waren sehr viele Belege auf einmal. Bitte versuchen Sie es in einer Stunde erneut.' }; }
  const media = m[m.type] || {};
  const file = await download(env, media.id);
  if (file.tooBig) return { ok: false, text: 'Die Datei ist zu groß (max. 15 MB).' };
  const ext = TYPES[file.type];
  if (!ext) return { ok: false, text: 'Dieses Dateiformat geht nicht. Bitte ein Foto (JPG, PNG) oder eine PDF-Datei senden.' };
  const hash = hex(await crypto.subtle.digest('SHA-256', file.bytes));
  const hashKey = `wa:rhash:${code}:${hash}`;
  const known = await stateGet(env, hashKey);
  if (known && (await db.list('ExpenseReceipt', { workshop_code: code }, { limit: 5000 })).some(r => r.id === known)) return { ok: true, text: 'Diesen Beleg haben Sie schon gesendet – er wurde nicht doppelt angelegt.' };

  const month = d.berlinToday().slice(0, 7);
  const key = `_rcpt/${code}/${month}/${hex(crypto.getRandomValues(new Uint8Array(16)))}.${ext}`;
  const fileName = String(media.filename || `WhatsApp-${d.berlinToday()}.${ext}`).replace(/[^\w.\- äöüÄÖÜß()]/g, '').slice(0, 100);
  await env.PHOTOS.put(key, file.bytes, { metadata: { contentType: file.type, name: fileName, sha256: hash, uploaded_at: d.nowIso(), by: 'whatsapp:+' + from } });

  let r = null;
  try {
    if (ext === 'pdf') {
      const [md] = [].concat(await env.AI.toMarkdown([{ name: 'beleg.pdf', blob: new Blob([file.bytes], { type: file.type }) }]));
      if (md && String(md.data || '').trim().length > 40) r = await receiptFromText('wa:' + code, md.data, env);
    } else r = await receiptScan('wa:' + code, [`data:${file.type};base64,${toBase64(file.bytes)}`], env);
  } catch (e) { console.log('wa_receipt_ai', String((e && e.message) || e).slice(0, 200)); }

  const read = !!(r && r.gross > 0);
  const others = await db.list('ExpenseReceipt', { workshop_code: code }, { limit: 5000 }).catch(() => []);
  const double = read && r.receipt_number && others.some(x => String(x.receipt_number || '') === r.receipt_number && Math.abs(Number(x.gross) - r.gross) < 0.005);
  const rec = await db.create('ExpenseReceipt', {
    workshop_code: code, kind: 'eingangsrechnung', status: 'zu_pruefen', payment_status: 'offen', payment_method: 'ueberweisung',
    receipt_date: (r && r.receipt_date) || d.berlinToday(), due_date: (r && r.due_date) || undefined, gross: read ? r.gross : 0, net: read ? r.net : 0, vat: read ? r.vat : 0, vat_rate: r ? r.vat_rate : 19,
    supplier_name: (r && r.supplier_name) || '', receipt_number: (r && r.receipt_number) || '', category: (r && r.category) || '', account: (r && d.expenseAccounts[r.category]) || undefined,
    description: (r && r.description) || 'Beleg per WhatsApp', file_url: 'kv:' + key, file_name: fileName,
    note: `Per WhatsApp von +${from}${up.by ? ' (' + up.by + ')' : ''}.${double ? ' Achtung: mögliche Doppelung (gleiche Belegnummer und Betrag).' : ''}${read && r.receipt_date ? '' : ' Bitte Angaben von Hand ergänzen.'}`,
  });
  await statePut(env, hashKey, rec.id);
  d.invalidate('ExpenseReceipt');
  if (!read) return { ok: true, text: 'Hochgeladen. Ich konnte die Angaben nicht sicher lesen – bitte in AutoLeitwerk unter Buchhaltung → Eingang ergänzen.' };
  const money = r.gross.toFixed(2).replace('.', ',') + ' €';
  const paid = !double && r.receipt_date ? await matchPayment(d, code, { ...r, id: rec.id }, others).catch(e => { console.log('wa_receipt_match', String(e.message || e).slice(0, 200)); return null; }) : null;
  return { ok: true, text: `${r.supplier_name || 'Beleg'} · ${money} – zur Prüfung hochgeladen.${paid ? `\nZahlung vom ${d.fmtDate(paid.booking_date)} zugeordnet.` : ''}${double ? '\nAchtung: Das sieht nach einer Doppelung aus.' : ''}` };
}

const squash = v => String(v || '').toUpperCase().replace(/[^A-Z0-9ÄÖÜ]/g, '');
const GENERIC = new Set(['GMBH', 'AUTO', 'AUTOHAUS', 'AUTOTEILE', 'TEILE', 'SERVICE', 'HANDEL', 'WERKSTATT', 'DEUTSCHLAND', 'GROUP', 'GRUPPE', 'CO', 'KG', 'UND', 'MBH', 'REIFEN', 'TECHNIK', 'FIRMA']);
const nameWords = v => String(v || '').toUpperCase().split(/[^A-Z0-9ÄÖÜ]+/).filter(w => w.length >= 3 && !GENERIC.has(w));
const plusDays = (iso, n) => new Date(Date.parse(iso + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// Passenden Bankumsatz suchen (alle Konten der Werkstatt) – nur bei genau einem sicheren Treffer zuordnen
export async function matchPayment(d, code, r, receipts) {
  const { db } = d;
  const [txs, profiles] = await Promise.all([db.list('BankTransaction', { workshop_code: code }, { limit: 20000 }), db.list('WorkshopProfile', { workshop_code: code }, { limit: 1 }).catch(() => [])]);
  const closed = String((profiles[0] && profiles[0].books_closed_until) || '').slice(0, 10);
  const number = squash(r.receipt_number); const words = nameWords(r.supplier_name);
  const sameAmountOpen = receipts.some(x => x.id !== r.id && (x.payment_status || 'offen') !== 'bezahlt' && Math.abs(Number(x.gross) - r.gross) < 0.005);
  const hits = txs.filter(t => {
    const day = String(t.booking_date || '').slice(0, 10);
    if ((t.status || 'offen') !== 'offen' || Math.abs(Number(t.amount) + r.gross) >= 0.005 || (closed && day <= closed)) return false;
    if (day < plusDays(r.receipt_date, -3) || day > plusDays(r.receipt_date, 120)) return false;
    if (number.length >= 5 && /\d{3}/.test(number) && squash(t.purpose + ' ' + (t.reference || '')).includes(number)) return true;
    // Nur Lieferantenname: enger Zeitraum und kein zweiter offener Beleg mit demselben Betrag
    const found = new Set(nameWords(`${t.counterparty} ${t.purpose}`));
    return !sameAmountOpen && words.length > 0 && words.every(w => found.has(w)) && day <= plusDays(r.receipt_date, 45);
  });
  if (hits.length !== 1) return null;
  const t = hits[0];
  await db.update('BankTransaction', t.id, { status: 'zugeordnet', match_kind: 'ausgabe', match_id: r.id, match_label: `Beleg ${r.receipt_number || ''} · ${r.supplier_name || ''}`.trim(), category_account: '' });
  try { await db.update('ExpenseReceipt', r.id, { bank_transaction_id: t.id, payment_status: 'bezahlt', paid_date: String(t.booking_date).slice(0, 10) }); }
  catch (e) { await db.update('BankTransaction', t.id, { status: 'offen', match_kind: null, match_id: '', match_label: '' }).catch(() => {}); throw e; }
  d.invalidate('BankTransaction', 'ExpenseReceipt');
  return t;
}
