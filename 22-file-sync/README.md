# Dateisync

Ein Ordner, der auf allen Geräten gleich ist, wie bei Dropbox. Übertragen wird nur, was sich geändert hat, und wenn zwei Leute dieselbe Datei bearbeiten, bleiben beide Fassungen erhalten.

```
Gerät (Ordner + Merkzettel) --> nginx --> App (3x) --> Postgres (Fassungen, Reihenfolge)
                                                  --> Dateistücke, nach Inhalt benannt
```

## Aufgabe

Tag 22 im DevMaxx-Adventskalender: [File sync](https://www.devmaxx.dev/advent/day/22). In eigenen Worten:

- **Ausgangslage:** Leute arbeiten mit denselben Dateien auf mehreren Geräten, auch ohne Netz. Montagfrüh gehen alle Rechner gleichzeitig an.
- **Ziel:** So wenig wie möglich übertragen und nie eine Änderung verlieren.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Wenig übertragen | Dateien werden dort geteilt, wo der Inhalt es vorgibt; nur unbekannte Stücke reisen |
| Nichts verlieren | jede Änderung nennt die Fassung, auf der sie aufbaut; sonst Konfliktkopie |
| Montagmorgen | jedes Gerät fragt nur, was seit seiner letzten Änderungsnummer geschah |

## Starten

```powershell
docker compose up --build
```

Zwei „Geräte“ in zwei weiteren Terminals, danach in einem der Ordner eine Datei anlegen (braucht Node ab Version 24):

```powershell
npm install
npm run device -- ./laptop http://localhost:8080 ann laptop
npm run device -- ./handy http://localhost:8080 ann handy
```

Lastprobe mit einer großen Datei und fünf Geräten: `npm run load`. Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen. Einer lässt vier Geräte wild durcheinander schreiben und löschen und prüft, dass am Ende alle gleich sind und kein Text fehlt.

## API

`:konto` ist ein einfacher Name.

| Anfrage | Ergebnis |
| --- | --- |
| `POST /:konto/missing` `{"hashes"}` | welche Stücke der Server noch nicht hat |
| `PUT /:konto/chunks/:hash`, `GET …` | ein Stück ablegen oder holen, höchstens 1 MB |
| `POST /:konto/commit` `{"path", "base", "chunks", "deleted", "device"}` | `201` neue Fassung, `409` jemand war schneller, `422` Stücke fehlen |
| `GET /:konto/changes?after=0&wait=30` | was seitdem geschah; mit `wait` kommt die Antwort, sobald etwas geschieht |
| `GET /:konto/history?path=…` | alle Fassungen einer Datei |

## Entscheidungen

- **Der Inhalt bestimmt die Schnitte.** Bei festen Blöcken verschiebt ein eingefügtes Wort am Anfang alle folgenden. Hier wandern die Schnitte mit, und ein oder zwei Stücke sind neu. Ein Stück hat 64 KB bis 1 MB, meist um 300 KB.
- **Stücke heißen wie ihr Inhalt.** Kopierte und umbenannte Dateien kosten nichts. Server und Gerät rechnen den Namen nach, ein kaputtes Stück fällt also sofort auf.
- **Erst die Stücke, dann die Fassung.** Bricht das Hochladen ab, sieht niemand eine halbe Datei, und der nächste Versuch macht dort weiter.
- **Wer zuerst kommt, behält den Namen.** Die andere Fassung wird zu „Plan (Konflikt handy …)“ und reist ebenfalls zu allen. Ein Programm kann nicht wissen, welche richtig ist.
- **Ändern schlägt Löschen.** Eine Datei zu viel ist ärgerlich, eine verlorene ist schlimm.
- **Eine Nummer je Änderung und Konto.** Das Festschreiben läuft je Konto nacheinander. Deshalb kann ein Gerät mit einer einzigen Zahl sagen, was es schon kennt.
- **Keine Stücke über Konten hinweg teilen.** Das spart Platz, verrät aber, ob jemand anderes eine bestimmte Datei besitzt.
- **Dem Server nicht blind glauben.** Pfade, die aus dem Ordner hinausführen, lehnt auch das Gerät ab, ebenso Umwege über Verknüpfungen.
- **Eine Datei hält die anderen nicht auf.** Lässt sich eine Änderung nicht übernehmen, merkt das Gerät sie sich, macht mit den übrigen weiter und versucht es in der nächsten Runde erneut.
- **Datei hier, Ordner dort, gleicher Name:** Was im Weg steht, bekommt einen Konfliktnamen. So bleibt beides erhalten.

## Messung

200 MB große Datei, fünf Geräte, Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| Änderung | Gesendet | Geholt je Gerät |
| --- | --- | --- |
| Datei zum ersten Mal | 200 MB in 7,7 s | 200 MB in 6,2 s |
| 1 KB in der Mitte eingefügt | 0,8 MB in 0,8 s | 0,8 MB in 3,1 s |
| ganze Datei kopiert | 0 MB in 0,8 s | 0 MB in 3,1 s |
| 500 kleine Dateien | 0,44 MB in 6,1 s | 0,44 MB in 4,5 s |

## Grenzen

- Viele kleine Dateien reisen nacheinander, jede mit drei Anfragen. Bei Tausenden würde man sie bündeln.
- Alte Fassungen und Stücke bleiben für immer. Aufräumen gibt es nicht.
- Änderungen erkennt das Gerät an Zeit und Größe. Wer beides künstlich gleich lässt, wird übersehen.
- Zwischen der letzten Prüfung und dem Austauschen einer Datei liegen Millisekunden, in denen ein Programm noch schreiben könnte.
- Umbenennen ist Löschen und Neuanlegen. Leere Ordner, Rechte und Verknüpfungen reisen nicht mit.
- „Plan.txt“ und „plan.txt“ sind zwei Dateien. Unter Windows und auf dem Mac überschreibt die eine dort die andere.
- Die Stücke liegen auf einem Volume, das sich alle App-Instanzen teilen. Auf mehreren Rechnern gehört dort ein Objektspeicher hin.
- Keine Anmeldung und keine Verschlüsselung.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL` und `BLOB_DIR`.
