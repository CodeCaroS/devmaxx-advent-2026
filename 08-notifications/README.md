# Benachrichtigungen: einmal, pünktlich, nur wenn passend

Pushes kommen zu spät, doppelt oder um 3 Uhr nachts. Ziel: jede Nachricht einmal senden, rechtzeitig und nur, wenn die Einstellungen des Nutzers es erlauben. Postgres ist die Warteschlange, Redis wird nicht gebraucht (Begründung unter Entscheidungen).

```
Client -> API -> Postgres (Tabelle notifications) <- Worker (3x) -> Push-Anbieter (Fake)
                      ^                                 |
                      '-- Kampagne: Worker verteilen    '-- globales Limit (Token-Bucket in Postgres)
```

## Aufgabe

Tag 8 im DevMaxx-Adventskalender: [Notifications](https://www.devmaxx.dev/advent/day/8). In eigenen Worten:

- **Ausgangslage:** Push-Nachrichten kommen zu spät, doppelt oder mitten in der Nacht, und Nutzer schalten sie deshalb ab.
- **Ziel:** Eine Pipeline, die jede Nachricht einmal, pünktlich und nur dann sendet, wenn sie passt.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Einmal | eindeutiger Dedupe-Schlüssel, dieselbe Nachrichten-ID bei jeder Wiederholung (Restrisiko siehe Abschnitt Zustellung) |
| Pünktlich | dringende Nachrichten vor Marketing, eigene Reserve im Sendelimit, Verfallszeit |
| Nur wenn passend | Ruhezeiten in der Zeitzone des Nutzers, Abbestellungen und Häufigkeitsgrenze, geprüft beim Senden |

## Starten

```powershell
docker compose up --build
```

Die API hört auf `http://localhost:8080`. Der Fake-Anbieter ist auf `127.0.0.1:8208` veröffentlicht (`PROVIDER_PORT`), damit das Lastskript seine Zähler lesen kann. Postgres ist nicht veröffentlicht.

Ausprobieren:

```powershell
curl.exe -X PUT localhost:8080/users/anna -H "content-type: application/json" -d '{\"timeZone\":\"Europe/Berlin\",\"quietHours\":{\"start\":\"22:00\",\"end\":\"07:00\"},\"deviceToken\":\"tok-anna\"}'
curl.exe -X POST localhost:8080/notifications -H "content-type: application/json" -d '{\"dedupeKey\":\"code-1\",\"userId\":\"anna\",\"category\":\"login_code\",\"priority\":\"urgent\",\"title\":\"Code\",\"body\":\"481516\"}'
```

Dasselbe Kommando noch einmal: `200` mit derselben `id` statt `201`.

Lastprobe: eine Kampagne an 4.000 Nutzer, dazu 300 dringende Nachrichten (10 pro Sekunde), mit `--kill` wird nach einem Drittel ein Worker per SIGKILL beendet.

```powershell
npm run load -- http://localhost:8080 http://localhost:8208 4000 300 --kill
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Der Test gegen echtes Postgres wird dann übersprungen. Alle anderen Tests laufen mit Fake-Uhr, Warteschlange im Speicher und dem Fake-Anbieter auf einem lokalen Port.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `PUT /users/:id` mit `timeZone` (IANA), `quietHours` (`{"start":"22:00","end":"07:00"}` oder `null`), `optOut` (Kategorien), `marketingCapPerDay`, `deviceToken` | `200`; `400` bei unbekannter Zeitzone, falscher Uhrzeit oder zu langen Werten |
| `GET /users/:id` | Einstellungen, `tokenDisabledAt` |
| `POST /notifications` mit `dedupeKey`, `userId`, `category`, `priority` (`urgent` oder `marketing`), `title`, `body`, optional `expiresAt` | `201` neu; `200` und dieselbe Zeile, wenn der Schlüssel schon bekannt ist; `409`, wenn derselbe Schlüssel mit anderem Inhalt kommt; `404` unbekannter Nutzer; `400` ungültig oder `expiresAt` in der Vergangenheit |
| `GET /notifications/:id` | Zustand (`pending`, `sent`, `dropped`, `dead`), Grund, Versuche, `sentAt` |
| `POST /campaigns` mit `dedupeKey`, `category`, `title`, `body`, optional `expiresAt` | `202`; die Worker verteilen an alle Nutzer; `200` und `409` bei bekanntem Schlüssel wie oben |
| `GET /campaigns/:id` | Fortschritt und Zustände der Nachrichten |
| `GET /stats` | Zähler je Priorität und Zustand; fällige, wartende und aufgeschobene Nachrichten |

Ohne `expiresAt` verfällt eine dringende Nachricht nach 15 Minuten, Marketing nach 24 Stunden (Einstellung, keine Messung).

## Entscheidungen

- **Postgres als Warteschlange:** Ein Zustand, eine Transaktionsgrenze: Nachricht, Dedupe-Schlüssel, Nutzer-Einstellungen und Zähler für die Häufigkeitsgrenze liegen in derselben Datenbank. Ein zweites System hieße, dass zwei Speicher übereinstimmen müssten. Grenze: siehe unten.
- **Dedupe-Schlüssel mit `UNIQUE`:** `INSERT ... ON CONFLICT DO NOTHING`, kein SELECT davor. 50 parallele Anfragen mit demselben Schlüssel ergeben eine Zeile (Integrationstest). Derselbe Schlüssel mit anderem Inhalt ist ein Clientfehler und bekommt `409`, nicht ein stilles `200`.
- **Zwei Prioritäten, kein gemeinsamer Stau:** Jede Runde holt ein Worker zuerst dringende Nachrichten, danach Marketing für die übrigen freien Plätze. Der Index `(priority, run_at)` hält das schnell, egal wie viele Marketing-Zeilen warten. Dazu bekommt Marketing je Runde mindestens einen Platz (`MARKETING_FLOOR`), auch wenn ein dringender Rückstau alles füllt. Ist nicht der Platz knapp, sondern das globale Limit, spart es seinen Anteil über mehrere Runden an, bis es für eine Nachricht reicht. Sonst verhungert es.
- **Globales Limit:** Ein Token-Bucket in einer Zeile (`rate_bucket`), von allen Worker-Replikas geteilt. Ein Worker nimmt Tokens, bevor er Zeilen beansprucht, und gibt unbenutzte zurück. Marketing darf die letzten `URGENT_RESERVE` Tokens nicht nehmen, damit eine Kampagne das Budget nicht aufbraucht, das die nächste dringende Nachricht braucht. 429 vom Anbieter verzögert nur die betroffene Nachricht (Retry-After), nicht den ganzen Bucket.
- **Kampagnen in Stapeln:** `POST /campaigns` legt nur eine Zeile an. Die Worker schreiben je Anweisung 500 Nachrichten (`FANOUT_BATCH`) und rücken einen Cursor vor, in einer Anweisung. Bricht ein Worker ab, wird der Stapel wiederholt; der Dedupe-Schlüssel `Kampagne:Nutzer` macht das harmlos (Integrationstest). Die Verteilung blockiert keine dringende Nachricht, weil sie nur Zeilen einfügt und nichts sendet.
- **Einstellungen beim Senden:** Der Worker liest Nutzer und die letzten 24 h Marketing erst nach dem Beanspruchen. Wer nach dem Einreihen Ruhezeiten ändert oder eine Kategorie abbestellt, wird respektiert. Reihenfolge der Prüfung: abgelaufen, Kategorie abbestellt, Token fehlt oder deaktiviert; dringend sendet dann; Marketing wartet bei Ruhezeit oder Häufigkeitsgrenze.
- **Abbestellung gilt auch für dringende Kategorien.** Ruhezeiten und Häufigkeitsgrenze gelten nur für Marketing. Wer Login-Codes abbestellt, bekommt keine; das ist die Entscheidung der Anwendung, die die Kategorie benennt.
- **Ruhezeiten:** `src/schedule.ts` rechnet nur mit `Intl` und der Zeitzonendatenbank der Laufzeit. Fenster über Mitternacht (22:00 bis 07:00) enden am nächsten Morgen in der Ortszeit des Nutzers, auch in der Nacht der Zeitumstellung (Berlin 29. März: 07:00 Ortszeit sind 05:00 UTC, nicht 06:00). Liegt das Ende in der Lücke der Zeitumstellung, gilt der erste Moment danach. Liegt es in der doppelten Stunde, gilt die spätere, also eher zu spät als zu früh. Tests: Berlin, New York, Kolkata, beide Umstellungen, Jahreswechsel.
- **Aufschieben verbraucht keinen Versuch.** Eine Nachricht, die erst nach `expiresAt` an die Reihe käme, wird sofort verworfen statt zu warten.
- **Verfall:** `expiresAt` wird beim Senden geprüft. Abgelaufene Nachrichten werden nie gesendet, auch dringende nicht (`dropped`, Grund `expired`).
- **Beanspruchen mit Lease:** Eine einzige Anweisung `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED LIMIT n)` setzt `lease_until` und erhöht `attempts`. Danach ist keine Transaktion offen, auch nicht während des Aufrufs beim Anbieter. Stirbt ein Worker, läuft die Lease ab und eine andere Instanz holt die Nachricht. Weil `attempts` beim Beanspruchen zählt, endet eine Nachricht, die jeden Worker abstürzen lässt, nach `MAX_ATTEMPTS` als `dead`.
- **Ergebnis mit Zaun:** Jedes Schreiben des Ergebnisses prüft `attempts` des eigenen Beanspruchens. Hat ein langsamer Worker die Lease verloren und ein anderer hat die Nachricht übernommen, wird sein spätes Ergebnis verworfen (Test).
- **Lease länger als Anbieter-Timeout:** `PROVIDER_TIMEOUT_MS` (5 s) muss unter `LEASE_MS` liegen, sonst startet der Worker nicht. So kann kein Aufruf laufen, nachdem seine Lease abgelaufen ist.
- **Wiederholungen:** Fehler 5xx, Timeout und abgerissene Verbindung werden mit exponentiellem Backoff und Jitter wiederholt (Basis 1 s, Verdopplung, Deckel 5 min, 50 bis 100 % des Schritts). `Retry-After` (Sekunden oder HTTP-Datum) ist ein Minimum. Nach `MAX_ATTEMPTS` (6) ist die Nachricht `dead` mit dem letzten Fehler. `410` vom Anbieter heißt: Token ungültig. Der Token wird deaktiviert, die Nachricht ist `dropped`, spätere Nachrichten an diesen Nutzer werden gar nicht erst versucht. Andere 4xx sind `dead` ohne Wiederholung.
- **Redis:** Nicht nötig. Die Warteschlange braucht Reihenfolge, Leases und Atomarität mit dem Dedupe-Schlüssel; das liefert Postgres. Bei den Raten hier (200 pro Sekunde) ist die Datenbank nicht der Engpass, siehe Messung.
- **Worker und API getrennt:** Gleiches Image, anderer Befehl. Die API schreibt nur, die Worker senden. Ein langsamer Anbieter bremst so nie die API.
- **Start mehrerer Replikas:** Alle legen das Schema an, ein Advisory Lock lässt sie nacheinander (wie in 05-url-shortener-launch; der Integrationstest startet 8 gleichzeitig).
- **Heartbeat statt Port:** Worker haben keinen HTTP-Port. Jede Runde berührt eine Datei, der Healthcheck prüft, dass sie jünger als 10 s ist.

## Zustellung: höchstens einmal, genau einmal oder mindestens einmal?

Mindestens einmal. Nach einem Aufruf kann der Worker drei Dinge nicht unterscheiden: der Anbieter hat die Nachricht nicht bekommen, er hat sie bekommen und die Antwort ging verloren, oder er hat sie bekommen und der Worker starb vor dem Eintragen. In allen drei Fällen sieht die Datenbank `pending` und die Nachricht wird wiederholt. Wer das vermeiden will, müsste eine Nachricht auch verlieren dürfen. Wir wählen: nie verlieren, selten doppelt.

Was dagegen hilft, ist eine stabile ID. Jeder Versuch schickt dieselbe Notification-ID (`x-notification-id` und im Body). Ein echter Anbieter oder das Gerät kann damit doppelte Nachrichten erkennen (bei APNs und FCM entspricht das einer Collapse-ID oder einem Collapse-Key). Der Fake-Anbieter zählt je ID, wie oft sie ankam. Doppelte beim Anbieter sind also erwartbar und messbar, doppelte auf dem Gerät nur, wenn Anbieter und Gerät nicht entdoppeln. Ob ein echter Anbieter das tut, ist eine Annahme, die vor dem Betrieb geprüft werden muss.

## Messung

Lastprobe auf einem Rechner, auf dem gleichzeitig acht weitere Stacks liefen. Durchsatz ist deshalb nur grob. Die Zahlen des Fake-Anbieters stammen aus seiner Einstellung (siehe Einstellungen), nicht von einem echten Anbieter.

Eingestellt waren: 3 Worker mit je 16 Plätzen, globales Limit 200 pro Sekunde, Fake-Anbieter mit 40 bis 60 ms Latenz, 3 % Fehler 500, 2 % Fehler 429 und 3 % verlorene Antworten.

**Kampagne und dringende Nachrichten gleichzeitig** (`npm run load -- ... 4000 300 --kill`, 4.001 Nutzer, 300 dringende Nachrichten im Abstand von 100 ms, ein Worker nach einem Drittel mit SIGKILL beendet):

| Messwert | Ergebnis |
| --- | --- |
| Dringend, erstellt bis gesendet | p50 160 ms, p99 1.417 ms, max 2.907 ms; alle 300 gesendet |
| Dringend, ohne Kampagne (10 Nutzer, sonst gleich) | p50 185 ms, p99 1.443 ms |
| Kampagne | 3.880 gesendet, 40 verworfen (ungültiger Token, alle 40 Tokens deaktiviert), 81 aufgeschoben (Ruhezeit), 0 tot |
| Beim Anbieter | 4.322 Anfragen, 4.180 verschiedene IDs, 142 Doppelte; 142 verlorene Antworten |
| Datenbank gegen Anbieter | 4.180 `sent` gegen 4.180 verschiedene IDs |
| Gesamtdauer bis alles abgearbeitet | 39,2 s |

Gelesen: Die Kampagne verlängert die Wartezeit dringender Nachrichten nicht messbar (160 ms gegen 185 ms im Rauschen einer überlasteten Maschine). Das p99 von gut 1,4 s stammt aus den Fehlern des Anbieters: Eine dringende Nachricht, die beim ersten Versuch 500 oder eine verlorene Antwort trifft, wartet mindestens den halben Backoff-Schritt (500 bis 1.000 ms). Es ist keine Wartezeit hinter der Kampagne. Die 142 Doppelten sind genau die 142 verlorenen Antworten: Der Anbieter hatte die Nachricht, die Antwort kam nicht, der Worker sendete erneut. Die Dauer ist kein Durchsatzwert. Dass das Limit von 200 pro Sekunde die Bremse war, ist nicht belegt.

**Worker abgestürzt** (zwei Messungen):

- Lastlauf mit Kill: Bei einem früheren Lauf mit gleichem Aufbau blieben 10 Nachrichten des beendeten Workers unbeantwortet, bekamen nach Ablauf der Lease einen zweiten Versuch ohne Fehlereintrag und wurden gesendet (10 Doppelte mehr beim Anbieter, 140 Doppelte bei 130 verlorenen Antworten). Im Lauf oben hatte der beendete Worker gerade nichts in Arbeit: 0 Nachrichten verloren, `Unaccounted jobs: 0`. Ob der Kill eine laufende Nachricht trifft, ist Zufall.
- Gezielt: Latenz des Anbieters auf 3 s gestellt, 6 dringende Nachrichten eingereiht, nach 1 s alle drei Worker mit `docker kill` beendet, neu gestartet. Alle 6 wurden nach 10,1 bis 10,3 s gesendet (die Lease von 10 s), jeweils mit 2 Versuchen. Der Anbieter hatte alle 6 Nachrichten schon vom ersten Versuch erhalten, danach 12 Anfragen für 6 IDs: genau das mindestens einmal.
- Ein mit `docker kill` beendeter Container wird von `restart: unless-stopped` nicht neu gestartet (beobachtet: blieb `Exited (137)` bis `docker compose up -d`).

**Postgres angehalten** (`docker compose stop db`): API antwortet `503`, Worker melden `Connection terminated due to connection timeout` und laufen weiter; nach `docker compose start db` ist `/health` wieder `200`.

## Grenzen

- Ein Gerät je Nutzer. Mehrere Geräte bräuchten eine Zeile je Gerät und Nachricht.
- Die Häufigkeitsgrenze ist weich: Innerhalb eines Stapels eines Workers zählen schon beschlossene Sendungen mit. Zwei Worker, die gleichzeitig Marketing-Nachrichten an denselben Nutzer prüfen, sehen die Sendungen des anderen aber erst nach dem Eintragen und können die Grenze überschreiten, höchstens um die Zahl der gleichzeitig geprüften Nachrichten. Hart wäre eine Sperre je Nutzer.
- Die Worker brauchen ungefähr gleiche Uhren, weil Leases und `run_at` mit der Uhr des Workers verglichen werden. Im Compose-Stack ist es dieselbe Maschine.
- Dedupe-Schlüssel und alte Zeilen werden nie gelöscht. Echter Betrieb: Aufbewahrung festlegen und Zeilen älter als der Dedupe-Zeitraum löschen oder partitionieren.
- Die Kampagne geht an alle Nutzer, die beim Verteilen existieren; Nutzer danach bekommen sie nicht. Keine Zielgruppen.
- `GET /stats` zählt die ganze Tabelle. Für den Betrieb wären Zähler nötig.
- Der Aufruf beim Anbieter und die Eintragung ins Postgres sind nicht atomar (siehe oben). Ein beanspruchter Job eines gestorbenen Workers wartet bis zum Ablauf der Lease (`LEASE_MS`, hier 10 s) auf den nächsten Versuch. Dringende Nachrichten in diesem Fenster sind spät, nicht verloren.
- Zugangsdaten für Postgres nur für lokale Versuche. Keine Anmeldung an der API.
- Postgres weg: Die API antwortet `503`, die Worker melden den Fehler und versuchen es weiter. Es geht nichts verloren, was schon eingetragen war.

## Einstellungen

Compose: `WEB_PORT` (8080), `PROVIDER_PORT` (8208), `WORKERS` (3), `GLOBAL_RATE_PER_SEC` (200), `LEASE_MS` (10000), `CONCURRENCY` (16 je Worker). Fake-Anbieter: `LATENCY_MS` (40), `JITTER_MS` (20), `ERROR_RATE` (0,03), `RATE_429` (0,02), `MAX_PER_SECOND` (300), `LOST_RATE` (0,03). Zur Laufzeit änderbar: `POST /config` am Anbieter.

Worker zusätzlich: `GLOBAL_BURST` (50), `URGENT_RESERVE` (20), `MARKETING_FLOOR` (1), `MAX_ATTEMPTS` (6), `BACKOFF_BASE_MS` (1000), `BACKOFF_CAP_MS` (300000), `PROVIDER_TIMEOUT_MS` (5000), `POLL_MS` (100), `FANOUT_BATCH` (500). API: `URGENT_TTL_MS`, `MARKETING_TTL_MS`. Für `npm start`: `PORT`, `HOST`, `DATABASE_URL`.
