/* Aus einer eingegangenen Terminanfrage (WhatsApp, Online-Buchung) wird automatisch ein Auftrag – wie „Neuer Auftrag“ im Dashboard:
 * Auftragsnummer, Kundenportal-Token, Rechnungsposition und Aufgaben aus der Leistung; der Termin wird mit dem Auftrag verknüpft.
 * Es wird dabei nichts an den Kunden verschickt. */
import { planTasks } from './tasks.js';

const token = () => 'wf-' + [...crypto.getRandomValues(new Uint8Array(10))].map(b => b.toString(16).padStart(2, '0')).join('');
const de = day => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

export async function orderFromAppointment(d, appt, source, wish) {
  const { db } = d; const code = appt.workshop_code;
  if (!appt.id || !code || appt.order_id) return null;
  const used = new Set((await db.list('Order', { workshop_code: code }, { limit: 5000 })).map(o => String(o.order_number)));
  let nr = ''; for (let i = 0; i < 50 && (!nr || used.has(nr)); i++) nr = String(1000 + Math.floor(Math.random() * 9000));
  const what = appt.service_name || { reifenwechsel: 'Reifenwechsel', inspektion: 'Inspektion', fahrzeugabgabe: 'Fahrzeugabgabe' }[appt.appointment_type] || 'Werkstatttermin';
  const fields = {
    workshop_code: code, order_number: nr, customer_token: token(), status: 'fahrzeug_angenommen', priority: 'normal',
    customer_id: appt.customer_id, vehicle_id: appt.vehicle_id, customer_name: appt.customer_name, phone: appt.phone, email: appt.email,
    license_plate: appt.license_plate || '—', vehicle_brand: appt.vehicle_brand || '—', vehicle_model: appt.vehicle_model || '—',
    description: [`GEPLANT: Termin am ${de(String(appt.appointment_date))} um ${appt.time_slot} Uhr – Fahrzeug noch nicht angenommen.`, `${what} (${source})`, wish && `Kunde: ${wish}`].filter(Boolean).join('\n').slice(0, 1000),
  };
  const order = await db.create('Order', Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== '' && v !== null)));
  await db.update('Appointment', appt.id, { order_id: order.id, customer_token: fields.customer_token });
  if (appt.service_id) {
    const sv = (await db.list('Service', null, { limit: 500 })).find(x => x.id === appt.service_id && (!x.workshop_code || x.workshop_code === code));
    if (sv) {
      if (sv.base_price != null && sv.base_price >= 0) await db.create('InvoiceItem', { order_id: order.id, service_id: sv.id, description: sv.name, item_type: 'leistung', quantity: 1, unit_price: sv.base_price, total: sv.base_price, workshop_code: code });
      const templates = (await db.list('ServiceTaskTemplate', { service_id: sv.id }, { limit: 200 })).sort((a, b) => (a.order_index || 0) - (b.order_index || 0));
      for (const t of planTasks([{ service_id: sv.id, templates }])) await db.create('OrderTask', { order_id: order.id, ...(t.service_id ? { service_id: t.service_id } : {}), title: t.title, description: t.description || '', estimated_minutes: t.estimated_minutes || 0, order_index: t.order_index, status: 'offen', assigned_employee: '', workshop_code: code });
    }
  }
  for (const e of ['Order', 'OrderTask', 'InvoiceItem', 'Appointment']) d.invalidate(e);
  return order;
}
// Der Termin ist wichtiger als der Auftrag: Fehler hier brechen die Anfrage nie ab
export const tryOrderFromAppointment = (d, appt, source, wish) => orderFromAppointment(d, appt, source, wish)
  .catch(e => { console.log('auto_order_failed', String((e && e.message) || e).slice(0, 300)); if (d.logError) d.logError('auto_order', e); return null; });
