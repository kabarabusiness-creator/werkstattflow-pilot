/* Datum, Uhrzeit und Anliegen direkt aus der Nachricht lesen – ohne KI, damit Terminwünsche sofort und verlässlich beantwortet werden. */
const DAYS = ['sonntag', 'montag', 'dienstag', 'mittwoch', 'donnerstag', 'freitag', 'samstag'];
const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
export const MONTH_NAME = m => MONTHS[m - 1].replace(/^./, c => c.toUpperCase());
const pad = n => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const plus = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = day => new Date(day + 'T12:00:00Z').getUTCDay();
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

export function parseWhen(input, today) {
  let t = ' ' + String(input || '').toLowerCase().replace(/\s+/g, ' ') + ' ';
  const out = {};
  const wd = t.match(/(?<![a-zäöüß])(montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonnabend|sonntag)(?![a-zäöüß])/);
  const wdIndex = wd ? DAYS.indexOf(wd[1] === 'sonnabend' ? 'samstag' : wd[1]) : -1;
  const setDate = (d, m, y) => {
    if (m < 1 || m > 12 || d < 1 || d > 39) return false;
    let year = y ? (y < 100 ? 2000 + y : y) : Number(today.slice(0, 4));
    // Ohne Jahr: liegt das Datum weit zurück, ist das nächste Jahr gemeint
    if (!y && iso(year, m, Math.min(d, daysIn(year, m))) < plus(today, -60)) year++;
    if (d > daysIn(year, m)) out.invalid = { day: d, month: m, year, days: daysIn(year, m) };
    else out.date = iso(year, m, d);
    return true;
  };
  // 31.11. / 01.12.26 / 3.12.2026 (nicht „1.4 TDI“ und nicht „15.30 Uhr“)
  for (const x of t.matchAll(/(?<![\d.])(\d{1,2})\.\s?(\d{1,2})(?:(\.)\s?(\d{4}|\d{2}(?![:.]\d))?)?(?!\d)/g)) {
    const [all, d, m, dot, y] = x;
    if (!dot && m.length !== 2) continue;
    if (!dot && /^\s*(uhr|h\b)/.test(t.slice(x.index + all.length))) continue;
    if (setDate(+d, +m, y ? +y : 0)) { t = t.replace(all, ' '); break; }
  }
  if (!out.date && !out.invalid) {
    const x = t.match(new RegExp(`(?<!\\d)(\\d{1,2})\\.?\\s*(${MONTHS.join('|')})(?:\\s+(\\d{4}))?`));
    if (x && setDate(+x[1], MONTHS.indexOf(x[2]) + 1, x[3] ? +x[3] : 0)) t = t.replace(x[0], ' ');
  }
  if (!out.date && !out.invalid) {
    const nextWeek = /(nächste|kommende)[nr]? woche/.test(t);
    const monday = plus(today, 7 - ((weekday(today) + 6) % 7));
    if (/übermorgen/.test(t)) out.date = plus(today, 2);
    else if (wdIndex >= 0) out.date = nextWeek ? plus(monday, (wdIndex + 6) % 7) : plus(today, ((wdIndex - weekday(today) + 7) % 7) || 7);
    else if (/(?<![a-zäöüß])heute(?![a-zäöüß])/.test(t)) out.date = today;
    else if (/(?<!guten |heute )(?<![a-zäöüß])morgen(?![a-zäöüß])/.test(t)) out.date = plus(today, 1);
    else if (nextWeek) { out.date = monday; out.week = true; }
  } else if (out.date && wdIndex >= 0 && weekday(out.date) !== wdIndex) out.wrongWeekday = true;

  const time = (h, min) => { let hour = +h; if (hour >= 1 && hour <= 6) hour += 12; if (hour <= 23 && +min <= 59) out.time = `${pad(hour)}:${pad(+min)}`; };
  // 12:30 · 12,30uhr · 12.30 Uhr · „morgen 12,30“ (aber nicht „59,00 €“) · halb 3
  let x = t.match(/(?<!\d)(\d{1,2})\s*:\s*(\d{2})(?!\d)/) || t.match(/(?<!\d)(\d{1,2})[.,](\d{2})\s*(?:uhr|h\b)/)
    || t.match(/(?<![\d.,])([6-9]|1\d)[.,](00|15|30|45)(?![\d.,]|\s*(?:€|euro|eur|liter|l\b|%))/);
  if (x) time(x[1], x[2]);
  else if ((x = t.match(/(?<![a-zäöüß])halb (\d{1,2})(?!\d)/))) time((+x[1] <= 6 ? +x[1] + 12 : +x[1]) - 1, 30);
  else if ((x = t.match(/(?<!\d)(\d{1,2})\s*uhr(?:\s*(\d{2}))?/))) time(x[1], x[2] || 0);
  else if ((x = t.match(/(?<![a-zäöüß])(?:um|gegen|ab) (\d{1,2})(?![\d.€%])/))) time(x[1], 0);
  if (/nachmittag|abends/.test(t)) out.part = 'pm'; else if (/vormittag|morgens|(?<![a-zäöüß])früh(?![a-zäöüß])/.test(t)) out.part = 'am';
  // Was bleibt außer Zeitangaben übrig? (kurze Nachrichten wie „am 3.12. um 10“ sind eindeutig)
  out.rest = t.replace(/(\d{1,2}[:.,]\d{2}|\d{1,2}\s*uhr|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|übermorgen|morgen|heute|nächste[nr]? woche|vormittags?|nachmittags?|(?<![a-zäöüß])(am|um|den|dem|gegen|ab|dann|bitte|lieber|oder|und|geht|passt|auch|ok|ja)(?![a-zäöüß])|[^a-zäöüß0-9])/g, '');
  return out;
}

