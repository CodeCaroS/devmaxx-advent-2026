# Paketverfolgung

Wo ist mein Paket? An Heiligabend fragen das alle gleichzeitig, während die Scans verspätet, doppelt und durcheinander ankommen.

```
Scanner --(Stapel)--> App (3x) --> Postgres: Scans (Protokoll) + fertige Antwort je Paket
Kunden --> nginx (2 s Gedächtnis) --> App, bündelt Fragen --^
```

## Aufgabe

Tag 24 im DevMaxx-Adventskalender: [Package tracking](https://www.devmaxx.dev/advent/day/24). In eigenen Worten:

- **Ausgangslage:** Die Scans kommen spät und in falscher Reihenfolge, und am 24. Dezember laden alle ständig die Seite neu.
- **Ziel:** Die Seite zeigt den richtigen Stand und bleibt schnell.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Falsche Reihenfolge | der Stand wird aus allen Scans berechnet, nach Uhrzeit des Scans |
| Doppelte Scans | jeder hat eine Nummer vom Scanner, die zweite Ankunft zählt nicht |
| Ansturm | fertige Antwort je Paket, kurzes Gedächtnis in nginx, „nichts Neues“ statt der ganzen Antwort |

## Starten

```powershell
docker compose up --build
```

Einen Scan schicken, dann <http://localhost:8080/#PAKET-1> öffnen:

```powershell
curl.exe -X POST -H "content-type: application/json" -d "{\"scans\":[{\"id\":\"scan-1\",\"package\":\"PAKET-1\",\"status\":\"in_transit\",\"place\":\"Leipzig\",\"at\":\"2026-12-24T08:00:00Z\"}]}" http://localhost:8080/scans
```

Heiligabend als Lastprobe: `npm run load`. Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /scans` `{"scans": [{"id", "package", "status", "place", "at"}]}` | bis 1.000 Scans, ganz oder gar nicht; `added` zählt die neuen |
| `GET /packages/:nummer` | Stand, Verlauf und wann sich erneutes Fragen lohnt; mit `If-None-Match` meist `304` |

Zustände: `announced`, `picked_up`, `in_transit`, `out_for_delivery`, `failed_attempt`, `delivered`, `returned`.

## Entscheidungen

- **Scans sind ein Protokoll.** Sie werden nur angehängt. Nach jedem neuen Scan wird die Antwort für dieses Paket aus allen Scans neu berechnet. Dadurch ist die Reihenfolge der Ankunft egal.
- **Die Uhrzeit des Scans zählt, mit Misstrauen.** Liegt sie in der Zukunft oder mehr als 60 Tage zurück, geht die Uhr des Scanners falsch. Dann gilt die Ankunftszeit.
- **Zugestellt bleibt zugestellt.** Ein späterer Hub-Scan bringt das Paket nicht wieder auf die Straße, nur eine Rücksendung ändert noch etwas.
- **Schreiben ist teuer, Lesen billig.** Die Antwort liegt fertig in einer Zeile. Fragen, die gleichzeitig kommen, gehen zusammen als eine Abfrage an Postgres. Je voller es ist, desto weniger kostet die einzelne.
- **Zwei Sekunden Gedächtnis in nginx.** Wer im Sekundentakt neu lädt, erreicht die App gar nicht. Fällt sie aus, zeigt nginx den letzten bekannten Stand weiter, bis zu einer Stunde nach dem letzten Aufruf.
- **Die Seite fragt selbst nach.** Der Server sagt, wie oft: alle 30 Sekunden am Tag der Zustellung, sonst alle fünf Minuten, nach der Zustellung nie. Etwas Zufall verhindert, dass alle im selben Moment fragen.
- **Eigene Verbindungen für die Scanner.** Auch eine Million neugieriger Kunden kann das Entladen nicht aufhalten.

## Messung

50.000 Pakete, 225.000 Scans in zufälliger Reihenfolge, 5 % doppelt, dazu 200 Kunden, die ohne Pause fragen. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine, die Lastprobe auch.

| | Ergebnis |
| --- | --- |
| Scans | 5.709 je Sekunde, Stapel von 525: p50 763 ms, p99 2.369 ms |
| Fragen zur selben Zeit | 5.547 je Sekunde, p50 29 ms, p99 128 ms |
| Falscher Stand bei 2.000 geprüften Paketen | 0 |

## Grenzen

- Wer die Nummer kennt oder errät, sieht das Paket. Echte Dienste verlangen für Einzelheiten die Postleitzahl.
- `/scans` hat keine Anmeldung.
- Scans bleiben für immer. Zugestellte Pakete könnte man nach einigen Monaten löschen.
- Die Rückkehr einer Sendung beendet ihre Geschichte. Ein neuer Versuch braucht eine neue Nummer.
- Es gibt keine Vorhersage der Ankunftszeit und keine Benachrichtigung.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`.
