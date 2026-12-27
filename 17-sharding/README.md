# Sharding

Die Datenbank passt auf keine Maschine mehr. Bestellungen liegen deshalb verteilt auf mehreren Postgres-Servern, und ein weiterer lässt sich dazunehmen, während die App läuft.

```
Client -> nginx -> App (3x) -> s0 | s1 | s2 | (s3 wartet)   Bestellungen, 256 Eimer
                     |
                     +-------> Verzeichnis (welcher Eimer liegt wo)
Umzug: node src/rebalance-main.ts s0,s1,s2,s3
```

## Aufgabe

Tag 17 im DevMaxx-Adventskalender: [Sharding](https://www.devmaxx.dev/advent/day/17). In eigenen Worten:

- **Ausgangslage:** Die Datenbank ist größer als die größte Maschine, die man kaufen kann.
- **Ziel:** Auf viele Maschinen verteilen, jede Abfrage findet ihre Daten schnell, und neue Maschinen kommen ohne Pause dazu.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Daten schnell finden | Kunde bestimmt den Eimer (Hash), das Verzeichnis nennt den Shard; die Bestellnummer enthält den Eimer |
| Maschinen ergänzen | nur Eimer ziehen um, nie einzelne Kunden; bei 3 auf 4 Shards ein Viertel der Daten |
| Ohne Pause | kopieren im Betrieb, je Eimer nur Millisekunden Schreibstopp |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe -X POST -H "content-type: application/json" -d "{\"customerId\":\"alice\",\"totalCents\":1999}" http://localhost:8080/orders
curl.exe http://localhost:8080/customers/alice/orders
curl.exe http://localhost:8080/shards
```

Lastprobe starten und währenddessen in einem zweiten Terminal den vierten Shard dazunehmen:

```powershell
npm run load -- http://localhost:8080
docker compose exec app node src/rebalance-main.ts s0,s1,s2,s3
```

Einen Shard wieder leeren geht genauso: ihn aus der Liste weglassen. Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres werden dann übersprungen.

## API

| Anfrage | Ergebnis | Fragt |
| --- | --- | --- |
| `POST /orders` `{"customerId", "totalCents"}` | `201` | einen Shard |
| `GET /orders/:id`, `POST /orders/:id/status` | Bestellung oder `404` | einen Shard |
| `GET /customers/:id/orders?limit=20` | Bestellungen eines Kunden | einen Shard |
| `GET /orders?limit=20` | neueste Bestellungen überhaupt | alle Shards |
| `GET /shards` | Eimer und Bestellungen je Shard | alle Shards |

## Entscheidungen

- **256 feste Eimer statt „Hash modulo Anzahl Shards“.** Mit Modulo würde ein vierter Shard drei Viertel aller Kunden umziehen lassen. Hier ändert sich nur die Zuordnung Eimer zu Shard, und `planMoves` zieht so wenige Eimer wie möglich um.
- **Nach Kunde verteilt.** Die häufigste Frage („meine Bestellungen“) trifft damit genau einen Shard. Der Preis steht in der Tabelle: „neueste Bestellungen überhaupt“ muss alle fragen und ist so langsam wie der langsamste.
- **Der Shard entscheidet, nicht die Karte im Router.** Jeder Shard kennt seine eigenen Eimer. Eine Instanz mit veralteter Karte wird dort abgewiesen, liest das Verzeichnis neu und versucht es beim richtigen.
- **Umzug eines Eimers:** Änderungen mitschreiben, kopieren, Rest nachholen, Eimer einfrieren, letzten Rest kopieren, Prüfsumme vergleichen, Verzeichnis ändern, beim alten abgeben, erst dann beim neuen aktivieren. Durch diese Reihenfolge gehört ein Eimer nie zwei Shards.
- **Kein Schreibvorgang rutscht durch.** Jeder hält bis zum Commit eine gemeinsame Sperre auf seinem Eimer. Das Einfrieren wartet auf diese Sperren. Es sind Advisory Locks, keine Zeilensperren mit `FOR SHARE`: Bei denen dürfen neue Schreiber einen wartenden Umzug immer wieder überholen, und ein viel benutzter Eimer käme nie weg.
- **Absturz mitten im Umzug.** Begonnene Umzüge stehen im Verzeichnis, der nächste Lauf beendet sie zuerst. Ein Test bricht nach jedem der sechs Schritte ab.

## Messung

30 Clients legen 25 Sekunden lang Bestellungen an, ändern und lesen sie. Nach etwa 8 Sekunden kam der vierte Shard dazu. Cloud-Rechner mit 4 Kernen, alle fünf Datenbanken auf einer Maschine; Aussagen über den Durchsatz mehrerer echter Maschinen folgen daraus nicht.

| | Ergebnis |
| --- | --- |
| Umzug | 64 Eimer in 3,9 s |
| Schreibstopp je Eimer | p50 23 ms, längster 72 ms |
| Anlegen p50 / p99 / längstes | 15,4 / 61,5 / 208 ms |
| Lesen p50 / p99 / längstes | 7,2 / 33,7 / 179 ms |
| Geprüfte Bestellungen | 15.685, keine falsch, keine fehlt, keine Anfrage gescheitert |

## Grenzen

- Ein einzelner riesiger Kunde lässt sich nicht teilen. Sein Eimer kann allein umziehen, mehr nicht.
- Stirbt der Umzug zwischen Einfrieren und Aktivieren, sind Schreibzugriffe auf diesen einen Eimer gesperrt (`503`), bis der Umzug noch einmal gestartet wird.
- Die Prüfsumme liest den ganzen Eimer, während er eingefroren ist. Der Schreibstopp wächst also mit seiner Größe: etwa 45 ms bei 200.000 Bestellungen, 0,3 bis 0,8 s bei 1,2 Millionen. Dauert die Prüfung länger als 10 s, bricht der Umzug ab und der Eimer bleibt benutzbar, wo er war. So große Eimer brauchen mehr Eimer von Anfang an oder eine Prüfsumme, die schon beim Kopieren entsteht.
- „Neueste Bestellungen überhaupt“ kann einen Eimer für die Millisekunden seiner Übergabe auslassen.
- Verteilt wird nach Anzahl der Eimer, nicht nach Größe oder Last.
- Das Verzeichnis ist eine einzelne Datenbank. Laufende Instanzen kommen ohne es aus, Neustarts und Umzüge nicht. Neue Shards brauchen einen Neustart mit erweitertem `SHARDS`.
- Transaktionen über zwei Kunden auf verschiedenen Shards gibt es nicht.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3). Für `npm start` zusätzlich `PORT`, `HOST`, `DATABASE_URL` (Verzeichnis), `SHARDS` (`name=url,...`, Pflicht), `ACTIVE` (Shards der ersten Verteilung).