const TOPICS = [[/reifen|räder|radwechsel/i, 'Reifenwechsel'], [/inspektion|wartung|kundendienst/i, 'Inspektion'], [/öl[ -]?(wechsel|service)/i, 'Ölwechsel'], [/brems/i, 'Bremsen'],
  [/(?<![a-zäöüß])(tüv|hu)(?![a-zäöüß])|hauptuntersuchung/i, 'HU/AU'], [/klima/i, 'Klimaanlage'], [/diagnose|warnleuchte|kontrollleuchte|fehlerspeicher/i, 'Diagnose'], [/batterie/i, 'Batterie']];

const BRANDS = /(?<![a-zäöüß])(alfa romeo|land rover|mercedes[ -]benz|mercedes|bmw|vw|volkswagen|audi|opel|ford|skoda|škoda|seat|cupra|renault|dacia|peugeot|citroen|citroën|fiat|toyota|mazda|nissan|honda|hyundai|kia|volvo|porsche|mini|smart|suzuki|mitsubishi|tesla|jeep|lexus|subaru|chevrolet|jaguar)(?![a-zäöüß])/i;
const NO_MODEL = /^(am|um|für|zum|zur|bis|ab|heute|morgen|übermorgen|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|nächste\w*|und|mit|bitte|termin|reifen\w*|inspektion|ölwechsel|tüv|hu|brems\w*|ich|der|die|das|ist|hat|braucht|\d{1,2}[.:,]\d.*|\d{1,2}uhr|uhr)$/i;

// Im Satz genanntes Fahrzeug: „… für morgen BMW 116d E85“ → { brand: 'BMW', model: '116d E85' }
export function findCar(text) {
  const m = String(text || '').match(BRANDS);
  if (!m) return null;
  const words = [];
  for (const w of String(text).slice(m.index + m[0].length).trim().split(/\s+/)) {
    const clean = w.replace(/[,;.!?]+$/, '');
    if (!clean || NO_MODEL.test(clean) || words.length >= 3 || !/^[a-z0-9äöü-]{1,10}$/i.test(clean)) break;
    words.push(/\d/.test(clean) && /^[a-z]\d+$/i.test(clean) ? clean.toUpperCase() : clean);
    if (clean !== w) break;
  }
  if (!words.length) return null;
  const b = m[1].toLowerCase();
  const brand = ['bmw', 'vw', 'kia'].includes(b) ? b.toUpperCase().replace('KIA', 'Kia') : b.replace(/(^|[ -])\p{L}/gu, c => c.toUpperCase());
  return { brand, model: words.join(' '), plate: '' };
}

// { service } = genau eine passende Leistung, { note } = Thema erkannt, aber nicht eindeutig
export function findService(text, services) {
  const low = String(text || '').toLowerCase();
  const exact = services.filter(x => x.name && low.includes(String(x.name).toLowerCase())).sort((a, b) => b.name.length - a.name.length)[0];
  if (exact) return { service: exact };
  const topic = TOPICS.find(([re]) => re.test(low));
  if (!topic) return {};
  let hits = services.filter(x => topic[0].test(`${x.name}`));
  if (hits.length > 1) hits = hits.filter(x => String(x.name).toLowerCase().includes(topic[1].toLowerCase()));
  return hits.length === 1 ? { service: hits[0] } : { note: topic[1] };
}
