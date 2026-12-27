# Zwei Regionen

Die App lief in einer einzigen Cloud-Region, und die war vier Stunden weg. Jetzt gibt es zwei. Fällt eine aus, übernimmt die andere nach wenigen Sekunden von selbst.

```
               +-> App EU --+--> Postgres EU ---Replikation---> Postgres US <--+-- App US <-+
Client -> nginx                      \                              /                        |
               +---------------------- \ ---------- Zeuge ------- / -------------------------+
                                         „Wer ist zuständig, und bis wann?“
```

## Aufgabe

Tag 20 im DevMaxx-Adventskalender: [Multi-region](https://www.devmaxx.dev/advent/day/20). In eigenen Worten:

- **Ausgangslage:** Alles läuft in einer Region. Ihr Ausfall hat das ganze Produkt mitgenommen.
- **Ziel:** Eine zweite Region, sodass man jede von beiden verlieren kann, ohne viel Zeit oder Daten zu verlieren.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Wenig Ausfallzeit | Zuständigkeit auf Zeit (5 Sekunden); läuft sie ab, übernimmt die andere Region |
| Wenig Datenverlust | laufende Replikation von Postgres; verloren gehen kann nur, was noch unterwegs war |
| Nie zwei Chefs | ein Zeuge an einem dritten Ort vergibt die Zuständigkeit, die alte Region hört von selbst auf |

## Starten

```powershell
docker compose up --build
```

```powershell
curl.exe http://localhost:8080/status
curl.exe -X POST -H "content-type: application/json" -d "{\"id\":\"11111111-1111-4111-8111-111111111111\",\"item\":\"Buch\"}" http://localhost:8080/orders
```

Lastprobe starten und in einem zweiten Terminal die Region EU abschalten:

```powershell
npm run load -- http://localhost:8080
docker compose kill app-eu db-eu
```

Danach zurückholen. EU kommt als Kopie von US wieder, der Wechsel zurück ist geplant und verliert nichts:

```powershell
docker compose start db-eu app-eu
docker compose exec app-us node src/handover.ts eu
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Der Integrationstest spielt mit echten Datenbanken durch: Ausfall, Übernahme, Rückkehr als Kopie, geplanter Wechsel zurück unter Last. Ohne Docker läuft mit `npm test` nur die Entscheidungslogik.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /orders` `{"id", "item"}` | `201` mit Region und Epoche; `503`, wenn gerade niemand zuständig ist. Dieselbe `id` noch einmal zu schicken ist ungefährlich |
| `GET /orders/:id` | aus der Datenbank der antwortenden Region, kann einen Moment hinterherhinken |
| `GET /status` | wer antwortet, wer zuständig ist, Rolle der Datenbank, Rückstand in Bytes |

## Entscheidungen

- **Eine Region schreibt, beide lesen.** Schreiben in beiden Regionen würde Konflikte bedeuten, die man für jede Tabelle einzeln lösen muss. Für „eine Region darf ausfallen“ ist das nicht nötig.
- **Ein Zeuge an einem dritten Ort.** Mit nur zwei Orten kann keiner unterscheiden, ob der andere tot ist oder nur die Leitung. Der Zeuge speichert eine einzige Zeile: wer zuständig ist, bis wann, zum wievielten Mal.
- **Die alte Region hört zuerst auf.** Sie rechnet ihre Frist ab dem Moment vor der Verlängerung, mit der eigenen gleichmäßigen Uhr. Die neue wartet, bis die Frist beim Zeugen abgelaufen ist. Dazwischen schreibt niemand; das ist die Ausfallzeit.
- **Nach dem Commit noch einmal prüfen.** Ist die Frist während des Schreibens abgelaufen, antwortet die App mit `503` statt mit „gespeichert“.
- **Die Entscheidung ist eine reine Funktion** (`decide.ts`), ohne Uhr und Verbindung. Ein Test geht alle Kombinationen durch.
- **Eine zurückkehrende Region wird neu kopiert.** Sie könnte Bestellungen haben, die nie angekommen sind, und dürfte der neuen Zeitlinie so nicht folgen. Der alte Datenordner bleibt als `docker.old` bis zum nächsten Mal liegen. War die Region nur abgeschnitten, bemerkt ihr Startskript den Wechsel und startet sie als Kopie neu.
- **Geplanter Wechsel ohne Verlust.** Alle hören auf zu schreiben, die neue Region wartet auf das letzte Byte und übernimmt dann. Hängt sie mehr als 16 MB zurück, beginnt der Wechsel gar nicht erst. Klappt er nicht binnen 10 Sekunden, bricht die alte Region ihn ab und schreibt weiter.
- **Asynchrone Replikation.** Synchron ginge nichts verloren, aber mit nur zwei Datenbanken stünde beim Ausfall einer davon das Schreiben still. Genau das sollte nicht mehr passieren. Mit einer dritten Kopie wäre synchron die bessere Wahl.

## Messung

20 Clients bestellen 40 Sekunden lang. Nach 8 Sekunden wurden App und Datenbank in EU hart beendet, nach 22 Sekunden wieder gestartet, danach geplant zurückgewechselt. Cloud-Rechner mit 4 Kernen, beide „Regionen“ auf einer Maschine, also ohne echte Entfernung.

| | Ergebnis |
| --- | --- |
| Bestätigte Bestellungen | 26.148 (EU 8.687, US 17.461) |
| Längste Zeit ohne Bestellung | 5,1 s |
| Geplanter Wechsel | 5,0 s |
| Bestätigt, aber verloren | 0 |

Die 0 ist kein Versprechen: Hier brauchte die Replikation kaum Zeit. Zwischen zwei Kontinenten sind Bestellungen der letzten Zehntelsekunden in Gefahr.

## Grenzen

- Fällt der Zeuge aus, kann nach 5 Sekunden keine Region mehr schreiben. In echt wären das drei oder fünf Zeugen (etcd, Consul).
- nginx steht für die weltweite Verteilung und ist hier selbst ein einzelner Punkt. Echte DNS-Umstellungen dauern zusätzlich.
- War eine Region sehr lange weg, reichen die aufgehobenen 1 GB Protokoll nicht, und eine Kopie holt nicht mehr auf. Dann hilft nur, ihren Datenträger zu leeren und neu zu starten.
- Verliert die zuständige Region ihren Datenträger, startet sie absichtlich nicht leer, sondern wartet auf einen Menschen. Ob es schon Daten gab, merkt sich der Zeuge.
- Wer direkt nach dem Bestellen in der anderen Region liest, sieht die Bestellung womöglich noch nicht.
- Jeder darf `POST /orders` aufrufen, und der Datenbankbenutzer der App hat alle Rechte.

## Einstellungen

`WEB_PORT` (8080), `LEASE_MS` (5000: kürzer heißt schneller umschalten, aber auch bei kleinen Störungen). Für `npm start` zusätzlich `REGION`, `EU_URL`, `US_URL`, `WITNESS_URL` (alle Pflicht), `PORT`, `HOST`.
