# WhatsApp-Assistent einrichten (Meta Cloud API)

Stand: 30.11.2026. Ausgangslage: Meta-Business-Konto (Business Suite) ist vorhanden.

## 1. Meta-App anlegen
1. developers.facebook.com → „Meine Apps“ → **App erstellen** → Anwendungsfall „Andere“ → Typ **Business**.
2. Die App mit deinem Business-Portfolio (dem Konto aus der Business Suite) verknüpfen.
3. In der App das Produkt **WhatsApp** hinzufügen. Meta legt dabei ein WhatsApp-Business-Konto (WABA) an und gibt dir eine **kostenlose Testnummer**.
   Mit der Testnummer kannst du an bis zu 5 vorher bestätigte Handynummern schreiben – reicht zum Ausprobieren.

## 2. Unternehmen verifizieren
Business Suite → Einstellungen → Sicherheitscenter → **Unternehmensverifizierung** (Gewerbeanmeldung bzw. Handelsregister, Adresse, Telefon).
Ohne Verifizierung bleibt es bei sehr kleinen Sendelimits.

## 3. Echte Nummer je Werkstatt
- Die Nummer darf **nicht gleichzeitig in der normalen WhatsApp-App** laufen (vorher dort löschen oder eine neue nehmen).
- Festnetz geht, Bestätigung per Anruf – z. B. eine sipgate-Nummer der Werkstatt.
- Im WhatsApp Manager: Nummer hinzufügen, **Anzeigename** = Werkstattname (Meta prüft ihn).
- Notieren: **Phone-Number-ID** (nicht die Telefonnummer selbst).

## 4. Zugangsdaten für den Server
| Secret (Cloudflare → Workers → werkstattflow-pilot → Settings → Variables and Secrets) | Woher |
|---|---|
| `WA_TOKEN` | Business-Einstellungen → Nutzer → **Systemnutzer** (Admin) anlegen → App und WhatsApp-Konto zuweisen → Token erzeugen, Ablauf „Nie“, Rechte `whatsapp_business_messaging` und `whatsapp_business_management` |
| `WA_APP_SECRET` | App → Einstellungen → Allgemein → **App-Geheimcode** |

Beide als Typ **Secret** speichern. `WA_VERIFY_TOKEN` ist nicht mehr nötig (der Server leitet es selbst ab).
Tokens nie in den Chat, ins Repo oder in Mails kopieren – nur direkt bei Cloudflare eintragen.

## 5. Nummer aktivieren
Dashboard → Einstellungen → WhatsApp-Assistent → **„Nummer aktivieren“** (nur als Plattform-Admin sichtbar):
Werkstatt-Code, WhatsApp-Business-Account-ID, Phone-Number-ID (beide aus App → WhatsApp → API Setup) und eine selbst gewählte 6-stellige PIN eintragen.

Der Knopf erledigt: Nummer registrieren, App mit dem Konto verbinden, Webhook setzen, beide Vorlagen einreichen,
Werkstatt zuordnen und das Modul einschalten. Jeder Schritt zeigt, ob er geklappt hat; erneutes Klicken ist unschädlich.
Die PIN gut aufbewahren. Meta sperrt die Registrierung nach 10 Versuchen für 72 Stunden.

Test: vom eigenen Handy an die Nummer schreiben, z. B. „Wann habt ihr einen Termin frei?“.

## 6. Vorlagen für Erinnerungen
Werden beim Aktivieren automatisch eingereicht (Sprache Deutsch, Kategorie Marketing, ca. 0,11 € je Nachricht in Deutschland).
Meta muss sie freigeben (WhatsApp Manager → Nachrichtenvorlagen).

- `al_hu_erinnerung`, `al_service_erinnerung`
- Platzhalter: {{1}} Name, {{2}} Kennzeichen/Fahrzeug, {{3}} Fälligkeitsdatum, {{4}} Werkstattname
- Fußzeile: Keine Erinnerungen mehr? Antworten Sie STOP.

Andere Vorlagennamen lassen sich je Werkstatt über `waConfig` (`templates: { hu, service }`) setzen.

## Was der Assistent darf – und was nicht
- Nur Werkstatt-Themen (Meta verbietet allgemeine KI-Assistenten auf der Business-Plattform).
- Stand eines Auftrags nur für genau die Nummer, die im Auftrag/Kunden hinterlegt ist.
- Termine nur in freien Zeiten und erst nach Bestätigung; sie erscheinen unter „Termine“ mit Status „offen“.
- Beschwerden, Rechnungen, Unfall/Versicherung, Freigabe von Zusatzkosten, Wunsch nach Mitarbeiter → Mail an die Werkstatt mit Verlauf.
- Erste Antwort sagt, dass eine KI antwortet.
- Erinnerungen nur an Kunden mit **Werbe-Einwilligung** (Kundenverwaltung) und Handynummer. „STOP“ meldet ab und entfernt die Einwilligung.

## Datenschutz – vor dem Start mit der Werkstatt klären
- Datenschutzerklärung der Werkstatt um WhatsApp (Meta, Datenübermittlung in die USA) und den KI-Assistenten ergänzen.
- Auftragsverarbeitungsvertrag Werkstatt ↔ AutoLeitwerk deckt WhatsApp-Verarbeitung mit ab.
- Gesprächsverläufe liegen 30 Tage (max. 20 Nachrichten) im Cloudflare-KV und werden dann automatisch gelöscht.
- Werbe-Einwilligungen nachweisbar dokumentieren (wann, wie erteilt).
Das ist keine Rechtsberatung – im Zweifel Datenschutzbeauftragten oder Anwalt fragen.

## Kosten (Meta, Deutschland, Stand Okt. 2026)
- Antworten im offenen 24-Stunden-Fenster: 1.000 pro Nummer und Monat frei, danach Service-Tarif (ca. 0,046 €).
- Vorlagen: Marketing ca. 0,113 €, Utility ca. 0,046 € je zugestellter Nachricht.
- KI: Cloudflare Workers AI, kostenloses Tageskontingent (bei Erschöpfung übergibt der Assistent an das Team).
