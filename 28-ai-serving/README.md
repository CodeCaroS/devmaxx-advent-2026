# KI-App betreiben

Ein Assistent, dessen Antworten sofort anfangen und dann gleichmäßig weiterlaufen, ohne für jede Person eine Grafikkarte zu kaufen.

**Eine echte GPU gibt es hier nicht.** Sie ist nachgebaut: Sie braucht Zeit, hat begrenzten Speicher und antwortet mit zusammengewürfelten Winterwörtern. Echt ist alles drumherum: Reihenfolge, Speicherverwaltung, Verteilung, Abbruch und Ausfall.

```
Browser <-- Wort für Wort -- nginx <-- App (2x) <-- GPU 1, 2, 3 (nachgebaut)
```

## Aufgabe

Tag 28 im DevMaxx-Adventskalender: [Serving an AI app](https://www.devmaxx.dev/advent/day/28). In eigenen Worten:

- **Ausgangslage:** Der Assistent ist plötzlich beliebt, und die Antworten lassen ewig auf sich warten.
- **Ziel:** Antworten fangen schnell an und stocken nicht, mit möglichst wenigen GPUs.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Schneller Anfang | freie Plätze sofort neu besetzen, gleiche Anfänge nur einmal lesen |
| Kein Stocken | lange Fragen in Stücken lesen, jedes Wort einzeln verschicken |
| Wenige GPUs | viele Antworten gemeinsam rechnen; wer weg ist, kostet nichts mehr |

## Starten

```powershell
docker compose up --build
```

Dann <http://localhost:8080> öffnen. Lastprobe: `npm run load`. Aufräumen: `docker compose down`.

Die fünf Betriebsarten im Vergleich, ohne Docker: `npm run compare`.

## Tests

```powershell
npm test
```

Braucht kein Docker und keine Pakete.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /chat` mit `x-user` `{"conversation", "messages", "maxTokens"}` | Antwort Wort für Wort als Event-Stream; `503` alles voll, `429` schon zwei Antworten offen |
| `GET /status` | was jede GPU gerade tut |

`messages` ist das ganze Gespräch, abwechselnd Mensch und Assistent.

## Was es bringt

100 Personen in 20 Sekunden, jede stellt drei Fragen, dazu ein paar sehr lange. **Eine** GPU, simulierte Zeit (`npm run compare`):

| | Erstes Wort p50 / p95 | Pause zwischen Wörtern p50 / p99,9 | Wörter je Sekunde | Alles fertig nach |
| --- | --- | --- | --- | --- |
| Eine Antwort nach der anderen | 173,3 s / 179,6 s | 10 ms / 10 ms | 91 | 544,5 s |
| Feste Gruppen von 16 | 21,6 s / 27,0 s | 11 ms / 12 ms | 476 | 104,1 s |
| Laufend nachfüllen | 10,3 s / 15,3 s | 12 ms / 676 ms | 624 | 78,3 s |
| ... Fragen in Stücken lesen | 9,9 s / 14,6 s | 12 ms / 61 ms | 660 | 75,3 s |
| ... Anfänge wiederverwenden | 3,2 s / 6,5 s | 13 ms / 61 ms | 846 | 58,0 s |

**Die Rechenzeiten sind ausgedacht** (10 ms je Schritt, 0,1 ms je Wort, Speicher für 32.768 Wörter). Verlässlich ist nur der Vergleich der Zeilen, nicht die Zahl selbst.

## Entscheidungen

- **Nach jedem Wort neu entscheiden.** Alle laufenden Antworten rücken zusammen um ein Wort vor. Ist eine fertig, bekommt die nächste sofort ihren Platz, statt auf die ganze Gruppe zu warten.
- **Schreiben geht vor Lesen.** Je Schritt sind höchstens 512 Wörter dran. Erst kommen die Antworten, die schon laufen, der Rest liest neue Fragen. So hält eine Frage mit 8.000 Wörtern niemanden auf.
- **Der Speicher ist die Grenze.** Zu jedem Wort muss sich die GPU etwas merken. Reicht der Platz nicht, muss die zuletzt gekommene Antwort zurück in die Schlange und rechnet später neu. Kein Wort geht verloren.
- **Gleiche Anfänge nur einmal.** Die Anweisungen an den Assistenten sind für alle gleich und stehen deshalb ganz vorn. Ein Gespräch geht außerdem möglichst zur selben GPU zurück, weil sie den Anfang noch kennt.
- **Aber nicht über Personen hinweg.** Sonst könnte jemand an der Geschwindigkeit erkennen, was andere gefragt haben. Geteilt werden nur die gemeinsamen Anweisungen.
- **Seite zu, Rechnung zu.** Bricht jemand ab, hört die GPU beim nächsten Wort auf.
- **Fällt eine GPU aus, schreibt eine andere weiter.** Sie bekommt die Frage und alles, was schon geschrieben ist.
- **Lieber gleich Nein sagen.** Sind alle Schlangen voll, kommt sofort `503` statt einer Minute Stille.
- **nginx darf nicht sammeln.** Mit der normalen Pufferung käme die Antwort am Stück statt Wort für Wort.

Die Regeln für Vorrang, Zurückstellen und Wiederverwenden folgen dem Vorbild von [vLLM](https://github.com/vllm-project/vllm/blob/v0.15.0/docs/configuration/optimization.md), einem verbreiteten Programm für echte GPUs.

## Messung

Lastprobe gegen den ganzen Aufbau mit drei nachgebauten GPUs, je Person drei Fragen, alle kommen innerhalb von 20 Sekunden. Cloud-Rechner mit 4 Kernen, alles auf einer Maschine.

| | 300 Personen | 150, dabei eine GPU abgeschossen | 1.000 Personen |
| --- | --- | --- | --- |
| Erstes Wort p50 / p99 | 77 / 311 ms | 58 / 201 ms | 1.419 / 2.588 ms |
| Pause zwischen Wörtern p50 / längste | 14 / 73 ms | 12 / 277 ms | 17 / 155 ms |
| Wörter je Sekunde | 3.168 | 1.725 | 4.687 |
| Antworten vollständig | 900 von 900 | 450 von 450 | 3.000 von 3.000 |
| Weggeschickt mit `503`, später dran | 0 | 0 | 6.817 Mal |

Bei 1.000 Personen reichen drei GPUs nicht. Wer angenommen wird, bekommt trotzdem eine flüssige Antwort.

## Grenzen

- Das Modell ist eine Attrappe. Mit einem echten gehört an die Stelle von `gpu.ts` ein Programm wie vLLM.
- Echte Modelle würfeln. Eine andere GPU schreibt dann zwar sinnvoll weiter, aber nicht dasselbe, was die erste geschrieben hätte.
- Weggeschickte müssen es selbst noch einmal versuchen, und wer Glück hat, kommt vor. Ein Warteraum wie an [Tag 9](../09-ticket-sale) wäre gerechter.
- Die Grenze von zwei Antworten je Person zählt jede App für sich. Und `x-user` glaubt die App einfach: Eine Anmeldung fehlt.
- Neue GPUs kommen nicht von selbst dazu. Ihre Adressen stehen fest in den Einstellungen.
- Gespräche liegen nur im Browser. Nach dem Neuladen sind sie weg.

## Einstellungen

`WEB_PORT` (8080), `APPS` (2), `MAX_WAITING` (32, Schlange je GPU), `PER_PERSON` (2). Für `npm start` zusätzlich `GPUS`, `PORT`, `HOST`; eine GPU startet mit `npm run gpu`.
