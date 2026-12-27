# URL-Shortener: Launch-Tag

Projekt 1, gebaut für den Ansturm: Ein Launch-Post schickt alle gleichzeitig auf wenige Links. Annahme aus der Aufgabe: zur Spitze 13.650 Weiterleitungen und 350 neue Links pro Sekunde, jeder Klick wird gezählt.

```
Nutzer -> nginx (Load Balancer) -> App (3x) -> Redis (Cache) -> Postgres
```

## Aufgabe

Tag 5 im DevMaxx-Adventskalender: [URL shortener launch day](https://www.devmaxx.dev/advent/day/5). In eigenen Worten:

- **Ausgangslage:** Der Kurzlink-Dienst aus Tag 1 geht live, und ein Launch-Post schickt sehr viele Menschen gleichzeitig hin.
- **Ziel:** Der Dienst bleibt unter echter Last erreichbar.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Ansturm auf wenige Links | drei App-Instanzen hinter nginx, Links aus Redis |
| Klicks trotz Last zählen | im Speicher sammeln, einmal pro Sekunde gebündelt schreiben |
| Bei Ausfällen erreichbar bleiben | ohne Redis direkt aus Postgres lesen, feste Zeitlimits |

## Starten

```powershell
docker compose up --build
```

Lastprobe: 20.000 Klicks mit 200 gleichzeitigen Verbindungen, danach Vergleich mit dem Zähler.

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
| `POST /api/links` mit `{"url": "..."}` | `201` mit `code` und `shortUrl`; `400` für alles außer http(s), über 2.048 Zeichen, mit Benutzername (`https://bank.example@evil.example`) oder auf den Shortener selbst |
| `GET /:code` | `302` zum Ziel, zählt den Klick |
| `GET /api/links/:code` | Klicks, inklusive der noch nicht geschriebenen |
| `GET /stats` | Weiterleitungen, Cache-Treffer, Datenbank-Lookups, offene Klicks (je Instanz) |

## Entscheidungen

- **302 mit `no-store`:** Jeder Klick kommt zurück und wird gezählt. Eine 301 würde der Browser behalten.
- **Mehrere App-Instanzen:** Die App hält keinen Zustand, den eine andere bräuchte. `APPS` legt die Anzahl fest (3).
- **Lesen über Redis:** Links ändern sich nie. Redis hält sie einen Tag, unbekannte Codes 30 s. Gleichzeitige Fehlgriffe auf denselben Code teilen sich eine Datenbankabfrage pro Instanz.
- **Klicks bündeln:** Jede Instanz zählt im Speicher und schreibt einmal pro Sekunde alle Klicks in einer Anweisung. Bei 13.650 Klicks pro Sekunde sind das 3 Schreibvorgänge pro Sekunde statt 13.650.
- **Nichts verlieren, nichts doppelt:** Scheitert das Schreiben, bleibt der Stapel im Speicher und wird mit derselben ID erneut gesendet. Postgres bucht jede ID nur einmal, auch wenn ein abgebrochener Versuch doch angekommen war. Beim Herunterfahren nimmt die App keine Verbindungen mehr an, lässt laufende Anfragen bis zu 3 s fertig werden und schreibt danach alle offenen Klicks.
- **Zeitlimits:** Datenbankabfragen geben nach 2 s auf, Verbindungsaufbau nach 1 s. Ein eingefrorenes Postgres blockiert so weder Weiterleitungen noch das Herunterfahren.
- **Redis weg oder langsamer als 50 ms:** Weiterleitungen lesen direkt aus Postgres. Langsamer, aber erreichbar.
- **Start mehrerer Instanzen:** Alle legen beim Start die Tabellen an. Eine Sperre in Postgres (Advisory Lock) lässt sie nacheinander ran, sonst scheitert gelegentlich eine mit `duplicate key`.
- **nginx:** Fragt Docker-DNS alle 5 s neu, neu gestartete oder zusätzliche Instanzen (`--scale app=4`) bekommen also sofort Verkehr. Leere Verbindungen hält nginx 4 s, kürzer als Node (5 s), sonst gibt es vereinzelt 502. Eine gestoppte Instanz wird nach 1 s übersprungen. nginx startet erst, wenn die Instanzen gesund sind.

## Grenzen

- Stürzt eine Instanz ab, ohne herunterzufahren, verliert sie bis zu 1 s Klicks. Wer keinen einzigen verlieren darf, zählt in Redis oder einem Log statt im Speicher.
- Keine Anmeldung und kein Rate-Limit für neue Links. Vor dem Betrieb ergänzen, siehe Projekt 2.
- Zugangsdaten für Postgres nur für lokale Versuche.

## Einstellungen

`APPS` (3), `FLUSH_MS` (1000), `BASE_URL`, `OTHER_HOSTS` (weitere eigene Adressen, durch Komma getrennt; Ziele dort werden wie die eigene Adresse abgelehnt). Für `npm start` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `REDIS_URL`.
