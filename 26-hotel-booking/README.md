# Hotelbuchung

Zimmer suchen und buchen. Kein Zimmer wird für dieselbe Nacht zweimal verkauft, und die Suche bleibt schnell, auch wenn alle dieselben Hotels über Silvester wollen.

```
Gast --> nginx (Suche: 2 s Gedächtnis) --> App (3x) --> Postgres: eine Zeile je Zimmerart und Nacht
```

## Aufgabe

Tag 26 im DevMaxx-Adventskalender: [Hotel booking](https://www.devmaxx.dev/advent/day/26). In eigenen Worten:

- **Ausgangslage:** Viele suchen, viele wollen dasselbe Zimmer, und ein Aufenthalt besteht aus mehreren Nächten.
- **Ziel:** Nie eine Nacht doppelt verkaufen und trotzdem schnell suchen.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Nie doppelt | Zähler je Nacht, gesperrt beim Buchen, dazu eine Regel in der Datenbank selbst |
| Mehrere Nächte | alle in einer Transaktion, alle oder keine |
| Schnelle Suche | fertige Zähler statt Durchsuchen der Buchungen; kurzes Gedächtnis in nginx |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe -X POST -H "content-type: application/json" -d "{\"name\":\"Zur Post\",\"city\":\"Bonn\",\"roomTypes\":[{\"name\":\"Doppelzimmer\",\"guests\":2,\"rooms\":3,\"priceCents\":9500}]}" http://localhost:8080/admin/hotels
curl.exe "http://localhost:8080/search?city=Bonn&from=2027-02-01&to=2027-02-04&guests=2"
curl.exe -X POST -H "content-type: application/json" -H "idempotency-key: buchung-1" -d "{\"roomTypeId\":1,\"from\":\"2027-02-01\",\"to\":\"2027-02-04\"}" http://localhost:8080/bookings
```

Lastprobe mit 500 Hotels: `npm run load`. Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `GET /search?city=&from=&to=&guests=2` | bis 50 Zimmerarten, die in jeder Nacht frei sind, die günstigsten zuerst |
| `POST /bookings` mit `Idempotency-Key` `{"roomTypeId", "from", "to", "rooms"}` | `201` für 15 Minuten reserviert, `200` gab es schon, `409` nicht mehr frei |
| `POST /bookings/:id/confirm` | nach der Bezahlung; `409`, wenn die Zeit abgelaufen ist |
| `POST /bookings/:id/cancel`, `GET /bookings/:id` | stornieren, ansehen |
| `POST /admin/hotels`, `PUT /admin/prices` | Hotel anlegen, Preise für Nächte setzen |
| `GET /admin/audit` | Nächte, bei denen Zähler und Buchungen nicht zusammenpassen; muss 0 sein |

`to` ist der Tag der Abreise. Diese Nacht gehört schon dem nächsten Gast.

## Entscheidungen

- **Gebucht wird eine Zimmerart, kein Zimmer mit Nummer.** Die Nummer vergibt die Rezeption bei der Anreise. So bleibt es bei einem Zähler je Nacht, und es entstehen keine Lücken durch ungünstig verteilte Zimmer.
- **Die Suche darf irren, die Buchung nicht.** Ein Suchergebnis kann zwei Sekunden alt sein. Erst die Buchung sperrt die Nächte und schaut noch einmal nach.
- **Nächte werden immer in der Reihenfolge des Kalenders gesperrt.** Zwei sich überschneidende Aufenthalte warten aufeinander, blockieren sich aber nie gegenseitig.
- **Die letzte Sicherung ist eine Regel in der Tabelle:** gebucht nie mehr als vorhanden. Sie gilt auch dann, wenn der Code einen Fehler hat.
- **Erst reservieren, dann bezahlen.** Nach 15 Minuten ohne Bestätigung wird das Zimmer wieder frei. Eine abgelaufene Reservierung lässt sich nicht mehr bestätigen, auch wenn noch niemand aufgeräumt hat.
- **Der Preis steht mit der Reservierung fest.** Spätere Änderungen betreffen nur neue Gäste.
- **Nächte sind Kalendertage, keine Zeitpunkte.** Damit können Zeitzonen und Zeitumstellung nichts verschieben.

## Messung

500 Hotels mit 1.500 Zimmerarten und 600.000 Nächten. 150 Personen suchen und buchen 20 Sekunden lang ohne Pause, die Hälfte will über den Jahreswechsel in dieselben fünf Hotels. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine, die Lastprobe auch.

| | Ergebnis |
| --- | --- |
| Suche | 1.490 je Sekunde, p50 17 ms, p99 231 ms |
| Buchungsversuche | 373 je Sekunde, p50 112 ms, p99 400 ms |
| Reserviert / nicht mehr frei | 4.007 / 3.443 |
| Nächte mit falschem Zähler | 0 |

## Grenzen

- Hotels überbuchen oft absichtlich, weil manche Gäste nicht kommen. Das geht hier nicht.
- Eine Bezahlung ist nicht dabei. Wird genau beim Ablauf bezahlt, muss das Geld zurück oder ein anderes Zimmer her.
- Gesucht wird nach dem genauen Namen der Stadt, ohne Umkreis, Karte oder Filter.
- Bei sehr vielen Hotels in einer Stadt wird die Suche langsamer, weil sie alle durchrechnet. Dann braucht sie einen eigenen, vorbereiteten Suchindex.
- Die Zimmerzahl lässt sich nach dem Anlegen nicht ändern. Die Verwaltung hat keine Anmeldung.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3), `HOLD_MINUTES` (15). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`.
