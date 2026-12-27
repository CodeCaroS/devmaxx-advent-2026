# Ride-Sharing: Fahrer in der Nähe und Zuteilung

Fahrer melden alle paar Sekunden ihre Position. Fahrgäste sehen die Autos in der Nähe und fordern eine Fahrt an. Die App bietet die Fahrt dem nächsten freien Fahrer an, dann dem nächsten, bis einer annimmt. Entfernung ist Luftlinie, Straßen und Fahrzeit gehören nicht dazu.

```
Fahrer / Fahrgast -> nginx -> App (3x) -> Redis    (aktuelle Positionen, Angebots-Sperren)
                                       -> Postgres (Fahrten, endgültige Zuteilung)
```

Annahme aus der Aufgabe: Rush Hour, einige tausend Fahrer, jeder meldet sich alle 3 s (Annahme), Fahrgäste brauchen die Autos in der Nähe in unter einer Sekunde.

## Aufgabe

Tag 13 im DevMaxx-Adventskalender: [Ride sharing](https://www.devmaxx.dev/advent/day/13). In eigenen Worten:

- **Ausgangslage:** Fahrgäste öffnen die App und erwarten innerhalb einer Sekunde Autos in der Nähe, während alle Fahrer ständig unterwegs sind.
- **Ziel:** Laufend wissen, wo jeder Fahrer ist, und jedem Fahrgast einen nahen Fahrer zuteilen.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Positionen laufend verfolgen | letzte Position je Fahrer in Redis GEO, ohne Verlauf |
| Autos in unter einer Sekunde | Umkreissuche in Redis (gemessen bis 1.000 Fahrer, siehe Messungen) |
| Naher Fahrer, nur einer | Angebot an den nächsten freien Fahrer, endgültige Entscheidung in Postgres |

## Starten

```powershell
docker compose up --build
```

Ausprobieren (Fahrer melden, Autos suchen, Fahrt anfordern, Angebot abholen, annehmen):

```powershell
$ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
curl.exe -s -X POST http://localhost:8080/drivers/anna/location -H "content-type: application/json" -d "{\"lat\":52.52,\"lon\":13.405,\"ts\":$ts}"
curl.exe -s "http://localhost:8080/drivers/nearby?lat=52.521&lon=13.405&radius=1000"
curl.exe -s -X POST http://localhost:8080/rides -H "content-type: application/json" -d "{\"riderId\":\"rita\",\"lat\":52.521,\"lon\":13.405}"
curl.exe -s http://localhost:8080/drivers/anna/offer
```

Lastprobe gegen den laufenden Stack: Fahrer melden sich, fragen nach Angeboten (annehmen 70 %, ablehnen 20 %, ignorieren 10 %), dazu kommen Anfragen und Suchen.

```powershell
npm run load -- http://localhost:8080 1000 30 20 500 3000   # Fahrer, Sekunden, Anfragen/s, Abfrage-ms, Melde-ms
```

Messung der Schlüssel-Aufteilung (ein Schlüssel gegen Zellen), im Docker-Netz:

```powershell
docker compose --profile test run --rm --build --no-deps test node scripts/geo-bench.ts
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres und Redis werden dann übersprungen.

Aufräumen: `docker compose --profile test down -v`.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /drivers/:id/location` mit `{lat, lon, ts}` | `200` mit `{applied}`; `applied: false`, wenn `ts` nicht neuer ist als die gespeicherte Position; `400` bei ungültigen Koordinaten, `ts` über 60 s in der Zukunft oder Body über 1 KB; `503` ohne Redis |
| `POST /drivers/:id/offline` | `204`, Position sofort entfernt |
| `GET /drivers/nearby?lat&lon&radius&limit` | frische, nicht beschäftigte Fahrer, nächster zuerst; Radius bis 10 km, Limit bis 50 |
| `GET /drivers/:id/offer` | `200` mit offenem Angebot, sonst `204`; Fahrer fragen damit alle 500 ms (Annahme) |
| `POST /rides` mit `{riderId, lat, lon}` | `201`, Status `requested`; die Zuteilung beginnt sofort |
| `GET /rides/:id` | Fahrt mit Status, Fahrer, Angebot |
| `POST /rides/:id/accept`, `decline` mit `{driverId}` | nur für den Fahrer, dem die Fahrt gerade angeboten ist |
| `POST /rides/:id/pickup`, `complete` mit `{driverId}` | nur für den zugeteilten Fahrer |
| `POST /rides/:id/cancel` | `requested`, `offered` und `accepted`; ein offenes Angebot endet sofort |
| `GET /health`, `/stats`, `/audit` | Postgres erreichbar; Zähler je Instanz; Anzahl überlappender Fahrten eines Fahrers (muss 0 sein) |

Zustände: `requested`, `offered`, `accepted`, `picked_up`, `completed`, `cancelled`. Jeder Übergang, den die Tabelle in `src/state.ts` nicht kennt, ergibt `409`, eine unbekannte Fahrt `404`.

## Entscheidungen

- **Nur die letzte Position:** Redis GEO (`GEOADD`, `GEOSEARCH`), kein Datensatz pro Meldung. Ein Lua-Skript prüft den Zeitstempel, räumt die alte Zelle, schreibt die neue Position und merkt sich die Serverzeit der Meldung. Eine Meldung mit gleichem oder älterem `ts` wird ignoriert.
- **Frisch heißt jünger als 15 s (`STALE_MS`):** Das Suchskript prüft die Serverzeit der letzten Meldung und liefert nie ältere Fahrer, auch nicht vor dem Aufräumen. Ein GEO-Set kann einzelne Einträge nicht ablaufen lassen, deshalb entfernt jede Instanz alle 2 s die Verstummten (`sweep`). Alle Zeiten kommen aus Redis (`TIME`), nicht aus den Uhren der Instanzen. Der Zeitstempel des Fahrers dient nur der Reihenfolge, und ein `ts` weit in der Zukunft wird abgelehnt, sonst würden alle späteren Meldungen als alt gelten.
- **Breitengrad nur bis 85°, Länge 180 wird zu -180:** Redis nimmt bis 85,05112878°. Gemessen (Redis 8): Ein Fahrer genau auf diesem Wert wird von Suchen in der Nähe nicht gefunden, bei 85,0 funktioniert alles. Der Dienst lehnt deshalb mehr als 85° ab. Ein Fahrer bei genau Länge 180 wurde von Westen her nicht gefunden, bei Länge -180 schon. Die App speichert und sucht darum mit -180. Knapp links und rechts vom Meridian (±179,9995) funktioniert die Suche über die Linie hinweg (Integrationstest).
- **Zellen oder ein Schlüssel:** Der Schlüssel ist eine Zelle von 1 Grad mal 1 Grad (`CELL_DEG`, muss 360 teilen), etwa 110 km breit. Eine Suche fragt alle Zellen ab, die der Kreis berührt, dazu rechnet `coverCells` den Längenbereich am polnahen Rand des Kreises, damit nichts fehlt, und springt über den 180. Meridian. Ein Test prüft mit über 5.000 zufälligen Punkten in Kreisen (ein Drittel nahe dem Meridian, bis 85° Breite, Zellen von 1, 0,5 und 360 Grad), dass jeder Punkt im Kreis in einer abgefragten Zelle liegt. **Gemessen** (`scripts/geo-bench.ts`, 20.000 Fahrer auf 40 mal 40 km, 3.000 Suchen mit 1 km Radius, eine Instanz): ein Schlüssel p50 0,23 ms, p99 0,87 ms; Zellen von 1 Grad p50 0,22 ms, p99 0,76 ms; Zellen von 0,5 Grad p50 0,20 ms. Ein Schlüssel reicht also bei dieser Last. Die Zellen bringen auf einer Redis-Instanz keinen messbaren Gewinn und kosten Code. Sie bleiben, weil sie die Mengen klein halten und eine Aufteilung auf mehrere Redis-Server vorbereiten; `CELL_DEG=360` schaltet auf einen Schlüssel um. Zwei kleine Schlüssel (`drv`, `seen`) hängen an jeder Meldung und müssten dafür ebenfalls aufgeteilt werden.
- **Zuteilung als Schleife über Postgres-Zeilen:** Keine Aufgabe lebt in einem Prozess. Jede Instanz ruft alle 500 ms `tick` auf, und zusätzlich einmal sofort nach jeder neuen Anfrage. `claimDue` nimmt mit `FOR UPDATE SKIP LOCKED` die fälligen offenen Fahrten und schiebt ihre Weckzeit um 5 s (`LEASE_MS`) nach hinten. Jede Fahrt gehört so genau einer Instanz. Stirbt sie mitten in der Arbeit, läuft die Pacht ab und eine andere macht weiter. Es gibt keinen Wahlmechanismus.
- **Suchen mit wachsendem Radius:** 500 m, 1 km, 2 km, 5 km. Der erste Radius mit einem brauchbaren Fahrer gewinnt. Die App sieht sich zuerst die 10 Nächsten an. Sind alle beschäftigt, was im Feierabendverkehr normal ist, nimmt sie so lange mehr dazu, bis jemand frei ist oder niemand mehr im Umkreis ist. Fahrer mit aktiver Fahrt und Fahrer, die diese Fahrt schon abgelehnt oder überhört haben, werden übersprungen. Findet sich niemand, sucht die Fahrt nach 1 s neu, nach 120 s (`REQUEST_TTL_MS`) wird sie mit Grund `no_driver` abgebrochen.
- **Ein Angebot pro Fahrer:** `SET offer:<fahrer> <fahrt> NX PX 15000`. Wer die Sperre setzt, darf anbieten. Freigeben darf nur der Besitzer (Lua: löschen, wenn der Wert die eigene Fahrt ist), eine späte Freigabe einer alten Fahrt trifft also nie die neue Sperre. Danach schreibt ein bedingtes `UPDATE` Fahrer und Ablaufzeit in die Fahrt. Gelingt das nicht (Fahrt inzwischen abgebrochen), wird die Sperre sofort zurückgegeben.
- **Timeout und Ablehnung:** Läuft das Angebot ab, geht die Fahrt zurück auf `requested`, der Fahrer wird in `ride_declines` vermerkt und nicht noch einmal gefragt, in derselben Anweisung. Für andere Fahrten bleibt er frei. Eine Absage geht genauso.
- **Entscheidung in Postgres:** `accept` ist ein bedingtes `UPDATE ... WHERE status = 'offered' AND offered_driver = $fahrer AND offer_expires_at > now()`. Die Redis-Sperre wird dabei nicht gelesen. Ein eindeutiger Teilindex `one_active_ride_per_driver (driver_id) WHERE status IN ('accepted','picked_up')` lässt pro Fahrer nur eine aktive Fahrt zu, ein `CHECK` verlangt für angenommene Fahrten einen Fahrer, und eine Fahrt hat nur eine Spalte `driver_id`. Verliert Redis die Sperren (Test: 50 Fahrten, die Sperre wird vor jeder gelöscht, alle 50 sind demselben Fahrer angeboten), nimmt der Fahrer 50-mal an: einmal `200`, 49-mal `409`. Ein zu spätes `accept` nach Ablauf ist ebenfalls `409`.
- **Abbruch während eines Angebots:** Das bedingte `UPDATE` setzt `cancelled`, danach gibt die App die Sperre des Fahrers frei. Ein später `accept` ergibt `409`. Nach `picked_up` ist kein Abbruch mehr möglich (`409`).
- **Angebote per Abfrage statt SSE:** Fahrer fragen alle 500 ms `GET /drivers/:id/offer`. Das ist zustandslos, geht über jede Instanz und braucht keinen Weg, um ein Angebot zur richtigen Instanz zu bringen (bei SSE wäre das Pub/Sub oder eine Abfrage im Server). Die meisten Abfragen enden mit einem einzigen `GET offer:<fahrer>` in Redis und `204`, ohne Postgres. Das Angebot ist so nach höchstens 500 ms plus Zuteilung sichtbar. Der Preis ist die Zahl der Anfragen, siehe Messung.
- **Redis weg:** Meldungen, Suche und Angebotsabfrage geben `503`, die Zuteilung pausiert (jede Fahrt wird nach Ablauf der Pacht erneut versucht). Fahrten anfordern, abbrechen und der ganze Ablauf nach der Zuteilung laufen weiter, denn sie brauchen nur Postgres. Redis-Befehle geben nach 250 ms auf (`REDIS_TIMEOUT_MS`).
- **Redis-Neustart:** Redis schreibt nichts auf die Platte, alle Positionen und Sperren sind danach weg. Positionen kommen mit der nächsten Meldung zurück, bei 3 s Takt also nach höchstens 3 s plus Startzeit. In der Lücke findet die Suche niemanden, offene Fahrten bleiben `requested`. Gemessen: Redis gestoppt und wieder gestartet, ein Fahrer meldete sich alle 0,5 s, er war nach 1,8 s wieder zu finden. Verlorene Sperren fangen der Index und die bedingten Updates ab (siehe oben). Ein Fahrer mit offenem Angebot kann in der Lücke ein zweites bekommen, annehmen kann er nur ein Angebot nach dem anderen.
- **Standortdaten, Aufbewahrung:** Positionen liegen nur in Redis, ohne Verlauf, ohne Protokoll. Ein Fahrer verschwindet höchstens `STALE_MS` plus 2 s nach der letzten Meldung (15 s plus 2 s), nach `POST /drivers/:id/offline` sofort. Postgres speichert pro Fahrt den Abholpunkt. Abgeschlossene und abgebrochene Fahrten löscht jede Instanz stündlich nach 30 Tagen (`RIDE_RETENTION_DAYS`, Annahme, die Frist muss rechtlich geklärt werden). Die Fahrer-Positionen einer Fahrt werden nicht gespeichert.
- **Start mehrerer Instanzen:** Alle legen beim Start das Schema an. Eine Sperre in Postgres (Advisory Lock) lässt sie nacheinander ran (Test mit 8 gleichzeitig).
- **nginx:** wie in Projekt 5 (Docker-DNS alle 5 s, kurze Leerlaufzeit), dazu `max_fails=0` und kein Zugriffslog. **Gelernt:** Mit der Standardeinstellung nimmt nginx einen Server nach einem einzigen Fehlversuch für 10 s aus der Rotation. Beim Start der Lastprobe liefen kurz mehr neue Verbindungen auf, als die Instanzen in 1 s annahmen, nginx nahm alle drei heraus, und Anfragen fielen mit „no live upstreams“ durch (p99 über 10 s). Mit `max_fails=0` ging dasselbe Lastbild ohne Fehler durch (siehe Messung).

## Messungen

Alle Zahlen sind von mir gemessen, auf einem Laptop mit Docker Desktop, auf dem gleichzeitig acht weitere Stacks liefen (CPU-Last des Rechners 94 bis 96 %). Der Lastgenerator ist ein einzelner Node-Prozess auf demselben Rechner. Die Zahlen sind deshalb grob und nur im Vergleich brauchbar. 3 App-Instanzen, 20 Anfragen pro Sekunde, 30 s, Fahrer melden sich alle 3 s und fragen alle 500 ms, Angebot nach 15 s ungehört (`OFFER_MS`).

| Fahrer | Position melden p50 / p99 | Autos suchen p50 / p99 | Anfrage bis Angebot sichtbar p50 / p99 | Fehler |
| --- | --- | --- | --- | --- |
| 300 | 5,6 / 41 ms | 7,5 / 61 ms | 342 / 644 ms | 0 |
| 1.000 | 22 / 411 ms | 21 / 145 ms | 351 / 764 ms | 0 |
| 2.000 | 617 / 2.260 ms | 96 / 1.423 ms | 651 / 2.122 ms | 24 Abfragen |
| 3.000 | 965 / 5.797 ms | 76 / 1.330 ms | 566 / 2.007 ms | in diesem Lauf 0; bei Abfrage alle 1.000 ms in zwei weiteren Läufen mehrere Tausend |

- Bis 1.000 Fahrer bleibt die Suche unter 150 ms (p99) und das Angebot unter einer Sekunde sichtbar. Darüber ist der Rechner ausgelastet (nginx und der Lastgenerator zusammen mit den anderen Stacks), die Zahlen sind dort nicht mehr aussagekräftig. Mit 3.000 Fahrern und Abfrage alle 500 ms sind es allein 6.000 Abfragen pro Sekunde. Das ist die Schwäche der Abfrage: Ab einigen tausend Fahrern lohnt sich SSE oder Long-Polling, um diese Last zu sparen. Hier nicht gebaut.
- Redis allein (`geo-bench`): Position melden p50 0,15 ms, Suche p50 0,23 ms bei 20.000 Fahrern. Redis ist also nicht der Engpass, der Rest ist HTTP und Rechnerlast.
- **Keine doppelte Zuteilung:** Der Server prüft nach jedem Lauf selbst (`GET /audit`, zwei Fahrten desselben Fahrers mit überlappender aktiver Zeit): in allen Läufen 0. Beispiel 1.000 Fahrer: 562 Fahrten angenommen von 418 verschiedenen Fahrern, 0 Überlappungen.
- **Instanz getötet** (`docker kill` bei 500 Fahrern, 10 Anfragen/s, Last läuft weiter): in den Sekunden danach 637 Abfragen, 121 Meldungen und 11 neue Fahrten mit Fehler (nginx wartet pro Versuch bis zu 1 s auf die tote Adresse, Docker-DNS entfernt sie nach etwa 5 s; einzelne Anfragen bekamen `504`). Danach fehlerfrei, die Zuteilung lief mit den zwei übrigen Instanzen weiter, 0 Überlappungen. `docker kill` wird nicht neu gestartet, `docker compose up -d` bringt die Instanz zurück. Wurden die Antworten einer Fahrt in dieser Zeit verloren, bleibt die Fahrt hängen (siehe Grenzen).
- **Redis gestoppt:** `503` für Meldung, Suche und Angebotsabfrage, `201` für eine neue Fahrt, Abbruch `200`, Zuteilung läuft nach dem Start von Redis weiter.

## Grenzen

- Luftlinie. Keine Straßen, keine Fahrzeit, keine Preise, kein Fahrer-Rating.
- Keine Anmeldung: Jeder kann sich als jeder Fahrer ausgeben. Vor dem Betrieb ergänzen. `/audit` und `/stats` sind offen.
- Eine angenommene Fahrt hat keine Frist. Verschwindet ein Fahrer nach `accepted`, bleibt er beschäftigt, bis jemand `cancel` ruft. Beim Abbruch der Last durch `docker kill` blieben so 5 Fahrten hängen.
- Zwischen Prüfung „Fahrer frei“ und Setzen der Sperre kann derselbe Fahrer eine andere Fahrt annehmen. Das Angebot ist dann umsonst, `accept` ergibt `409`, die Fahrt geht beim nächsten Durchlauf an den nächsten.
- `GET /drivers/nearby` zeigt auch Fahrer mit offenem Angebot, nur Fahrer mit aktiver Fahrt fehlen.
- Eine Redis-Instanz. Für Redis Cluster müssten die Skripte nur Schlüssel eines Slots berühren (`drv`, `seen` und die Zellen sind heute global).
- Abfrage statt SSE kostet Anfragen, siehe Messung. Die Zahlen oberhalb von 1.000 Fahrern sind auf diesem Rechner nicht belastbar.
- Die Frist `REQUEST_TTL_MS` vergleicht die Uhr der Instanz mit der Zeit in Postgres. Annahme: beide gehen gleich (hier derselbe Rechner).
- Breite über 85° und unter -85° sind abgelehnt. Fahrer mit gestohlener Uhr, die ein `ts` knapp in der Zukunft senden, sperren ihre eigenen älteren Meldungen bis dahin (höchstens 60 s).
- Zugangsdaten für Postgres nur für lokale Versuche.

## Einstellungen

`APPS` (3), `WEB_PORT` (8080), `OFFER_MS` (15000), `CELL_DEG` (1) in `compose.yaml`. Weitere, per Umgebung der App: `STALE_MS` (15000), `LEASE_MS` (5000), `TICK_MS` (500), `REQUEST_TTL_MS` (120000), `RIDE_RETENTION_DAYS` (30), `REDIS_TIMEOUT_MS` (250). Für `npm start` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `REDIS_URL`. Die Radien (500, 1000, 2000, 5000 m) stehen in `src/main.ts`.
