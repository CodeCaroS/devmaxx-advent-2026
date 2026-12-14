# Eindeutige IDs für Chat-Nachrichten

Nachrichten liegen in mehreren Datenbanken, jede braucht eine ID. Die IDs sollen nie doppelt vorkommen, nach Zeit sortieren und beim Schreiben auf keinen anderen Server warten. Lösung: 64-Bit-IDs im Snowflake-Stil, jede App-Instanz erzeugt sie lokal.

```
Client -> nginx -> App (3x) -> Shard 1 (Postgres)   Nachrichten von Autoren A
                           -> Shard 2 (Postgres)   Nachrichten von Autoren B
                           -> Coord (Postgres)     nur Worker-Leases, nie pro ID
```

Eine ID besteht aus 0 | 41 Bit Millisekunden seit dem eigenen Epoch (2026-01-01) | 10 Bit Worker | 12 Bit Sequenz. Das oberste Bit bleibt 0, die ID passt also in ein Postgres-`bigint`.

## Aufgabe

Tag 11 im DevMaxx-Adventskalender: [Unique IDs](https://www.devmaxx.dev/advent/day/11). In eigenen Worten:

- **Ausgangslage:** Der Chat speichert seine Nachrichten jetzt verteilt auf viele Datenbank-Shards, und jede neue Nachricht braucht eine ID.
- **Ziel:** IDs, die nie doppelt vorkommen, nach Zeit sortieren und beim Schreiben nie auf einen anderen Server warten.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Nie doppelt | Worker-Nummer je Instanz, per Lease vergeben |
| Nach Zeit sortierbar | Millisekunden stehen in den obersten Bits (so genau wie die Uhren der Instanzen) |
| Kein Warten auf andere Server | jede Instanz erzeugt IDs lokal, die Lease wird im Hintergrund erneuert |

## Starten

```powershell
docker compose up --build
```

In einem zweiten Terminal:

```powershell
curl.exe -X POST -H "content-type: application/json" -d '{"channel":"general","author":"alice","body":"Hallo"}' http://localhost:8080/messages
curl.exe "http://localhost:8080/channels/general/messages?limit=10"
```

Last mit Prüfung auf Duplikate, danach dasselbe, während Instanzen gestoppt und hart beendet werden (nur Container dieses Compose-Projekts):

```powershell
npm run load -- http://localhost:8080 20 16
npm run load -- http://localhost:8080 40 8 --chaos
```

Vergleich UUIDv4, UUIDv7 und Snowflake mit echtem Postgres (Zeilenzahl optional):

```powershell
docker compose --profile test run --rm test node scripts/compare.ts 1000000
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres (`COORD_URL`, `SHARD_URLS`) werden dann übersprungen. Alle Randfälle laufen mit einer Fake-Uhr, ohne Warten.

## API

IDs sind in JSON immer Strings.

| Anfrage | Ergebnis |
| --- | --- |
| `POST /messages` mit `{"channel","author","body"}` | `201` mit `id`, `createdAt`; `400` bei ungültigen Namen (`a-z 0-9 _ -`, höchstens 64) oder Text (1 bis 2.000 Zeichen, ohne NUL-Zeichen, die Postgres nicht speichert); `413` über 4 KB |
| `GET /channels/:channel/messages?limit=20&before=<id>` | neueste zuerst, höchstens 100, `next` ist der Cursor für die nächste Seite oder `null` |
| `GET /ids/:id` | `timestamp`, `iso`, `worker`, `sequence`; `400` wenn keine 63-Bit-Dezimalzahl |
| `POST /ids?count=n` | `n` (bis 1.000) neue IDs, für den Lasttest |
| `GET /healthz` | `200` nur mit gültigem Lease |

`503` mit `Retry-After: 1`, wenn ein Shard nicht antwortet oder die App bewusst keine ID erzeugt (Uhr, Lease, Überlast). Die Antwort nennt dann den `code`.

## Entscheidungen

- **Kapazität (berechnet, im Test geprüft):** 2^41 ms sind 69,68 Jahre, der Bereich reicht bis 2095-09-07. Pro Worker sind es 4.096 IDs je ms (4.096.000 je s), über 1.024 Worker 4.194.304 je ms. Eine kurze Spitze darf bis zu 5 ms vorauslaufen, das sind 6 × 4.096 = 24.576 IDs in einer Millisekunde, danach lehnt der Generator ab. Vor dem Epoch und nach dem Bereichsende lehnt er ebenfalls ab.
- **BigInt reicht:** Eine ID wird aus drei `BigInt`-Teilen zusammengesetzt. Gemessen (`compare`, ein Kern, Fake-Uhr): 4,1 bis 6,3 Mio. IDs/s, also mindestens so viele, wie ein Worker liefern darf (4,1 Mio./s). Geteilte Zahlen bringen nichts. Gemessen mit anderen Containern auf derselben Maschine, die Spanne zeigt die Schwankung.
- **Logische Zeit statt Warten:** Der Generator merkt sich die letzte Millisekunde und läuft nie zurück. Ist die Sequenz einer Millisekunde voll, nimmt er die nächste. Springt die Uhr um bis zu 5 ms zurück, zählt er auf der letzten Millisekunde weiter. Weiter zurück oder weiter voraus lehnt er ab (`CLOCK_BACKWARDS`, `OVERLOAD`) und ändert nichts, bis die Uhr aufgeholt hat. Nichts schläft, nichts wartet.
- **Worker-Nummer per Lease in Postgres:** Beim Start nimmt eine Instanz die am längsten freie Nummer aus der Tabelle `worker_leases` (`FOR UPDATE SKIP LOCKED`, die Zeit stammt aus Postgres). Das Lease gilt 15 s und wird alle 5 s erneuert. Postgres statt Redis: Das Lease hält zusätzlich den ersten erlaubten Zeitstempel der Nummer. Er muss einen Neustart des Speichers überleben, sonst kann ein neuer Halter Zeitstempel des alten wiederverwenden. Redis ohne Persistenz verliert das. Die Tabelle liegt in einer eigenen Datenbank (`coord`), weil ein ausgefallener oder ausgelasteter Shard die ID-Erzeugung nicht stoppen soll.
- **Die Instanz stoppt vor dem Ablauf:** Die Frist rechnet ab dem Moment, in dem die Anfrage gesendet wurde, nicht ab der Antwort. Sie endet 3 s vor dem Ablauf (Annahme: Uhrenabweichung, GC-Pausen und Anfragedauer bleiben darunter) und wird mit der monotonen und der Wanduhr geprüft. Die Wanduhr fängt einen pausierten Prozess ab, dessen monotone Uhr stillsteht. Erneuern scheitert für 12 s: Danach kommt `LEASE_EXPIRED`. Erst nach 15 s darf ein anderer die Nummer nehmen. Ist die Nummer schon vergeben, endet die Instanz sofort und holt sich eine neue. Gemessen im Test (5-ms-Schritte): letzte ID bei 11.995 ms, Übernahme durch eine andere Instanz bei 15.000 ms.
- **Neuer Halter nutzt keine alten Zeitstempel:** Bei jedem Lease schreibt die Instanz in die Tabelle, bis zu welcher Millisekunde sie höchstens erzeugt (Lease-Ende). Der nächste Halter der Nummer beginnt dahinter. Stürzt ein Prozess ab und geht die Uhr des Nachfolgers zurück, lehnt dieser ab, bis seine Uhr dort ankommt. Beim sauberen Beenden gibt die Instanz die Nummer mit der genau ersten freien Millisekunde zurück, ein Neustart in derselben Millisekunde macht weiter. Das Lease nach `SIGKILL` bleibt 15 s, die neue Instanz bekommt eine andere Nummer.
- **Kollision gezeigt:** Zwei Generatoren mit derselben Nummer und gleicher Millisekunde liefern dieselbe ID (Unit-Test), in Postgres endet das als `duplicate key` (Integrationstest). Mit Lease bekommen zwei Prozesse nie dieselbe Nummer, 30.000 IDs je Prozess treffen sich nicht.
- **IDs als Strings:** Eine ID ab etwa 2^53 verliert als JavaScript-Zahl die unteren Stellen. Der Test zeigt zwei verschiedene IDs, die zu derselben `Number` werden. Ab rund 25 Tagen nach dem Epoch liegt jede ID darüber. `pg` liefert `bigint` als String, die Cursor sind Strings, die App prüft sie mit `^(0|[1-9][0-9]{0,18})$`.
- **Sharding nach Autor, Seite durch Zusammenführen:** Ein Autor liegt immer auf demselben Shard. Ein Kanal liegt auf allen. Für eine Seite fragt die App jeden Shard nach seinen `limit` neuesten Nachrichten unter dem Cursor und führt sie nach ID zusammen. Es gibt keine `created_at`-Spalte, die Zeit steckt in der ID. Der Index `(channel, id)` bedient die Abfrage.
- **Shard weg:** Schreiben auf diesen Shard und jede Kanalseite geben `503`. Der andere Shard nimmt weiter Nachrichten an, ID-Erzeugung läuft weiter. Eine Teilantwort mit fehlenden Nachrichten wäre schwerer zu erkennen als ein Fehler.
- **Coord weg:** Instanzen erzeugen IDs bis zum Fristende weiter, danach `503`. Gemessen: Nach `docker compose stop coord` kam das erste `503` nach 7 s, ab 10 s dauerhaft. Eine Sekunde nach dem Start von Coord antworten die Instanzen wieder.
- **Start mehrerer Instanzen:** Alle legen die Tabellen an. Eine Sperre in Postgres (Advisory Lock) lässt sie nacheinander ran.

### Vergleich (gemessen mit `scripts/compare.ts`, Postgres 18.7, `shared_buffers` 128 MB, Zeile aus ID und 100 Byte Text, eine Maschine mit anderen Containern)

| | Größe | aufsteigend | 1 Mio. Zeilen: Einfügen, Index | 5 Mio. Zeilen: Einfügen, Index |
| --- | --- | --- | --- | --- |
| UUIDv4 | 16 Byte | 50 % der Nachbarn | 7,5 s, 38,1 MB (Blattfüllung 71 %) | 71,7 s, 189,8 MB |
| UUIDv7 (RFC 9562, Zähler in `rand_a`) | 16 Byte | 100 % | 5,7 s, 30,1 MB (90 %) | 29,4 s, 150,4 MB |
| Snowflake | 8 Byte | 100 % | 4,1 s, 21,4 MB (90 %) | 28,5 s, 107,1 MB |

Zufällige Schlüssel teilen Indexseiten überall, die Seiten bleiben zu 71 % gefüllt, und ab dem Moment, in dem der Index nicht mehr in den Cache passt, wird Einfügen merklich langsamer (5 Mio.: 2,4-mal so lange wie UUIDv7). Bei 1 Mio. Zeilen passt noch alles in den Speicher, der Abstand ist klein und eine einzelne Messung. UUIDv7 braucht keine Koordination, sein Schlüssel ist aber doppelt so groß wie der von Snowflake. Snowflake braucht die Worker-Nummer, dafür ist der Schlüssel kleiner und enthält Worker und Sequenz.

## Grenzen

- **IDs verraten Erstellzeit und Menge.** Jeder kann aus einer ID die Millisekunde, den Worker und die laufende Nummer lesen, und aus zwei IDs die Rate schätzen. Sie sind kein Geheimnis und keine Berechtigung. Wer Nachrichten abrufen darf, muss die App getrennt prüfen. Hier gibt es keine Anmeldung.
- **Reihenfolge nur so genau wie die Uhren.** Zwei Instanzen haben ungleiche Uhren. Innerhalb einer Millisekunde und bei Uhrenabweichung zwischen Instanzen sortiert die ID zwei Nachrichten nicht nach echter Ankunft. Eine Nachricht mit kleinerer ID kann nach einer Seite eintreffen, wenn ihre Transaktion spät endet. Der Cursor zeigt sie dann nicht mehr.
- **Kein Idempotenz-Schlüssel:** Wiederholt ein Client `POST /messages`, entstehen zwei Nachrichten. Beim harten Beenden einer Instanz kann eine Nachricht gespeichert sein, ohne dass der Client die Antwort bekam (im Lasttest gemessen als eigener Zähler).
- **Keine Neuverteilung der Shards.** Die Zahl der Shards steht in `SHARD_URLS`. Eine Änderung verschiebt Autoren und braucht eine Umzugsplanung.
- **Die monotone Uhr kann bei Systemruhe stehen** (Linux `CLOCK_MONOTONIC`). Die Wanduhr-Frist fängt das ab, solange die Wanduhr nicht in dieselbe Richtung springt. Eine VM, die länger angehalten wird, als der Sicherheitsabstand (3 s) abdeckt und dann auf dieselbe Wanduhr zurückkehrt, ist nicht abgedeckt, ebenso ein Prozess, der zwischen Prüfung und Schreiben Minuten hängt (die ID bleibt dennoch eindeutig, nur der Zeitstempel ist alt).
- **Der Lasttest misst HTTP und einen Client-Prozess**, nicht den Generator. Neun Stacks teilen sich die Maschine, die Raten schwanken stark (365.000 IDs/s im ersten, 78.000 IDs/s im zweiten Lauf). Duplikate und fehlende Nachrichten sind der Maßstab, nicht die Rate.
- Zugangsdaten für Postgres nur für lokale Versuche, kein Datenbank-Port nach außen.

## Einstellungen

`APPS` (3) und `WEB_PORT` (8080) für Compose. Für `npm start` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `COORD_URL` (Standard: erster Shard), `SHARD_URLS` (kommagetrennt), `LEASE_TTL_MS` (15000) und `LEASE_SAFETY_MS` (3000). Im Code: Epoch 2026-01-01 (`src/snowflake.ts`), Vorlauf der Zeit `maxAheadMs` (5).
