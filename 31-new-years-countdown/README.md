# Neujahrs-Countdown

Grußkarten, die sich genau um Mitternacht öffnen, in jeder Zeitzone zu ihrer eigenen. Der Trick: Um Mitternacht muss der Server fast nichts tun.

```
vorher:       Karte schreiben --> verschlüsselt in Postgres --> liegt längst auf dem Handy
Mitternacht:  Handy --> nginx: ein winziger Schlüssel für die ganze Zeitzone --> Handy öffnet die Karte
danach:       anstoßen, zurückschreiben --> App (3 Mal, sammelt) --> Postgres
```

## Aufgabe

Tag 31 im DevMaxx-Adventskalender: [New Year's countdown](https://www.devmaxx.dev/advent/day/31). In eigenen Worten:

- **Ausgangslage:** Eine App für Neujahrsgrüße. Es zählt eine einzige Nacht, und Mitternacht kommt Zeitzone für Zeitzone.
- **Ziel:** Bei jeder Welle stehen bleiben.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Alle in derselben Sekunde | Karten sind vorher da, um Mitternacht fehlt nur ein Schlüssel für alle aus dem Zwischenspeicher |
| Eine Welle nach der anderen | 37 Wellen in 26 Stunden, berechnet aus der Zeitzonen-Datenbank, mit halben Stunden und Sommerzeit |
| Nur diese eine Nacht | `/world` zeigt schon Tage vorher, wie viele Karten in welcher Welle aufgehen |
| Alle antworten gleichzeitig | Schreiben und Anstoßen werden gebündelt, und ein zweiter Versuch schadet nicht |

## Starten

```powershell
docker compose up --build
```

Dann http://localhost:8080 öffnen und eine Karte schreiben. Wer nicht bis Silvester warten will, macht sich seine eigene Mitternacht:

```powershell
$env:TRIAL = "1"
docker compose up --build -d
npm run load -- http://localhost:8080 3000 15   # 3.000 Personen, Mitternacht in 15 Sekunden
docker compose down -v
```

## Tests

```powershell
npm install
npm test                                                   # ohne Docker
docker compose --profile test run --rm --build test        # mit Postgres
```

## API

| Anfrage | Ergebnis |
| --- | --- |
| `PUT /cards/:id` `{"from", "text", "zone"}` | `201` neu, `200` gab es schon, `409` die `id` gehört zu einer anderen Karte |
| `GET /cards/:id` | `opensAt` und die verschlossene Karte, vor wie nach Mitternacht dieselbe Antwort |
| `GET /keys/:opensAt` | der Schlüssel dieser Welle, vorher `403` |
| `POST /cards/:id/clinks`, `GET /cards/:id/clinks` | anstoßen (erst nach dem Öffnen), Anzahl |
| `GET /world` | alle Wellen mit Uhrzeit, Orten und Zahl der Karten |
| `GET /now` | die Uhr, nach der sich alle richten |

Die `id` denkt sich der Browser aus: 144 Bit Zufall. Wer den Link hat, hat die Karte. Mit `TRIAL=1` geht statt `zone` auch `opensAt` (volle Sekunde in Millisekunden).

## Entscheidungen

- **Die Arbeit liegt vor Mitternacht.** Die verschlossene Karte darf jeder jederzeit laden, denn ohne Schlüssel ist sie nur Zeichensalat. So verteilt sich das Laden über Tage, und in der einen Sekunde reicht eine Antwort von 60 Byte.
- **Ein Schlüssel für die ganze Welle.** Er ist für alle gleich, deshalb antwortet nginx allein. Bei der App kommt er einmal an.
- **Der Schlüssel wird berechnet, nicht gespeichert.** Selbst wenn die Datenbank genau um Mitternacht ausfällt, gehen alle Karten auf, die schon geladen sind.
- **Auch das Nein wird zwischengespeichert, aber nur bis zur letzten Sekunde.** Ungeduldige belasten die App nicht, und um Punkt null ist das Nein abgelaufen.
- **Die Uhr des Servers zählt.** Handys gehen oft falsch. Die Seite fragt nach der Zeit und rechnet den Unterschied heraus. Eine vorgestellte Uhr bringt nichts, weil der Schlüssel erst um Mitternacht herausgeht.
- **Ein kleiner Zufall beim Fragen.** Wer gewartet hat, fragt innerhalb von zwei Sekunden, nicht alle im selben Augenblick. Bei Fehlern werden die Pausen länger und bei jedem anders.
- **Schreiben in Bündeln.** Während ein Bündel gespeichert wird, füllt sich das nächste. Tausend Mal Anstoßen auf dieselbe Karte wird zu einer einzigen Änderung.
- **Eine wiederholte Karte bleibt eine Karte.** Im überlasteten Mobilfunknetz gehen Antworten verloren. Der Browser schickt dieselbe `id` noch einmal.
- **Die Vorhersage gibt es geschenkt.** Jede Karte weiß, wann sie aufgeht. Vor den großen Wellen kann man also mehr Instanzen starten (`APPS=6`) und danach wieder weniger.
- **In der Datenbank steht kein Gruß im Klartext**, und die Länge ist aufgerundet, damit auch sie nichts verrät.

## Messung

Cloud-Rechner mit 4 Kernen, die Lastprobe läuft auf derselben Maschine. Eine Welle, alle warten schon:

| | 3.000 Personen | 5.000 Personen |
| --- | --- | --- |
| Karten geladen, vor Mitternacht | 1,0 s | 1,6 s |
| Erster Schlüssel nach Mitternacht | 19 ms | 27 ms |
| Gruß lesbar, p50 / letzter | 1,3 s / 2,2 s | 2,2 s / 4,0 s |
| Alle haben angestoßen und zurückgeschrieben | 2,5 s | 4,6 s |

Bis zu zwei Sekunden davon sind die absichtliche Pause. Der Rest ist vor allem die Lastprobe selbst: Ein einzelnes Programm spielt alle Personen. Wer während der Welle von 5.000 nebenher nach einem Schlüssel fragte, bekam ihn mit p50 1 ms und p99 10 ms. Jede Karte war richtig, jedes Anstoßen gezählt.

Mit gestoppter Datenbank: letztes Nein 1 ms vor, erster Schlüssel 2 ms nach Mitternacht. Von 5.694 Anfragen kamen zwei bei der App an.

Ab 5.000 Verbindungen auf einmal gab auf dem Testrechner die Port-Weiterleitung von Docker auf. Diese Werte sind deshalb direkt am nginx-Container gemessen.

## Grenzen

- Ein nginx und eine Postgres-Instanz. Für die ganze Welt gehört ein CDN davor. Karten und Schlüssel passen dafür, weil sie sich nie ändern. Nur das zwischengespeicherte Nein versteht jedes CDN anders.
- Wer seine Karte erst nach Mitternacht zum ersten Mal lädt, braucht die App und die Datenbank.
- Keine Benachrichtigung aufs Handy. Sie müsste vor Mitternacht verschickt werden und das Gerät dann selbst klingeln.
- Wer `CARD_SECRET` kennt, öffnet jede Karte vorher, also auch der Betreiber. Ändert es sich, geht keine alte Karte mehr auf.
- Der Schlüssel gilt für die ganze Welle. Geheim bleibt eine Karte danach nur durch ihren Link.
- Geht beim Anstoßen die Antwort verloren und man drückt noch einmal, zählt es doppelt. Für ein Prost ist das genau genug.
- Es gibt keine Bremse gegen massenhaft angelegte Karten und kein Löschen.
- Die Seite braucht HTTPS oder `localhost`, sonst erlaubt der Browser kein Entschlüsseln.
- Ändert ein Land kurz vor Neujahr seine Zeitzone, stimmt die Stunde für bereits geschriebene Karten nicht mehr.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3), `CARD_SECRET` (mindestens 32 Zeichen, nur für lokale Versuche voreingestellt), `TRIAL` (0).
