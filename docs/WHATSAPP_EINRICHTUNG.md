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
| `WA_VERIFY_TOKEN` | frei gewählt, lange Zufallszeichenkette |

Tokens nie in den Chat, ins Repo oder in Mails kopieren – nur direkt bei Cloudflare eintragen.

## 5. Webhook
App → WhatsApp → Konfiguration → Webhook:
- Rückruf-URL: `https://werkstattflow-pilot.werkstattflow.workers.dev/wa/webhook`
- Verifizierungstoken: derselbe Wert wie `WA_VERIFY_TOKEN`
- Feld **messages** abonnieren.

## 6. In AutoLeitwerk freischalten
1. CEO-Konsole → Werkstatt → Server-Funktionen → **WhatsApp-Assistent** einschalten (standardmäßig aus).
2. Dashboard → Einstellungen → WhatsApp-Assistent → „Nummer verbinden“ (nur als Plattform-Admin sichtbar):
   Werkstatt-Code + Phone-Number-ID + angezeigte Nummer eintragen.
3. Test: vom eigenen Handy an die Nummer schreiben, z. B. „Wann habt ihr einen Termin frei?“.

## 7. Vorlagen für Erinnerungen (WhatsApp Manager → Nachrichtenvorlagen)
Erinnerungen außerhalb eines laufenden Gesprächs gehen nur als von Meta **freigegebene Vorlage**. Sprache: Deutsch. Kategorie wählt Meta (vermutlich Marketing, ca. 0,11 € je Nachricht in Deutschland).

**`al_hu_erinnerung`**
> Hallo {{1}}, die Hauptuntersuchung (HU/AU) für Ihr Fahrzeug {{2}} ist am {{3}} fällig. Sollen wir einen Termin für Sie eintragen? Antworten Sie einfach hier. Viele Grüße, {{4}}
>
> Fußzeile: Keine Erinnerungen mehr? Antworten Sie STOP.

**`al_service_erinnerung`**
> Hallo {{1}}, der nächste Service für Ihr Fahrzeug {{2}} ist am {{3}} fällig. Regelmäßige Wartung schützt vor teuren Schäden. Wann passt es Ihnen? Antworten Sie einfach hier. Viele Grüße, {{4}}
>
> Fußzeile: Keine Erinnerungen mehr? Antworten Sie STOP.

Platzhalter: {{1}} Name, {{2}} Kennzeichen/Fahrzeug, {{3}} Fälligkeitsdatum, {{4}} Werkstattname.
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
