# Metrik-Pipeline

Jeder Server meldet alle paar Sekunden CPU, Antwortzeit und Fehler. Kein Messpunkt darf verloren gehen, auch wenn die Datenbank ausfällt, und ein Jahr Verlauf soll trotzdem sofort im Diagramm stehen.

```
Agenten -> nginx -> App (3x) -> Redis Stream (Puffer auf Platte) -> Writer (2x) -> Postgres
                      |                                                              |
Diagramm <------------+------------ Rohdaten / Minuten / Stunden <-------------------+
```

## Aufgabe

Tag 16 im DevMaxx-Adventskalender: [Metrics pipeline](https://www.devmaxx.dev/advent/day/16). In eigenen Worten:

- **Ausgangslage:** Alle Server melden ständig Messwerte, und die Dashboards werden zäh.
- **Ziel:** Jeden Punkt annehmen, keinen verlieren, und ein Jahr Verlauf schnell zeichnen.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Alles annehmen | die App prüft und schreibt nur in den Puffer, gespeichert wird gebündelt |
| Nichts verlieren | Redis Stream mit `appendfsync always`, bestätigt wird erst nach dem Commit in Postgres |
| Ein Jahr schnell zeichnen | Minuten- und Stundenwerte entstehen beim Schreiben, das Diagramm liest die gröbste passende Tabelle |

## Starten

```powershell
docker compose up --build
```

Lastprobe: 300 Hosts melden 30 Sekunden lang je 10 Werte pro Sekunde. Am Ende wird gezählt, ob alles angekommen ist.

```powershell
npm run load -- http://localhost:8080
```

Währenddessen in einem zweiten Terminal die Datenbank ausfallen lassen:

```powershell
docker compose stop db
docker compose start db
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres und Redis werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /ingest` `{"host", "points": [{"metric", "ts", "value"}]}` | `202`, wenn der Bericht im Puffer steht; `503`, wenn der Puffer voll ist (Agent behält die Punkte und schickt sie wieder) |
| `GET /chart?host=&metric=&from=&to=&points=300` | Anzahl, Mittel, Minimum, Maximum je Schritt, dazu die benutzte Tabelle |
| `GET /status` | Berichte im Puffer, Punkte in den drei Tabellen |

## Entscheidungen

- **Puffer vor der Datenbank.** Fällt Postgres aus, nimmt die App weiter an und der Stream wächst. Erst bei `MAX_BACKLOG` Berichten sagt sie `503`. Laut ablehnen ist erlaubt, still wegwerfen nicht.
- **Erst speichern, dann bestätigen.** Stirbt ein Writer dazwischen, übernimmt ein anderer den Bericht nach 15 Sekunden und schreibt ihn noch einmal.
- **Doppelt schreiben schadet nicht.** `(series_id, ts)` ist der Schlüssel der Rohdaten. Minuten und Stunden zählen nur, was in derselben Anweisung wirklich neu in die Rohdaten kam. So bleiben alle drei Tabellen gleich, ohne „exactly once“ im Transport.
- **Späte Punkte** brauchen keinen Sonderweg: Sie erhöhen einfach ihre alte Minute und Stunde. Älter als 7 Tage wird abgelehnt, weil ohne Rohdaten eine Wiederholung nicht mehr erkennbar wäre.
- **Mittelwerte aus Summe und Anzahl.** Den Durchschnitt von Durchschnitten zu bilden wäre falsch, sobald Minuten verschieden viele Punkte haben. Ein Test vergleicht alle drei Tabellen.
- **Tagespartitionen für Rohdaten.** Alte Tage verschwinden mit `DROP TABLE`. Aufbewahrt werden Rohdaten 7 Tage, Minuten 30 Tage, Stunden unbegrenzt.
- **Prüfen am Eingang.** Ein Bericht, den Postgres nie annimmt, würde den Writer für immer blockieren. Deshalb kommt er gar nicht erst in den Puffer. Dazu gehören auch Werte über 1e100: Einzeln passen sie in die Spalte, ihre Summe über eine Minute nicht mehr.

## Messung

Cloud-Rechner mit 4 Kernen, alles auf einer Maschine. Postgres stand 10 Sekunden still, danach wurde ein Writer hart beendet.

| | Ergebnis |
| --- | --- |
| Angenommen | 90.000 Punkte in 31 s (2.903/s), keine Ablehnung |
| Annahme p50 / p99 | 3 ms / 15 ms, auch während des Ausfalls |
| Größter Rückstau | 2.728 Berichte |
| Fehlende oder doppelte Punkte | 0 |
| Ein Jahr einer Reihe aus 1,76 Millionen Stundenwerten | p50 7,5 ms, p99 13,1 ms |

Die Last ist die der Agenten, nicht die Grenze der Pipeline. Der Jahreswert kommt von `docker compose --profile test run --rm test node scripts/year.ts`.

## Grenzen

- Der Puffer ist eine einzelne Redis-Instanz. Geht ihre Platte verloren, sind die noch nicht gespeicherten Berichte weg.
- Schickt ein Host für dieselbe Metrik und dieselbe Millisekunde zwei Werte, zählt der erste.
- Perzentile wie p99 lassen sich nicht aus Mittel, Minimum und Maximum berechnen. Dafür bräuchten die Minuten- und Stundentabellen Histogramme.
- Bleibt Postgres länger als einen Tag weg, können Punkte am Rand der 7 Tage in schon gelöschte Tage fallen.
- `/status` zählt ganze Tabellen und ist nur für die Demo gedacht.
- Keine Anmeldung der Agenten, keine Alarme.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3), `WRITERS` (2), `MAX_BACKLOG` (200000). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`, `REDIS_URL`.
