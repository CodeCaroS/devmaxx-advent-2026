# Gemeinsame Dokumente

Viele Leute tippen gleichzeitig im selben Text. Jeder sieht die eigenen Buchstaben sofort, auch offline, und am Ende haben alle Kopien denselben Inhalt.

```
Browser <-WebSocket-> nginx <-> App (3x) <-> Postgres (Protokoll aller Änderungen)
                                  ^               |
                                  +---- NOTIFY ---+   „Dokument X hat Neues“
```

## Aufgabe

Tag 18 im DevMaxx-Adventskalender: [Collaborative docs](https://www.devmaxx.dev/advent/day/18). In eigenen Worten:

- **Ausgangslage:** In der Dokumente-App kann immer nur eine Person schreiben, alle anderen warten.
- **Ziel:** Viele tippen gleichzeitig, und jede Kopie endet gleich.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Gleichzeitig tippen | jede Änderung gilt sofort lokal, der Server wird nicht erst gefragt |
| Alle Kopien gleich | CRDT: „füge nach diesem Zeichen ein“ statt „an Position 17“ |
| Nichts geht verloren | Änderungen bleiben beim Client, bis sie gespeichert zurückkommen; doppelte erkennt die Datenbank |

## Starten

```powershell
docker compose up --build
```

Dann <http://localhost:8080/#notizen> in zwei Fenstern öffnen und in beiden tippen. Der Teil nach `#` ist der Name des Dokuments. Mit `docker compose stop lb` lässt sich eine Offline-Phase ausprobieren.

Lastprobe: 40 Leute tippen 20 Sekunden lang wild in einem Dokument.

```powershell
npm run load -- http://localhost:8080
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests mit Postgres werden dann übersprungen. Der wichtigste Test spielt 200 zufällige Schreibverläufe mit vier Leuten durch, liefert alles in zufälliger Reihenfolge und teils doppelt aus und vergleicht die Texte.

## Protokoll

WebSocket unter `/ws`, JSON.

| Client an Server | Wirkung |
| --- | --- |
| `{"t":"join","doc","site","since"}` | Dokument öffnen. `since: 0` liefert den ganzen Stand, sonst nur das Neue |
| `{"t":"ops","n","ops"}` | bis zu 500 Änderungen, `n` zählt je Gerät hoch |

| Server an Client | Bedeutung |
| --- | --- |
| `init` | Stand als Liste aller Zeichen |
| `batches` | gespeicherte Änderungen in Reihenfolge; die eigenen darin sind die Bestätigung |
| `ready` | ab jetzt live |

Eine Änderung ist `{"t":"i","id","after","ch"}` (einfügen) oder `{"t":"d","id"}` (löschen).

## Entscheidungen

- **CRDT selbst geschrieben (RGA), rund 100 Zeilen.** Jedes Zeichen hat eine Nummer `zähler.gerät`. Fügen zwei an derselben Stelle ein, steht die höhere Nummer vorn, auf jeder Kopie. Ganze Wörter bleiben dabei zusammen. Für ein echtes Produkt würde ich Yjs nehmen; hier ging es ums Verstehen.
- **Gelöschte Zeichen bleiben als Grabstein.** Jemand könnte gerade dahinter einfügen.
- **Derselbe Code im Browser und auf dem Server.** Node entfernt die Typen aus `crdt.ts` und `session.ts` und liefert sie aus. So können die beiden Seiten nicht verschieden rechnen, und ein Build-Schritt entfällt.
- **Das Protokoll in Postgres ist das Dokument.** Die Nummern je Dokument haben keine Lücken, weil die Zeile des Dokuments bis zum Commit gesperrt ist. „Gib mir alles nach 812“ ist deshalb vollständig.
- **`NOTIFY` als Klingel, nicht als Bote.** Die Nachricht enthält nur den Namen, geholt wird aus dem Protokoll. Verpasst eine Instanz eine Nachricht, holt sie beim nächsten Mal einfach mehr. Redis ist nicht nötig.
- **Schnappschuss alle 500 Einträge**, damit das Öffnen eines langen Dokuments nicht das ganze Protokoll abspielt.
- **Der Server prüft jede Änderung:** gehört die Nummer dem Absender, gibt es das Zeichen davor, ist der Zähler plausibel. Eine kaputte Änderung im Protokoll wäre für alle kaputt.
- **Die Schreibmarke hängt an einem Zeichen**, nicht an einer Position. Tippt jemand weiter oben, springt sie nicht.

## Messung

40 Leute, je etwa vier Anschläge pro Sekunde, eine App-Instanz wurde mitten im Lauf hart beendet. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| | Ergebnis |
| --- | --- |
| Änderungen / Zustellungen | 3.203 / 124.917 |
| Anschlag bis zum anderen Bildschirm | p50 5 ms, p99 551 ms (enthält 13 neu aufgebaute Verbindungen) |
| Kopien am Ende | alle 40 gleich, keine Änderung verloren |

## Grenzen

- Keine Anmeldung: Wer den Namen kennt, kann schreiben. Nur reiner Text, keine Schreibmarken der anderen.
- Grabsteine und Protokoll werden nie aufgeräumt. Dafür müsste der Server wissen, dass kein Gerät mehr einen alten Stand hat.
- Offline Getipptes lebt nur im geöffneten Tab. Wer ihn schließt, bekommt eine Warnung, danach ist es weg.
- Ein Dokument wird beim Öffnen in einer Nachricht geschickt, mit allen Grabsteinen. Bei 200.000 je getippten Zeichen sind das über 5 MB.
- Bewegungen zwischen Zeichen laufen durch die ganze Liste. Bis zu einigen zehntausend Zeichen reicht das, für Bücher nicht.
- Alle Änderungen eines Dokuments stehen vor derselben Zeile an. Für ein Dokument mit Hunderten gleichzeitig Tippenden ist das die Grenze.
- `stripTypeScriptTypes` ist in Node noch als experimentell markiert.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL`.
