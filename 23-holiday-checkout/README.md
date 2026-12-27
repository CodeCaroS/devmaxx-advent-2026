# Weihnachts-Checkout

Um 9 Uhr beginnt der Verkauf, und die meisten Bestellungen kommen in den ersten zehn Minuten. Ausgerechnet dann wird der Zahlungsanbieter langsam. Die Kunden merken davon nichts.

```
Kunde --> nginx --> App (3x): Ware zurücklegen, Bestellung notieren --> Postgres
                                                                           |
                    Zahlungsanbieter <-- Kasse (2x), mit Sicherung <-------+
```

## Aufgabe

Tag 23 im DevMaxx-Adventskalender: [Holiday checkout](https://www.devmaxx.dev/advent/day/23). In eigenen Worten:

- **Ausgangslage:** Ein Ansturm auf wenige Artikel, und der Zahlungsanbieter kommt nicht mehr hinterher.
- **Ziel:** Bestellen geht weiter schnell. Es wird nichts verkauft, was nicht da ist, und niemand zahlt doppelt.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Ansturm | Bestellen ist ein einziger Befehl an die Datenbank, bezahlt wird danach |
| Langsamer Anbieter | Zeitlimit, begrenzte Zahl von Anfragen und eine Sicherung, die Pausen erzwingt |
| Nicht zu viel verkaufen | Bestand sinkt in derselben Anweisung, in der die Bestellung entsteht |
| Nicht doppelt zahlen | die Bestellnummer ist bei jedem Versuch der Schlüssel beim Anbieter |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe -X PUT -H "content-type: application/json" -d "{\"name\":\"Schlitten\",\"priceCents\":4900,\"stock\":10}" http://localhost:8080/admin/products/sled
curl.exe -X POST -H "content-type: application/json" -H "idempotency-key: bestellung-1" -d "{\"sku\":\"sled\",\"quantity\":1,\"card\":\"tok_visa\"}" http://localhost:8080/orders
curl.exe http://localhost:8080/orders/1
```

Die Karte `tok_declined` wird abgelehnt. Den Anbieter bremsen (6 Sekunden je Zahlung):

```powershell
curl.exe -X PUT -H "content-type: application/json" -d "{\"delayMs\":6000}" http://localhost:8223/mode
```

Der ganze Morgen als Lastprobe: `npm run load`. Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `GET /products` | Artikel mit Bestand, höchstens etwa eine Sekunde alt |
| `POST /orders` mit `Idempotency-Key` `{"sku", "quantity", "card"}` | `202` zurückgelegt; gleicher Schlüssel `200` mit derselben Bestellung; `409` ausverkauft; `503` zu voll, gleich noch einmal |
| `GET /orders/:id` | `reserved`, `paid`, `declined` oder `expired` |
| `PUT /admin/products/:sku` `{"name", "priceCents"}` | Artikel anlegen oder ändern, der Bestand bleibt. Mit `addStock` kommt eine Lieferung dazu, `stock` überschreibt den freien Bestand (Inventur) |
| `GET /stats` | Bestellungen je Zustand, Alter der ältesten offenen |

## Entscheidungen

- **Bestellen und Bezahlen sind getrennt.** Die Antwort lautet „Ware ist für dich zurückgelegt, die Zahlung läuft“. So hängt keine Kundenanfrage am Anbieter.
- **Die Ware wird beim Bestellen zurückgelegt, nicht beim Bezahlen.** Sonst hätte jemand bezahlt und bekäme nichts.
- **Keine Antwort heißt nicht „nicht bezahlt“.** Nach dem Zeitlimit von 2 Sekunden bleibt die Bestellung offen und fragt später mit demselben Schlüssel nach. Hat der Anbieter schon abgebucht, erfährt sie es dann.
- **Eine Sicherung je Kasse.** Scheitert die Hälfte der letzten 20 Anfragen, ist Pause. Alle 3 Sekunden darf eine einzige Anfrage testen, ob es wieder geht. Das hilft auch dem Anbieter auf die Beine.
- **Zurückgelegt wird nicht ewig.** Nach 30 Minuten verfällt die Bestellung, auch wenn der Anbieter gerade ausfällt. Wurde schon einmal nach Geld gefragt, sperrt die Kasse vorher den Schlüssel beim Anbieter. Kommt dabei heraus, dass doch bezahlt wurde, gilt die Bestellung.
- **Lieber wenige wegschicken als alle warten lassen.** Wartet eine App schon mit 300 Bestellungen, antwortet sie sofort mit `503`. Der gleiche Schlüssel macht das Wiederholen ungefährlich.
- **Bestand am Artikel, mit `CHECK (stock >= 0)`.** Alle Käufer desselben Artikels stehen kurz hintereinander an. Weil nur ein Befehl nötig ist, dauert das Millisekunden.

## Messung

24 Sekunden Ansturm mit 10.798 Kunden, am Anfang 600 je Sekunde, alle wollen denselben Artikel (7.200 Stück). Nach 8 Sekunden braucht der Anbieter 6 Sekunden statt 0,1. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| | Ergebnis |
| --- | --- |
| Antwort an den Kunden, Anbieter normal | p50 29 ms, p99 685 ms (die ersten Sekunden, noch kalt) |
| Antwort an den Kunden, Anbieter langsam | p50 3 ms, p99 10 ms (darunter viele „ausverkauft“) |
| Am Ende offene Zahlungen | 2.944, erledigt 5,2 s nach der Erholung |
| Bestand | 7.200 = 7.129 bezahlt + 71 übrig |
| Abgebucht | 7.129 Mal, genau die bezahlten Bestellungen |

## Grenzen

- Abgelehnte Zahlungen bringen Ware zurück, nachdem schon „ausverkauft“ kam. Eine Warteliste würde sie verteilen.
- Ob die Zahlung geklappt hat, muss der Kunde abfragen. Eine Nachricht verschickt hier niemand.
- Kein Schutz vor Bots und keine Grenze je Person.
- Ein Artikel je Bestellung. Ein Warenkorb müsste die Artikel immer in derselben Reihenfolge sperren.
- Der Verkauf hängt an einer einzigen Postgres.
- Der Anbieter ist nachgebaut und vergisst beim Neustart alles. Die Verwaltung hat keine Anmeldung.

## Einstellungen

`WEB_PORT` (8080), `PROVIDER_PORT` (8223), `APPS` (3), `CASHIERS` (2), `CONCURRENCY` (40), `PROVIDER_TIMEOUT_MS` (2000), `HOLD_MINUTES` (30), `MAX_WAITING` (300). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`.
