# Job-Scheduler

Erinnerungen, nächtliche Berichte und Wiederholungen liefen über cron auf einem einzelnen Server, der ständig umfiel. Jetzt teilen sich mehrere Worker die Arbeit, und ein Absturz mitten im Job fällt nicht auf.

```
App (API) --> Postgres: schedules, jobs <-- Worker (3x, je 20 Jobs gleichzeitig)
```

## Aufgabe

Tag 21 im DevMaxx-Adventskalender: [Job scheduler](https://www.devmaxx.dev/advent/day/21). In eigenen Worten:

- **Ausgangslage:** Alle geplanten Aufgaben hängen an cron auf einem Server, und der fällt immer wieder aus.
- **Ziel:** Jeder Job läuft pünktlich auf einer Gruppe von Workern, auch wenn welche mitten in der Arbeit abstürzen.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Pünktlich | jeder Worker holt fällige Jobs, `SKIP LOCKED` hält sie auseinander |
| Absturz mitten im Job | Frist mit Herzschlag; läuft sie ab, bekommt ihn ein anderer |
| Nicht doppelt wirken | Nummer des Versuchs als Schranke, gleicher Schlüssel für jeden Versuch nach außen |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe -X POST -H "content-type: application/json" -d "{\"handler\":\"report\",\"payload\":{\"seconds\":5}}" http://localhost:8080/jobs
curl.exe -X PUT -H "content-type: application/json" -d "{\"cron\":\"30 2 * * *\",\"zone\":\"Europe/Berlin\",\"handler\":\"report\"}" http://localhost:8080/schedules/nachtbericht
curl.exe http://localhost:8080/stats
```

Lastprobe: 6.000 Jobs, alle zur selben Sekunde fällig. In einem zweiten Terminal einen Worker abschießen:

```powershell
npm run load -- http://localhost:8080
docker kill -s KILL advent21-job-scheduler-worker-1
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen. Die Zeitumstellung ist mit echten Daten aus Berlin und Santiago geprüft.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /jobs` `{"handler", "payload", "at", "key"}` | `201` mit Nummer; derselbe `key` noch einmal ergibt `200` mit dem alten Job |
| `GET /jobs/:id` | Zustand, Versuch, letzter Fehler |
| `POST /jobs/:id/retry` | toten Job nach der Reparatur wieder starten |
| `PUT /schedules/:name` `{"cron", "zone", "handler", "payload"}` | nächster Lauf; Unsinn ergibt `400` |
| `GET /schedules`, `DELETE /schedules/:name` | ansehen, löschen |
| `GET /stats` | Jobs je Zustand, Alter des ältesten wartenden |

Zum Ausprobieren gibt es die Jobs `email`, `webhook` (scheitert auf Wunsch: `{"failures": 2}`) und `report` (dauert).

## Entscheidungen

- **Postgres als Warteschlange.** Job anlegen und nächsten Termin weiterstellen passieren in einer Transaktion. Mit einem zweiten System müsste man beides von Hand zusammenhalten.
- **Kein Anführer.** Jeder Worker plant, rettet und arbeitet. Die Zeilensperren sorgen dafür, dass sie sich nicht in die Quere kommen, und es gibt niemanden, dessen Ausfall alle aufhält.
- **Frist statt Vertrauen.** Ein Job gehört einem Worker für 10 Sekunden, der Herzschlag verlängert alle gut 3 Sekunden. Stirbt der Worker, ist der Job nach spätestens etwa 11 Sekunden wieder frei.
- **Der Versuch ist die Schranke.** Fertig melden darf nur, wer den aktuellen Versuch hält. Ein Worker, der nach einer langen Pause aufwacht, kann den neuen nicht überstimmen. Außerdem bekommt sein Job ein Abbruchsignal, auch dann, wenn die Datenbank nicht antwortet und die Frist abläuft.
- **Mindestens einmal, mit Schlüssel.** „Genau einmal“ kann kein Scheduler versprechen: Der Worker kann nach dem Versand und vor der Meldung sterben. Deshalb bekommt jeder Versuch denselben Schlüssel, und der Empfänger erkennt die Wiederholung.
- **Wer scheitert, wartet länger:** 1, 2, 4 Sekunden und so weiter, mit Zufall, höchstens eine Stunde. Nach fünf Versuchen ist der Job „tot“ und wartet auf einen Menschen. Das gilt auch für Jobs, die ihren Worker jedes Mal umbringen.
- **Zeitumstellung:** Eine Uhrzeit, die es im Frühjahr nicht gibt, läuft direkt nach der Lücke. Eine, die es im Herbst zweimal gibt, läuft einmal. Stündliche Jobs merken nichts davon.
- **Denselben Termin noch einmal anzulegen ist ungefährlich.** Apps tun das oft bei jedem Start. Nur eine andere Zeit oder Zeitzone berechnet den nächsten Lauf neu.
- **Nach langem Stillstand läuft ein Termin einmal**, nicht für jede verpasste Minute.

## Messung

6.000 Jobs zur selben Sekunde, jeder zwanzigste scheitert zweimal, ein Worker wurde nach etwa zwei Sekunden Arbeit hart beendet. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| | Ergebnis |
| --- | --- |
| Fertig nach Fälligkeit | p50 3,6 s, p99 8,1 s, letzter 13,8 s |
| Vom toten Worker übernommen | 18 Jobs |
| Nicht fertig oder doppelt zugestellt | 0 |

## Grenzen

- Die Warteschlange ist gerecht nach Uhrzeit, aber ohne Prioritäten: 100.000 Massenmails verzögern den einen wichtigen Job dahinter.
- Ein Handler, der das Abbruchsignal ignoriert, arbeitet nach verlorener Frist weiter.
- Ein Termin kann überlappen: Dauert der stündliche Bericht zwei Stunden, laufen zwei gleichzeitig.
- Fällt Postgres aus, startet nichts. Verpasste Jobs laufen danach.
- Cron versteht nur Zahlen, keine Namen wie `MON` und keine Sekunden.
- `/stats` zählt die ganze Tabelle. Keine Anmeldung.

## Einstellungen

`WEB_PORT` (8080), `WORKERS` (3), `CONCURRENCY` (20), `LEASE_MS` (10000). Per Umgebung der Worker auch `KEEP_DAYS` (7). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`.
