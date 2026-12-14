# Rate Limiter

Begrenzt Anfragen pro API-Key, ohne andere Keys zu bremsen. Mehrere Gateways zählen gemeinsam in Redis.

```
Client -> nginx -> Gateway (3x) -> Redis
```

## Aufgabe

Tag 2 im DevMaxx-Adventskalender: [Rate limiter](https://www.devmaxx.dev/advent/day/2). In eigenen Worten:

- **Ausgangslage:** Einige Scraper überlasten die öffentliche API, und zahlende Kunden bekommen das zu spüren.
- **Ziel:** Eine Begrenzung je API-Key, die alle anderen Keys nicht ausbremst.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Grenze je API-Key | Token Bucket pro Key |
| Gilt über alle Gateways | gemeinsamer Stand in Redis, atomar per Lua-Skript |
| Andere werden nicht langsamer | höchstens 50 ms Warten auf Redis, danach lokale Limits je Gateway |

## Starten

```powershell
docker compose up --build
```

Ausprobieren: 150 Anfragen schnell hintereinander, nach gut 60 kommt `429`.

```powershell
curl.exe -s -o NUL -w "%{http_code} " -H "x-api-key: demo-scraper" "http://localhost:8080/api/data#[1-150]"
```

Redis-Ausfall ausprobieren: `docker compose stop redis`, dann dieselben Anfragen. Zurück mit `docker compose start redis`.

Ohne Docker zählt `npm ci` und `npm start` im Arbeitsspeicher (http://localhost:3000). Node.js ab Version 24.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Der Test gegen ein echtes Redis wird dann übersprungen, außer `REDIS_URL` ist gesetzt.

## API

`GET /api/data` mit Header `x-api-key`.

| Status | Bedeutung |
| --- | --- |
| `200` | erlaubt |
| `401` | Key fehlt oder ist unbekannt |
| `429` | Limit erreicht, `Retry-After` nennt die Wartezeit in Sekunden |

Bei gültigem Key nennen `X-RateLimit-Limit` und `X-RateLimit-Remaining` die Grenze und den Rest.

## Entscheidungen

- **Token Bucket:** erlaubt kurze Bursts und begrenzt die Dauerrate. In 60 s kommen höchstens `CAPACITY + 60 * REFILL_PER_SECOND` Anfragen durch.
- **Lua-Skript in Redis:** Lesen, Rechnen und Schreiben sind ein Schritt, also zählen gleichzeitige Gateways nicht doppelt. Die Uhr kommt von Redis.
- **Lokale Limits bei Ausfall:** ist Redis weg oder antwortet nicht innerhalb von 50 ms, erlaubt jedes Gateway seinen Anteil (`1 / GATEWAYS`). Das Gesamtlimit vervielfacht sich so nicht. Nach der Rückkehr beginnt Redis leer.
- **Erst Key prüfen, dann zählen:** erfundene Keys bekommen keinen eigenen Eimer und füllen den Speicher nicht.
- **Abgelehnte Anfragen kosten nichts:** nach `Retry-After` ist der Key wieder frei.
- **Ablaufzeit in Redis:** ein unbenutzter Eimer verschwindet, sobald er wieder voll wäre.
- **Neustarts ohne Abbrüche:** bei `SIGTERM` beantwortet ein Gateway noch offene Anfragen und endet dann. nginx fragt das Docker-DNS alle 5 s neu, neu gestartete Gateways bekommen also wieder Anfragen.

## Einstellungen

Umgebungsvariablen für Compose: `GATEWAYS` (3, zugleich Anzahl der Container), `API_KEYS` (kommagetrennt), `CAPACITY` (60), `REFILL_PER_SECOND` (10). `CAPACITY / GATEWAYS` muss mindestens 1 sein.

Für `npm start` zusätzlich: `PORT` (3000), `HOST` (127.0.0.1), `REDIS_URL` (leer: Arbeitsspeicher).

Die voreingestellten Keys sind öffentlich und nur für lokale Versuche. Anfragen ohne gültigen Key werden abgelehnt, aber nicht begrenzt.
