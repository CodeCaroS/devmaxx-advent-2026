# Chat

Nachrichten sollen sofort ankommen, in der richtigen Reihenfolge, und auch dann nicht verloren gehen, wenn ein Handy im Tunnel offline ist. Jedes Gerät hat eine WebSocket-Verbindung.

```
Gerät -> nginx -> App (3x) -> Postgres (Wahrheit: Nachrichten, seq, Lesestand)
                     ^
                     +-- Redis Pub/Sub (nur der schnelle Weg zu den anderen Instanzen)
```

Ablauf beim Senden: in Postgres speichern, dem Absender bestätigen (`ack`), dann über Redis an die Instanzen mit den Empfängern veröffentlichen.

## Aufgabe

Tag 7 im DevMaxx-Adventskalender: [Chat messaging](https://www.devmaxx.dev/advent/day/7). In eigenen Worten:

- **Ausgangslage:** Die App bekommt einen Chat. Handys verlieren dabei immer wieder die Verbindung.
- **Ziel:** Nachrichten kommen sofort und in der richtigen Reihenfolge an, auch nach einer Offline-Phase.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Sofort | WebSockets, Redis Pub/Sub zwischen den Instanzen |
| In Reihenfolge | fortlaufende Nummer (`seq`) je Gespräch, vergeben in Postgres |
| Auch nach Funkloch | das Gerät nennt seine letzte `seq` und bekommt alles danach aus Postgres |

## Starten

```powershell
docker compose up --build
```

Der Port ist `127.0.0.1:8080` (`WEB_PORT` ändert ihn). Von Hand ausprobieren:

```powershell
curl.exe -X POST -H "content-type: application/json" -d "{\"user\":\"alice\"}" http://localhost:8080/api/token
curl.exe -X POST -H "content-type: application/json" -H "authorization: Bearer <token>" -d "{\"id\":\"c1\",\"members\":[\"alice\",\"bob\"]}" http://localhost:8080/api/conversations
```

Dann `ws://localhost:8080/ws?token=<token>` öffnen und `{"t":"sync","conv":"c1","after":0}` senden.

Lastprobe mit Verbindungsabbrüchen (60 Geräte in 15 Gesprächen, Aufruf `npm run load -- <url> <Geräte> <Nachrichten je Gerät im Dauerlauf> <Sekunden Chaos>`):

```powershell
npm run load -- http://localhost:8080
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres und Redis werden dann übersprungen. Die Logik des Hubs läuft gegen Fakes (Store, Bus, Client), ohne Schlafen und ohne Netz. Die WebSocket-Tests (Origin, Token, Größenlimit, Heartbeat) laufen mit echten Sockets auf Port 0.

## Protokoll

Client an Server (JSON, ein Frame je Nachricht, höchstens 16 KiB):

| Nachricht | Wirkung |
| --- | --- |
| `{"t":"sync","conv","after"}` | Prüft die Mitgliedschaft, schickt alles ab `after` in Seiten zu 100 und danach live. Antwort am Ende: `caught_up` mit `seq`, `delivered`, `read` |
| `{"t":"send","conv","id","body"}` | `id` vom Client erzeugt, je Absender eindeutig. `body` höchstens 4.000 Zeichen. Antwort: `ack` mit `seq` und `duplicate` |
| `{"t":"pos","conv","delivered","read"}` | Meldet Stand. Antwort: `pos` mit den gespeicherten Werten |

Server an Client: `hello` (mit Instanzname), `msg` (`conv`, `seq`, `id`, `from`, `body`, `ts`), `ack`, `caught_up`, `pos`, `error` (`bad_request`, `forbidden`, `conflict`, `unavailable`, `too_many_conversations`). Bei `unavailable` wurde nichts gespeichert: gleiche `id` nach einer Pause noch einmal senden.

HTTP:

| Anfrage | Ergebnis |
| --- | --- |
| `POST /api/token` mit `{"user"}` | Token, nur mit `DEV_TOKENS=1` |
| `POST /api/conversations` mit `{"id","members"}` | `201`; `400`, `403` (man muss selbst Mitglied sein), `409` |
| `GET /api/conversations/:id/messages?after=&limit=` | Seite ab `seq`, höchstens 500; `403` für Nichtmitglieder. Das ist auch der Ausweg für Clients ohne WebSocket |
| `GET /health`, `GET /stats` | Datenbank erreichbar; Zähler je Instanz |

WebSocket-Aufbau: `401` ohne gültiges Token, `403` bei fremdem `Origin`, `503` über der Verbindungsgrenze.

## Entscheidungen

- **Reihenfolge durch Zeilensperre:** `UPDATE conversations SET last_seq = last_seq + 1` sperrt die Gesprächszeile, Nachricht und neue `seq` entstehen in derselben Anweisung. So folgt `seq` der Commit-Reihenfolge, und kein Leser sieht `seq` 5, solange 4 noch nicht committet ist. Eine Postgres-Sequence verspricht das nicht: Nummern werden vor dem Commit vergeben und bei Rollback übersprungen, ein Client könnte eine Lücke nicht von einer Verspätung unterscheiden.
- **Eine Anweisung statt Transaktion:** Mit Mitgliedschaftsprüfung, Dublettenprüfung, Zähler und Einfügen in einer Anweisung (CTE) ist die Sperre nur kurz gehalten. Eine erste Fassung mit `BEGIN`, vier Abfragen und `COMMIT` brauchte sechs Roundtrips unter der Sperre.
- **Wiederholung mit gleicher ID:** `UNIQUE (conversation_id, sender, client_id)`. Läuft eine Wiederholung parallel zum Original, scheitert sie am Unique-Index, die Anweisung wird ganz zurückgerollt (keine verbrauchte `seq`), und die App liest die gespeicherte Zeile. Gleiche ID mit anderem Text ist `conflict`.
- **Ein Ort für Zustellung:** Jede Verbindung hat je Gespräch einen Cursor (letzte gesendete `seq`) und arbeitet ihre Aufgaben nacheinander ab. Live-Nachrichten (Redis oder lokal) und Aufholen laufen durch dieselbe Funktion: `seq = Cursor + 1` wird gesendet, `seq <= Cursor` verworfen, alles andere liest aus der Datenbank. Beim `sync` wird zuerst eingetragen, dann gelesen. Eine Nachricht, die während des Lesens eintrifft, wartet in der Warteschlange und ist danach entweder neu oder schon gesendet. Kein Loch, keine Dublette (Test `catch-up and live delivery`).
- **Redis verliert eine Nachricht:** Pub/Sub liefert höchstens einmal. Eine Lücke fällt beim nächsten Ereignis auf (`seq > Cursor + 1`) und wird aus der Datenbank gefüllt. Fehlt gerade die letzte Nachricht, vergleicht jede Instanz alle `RECONCILE_MS` (2 s) die neueste `seq` je Gespräch mit den Cursorn. Verspätete Zustellung bei verlorenem Publish ist also höchstens 2 s plus Abfrage.
- **Redis aus:** Senden bleibt unberührt, `ack` wartet nie auf Redis (Publish läuft danach, mit 200 ms Zeitlimit). Empfänger auf derselben Instanz bekommen die Nachricht direkt. Empfänger auf anderen Instanzen bekommen sie über den Abgleich, der dann alle `FALLBACK_MS` (250 ms) läuft: eine Abfrage je Gespräch mit Rückstand, nicht je Verbindung. Nach dem Wiederverbinden abonniert die Instanz neu und gleicht sofort ab.
- **Aufholen nach Offline:** Das Gerät merkt sich die letzte `seq` je Gespräch und sendet sie als `after`. Die Antwort kommt in Seiten zu 100. Zwischen den Seiten wartet der Server, bis der Sendepuffer des Sockets unter die Hälfte des Limits fällt.
- **Stand zugestellt/gelesen:** Je Mitglied und Gespräch, nur vorwärts (`GREATEST`), nie über die neueste `seq` hinaus (`LEAST`). Gelesen schließt zugestellt ein.
- **Mitgliedschaft:** Wird bei jedem `send`, jedem `sync` und jedem HTTP-Abruf geprüft. Nichtmitglied und unbekanntes Gespräch sehen gleich aus.
- **Herzschlag:** Alle `HEARTBEAT_MS` (15 s) ein Ping. Wer auf den vorigen keinen Pong geschickt hat, wird beendet (Tunnel, ausgeschaltetes Handy). nginx schließt stille Verbindungen nach 60 s.
- **Gegendruck:** Liegen mehr als 1 MiB ungesendet im Socket, egal ob Nachrichten oder Antworten, wird die Verbindung mit Code 1013 geschlossen, statt Speicher aufzubauen. Das ist gefahrlos, weil der Client beim Wiederverbinden aus der Datenbank aufholt.
- **Eingabegrenzen:** Frame höchstens 16 KiB (Code 1009 darüber), Text höchstens 4.000 Zeichen und ohne NUL-Zeichen (Postgres kann es nicht speichern), höchstens 50 Gespräche je Verbindung, 10.000 Verbindungen je Instanz, 2 bis 50 verschiedene Mitglieder. Nur Textframes.
- **Origin:** Ist ein `Origin` gesetzt, muss er in `ALLOWED_ORIGINS` stehen. Ohne `Origin` (kein Browser) kommt man durch, das Token zählt.
- **Identität:** Token `user.ablauf.signatur` mit HMAC-SHA256 (`node:crypto`), eine Stunde gültig, Vergleich mit `timingSafeEqual`. Das Token steht beim WebSocket in der URL, weil Browser dort keine Header setzen können; nginx schreibt kein Zugriffslog.
- **Start mehrerer Instanzen:** Tabellen entstehen unter einer Advisory Lock, wie in `05-url-shortener-launch`.
- **Herunterfahren:** Sockets werden mit 1001 geschlossen. Geräte verbinden sich mit einer anderen Instanz und holen auf; es gibt nichts zu schreiben.

## Messungen

Alles auf einem Rechner, auf dem gleichzeitig acht weitere Stacks liefen. Die Zahlen schwanken mit der Last der anderen stark und zeigen keine Leistungsgrenze.

`npm run load` mit 60 Geräten, 15 Gesprächen zu je 4 Mitgliedern, 3 Instanzen (je 20 Verbindungen), etwa 360 Nachrichten pro Sekunde, danach 8 s lang Verbindungen kappen (etwa 150 Abbrüche, Geräte bleiben 0,2 bis 1,5 s offline und senden weiter):

- Ruhiger Rechner, erste Fassung (mehrere Anweisungen je Senden): Senden bis Empfangen p50 6,5 bis 8,7 ms, p99 44 bis 51 ms (drei Läufe).
- Endfassung (eine Anweisung), mehrere Läufe bei fremder Last: p50 45 bis 1.075 ms, p99 143 bis 3.285 ms. Schlechtere Läufe fielen mit hoher CPU anderer Stacks zusammen, ich habe das nicht weiter eingegrenzt.
- Jeder Lauf, auch mit Redis-Ausfall mitten im Lauf, mit Redis dauerhaft aus und mit einem hart beendeten Instanz-Container: nichts fehlt, nichts doppelt, alles in Reihenfolge. Je Lauf wurden 141 bis 160 Verbindungen gekappt, und 150 bis 1.900 Wiederholungen traf der Server schon gespeichert an (`duplicate: true`), also verlorene Bestätigungen.
- Redis dauerhaft aus, ein Lauf: p50 158 ms, p99 3.228 ms, mit 120 `unavailable`-Antworten des Servers durch Verbindungsengpass zur Datenbank; die Wiederholung des Clients hat sie aufgefangen.

Alle Prüfungen am Ende: je Gespräch sind die bestätigten `seq` genau 1 bis N, die Datenbank hält N Nachrichten, und jedes Gerät hat je Gespräch genau 1 bis N in dieser Reihenfolge gesehen. Dazu `duplicates` (vom Server doppelt gesendet), `gaps` und `id/seq mismatches`, alle 0.

## Grenzen

- Das Token-Verfahren ist ein Ersatz. Es gibt kein Login, `DEV_TOKENS=1` gibt jedem ein Token für jeden Namen, es gibt keinen Widerruf und kein Rotieren des Geheimnisses. Für den Betrieb braucht es einen echten Anmeldedienst.
- Eine Mitglieder-Änderung wirkt erst beim nächsten `sync`: Wer entfernt wird, bekommt auf offenen Verbindungen weiter live zugestellt. Es gibt auch keine Funktion zum Ändern der Mitglieder.
- Kein Rate-Limit je Nutzer, keine Anhänge, keine Bearbeitung oder Löschung, keine Push-Benachrichtigung für Geräte ohne Verbindung.
- Ein Gespräch ist ein Schreib-Engpass: Absender nehmen die Zeilensperre nacheinander. Für Chats mit wenigen Mitgliedern in Ordnung, für Kanäle mit tausenden gleichzeitigen Schreibern nicht.
- Die Abfrage `heads` läuft je Instanz alle 2 s (oder 250 ms ohne Redis) für alle Gespräche mit Verbindung. Bei sehr vielen Gesprächen je Instanz wäre das zu teuer.
- Der Client muss `unavailable` und ein ausbleibendes `ack` selbst wiederholen. Die Lastprobe enthält einen kleinen Beispiel-Client, keine Bibliothek.
- Der Postgres-Pool (20 Verbindungen je Instanz) ist der Engpass bei Last. Zeitlimits von 3 s führen zu `unavailable`, nicht zu hängenden Sockets.
- Redis und Postgres ohne Replikation, Zugangsdaten nur für lokale Versuche.

## Einstellungen

Compose: `WEB_PORT` (8080), `APPS` (3), `TOKEN_SECRET`, `DEV_TOKENS` (1), `POSTGRES_PASSWORD`. App: `ALLOWED_ORIGINS`, `RECONCILE_MS` (2000), `FALLBACK_MS` (250), `HEARTBEAT_MS` (15000), `MAX_PAYLOAD` (16384), `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `REDIS_URL`.
