# Design-Review

Prüft acht Entwürfe, bevor sie gebaut werden. Ein kleines Programm probiert jede Reihenfolge aus, in der die Schritte passieren können, und einen Absturz an jeder Stelle. Findet es einen Fehler, erzählt es den kürzesten Weg dorthin.

```
Entwurf (wer tut was, Schritt für Schritt) --> alle Reihenfolgen --> Fehler und wie man hinkommt
        + was immer gelten muss                 und Abstürze     --> oder: gilt in jedem Zustand
```

## Aufgabe

Tag 30 im DevMaxx-Adventskalender: [Design review](https://www.devmaxx.dev/advent/day/30). In eigenen Worten:

- **Ausgangslage:** Vor den Feiertagen sollen noch acht Entwürfe live gehen. Du entscheidest, ob sie gut genug sind.
- **Ziel:** Die Schwachstelle finden, bevor es die Nutzer tun.

Die acht Entwürfe hier habe ich selbst gewählt, es sind nicht die aus dem Kalender. Jeder hat einen Fehler, der oft gebaut wird und in keinem gewöhnlichen Test auffällt.

| Entwurf | Schwachstelle | So hält es |
| --- | --- | --- |
| 1. Gefällt-mir-Zähler | lesen, eins dazu, zurückschreiben: Ein Herz geht verloren | die Datenbank zählt selbst |
| 2. Wunschname | erst nachsehen, dann anlegen: Zwei bekommen denselben | `UNIQUE` entscheidet |
| 3. Zwischenspeicher | ein langsamer Leser legt den alten Preis nach dem Löschen zurück | Nummer der letzten Löschung merken |
| 4. Bestellung und Mail | Absturz zwischen Speichern und Melden | Meldung in derselben Transaktion ablegen |
| 5. Bezahlen | die Antwort geht verloren, der Kunde zahlt doppelt | derselbe Schlüssel bei jedem Versuch |
| 6. Sperre mit Ablaufzeit | wer kurz stockt, überschreibt danach Neueres | Nummer je Sperre, der Speicher lehnt ältere ab |
| 7. Treuepunkte | Absturz vor oder nach dem Abhaken: keine oder doppelte Punkte | Vermerk und Punkte in einer Transaktion |
| 8. Spalte umbenennen | alte und neue Version laufen gleichzeitig | in kleinen Schritten, erst beides schreiben |

## Starten

```powershell
npm start          # alle acht
npm start -- 6     # nur einer
```

So sieht ein Befund aus:

```
✗ Direkt vor dem Schreiben nachsehen, ob die Sperre noch gilt
  1. Worker A: nimmt die Sperre
  2. Worker A: sieht nach: Die Sperre gehört noch ihm
  3. Zeit: die Sperre läuft ab, weil ihr Besitzer gerade stockt
  4. Worker B: nimmt die Sperre
  5. Worker B: sieht nach: Die Sperre gehört noch ihm
  6. Worker B: schreibt die Datei
  7. Worker A: schreibt die Datei
  => Worker A überschreibt das neuere Ergebnis von Worker B
```

## Tests

```powershell
npm test
```

Braucht kein Docker und keine Pakete. Geprüft wird auch das Werkzeug selbst, etwa ob es bei drei mal zwei Schritten wirklich alle 90 Reihenfolgen durchgeht.

## Einen eigenen Entwurf prüfen

In `src/designs.ts` eintragen: wie es anfängt, wer welche Schritte tut und was nie sein darf.

```ts
const design: Design<{ likes: number; memory: Record<string, number> }> = {
  start: { likes: 0, memory: {} },
  actors: ['A', 'B'].map((me) => ({
    name: me,
    steps: [
      { name: 'liest', run: (d) => void (d.memory[me] = d.likes) },
      { name: 'schreibt', run: (d) => void (d.likes = d.memory[me] + 1) },
    ],
  })),
  atTheEnd: (d) => d.likes !== 2 && `nur ${d.likes} gezählt`,
};
```

Ein Schritt ist, was ohne Unterbrechung passiert: eine SQL-Anweisung, eine Transaktion, eine Anfrage. `crash` lässt jemanden zwischen zwei Schritten ausfallen, `kind: 'chance'` ist etwas, das passieren kann, aber nicht muss.

## Entscheidungen

- **Alle Reihenfolgen statt vieler Versuche.** Solche Fehler brauchen Bruchteile einer Sekunde an der falschen Stelle. Ein Test mit tausend Durchläufen kann trotzdem immer die harmlose Reihenfolge sehen.
- **Der kürzeste Weg zuerst.** Gesucht wird in Runden: alles nach einem Schritt, dann nach zweien. Die erste Geschichte ist deshalb auch die kürzeste und lässt sich im Review vorlesen.
- **Gleiche Zustände nur einmal.** Verschiedene Wege führen oft zum selben Stand. Das hält die Suche klein.
- **Auch die naheliegende Reparatur wird geprüft.** Bei sechs der acht Entwürfe steht deshalb ein zweiter Versuch dabei, der ebenfalls durchfällt, zum Beispiel die Schritte einfach zu vertauschen.
- **Warten ohne Ende ist auch ein Fehler.** Bleibt jemand stehen, der fertig werden müsste, meldet das Programm das.

## Messung

Alle 22 Varianten zusammen brauchen wenige Millisekunden. Die größte hat 71 Zustände.

## Grenzen

- Geprüft wird der Entwurf, nicht der Code. Ist im Code ein Schritt in Wahrheit zwei, sieht das Programm es nicht.
- „Kein Fehler“ gilt für genau diese Beteiligten: zwei Anfragen, ein Absturz. Ein Fehler, der erst mit drei auftritt, bliebe verborgen.
- Es geht um Reihenfolge und Ausfälle. Ob ein Entwurf schnell genug, bezahlbar oder sicher ist, muss weiterhin ein Mensch beurteilen.
- Jeder zusätzliche Schritt vervielfacht die Zustände. Bei 200.000 bricht die Suche ab. Für große Entwürfe gibt es ausgewachsene Werkzeuge wie [TLA+](https://lamport.azurewebsites.net/tla/tla.html).
