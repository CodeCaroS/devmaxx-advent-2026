# Caching

Ein Shop liest Produkte aus Postgres. Ein Redis-Cache davor fängt den Ansturm beim Sale-Start ab.

```
Client -> App -> Redis (Cache) -> Postgres
```

## Aufgabe

Tag 3 im DevMaxx-Adventskalender: [Caching strategies](https://www.devmaxx.dev/advent/day/3). In eigenen Worten:

- **Ausgangslage:** Bei jedem Sale-Start wird der Shop sehr langsam, Engpass ist die Datenbank.
- **Ziel:** Caches vor der Datenbank, mit einer klaren Entscheidung, was hineinkommt, wie lange es bleibt und wann es wieder verschwindet.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Was kommt hinein | nur gelesene Produkte (Cache-Aside), nichts wird vorgeladen |
| Wie lange bleibt es | 60 s plus bis zu 10 % Zufall |
| Wann geht es | nach Ablauf, bei Preisänderung sofort, bei vollem Speicher das am längsten ungenutzte |
| Datenbank beim Ansturm schonen | gleichzeitige Anfragen auf dasselbe Produkt teilen sich eine Abfrage |

## Starten

```powershell
docker compose up --build
```

Ausprobieren:

```powershell
curl.exe -i http://localhost:3000/products/1
curl.exe -i -X PUT -d '{\"priceCents\":499}' http://localhost:3000/products/1
curl.exe http://localhost:3000/stats
```

Lastprobe mit 5.000 Anfragen, 90 % davon auf 20 Produkte:

```powershell
npm run load
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Der Test gegen echtes Postgres und Redis wird dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `GET /products/:id` | Produkt, `X-Cache: HIT` oder `MISS` |
| `PUT /products/:id` mit `{"priceCents": 499}` | neuer Preis, Cache-Eintrag wird gelöscht |
| `GET /stats` | Treffer, Fehlgriffe, Datenbankabfragen, Treffer im lokalen Cache |

## Entscheidungen

- **Cache-Aside:** Die App liest zuerst Redis. Bei einem Fehlgriff liest sie Postgres und legt das Ergebnis ab.
- **Rein:** nur, was gelesen wird. Nicht vorgeladen, damit der Speicher den gefragten Produkten gehört.
- **Bleiben:** 60 s plus bis zu 10 % Zufall. So laufen Einträge, die zur selben Zeit kamen, nicht gemeinsam ab.
- **Raus:**
  - nach Ablauf der Zeit,
  - bei Preisänderung sofort (erst Datenbank schreiben, dann Eintrag löschen),
  - bei vollem Speicher (64 MB) das am längsten ungenutzte Produkt (`allkeys-lru`).
- **Nicht vorhandene Produkte:** werden 5 s gemerkt, damit Anfragen auf erfundene IDs nicht jedes Mal die Datenbank treffen.
- **Ansturm auf einen kalten Schlüssel:** gleichzeitige Anfragen teilen sich eine Datenbankabfrage.
- **Schreiben während eines Ladevorgangs:** Ein Wert, der vor der Preisänderung gelesen wurde, kommt nicht in den Cache.
- **Redis weg oder langsamer als 50 ms:** Die App nutzt einen kleinen lokalen Cache (1.000 Produkte, je 5 s). So trifft der Ausfall nicht die volle Last auf Postgres. Redis wird nur einmal pro Sekunde erneut versucht, also wartet nicht jede Anfrage das Zeitlimit ab.
- **Preisänderung während des Ausfalls:** Die App merkt sich den Schlüssel und löscht ihn in Redis, sobald Redis zurück ist. Sonst käme dort der alte Preis wieder.
- **Browser:** darf ein Produkt 5 s behalten. Ein neuer Preis ist also nach spätestens 5 s überall sichtbar.
- **Postgres hängt oder alle 10 Verbindungen sind belegt:** Nach 2 s antwortet die App mit 503, statt die Anfrage ewig warten zu lassen.
- **Unbekannte ID im `PUT`:** 404, der Cache bleibt unberührt. So legt niemand mit erfundenen IDs Einträge im Speicher der App an.
- **Beenden (`docker compose stop`):** Laufende Anfragen werden fertig, dann schließt die App Redis und die Datenbankverbindungen. Docker sieht über einen Healthcheck, ob die App antwortet.

## Grenzen

- Der lokale Cache gehört je einem App-Prozess. Eine Preisänderung über eine andere Instanz sieht er erst nach höchstens 5 s.
- Ansturm und Schreibschutz wirken je App-Prozess. Mehrere App-Instanzen lesen bei einem kalten Schlüssel je einmal. Eine Preisänderung über die eine kann bei der anderen einen alten Wert für höchstens eine Cache-Lebensdauer zurücklassen.
- Die Zugangsdaten für Postgres sind nur für lokale Versuche.

## Einstellungen

`CACHE_TTL_SECONDS` (60), `MISS_TTL_SECONDS` (5), `LOCAL_CACHE_ENTRIES` (1000), `LOCAL_CACHE_TTL_SECONDS` (5). Für `npm start` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `REDIS_URL`.
