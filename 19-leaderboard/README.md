# Bestenliste

Spieler wollen sofort sehen, wo sie stehen: die Spitze, den eigenen Rang und die Nachbarn. Das soll auch bei einer Million Spielern und in jeder neuen Saison schnell bleiben.

```
Spielserver -> nginx -> App (3x) -> Postgres (bestes Ergebnis je Spieler und Saison)
Spieler     ->            |
                          +-------> Redis Sorted Set (sortierte Kopie, jederzeit ersetzbar)
```

## Aufgabe

Tag 19 im DevMaxx-Adventskalender: [Game leaderboard](https://www.devmaxx.dev/advent/day/19). In eigenen Worten:

- **Ausgangslage:** Die Rangliste eines Spiels braucht inzwischen Sekunden zum Laden.
- **Ziel:** Spitze, eigener Rang und Nachbarn sofort, Saison für Saison.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Rang sofort | Redis Sorted Set, Rang und Nachbarn in einem Schritt gelesen |
| Kein Ergebnis verlieren | Postgres ist die Wahrheit, Redis wird jede Sekunde nachgezogen und bei Bedarf neu gebaut |
| Saison für Saison | die Saison ist eine Nummer aus der Uhrzeit; niemand muss etwas umschalten |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe -X POST -H "content-type: application/json" -d "{\"player\":\"ann\",\"score\":4200}" http://localhost:8080/scores
curl.exe "http://localhost:8080/seasons/current/top?limit=10"
curl.exe "http://localhost:8080/seasons/current/players/ann?neighbours=2"
```

Eine Million Spieler anlegen und danach die Lastprobe starten:

```powershell
docker compose --profile test run --rm --build test node scripts/seed.ts 1000000
docker compose exec cache redis-cli flushall
npm run load -- http://localhost:8080
```

Das `flushall` ist nötig, weil das Skript an der App vorbei schreibt. Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres und Redis werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /scores` `{"player", "score"}` | `improved`: war das ein neues bestes Ergebnis? Nur für den Spielserver gedacht |
| `GET /seasons/current/top?limit=10&offset=0` | Spitze, dazu die Zahl aller Spieler |
| `GET /seasons/current/players/:player?neighbours=2` | eigener Rang und Nachbarn, `404` ohne Ergebnis |
| dasselbe mit einer Nummer statt `current` | frühere Saison |

`503` heißt: Redis ist weg oder die Rangliste wird gerade neu gebaut.

## Entscheidungen

- **Erst Postgres, dann Redis.** Ist das Ergebnis in Postgres, ist es sicher. Klappt das Eintragen in Redis nicht, holt der Abgleich es nach.
- **Ein Abgleich für alle Fälle.** In Redis steht, bis zu welchem Zeitpunkt die Kopie vollständig ist. Der Abgleich überträgt alles Neuere, mit 15 Sekunden Überlappung. Fehlt der Zeitpunkt, überträgt er alles. Verlorene Einträge, ein Ausfall und ein leeres Redis sind damit derselbe Fall.
- **Reihenfolge egal.** `ZADD GT` nimmt nur bessere Werte. Ein verspäteter alter Wert ändert nichts.
- **Nie eine halbe Rangliste.** Ohne die Zeitmarke gibt es `503` statt falscher Ränge. Die Zeitmarke setzt nur, wer seine Sperre noch hat. Wird Redis mitten im Abgleich geleert, ist auch die Sperre weg, und der Abgleich beginnt von vorn.
- **Die laufende Saison geht vor.** Ist Redis voll, fliegen die nachgeschlagenen alten Saisons raus. Ein Neubau, der scheitert, räumt seinen Rest weg.
- **Redis darf hängen.** Nach einer Sekunde ohne Antwort geht es ohne Redis weiter, und die App startet auch, wenn nur Postgres da ist.
- **Gleichstand: Wer zuerst da war, steht oben.** Punkte und Zeit stecken zusammen in einer Zahl (31 Bit Punkte, 22 Bit Sekunden seit Saisonbeginn), die Redis noch genau speichert. Daraus folgen die Grenzen: höchstens 2.147.483.647 Punkte und 48 Tage je Saison.
- **Saison aus der Datenbankuhr.** So landet ein Ergebnis zum Saisonwechsel nicht wegen verschieden gehender App-Uhren in zwei Saisons. Die vorige Saison wird noch mit abgeglichen, solange sie in Redis liegt.
- **Rang und Nachbarn in einem Lua-Skript.** In zwei Anfragen könnte der Spieler dazwischen aufsteigen, und die Nachbarn passten nicht mehr.

## Messung

Eine Million Spieler, 60 gleichzeitige Clients, 20 Sekunden. Nach etwa 7 Sekunden wurde Redis neu gestartet und war danach leer. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| | p50 | p99 |
| --- | --- | --- |
| Ergebnis melden | 16,7 ms | 51,3 ms |
| Spitze lesen | 11,1 ms | 52,2 ms |
| Rang und Nachbarn | 10,8 ms | 51,2 ms |

Während des Neubaus wurden etwa 1.050 von 42.000 Leseanfragen mit `503` abgewiesen, kein gemeldetes Ergebnis ging verloren. Der Neubau aus einer Million Zeilen dauerte in einem eigenen Versuch unter 10 Sekunden.

## Grenzen

- Während des Neubaus gibt es keine Rangliste. Mit einer Redis-Replik oder gespeichertem Redis wäre die Lücke kürzer; hier war mir wichtiger, dass der Neubau überhaupt funktioniert.
- Keine Anmeldung. `POST /scores` darf im Ernstfall nur der Spielserver erreichen, sonst schreibt sich jeder selbst nach oben.
- Eine Rangliste liegt in einem einzigen Sorted Set, also auf einem Redis-Knoten. Für sehr viele Spieler wäre ein geschätzter Rang aus Punkte-Histogrammen der nächste Schritt.
- `SEASON_DAYS` lässt sich nicht mitten im Betrieb ändern: Alle Saisonnummern würden sich verschieben.
- Saisons beginnen nach UTC, nicht nach Ortszeit.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3), `SEASON_DAYS` (7). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`, `REDIS_URL`.
