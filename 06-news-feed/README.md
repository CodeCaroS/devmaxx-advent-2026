# News-Feed

Eine Startseite, die sofort lädt, auch wenn eine Berühmtheit postet und auch wenn jemand vielen Konten folgt. Der naive Weg ist ein Join über alle gefolgten Konten bei jedem Aufruf. Er wird langsamer, je mehr Konten und Posts es gibt.

```
Nutzer -> nginx -> App (3x, jeweils mit Worker) -> Redis (Timelines)
                                                -> Postgres (Wahrheit + Job-Warteschlange)
```

Hybrider Fan-out: Postet ein normales Konto, schreibt ein Worker die Post-ID in die Timeline jedes Followers (Redis, sortierte Menge, höchstens 800 IDs). Konten mit vielen Followern werden nicht verteilt. Ihre letzten Posts liegen einmal pro Autor in Redis und werden beim Lesen dazugemischt.

## Aufgabe

Tag 6 im DevMaxx-Adventskalender: [Social news feed](https://www.devmaxx.dev/advent/day/6). In eigenen Worten:

- **Ausgangslage:** Die Startseite der App braucht Sekunden zum Laden, und je mehr Konten jemand folgt, desto länger dauert es.
- **Ziel:** Ein Feed, der sofort da ist, auch wenn gerade ein prominentes Konto etwas veröffentlicht.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Feed lädt sofort | vorbereitete Timelines in Redis statt Join bei jedem Aufruf |
| Prominente Konten bremsen nicht | ihre Posts werden nicht verteilt, sondern beim Lesen dazugemischt |
| Viele gefolgte Konten | die Arbeit passiert beim Posten im Hintergrund, nicht beim Lesen |

## Starten

```powershell
docker compose up --build
```

Ausprobieren (die Identität kommt aus dem Header `X-User-Id`):

```powershell
curl.exe -X POST -H "X-User-Id: 2" http://localhost:8080/follow/1
curl.exe -X POST -H "X-User-Id: 1" -H "content-type: application/json" -d '{\"body\":\"hallo\"}' http://localhost:8080/posts
curl.exe -H "X-User-Id: 2" http://localhost:8080/feed
```

Lastprobe: legt Nutzer, Follows und Posts an, liest dann Feeds, während die Berühmtheit etwa 10 Mal pro Sekunde postet, und vergleicht mit dem Join (`source=db`). Danach prüft sie, dass beide Wege dieselben Seiten liefern und kein Post doppelt vorkommt.

```powershell
npm run load -- http://localhost:8080 [Nutzer] [Follows] [Posts je Nutzer] [Lesevorgänge]
```

Für einen Lauf mit langer Vorgeschichte (500 Posts je Nutzer) vorher Posts direkt in Postgres anlegen. Das Skript nimmt dann denselben ID-Bereich:

```powershell
docker compose exec -T db psql -U feed -d feed -c "INSERT INTO posts (author, body, created_at) SELECT 5000001 + (g % 1000), 'history', now() - interval '1 day' FROM generate_series(1, 500000) g" -c "ANALYZE posts"
$env:ID_OFFSET = 5000000; npm run load -- http://localhost:8080
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres und Redis werden dann übersprungen. Die übrigen laufen gegen Fakes mit denselben Regeln.

## API

Alle Aufrufe außer `/stats` brauchen `X-User-Id: <positive Zahl>`, sonst `400`.

| Anfrage | Ergebnis |
| --- | --- |
| `POST /posts` mit `{"body": "..."}` (1 bis 500 Zeichen) | `201` mit dem Post. Der Autor sieht ihn sofort |
| `DELETE /posts/:id` | `204`; `403` bei fremdem Post; `404` wenn unbekannt oder schon gelöscht |
| `GET /feed?limit=20&cursor=<id>` | `{items, nextCursor}`. `limit` 1 bis 50. `nextCursor` ist `null` am Ende |
| `GET /feed?source=db` | derselbe Feed als Join in Postgres, langsam. Nur für Vergleich und Fehlersuche |
| `POST /follow/:id`, `DELETE /follow/:id` | `204`; `409` wenn schon (bzw. gar nicht) gefolgt; `400` für sich selbst |
| `GET /stats` | Zähler dieser Instanz und die Zahl offener Fan-out-Jobs |

## Entscheidungen

- **Cursor ist die Post-ID:** Der Feed liefert alles mit einer ID unter dem Cursor. Neue Posts haben größere IDs und landen oben, bereits geladene Seiten verschieben sich nicht. Ein Offset würde bei jedem neuen Post einen alten Eintrag auf die nächste Seite schieben. Die ID kommt aus einer Postgres-Identity, steigt also mit der Zeit. Committet eine Transaktion mit kleinerer ID später als eine mit größerer, kann ein Leser, der schon weiter unten ist, diesen Post erst beim nächsten Laden sehen.
- **Post und Job in einer Anweisung:** `INSERT` in `posts` und in `fanout_jobs` laufen als eine Anweisung, also eine Transaktion. Ein Absturz danach verliert den Fan-out nicht, die Jobs liegen in Postgres.
- **Worker mit `FOR UPDATE SKIP LOCKED`:** Jeder Worker sperrt einen Job, verteilt einen Stapel von 500 Followern, speichert den Fortschritt (`next_follower`) und committet. Gesperrte Jobs anderer Worker werden übersprungen, niemand wartet. Stürzt ein Worker mitten im Stapel ab, rollt Postgres zurück und ein anderer wiederholt den Stapel. Das ist ungefährlich: Die Timeline ist eine sortierte Menge mit der ID als Mitglied, ein zweites `ZADD` ändert nichts. Scheitert ein Job (zum Beispiel Redis weg), wartet er mit wachsender Pause (2 s je Versuch, höchstens 30 s), damit er nicht alle Worker blockiert. Nach einem Fehler wird die Verbindung geschlossen statt zurückgegeben: Kam das `ROLLBACK` nicht durch, hinge ihre Transaktion sonst an den nächsten Posts.
- **Berühmtheit:** Ab `CELEBRITY_THRESHOLD` Followern (500 in compose, 1000 sonst) setzt der Follow-Befehl das Konto auf `celebrity`. Dessen Posts bekommen einen Job ohne Follower-Stapel; er füllt nur die eigene Liste. Beim Lesen holt der Feed die Listen aller gefolgten Berühmtheiten und mischt sie mit der Timeline.
- **Schwelle überschreiten, nichts verlieren, nichts doppelt:** Ein Post, der kurz vor dem Überschreiten gespeichert wurde, wird noch verteilt (die Entscheidung steht im Job). Ab dem Überschreiten holt der Leser ihn zusätzlich aus der Autorenliste. Alte Posts stecken also in beiden Quellen. Das Zusammenführen entfernt doppelte IDs. Ein Test deckt genau diesen Ablauf ab, auch nach vollständigem Neuaufbau.
- **Löschen ohne Umschreiben:** `deleted_at` wird gesetzt, die ID bleibt in fremden Timelines. Beim Laden der Texte filtert die Abfrage gelöschte Posts heraus. Reicht eine Seite dadurch nicht, liest der Feed bis zu 4 Runden weiter. Beim Autor werden die IDs zusätzlich sofort aus Redis entfernt.
- **Entfolgen ohne Umschreiben:** Dieselbe Abfrage prüft, ob der Leser dem Autor folgt (oder es selbst ist). Entfolgt, ist sofort weg; erneutes Folgen bringt die Posts zurück. Neue Follower bekommen zusätzlich die letzten 20 Posts in ihre Timeline. Ist Redis in dem Moment weg, merkt sich Postgres das in `backfills`, und ein Worker holt es nach.
- **Texte in einer Abfrage:** Die IDs einer Seite (höchstens 100) laden mit einem `ANY($ids)` samt Follow-Prüfung. Kein N+1.
- **Fehlende Timeline:** Der Marker `0` (Score 0) in der Menge heißt "vollständig aufgebaut". Fehlt er, baut der Leser die Menge aus Postgres neu auf (die letzten 800 Posts von sich und den Nicht-Berühmten, die er verfolgt) und liest dann noch einmal, damit er auch Pushes sieht, die währenddessen eintrafen. Pushes legen Schlüssel ohne Marker an, so geht kein Post verloren, wenn Aufbau und Push gleichzeitig laufen. Die Kürzung auf 800 beginnt bei Rang 1, damit der Marker bleibt. Sonst würde jeder Lesevorgang einer vollen Timeline neu aufbauen (Test mit echtem Redis). Schlüssel verfallen nach 7 Tagen, Redis räumt bei Platzmangel selbst auf (`allkeys-lru`).
- **Redis weg oder langsamer als 200 ms:** Lesen geht direkt über den Join aus Postgres, Posten klappt weiter, der Autor sieht seinen Post über den Join. Die Jobs bleiben liegen und holen die Timelines nach, sobald Redis wieder da ist. Langsamer, aber erreichbar. Dann zeigt `/stats` `fallbacks` steigend.
- **Zeitlimits:** Postgres 1 s zum Verbinden und 2 s je Abfrage, Redis 200 ms je Befehl. Hängt ein Worker mit offener Transaktion, gibt Postgres den Job nach 10 s frei.
- **Start mit mehreren Instanzen:** Die Tabellen entstehen unter einem Advisory Lock, sonst scheitert gelegentlich eine Instanz mit `duplicate key`.
- **Web und Worker in einem Prozess:** Jede Instanz verarbeitet auch Jobs. Ein neuer Post weckt den Worker der Instanz sofort, sonst fragt er alle 200 ms nach.

## Grenzen

- Identität nur über `X-User-Id`. Jeder kann sich als jeder ausgeben. Vor dem Betrieb braucht es echte Anmeldung (Token, Sitzung).
- Berühmt bleibt berühmt: Das Kennzeichen wird nie zurückgesetzt, auch wenn Follower gehen. Zurücksetzen bräuchte einen Job, der die Posts der Zwischenzeit in alle Timelines nachträgt. Gebaut ist er nicht.
- Die Timeline reicht höchstens 800 Posts zurück, die Liste einer Berühmtheit 100. Ältere Posts sind über `cursor` nicht erreichbar (`nextCursor` wird `null`). Der Join-Weg kennt diese Grenze nicht.
- Der Feed fragt je Aufruf Postgres nach den berühmten Followees (ein indizierter Join). Bei sehr vielen berühmten Followees (hunderte) wächst das und die Zahl der Redis-Listen pro Aufruf mit.
- Bearbeiten von Posts, Likes, Medien, Ranking: nicht gebaut.
- Die Zugangsdaten für Postgres sind nur für lokale Versuche.

## Messung

Alle Zahlen stammen aus Läufen auf einem Rechner, auf dem gleichzeitig acht weitere Stacks liefen. Sie zeigen Verhältnisse, keine absolute Leistung.

Gemessen mit `npm run load` (1.000 Nutzer, 3 App-Instanzen, Berühmtheit mit 1.000 Followern und rund 10 Posts pro Sekunde, 3.000 Lesevorgänge je Zeile, 16 parallel). Beide Läufe vom Autor gemessen:

| Lauf | Timeline p50 / p99 | Join p50 / p99 |
| --- | --- | --- |
| 30.000 Posts, 40 Follows | 19,9 / 68,2 ms | 11,8 / 39,5 ms |
| 30.000 Posts, 400 Follows | 19,1 / 61,9 ms | 12,5 / 38,5 ms |
| 530.000 Posts (Vorgeschichte), 40 Follows | 36,2 / 168,2 ms | 25,7 / 105,1 ms |
| 530.000 Posts (Vorgeschichte), 400 Follows | 23,5 / 153,5 ms | 39,3 / 186,2 ms |

Ehrlich gelesen:

- Bei dieser Datenmenge schlägt der Join die Timeline fast überall. Postgres findet bei `ORDER BY id DESC LIMIT` über den Primärschlüssel schnell genug 20 passende Posts, solange gefolgte Autoren dicht unter den neuesten Posts liegen. Die Timeline braucht zwei Abfragen (Berühmtheiten, Texte) und einen Redis-Besuch.
- Der Vorteil zeigt sich erst bei vielen Follows und viel Vorgeschichte: Mit 400 Follows und 530.000 Posts ist die Timeline im p50 etwa 40 % schneller (23,5 gegen 39,3 ms). Mit 30.000 Posts blieb die Timeline-Zeit von 40 auf 400 Follows gleich (19,9 und 19,1 ms), die Join-Zeit stieg kaum. Mit 530.000 Posts sank die Timeline-Zeit sogar (36,2 auf 23,5 ms): Das ist Rauschen durch die fremde Last, kein Effekt.
- Dass das Feed-Lesen beim Posten der Berühmtheit nicht leidet, liegt am Aufbau, nicht an der Messung: Deren Posts erzeugen keinen Stapel von Follower-Schreibvorgängen. Verglichen mit einem Fan-out an alle 1.000 Follower wurde das nicht gemessen.
- Der zweite Lauf lief auf einem stärker belasteten Rechner (Seeding 297 s statt 112 s), die Zeilen sind untereinander nur grob vergleichbar.
- Die Prüfung am Ende fand in beiden Läufen bei 100 Nutzern und je 3 Seiten keine Abweichung zwischen Timeline und Join und keinen doppelten Post.
- Redis angehalten: `GET /feed` antwortete `200` nach 56 ms (Join), `POST /posts` `201` nach 100 ms, der Post stand sofort im Feed. Nach dem Start von Redis holte der Worker den offenen Job nach (`backlog` 1 auf 0). Eine abgeschossene App-Instanz: 6 von 6 Anfragen danach `200`.

## Einstellungen

`APPS` (3), `CELEBRITY_THRESHOLD` (500 in compose, 1000 für `npm start`), `WEB_PORT` (8080). Für `npm start` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `REDIS_URL`, `REDIS_TIMEOUT_MS` (200), `TIMELINE_CAP` (800), `FANOUT_BATCH` (500), `POLL_MS` (200).
