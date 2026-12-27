# Ticketverkauf: Warteraum und Sitzplätze

Der Vorverkauf beginnt um 10:00 Uhr, alle kommen gleichzeitig, und beim letzten Mal wurden Plätze doppelt verkauft. Dieses Projekt verkauft jeden Platz genau einmal und bleibt unter dem Ansturm erreichbar.

```
Besucher -> nginx -> App (3x) -> Redis    (Warteraum: Position, Zulassung)
                         |
                         +-----> Postgres (Plätze, Bestellungen)
```

- **Warteraum (Redis):** Wer kommt, bekommt eine Position. Der Server lässt Besucher mit fester Rate ein und stellt ein signiertes Zulassungs-Token aus.
- **Plätze (Postgres):** Ein bedingtes `UPDATE` setzt "frei oder Reservierung abgelaufen" auf "reserviert von mir". Die Datenbank entscheidet allein, es gibt keine verteilte Sperre.
- **Kauf:** Idempotenz-Schlüssel, Reservierung verlängern, Zahlung (simuliert), Plätze als verkauft eintragen. Während der Zahlung ist keine Transaktion offen.

## Aufgabe

Tag 9 im DevMaxx-Adventskalender: [Ticket flash sale](https://www.devmaxx.dev/advent/day/9). In eigenen Worten:

- **Ausgangslage:** Um 10:00 Uhr startet der Verkauf für die größte Tour des Jahres. Im Vorjahr wurden Plätze doppelt verkauft, dann fiel die Seite aus.
- **Ziel:** Ein Verkauf, der nie mehr Plätze verkauft als vorhanden und den Ansturm übersteht.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Kein Platz doppelt | bedingtes `UPDATE` in Postgres, dazu ein eindeutiger Index als letzte Sicherung |
| Ansturm überstehen | Warteraum in Redis, Einlass mit fester Rate |
| Keine doppelte Zahlung | Idempotenz-Schlüssel je Kauf |

## Starten

```powershell
docker compose up --build
```

Der Verkauf ist dann offen (`SALE_START` ist standardmäßig in der Vergangenheit). Einstieg: http://localhost:8080 (anderer Port mit `WEB_PORT`). Ablauf von Hand:

```powershell
$j = curl.exe -s -X POST http://localhost:8080/api/queue/join | ConvertFrom-Json
$s = curl.exe -s -H "Authorization: Bearer $($j.ticket)" http://localhost:8080/api/queue/status | ConvertFrom-Json
curl.exe -s -X POST -H "Authorization: Bearer $($s.admission)" -H "content-type: application/json" -d '{\"seatIds\":[1,2]}' http://localhost:8080/api/holds
curl.exe -s -X POST -H "Authorization: Bearer $($s.admission)" -H "content-type: application/json" -H "Idempotency-Key: demo-0001" -d '{\"seatIds\":[1,2]}' http://localhost:8080/api/orders
```

Vorverkauf mit Startzeit in der Zukunft (alle warten, dann geht es los):

```powershell
$env:SALE_START = (Get-Date).AddMinutes(1).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
docker compose up --build -d --wait
```

Lastprobe: 3.000 Käufer für 300 Plätze, alle auf einmal. Am besten die Startzeit etwa 30 Sekunden voraus setzen, damit alle vor dem Start da sind. Mit `ADMIT_PER_SEC=100 MAX_ACTIVE=300` dauert der Durchlauf kürzer als mit den Standardwerten.

```powershell
npm run load -- http://localhost:8080 3000 500
```

Das Skript meldet Latenzen, Antwortcodes und prüft am Ende gegen die Datenbank: kein Platz doppelt bestätigt, verkaufte Plätze gleich bestätigte Plätze, Geld gleich Preis der Plätze. Bei einem Fehler endet es mit Exit-Code 1. Die dritte Zahl begrenzt die gleichzeitigen Anfragen des Skripts (ein Rechner spielt alle Käufer).

Ohne Docker: `npm ci`, Postgres und Redis starten, `npm start` (Port 3000). Node.js ab Version 24.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres und Redis (15 von 50) werden dann übersprungen. Sie laufen mit `DATABASE_URL` und `REDIS_URL`.

Was sie absichern:

- 60 Käufer gleichzeitig für denselben Platz: genau einer gewinnt.
- Mehrere Plätze in entgegengesetzter Reihenfolge, 120 Anfragen parallel: kein Deadlock, alles oder nichts.
- 30 parallele Anfragen eines Kunden mit Limit 4: genau 4 Plätze.
- 300 Käufer für 40 Plätze durch die ganze Kaufschicht: jeder Platz einmal, Geld gleich Preis der Plätze.
- Zahlung erfolgreich, Reservierung währenddessen abgelaufen und der Platz an andere vergeben: Rückerstattung, kein doppelter Verkauf. Dazu das Gegenstück: Platz noch frei, Kunde behält ihn.
- Fünf parallele Wiederholungen derselben Bestellung: eine Abbuchung. Zahlung mit unbekanntem Ausgang (Zeitüberschreitung nach der Abbuchung): Wiederholung bucht nicht erneut.
- Die Unique-Bedingung der Datenbank lehnt einen Platz in zwei Bestellpositionen ab, auch wenn der Code es versucht.
- Warteraum: nichts vor dem Start, zufällige Reihenfolge davor, Rate und Höchstzahl, gefälschte und vertauschte Tokens, Redis weg. Dieselben Prüfungen laufen gegen ein Fake und gegen das echte Redis-Skript.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `GET /api/event` | Startzeit, Serverzeit, Plätze, Limit je Kunde |
| `POST /api/queue/join` | `201` mit `ticket`, `position`, `pollMs`; `503` wenn Redis nicht antwortet |
| `GET /api/queue/status` mit `Authorization: Bearer <ticket>` | `waiting` mit Position und `pollMs`, oder `admitted` mit `admission` und Ablaufzeit; `401` für ungültige Tokens, `410` wenn der Besucher nicht mehr in der Schlange ist |
| `POST /api/queue/leave` mit Zulassung | gibt den Platz im Warteraum frei |
| `GET /api/seats` | Sitzplan, bis zu 1 s alt |
| `POST /api/holds` mit Zulassung und `{"seatIds": [..]}` | `200` mit `holdUntil`; `403` vor dem Start; `409` `seat_unavailable` oder `seat_limit`; `400` für ungültige Plätze |
| `POST /api/orders` mit Zulassung, `Idempotency-Key`, `{"seatIds": [..]}` | `200` bezahlt (auch bei Wiederholung); `402` abgelehnt; `409` `hold_expired`, `hold_lost_refunded` (zurückerstattet) oder `idempotency_key_reused`; `502` Zahlung nicht erreichbar, mit demselben Schlüssel wiederholen |
| `GET /api/summary` | Zahlen für die Lastprobe |
| `GET /healthz` | prüft Postgres |

Fehler bei Datenbank oder Redis, die "später noch einmal" bedeuten, kommen als `503` mit `Retry-After`.

## Entscheidungen

- **Fairness:** Wer vor dem Start kommt, bekommt einen zufälligen Platz in der Schlange. Schnell sein um 10:00:00 bringt nichts, und wer um 9:00 kommt, hat keinen Vorteil gegenüber 9:59. Wer nach dem Start kommt, steht hinter allen anderen, in der Reihenfolge des Eintreffens. Die Position vor dem Start ist vorläufig, sie ändert sich mit jedem neuen Besucher.
- **Der Server entscheidet über die Zeit:** Die Startzeit steht in der Konfiguration (`SALE_START`), nicht im Prozessstart, damit alle Instanzen dasselbe sehen. Vor dem Start wird niemand eingelassen, und auch ein gültiges Token kann dann nichts reservieren (`403`).
- **Tokens:** Ticket (Schlangenplatz) und Zulassung (Kaufrecht) sind HMAC-SHA256-signiert, mit Typ und Ablaufzeit im signierten Teil. Ein Ticket gilt nicht als Zulassung. Position und Zulassung entstehen nur im Redis-Skript, ein Client kann sie nicht überspringen. Die Zulassung zu prüfen braucht kein Redis, nur das Geheimnis (`SECRET`, auf allen Instanzen gleich).
- **Ein Redis-Skript je Abfrage:** Beitreten, Einlassen und Nachschauen laufen in einem atomaren Skript, ein Roundtrip. Die Einlassrate (`ADMIT_PER_SEC`) behält Bruchteile eines Platzes, `MAX_ACTIVE` begrenzt die gleichzeitig Zugelassenen. Es gibt keinen Zeitgeber und keinen Leader: Wer fragt, treibt die Einlassung voran.
- **Abfragetakt vom Server:** `pollMs` wächst mit der Position (Position durch Rate, geteilt durch 4, zwischen 1 und 10 s) mit ±25 % Zufall, damit nicht alle im selben Moment fragen. Vor dem Start ist es die Zeit bis zum Start, ebenfalls begrenzt.
- **Verwaiste Besucher:** Wer 30 s nicht gefragt hat (`STALE_MS`), wird beim Einlassen übersprungen. Zeit, in der niemand fragen konnte (Stille von mehr als 5 s, etwa weil Redis weg war), zählt dabei nicht. Sonst gälte nach einem Ausfall die ganze Schlange als gegangen, und wer zuerst wieder fragt, wäre vorn. Wer fertig ist oder aufgibt, gibt den Platz mit `leave` frei, sonst läuft die Zulassung nach `SESSION_MS` ab.
- **Reservierung:** Ein `UPDATE ... WHERE id = ANY(...) AND verkauft IS NULL AND (frei OR abgelaufen OR meine)`. Zeit ist `clock_timestamp()` der Datenbank, nicht die der Instanzen. Mehrere Plätze laufen in einer kurzen Transaktion: Zeilen in aufsteigender Id sperren (`ORDER BY id FOR UPDATE`), dann ein `UPDATE`; passt die Zahl der Treffer nicht, `ROLLBACK`. Gleiche Reihenfolge überall, also kein Deadlock.
- **Limit je Kunde:** Anfragen desselben Kunden laufen nacheinander (`pg_advisory_xact_lock` auf der Kunden-Id), dann zählt die Transaktion seine Plätze. Andere Kunden warten nicht.
- **Vorab-Abfrage:** Wer einen vergebenen Platz will, wird mit einer Leseabfrage abgewiesen, ohne Transaktion. Das entlastet den Ansturm. Entscheidend bleibt die Transaktion.
- **Kauf:** `(Kunde, Idempotenz-Schlüssel)` ist eindeutig. Gleicher Schlüssel mit anderen Plätzen ist `409`. Ablauf: Bestellung anlegen, Reservierung auf 60 s ab jetzt verlängern (`PAY_EXTEND_MS`, muss gültig sein), bezahlen mit der Bestellnummer als Schlüssel des Zahlungsanbieters, dann eine Transaktion: Bestellzeile sperren, Plätze als verkauft eintragen, Positionen einfügen, Status `paid`. Zahlungs-Zeitlimit 5 s, deutlich unter der Verlängerung.
- **Zahlung erfolgreich, Reservierung weg:** Läuft die Reservierung trotz Verlängerung ab und hat ein anderer den Platz genommen, ist beim Eintragen `held_by` nicht mehr der Kunde. Dann wird die Bestellung `refund_pending`, die Zahlung zurückerstattet (`refunded`) und der Kunde bekommt `409 hold_lost_refunded`. Ist der Platz dagegen noch frei und gehört weiter dem Kunden, behält er ihn: Das Geld ist genommen, eine Zeitprüfung würde ihm nur schaden. Scheitert die Rückerstattung, bleibt `refund_pending`, und die Wiederholung mit demselben Schlüssel macht sie fertig.
- **Nie doppelt abbuchen:** Der Anbieter kennt jeden Schlüssel einmal (hier eine eigene Tabelle `charges` mit eigenen Verbindungen). Wiederholungen, parallele Versuche und ein Timeout nach erfolgreicher Abbuchung treffen immer denselben Schlüssel. Ist die Bestellung schon `paid`, wird der Anbieter gar nicht gefragt. Parallele Versuche treffen auf die gesperrte Bestellzeile und sehen `paid`; eine Rückerstattung gibt es nur, wenn sie selbst den Status `pending` auf `refund_pending` setzen konnten.
- **Letzte Verteidigungslinie:** `order_items.seat_id` ist `UNIQUE`. Selbst ein Fehler im Code kann keinen Platz zweimal vergeben, die Transaktion scheitert.
- **Sitzplan:** Je Instanz 1 s im Speicher (`MAP_TTL_MS`), parallele Abfragen teilen sich eine Datenbankabfrage. Er darf veralten, die Reservierung entscheidet.
- **Redis weg (ausfallsicher geschlossen):** Neue Besucher und Statusabfragen bekommen `503` mit `Retry-After`; niemand wird ohne Redis eingelassen. Wer schon eine Zulassung hat, kann weiter reservieren und kaufen, weil dafür nur Signatur und Postgres nötig sind. `leave` und die Freigabe nach dem Kauf schlagen still fehl, der Platz läuft dann mit der Zulassung ab. Die Instanzen bleiben gesund, nginx nimmt sie nicht heraus. Redis schreibt jede Sekunde auf Platte (`appendfsync everysec`); nach einem Neustart bleibt die Schlange, höchstens die letzte Sekunde Beitritte fehlt (diese Besucher bekommen `410` und treten neu bei).
- **Zeitlimits:** Datenbankverbindung 1 s, Abfrage 3 s, Sperrwartezeit 2 s, Redis-Befehl 500 ms. Ein überlasteter Pool antwortet nach 1 s mit `503`, statt Anfragen ohne Ende zu stapeln.
- **Start mehrerer Instanzen:** Schema und Plätze werden unter einer Advisory Lock angelegt, `ON CONFLICT DO NOTHING` für die Plätze.
- **nginx:** Fragt Docker-DNS alle 5 s neu, verwendet Verbindungen kürzer als Node (4 s), überspringt eine gestoppte Instanz nach 1 s. POST wiederholt nginx nicht auf einer anderen Instanz; das tut der Client mit seinem Idempotenz-Schlüssel.

## Gemessen

Alle Zahlen stammen aus meinen Läufen auf einem Rechner, auf dem gleichzeitig acht andere Stacks liefen. Sie zeigen die Größenordnung, keinen Durchsatz.

Lauf ohne Störung: 3.000 Käufer, 300 Plätze, 3 Instanzen, `ADMIT_PER_SEC=100`, `MAX_ACTIVE=300`, Zahlung 300 ms, Start 15 s nach Beginn des Skripts.

- Alle 6 Prüfungen des Skripts bestanden: 300 Plätze verkauft, 300 Bestätigungen, 300 verschiedene Plätze, 226 bezahlte Bestellungen, kein Platz doppelt.
- Antwortzeiten (p50 / p95 / p99): Beitritt 141 / 1.409 / 1.641 ms, Status 6 / 118 / 747 ms, Reservierung 83 / 277 / 432 ms, Kauf 659 / 998 / 1.089 ms.
- 30.882 Statusabfragen, 738 abgewiesene Reservierungen (`409`), alle anderen Antworten `200` bzw. `201`; eine Anfrage ohne Antwort.
- Wartezeit bis zur Zulassung p50 31 s, max 46 s (3.000 Besucher bei 100 pro Sekunde, das ist die Konfiguration).

Lauf mit Störungen (`docker kill` einer Instanz, `docker stop` einer zweiten, Redis 11 s gestoppt): wieder alle Prüfungen bestanden, 300 von 300 verkauft. 7.192 Statusabfragen und der Beitritt neuer Besucher bekamen während des Ausfalls `503`, je ein Kauf und eine Reservierung bekamen `502` von nginx und wurden wiederholt. Die gestoppte Instanz beendete sich mit Exit-Code 0. Eine mit `docker kill` beendete Instanz startet nicht von selbst neu (`restart: unless-stopped` gilt nicht für manuell Beendete); `docker compose start app` holt sie zurück.

## Grenzen

- **Mehrere Tickets:** Ohne Anmeldung kann jeder beliebig oft beitreten und sich so mehrere Plätze in der Schlange sichern. Die Kunden-Id ist die Besucher-Id, das Limit je Kunde schützt also nur vor parallelen Anfragen einer Zulassung. Vor dem Betrieb: Anmeldung, Ratenbegrenzung je IP oder Konto, Bot-Schutz.
- **Verlorene Zahlung:** Bleibt der Ausgang einer Zahlung unbekannt und der Client meldet sich nie wieder, bleibt die Bestellung `pending`, obwohl abgebucht sein kann. Es braucht einen Abgleich, der alte `pending`-Bestellungen per Schlüssel zurückerstattet. Er fehlt hier.
- **Zahlung ist simuliert:** Es gibt nur Erfolg und die Verzögerung `PAYMENT_MS`. Ablehnung und Rückerstattung sind in den Tests mit einem steuerbaren Anbieter abgedeckt, nicht im laufenden Stack.
- **Uhren:** Die Startzeit prüfen die Instanzen mit ihrer eigenen Uhr. Annahme: Sie laufen auf demselben Host oder sind per NTP synchron. Reservierungszeiten richtet allein die Datenbank.
- **Eine Reservierung kann hängen bleiben**, wenn die Antwort verloren geht, der Käufer aber nichts mehr tut. Sie läuft nach `HOLD_MS` (5 min) ab. Die Lastprobe wiederholt solche Reservierungen und prüft deshalb "verkauft oder noch reserviert".
- **Zulassung nach `leave`:** `leave` und der Kauf geben nur den Platz im Warteraum frei. Das Token selbst bleibt bis zu seinem Ablauf (`SESSION_MS`) gültig, weil die Prüfung kein Redis braucht. Wer sofort wieder beitritt, kann so mehr Käufer gleichzeitig aktiv haben als `MAX_ACTIVE`. Die Einlassrate bleibt begrenzt.
- Ein Redis ohne Replikat: Fällt er aus, bleibt das Einlassen stehen, bis er wieder da ist.
- `GET /api/summary` ist öffentlich und nur für die Lastprobe gedacht. Das Geheimnis und die Zugangsdaten von Postgres sind Vorgabewerte für lokale Versuche.
- Der Sitzplan zeigt Plätze, keine Preisstufen oder Bereiche. Ein Kunde kauft höchstens `MAX_SEATS` Plätze in einer Bestellung.

## Einstellungen

Compose-Variablen: `WEB_PORT` (8080), `APPS` (3), `SALE_START` (offen), `SEAT_COUNT` (300), `MAX_SEATS` (4), `ADMIT_PER_SEC` (50), `MAX_ACTIVE` (200), `PAYMENT_MS` (300), `SECRET`.

Weitere für `npm start` und die App: `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `REDIS_URL`, `HOLD_MS` (300.000), `PAY_EXTEND_MS` (60.000), `PAY_TIMEOUT_MS` (5.000), `SESSION_MS` (600.000), `STALE_MS` (30.000), `MAP_TTL_MS` (1.000), `PRICE_CENTS` (4.900).
