# Order Matching

Der Kern einer kleinen Börse. Er bringt Käufer und Verkäufer zusammen: der beste Preis zuerst, bei gleichem Preis der Frühere, und das jedes Mal gleich.

```
Händler --> prüfen --> Journal (Platte) --> Antwort und öffentlicher Kursticker
               |            |
               +--> Orderbuch im Speicher <-- nach einem Neustart neu aufgebaut
```

## Aufgabe

Tag 29 im DevMaxx-Adventskalender: [Order matching](https://www.devmaxx.dev/advent/day/29). In eigenen Worten:

- **Ausgangslage:** Eine neue Börse. Händler kommen nur, wenn sie schnell und gerecht ist.
- **Ziel:** Käufer und Verkäufer in der richtigen Reihenfolge zusammenbringen, ohne Ausnahme.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Gerecht | eine einzige Reihenfolge für alle; Warteschlange je Preis; Eröffnung mit einem gemeinsamen Kurs |
| Schnell | alles im Speicher, eine Entscheidung nach der anderen, Festplatte in Bündeln |
| Jedes Mal richtig | gleiche Eingaben ergeben immer das gleiche Ergebnis; bestätigt wird erst, was auf der Platte steht |

## Starten

```powershell
docker compose up --build
```

Eine Aktie anlegen, zwei Konten füllen und den Handel eröffnen. Preise stehen in Cent:

```powershell
$admin = "authorization: Bearer only-for-local-trials"
$json = "content-type: application/json"
curl.exe -X POST -H $admin -H $json -d "{\"symbol\":\"TANNE\",\"reference\":1000}" http://localhost:8080/admin/shares
curl.exe -X POST -H $admin -H $json -d "{\"id\":\"start\",\"account\":\"anna\",\"cash\":1000000}" http://localhost:8080/admin/deposits
curl.exe -X POST -H $admin -H $json -d "{\"id\":\"start\",\"account\":\"ben\",\"symbol\":\"TANNE\",\"shares\":100}" http://localhost:8080/admin/deposits
curl.exe -X POST -H $admin http://localhost:8080/admin/shares/TANNE/open
curl.exe -X POST -H $json -H "x-account: ben" -d "{\"id\":\"b1\",\"symbol\":\"TANNE\",\"side\":\"sell\",\"quantity\":50,\"price\":990}" http://localhost:8080/orders
curl.exe -X POST -H $json -H "x-account: anna" -d "{\"id\":\"a1\",\"symbol\":\"TANNE\",\"side\":\"buy\",\"quantity\":20,\"price\":1000}" http://localhost:8080/orders
curl.exe http://localhost:8080/shares/TANNE
```

Lastprobe: `npm run load`. Nur der Kern, ohne Netz: `npm run bench`. Aufräumen: `docker compose down -v`.

## Tests

```powershell
npm test
```

Braucht kein Docker und keine Pakete. Ein Test beendet das laufende Programm fünfmal hart unter Last und sucht danach jede bestätigte Order.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /orders` mit `x-account` `{"id", "symbol", "side", "quantity", "price", "now"}` | `201` mit dem Stand der Order; `200` gab es schon; `409` zu wenig Geld oder Aktien |
| `GET /orders/:nummer`, `DELETE /orders/:nummer`, `GET /account` | ansehen, zurückziehen, Kontostand |
| `GET /shares/:symbol` | Phase, letzter Kurs und die zehn besten Preise je Seite |
| `GET /shares/:symbol/feed` | erst das Buch, dann jede Änderung (Event-Stream) |
| `POST /admin/shares`, `POST /admin/shares/:symbol/open`, `POST /admin/deposits` | Aktie anlegen, Handel eröffnen, Geld oder Aktien einzahlen |
| `GET /admin/totals` | alles zusammengezählt; `wrong` muss 0 sein |

Ohne `price` wird sofort gehandelt, aber höchstens zehn Prozent vom letzten Kurs entfernt. Mit `now` verfällt, was nicht sofort klappt. `id` vergibt der Händler selbst, für jede Order eine neue.

## Entscheidungen

- **Einer nach dem anderen.** Eine Entscheidung dauert Mikrosekunden. Mehrere Kerne müssten sich ständig absprechen, wer zuerst da war, und wären damit langsamer.
- **Erst aufschreiben, dann antworten.** Jeder Befehl steht im Journal, bevor jemand davon erfährt. Das gilt auch für Abfragen und den Ticker: Niemand sieht etwas, das ein Absturz noch zurücknehmen könnte.
- **Die Platte bekommt Bündel.** Während sie schreibt, sammeln sich neue Befehle und gehen gemeinsam hinaus.
- **Der Kern kennt weder Uhr noch Zufall.** Deshalb ergibt dasselbe Journal immer denselben Stand, bis auf den Cent. So funktioniert der Neustart, und so ließe sich jeder Streit nachspielen.
- **Eine abgerissene letzte Zeile wird entfernt, ein Schaden mittendrin nicht.** Für die letzte hat niemand eine Bestätigung bekommen. Fehlt etwas in der Mitte, startet die Börse lieber gar nicht als mit falschen Kontoständen.
- **Eröffnung mit einem Preis für alle.** Vorher werden Orders nur gesammelt. Dann gilt der Kurs, zu dem die meisten Aktien den Besitzer wechseln. Wer eine Millisekunde schneller war, hat davon keinen besseren Preis.
- **Geld und Aktien werden mit der Order zurückgelegt.** Ein Handel kann deshalb nie an einem leeren Konto scheitern.
- **Keine Order ohne Grenze.** Sonst könnte eine einzige große Order das ganze Buch leerkaufen, zu jedem Preis.
- **Niemand handelt mit sich selbst.** Das würde nur Betrieb vortäuschen. Die ältere der beiden Orders wird gestrichen.
- **Zurückziehen ist billig.** Jede Order kennt ihre Nachbarn in der Schlange und wird ohne Suchen herausgenommen. An Börsen wird viel mehr zurückgezogen als gehandelt.

## Messung

Cloud-Rechner mit 4 Kernen, die Lastprobe läuft auf derselben Maschine.

| | Ergebnis |
| --- | --- |
| Kern allein, 500.000 Orders | 403.000 je Sekunde, p50 1,9 µs, p99 8,1 µs, längste 11,6 ms |
| Mit Journal, 1.000 gleichzeitig | 177.000 je Sekunde |
| Neustart aus dem Journal | 242.000 Befehle je Sekunde |
| Über HTTP, 100 Händler | 6.084 Orders je Sekunde, p50 11 ms, p99 29,7 ms |
| Eröffnung mit 2.000 gesammelten Orders | 8 ms |

Die Bremse ist HTTP, nicht der Kern. Echte Börsen nutzen dafür eigene, knappe Protokolle. Nach der Lastprobe fehlte kein Cent und keine Aktie.

## Grenzen

- Nur ein Rechner. Ist er weg, ruht der Handel. Der nächste Schritt wäre ein zweiter, der dasselbe Journal mitliest und übernehmen kann, mit der Vorsicht aus [Tag 20](../20-multi-region).
- Das Journal wächst für immer, und der Neustart dauert entsprechend länger. Regelmäßige Abbilder des Standes würden beides begrenzen.
- Erledigte Orders und benutzte `id`s bleiben im Speicher.
- Alle Aktien teilen sich einen Kern. Bei vielen würde man sie aufteilen, dann aber braucht das Geld einer Person eine Lösung über mehrere Kerne hinweg.
- Es gibt keine Schließung, keine Gebühren und keine Handelspause bei Kurssprüngen.
- `x-account` glaubt die Börse einfach. Eine Anmeldung fehlt.
- Der Test mit dem harten Beenden prüft einen Absturz des Programms. Einen Stromausfall kann er nicht nachstellen.

## Einstellungen

`WEB_PORT` (8080), `ADMIN_TOKEN` (nur für lokale Versuche voreingestellt). Für `npm start` zusätzlich `JOURNAL` (`data/journal`), `PORT`, `HOST`.
