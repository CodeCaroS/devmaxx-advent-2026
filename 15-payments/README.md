# Zahlungen

Ein Marktplatz nimmt für jede Bestellung eine Kartenzahlung an. Niemand darf doppelt belastet werden, und die Buchhaltung muss auf den Cent stimmen, auch wenn der Zahlungsanbieter Antworten verliert.

```
Client -> nginx -> App (3x) -> Postgres (Vorgänge und Hauptbuch)
                     |  ^
                     v  | Webhook
              Zahlungsanbieter (Fake, macht absichtlich Fehler)
```

## Aufgabe

Tag 15 im DevMaxx-Adventskalender: [Payments](https://www.devmaxx.dev/advent/day/15). In eigenen Worten:

- **Ausgangslage:** Ein Marktplatz kassiert jede Bestellung per Karte, und die Buchhaltung prüft jeden Cent.
- **Ziel:** Ein Zahlungsdienst, der nie doppelt belastet und nie den Überblick über Geld verliert.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Nie doppelt belasten | `Idempotency-Key` je Anfrage, eindeutiger Index je Bestellung, derselbe Schlüssel beim Anbieter |
| Verlorene Antworten | Zustand `processing` statt Raten, Nachfragen mit demselben Schlüssel, Webhook |
| Jeder Cent stimmt | doppelte Buchführung; Postgres lehnt Buchungen ab, die nicht null ergeben |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe -X POST -H "content-type: application/json" -H "idempotency-key: versuch-0001" -d "{\"orderId\":\"b1\",\"amountCents\":1999}" http://localhost:8080/payments
curl.exe http://localhost:8080/audit
```

Beträge, die auf 13 Cent enden, lehnt der Fake-Anbieter ab. Lastprobe (vergleicht am Ende unsere Bücher mit denen des Anbieters und endet bei jeder Abweichung mit Fehler):

```powershell
npm run load -- http://localhost:8080 http://localhost:8215 4000
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /payments` mit `Idempotency-Key`, `{"orderId", "amountCents"}` | `201` bezahlt, `402` abgelehnt, `202` Ergebnis noch offen (später nachfragen) |
| derselbe Schlüssel noch einmal | dieselbe Zahlung; mit anderem Inhalt `422` |
| neuer Schlüssel für eine bezahlte Bestellung | `409` |
| `GET /payments/:id` | aktueller Stand |
| `POST /payments/:id/refunds` mit `Idempotency-Key`, `{"amountCents"}` | wie oben; mehr als der Rest der Zahlung `409` |
| `POST /webhooks/provider` | Meldung des Anbieters, mit HMAC signiert |
| `GET /audit` | offene Vorgänge, Summe aller Buchungen (immer 0), Konten |

## Entscheidungen

- **Erst aufschreiben, dann belasten.** Der Vorgang steht in Postgres, bevor der Anbieter gefragt wird. Stürzt die Instanz danach ab, findet die Nachkontrolle ihn wieder.
- **Ein Timeout ist kein Nein.** Nur ein klares `402` gilt als Ablehnung. Bei Zeitüberschreitung, Verbindungsabbruch oder `500` bleibt der Vorgang offen. Die Nachkontrolle schickt dieselbe Anfrage mit demselben Schlüssel noch einmal; der Anbieter führt einen Schlüssel nur einmal aus.
- **Ein Weg zum Ergebnis.** Anfrage, Nachkontrolle und Webhook rufen alle `settle` auf. Der Übergang gilt nur aus `processing` heraus und steht mit der Buchung in einer Transaktion. Doppelte Webhooks ändern deshalb nichts, eine Tabelle für gesehene Ereignisse ist überflüssig.
- **Zahlung und Erstattung sind derselbe Vorgangstyp.** Beide brauchen Schlüssel, offenen Zustand und Nachkontrolle, also gibt es den Code nur einmal.
- **Das Hauptbuch schützt sich selbst.** Ein Trigger prüft beim Commit, dass jede Buchung null ergibt, ein zweiter verbietet Ändern und Löschen. Korrekturen sind neue Buchungen.
- **Geld in ganzen Cent**, als `bigint`. Die Gebühr (2,5 % plus 25 Cent) wird kaufmännisch gerundet, der Verkäufer bekommt den Rest. So geht beim Runden kein Cent verloren.
- **Teilerstattungen** sperren die Zeile der Zahlung. Parallele Erstattungen stehen dadurch an und überschreiten den Betrag nicht.

## Messung

4.000 Bestellungen, 50 gleichzeitig, jeder fünfte Client schickt doppelt. Der Anbieter scheitert bei 5 % der Anfragen und verschluckt 5 % der Antworten nach der Belastung. Eine App-Instanz wurde mitten im Lauf hart beendet. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| | Ergebnis |
| --- | --- |
| Sofort bezahlt / zunächst offen / abgelehnt | 3.467 / 496 / 37 |
| Dauer p50 / p99 | 134 ms / 1.092 ms (Zeitlimit zum Anbieter: 1 s) |
| Offene Vorgänge am Ende | 0 |
| Abweichung zwischen unseren Büchern und dem Anbieter | 0 Cent |

## Grenzen

- Der Fake-Anbieter hält seine Bücher im Speicher. Nach seinem Neustart passt der Vergleich nicht mehr.
- Vorgänge ohne Ergebnis werden unbegrenzt weiter geprüft (Abstand bis 5 Minuten). Ein echter Dienst würde nach Stunden einen Menschen rufen.
- Echte Anbieter vergessen Schlüssel nach einiger Zeit. Danach müsste die Nachkontrolle den Vorgang nachschlagen, statt die Anfrage zu wiederholen.
- Keine Anmeldung, eine Währung, keine Auszahlung an Verkäufer, keine Rückbuchungen (Chargebacks).
- Der Webhook prüft die Signatur über das neu geschriebene JSON. Das passt zum Fake-Anbieter; bei einem echten muss der unveränderte Text geprüft werden.
- `/audit` rechnet über alle Zeilen. Für die Demo gut, für Millionen Buchungen bräuchte es Zwischensummen.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3), `PROVIDER_PORT` (8215), `PROVIDER_TIMEOUT_MS` (1000), `LATENCY_MS` (60), `ERROR_RATE` (0.05), `LOST_RATE` (0.05). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`, `PROVIDER_URL`, `WEBHOOK_SECRET` (Pflicht).
