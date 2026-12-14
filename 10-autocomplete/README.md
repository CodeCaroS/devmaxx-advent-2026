# Autocomplete: Vorschläge bei jedem Tastendruck

Suchvorschläge erscheinen oft erst, wenn jemand fertig getippt hat. Hier kommen sie nach jedem Zeichen, ohne dass die Datenbank bei einer Anfrage mitarbeitet.

```
Browser -> nginx (Microcache) -> App (3x, je ein Präfix-Index im Speicher) -> Postgres (Suchzähler)
                                       ^ baut den Index im Hintergrund        ^ Stapel-Schreiben
```

## Aufgabe

Tag 10 im DevMaxx-Adventskalender: [Search autocomplete](https://www.devmaxx.dev/advent/day/10). In eigenen Worten:

- **Ausgangslage:** Das Suchfeld schlägt Begriffe vor, aber erst, wenn die Eingabe schon fertig ist.
- **Ziel:** Vorschläge, die mit jedem Tastendruck Schritt halten.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Schnell genug für jeden Tastendruck | Präfix-Index im Speicher jeder Instanz, keine Datenbankabfrage je Anfrage |
| Keine veralteten Vorschläge im Feld | Antworten zu älteren Tastendrücken werden verworfen |
| Sinnvolle Reihenfolge | Suchhäufigkeit, ältere Suchen zählen weniger |

## Starten

```powershell
docker compose up --build
```

In einem zweiten Terminal die Tabelle füllen (200.000 erzeugte Begriffe, gemessen: 1,2 s; ein früherer Lauf brauchte 2,7 s):

```powershell
docker compose --profile tools run --rm seed
```

Die Instanzen lesen die Tabelle alle 30 s neu; nach dem Seed erscheinen die Vorschläge also innerhalb einer halben Minute. Dann `http://localhost:8080/` öffnen.

Lastprobe: 100 tippende Nutzer, 20 s, 120 ms pro Taste. Jede Taste fragt Vorschläge ab, danach wird die Suche abgeschickt.

```powershell
npm run load -- http://127.0.0.1:8080 100 20 120
npm run bench          # Index ohne Datenbank: Bauzeit, Speicher, Abfragezeit für mehrere Varianten
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres werden dann übersprungen (32 Tests, davon 3 mit Postgres).

## API

| Anfrage | Ergebnis |
| --- | --- |
| `GET /api/suggest?q=...` | `200` mit `{"prefix": "...", "suggestions": [...]}`, höchstens 10 Einträge. `400` ohne `q` oder bei mehr als 64 Zeichen. `503` mit `Retry-After`, solange kein Index gebaut ist. Mit `ETag`; `If-None-Match` gibt `304`. |
| `POST /api/searches` mit `{"q": "..."}` | `204`, auch für Begriffe, die nicht gezählt werden (so lässt sich die Sperrliste nicht abtasten). `400` bei falschem Format, `413` über 1 KB. |
| `GET /`, `/app.js`, `/style.css` | die Suchseite; andere Pfade gibt es nicht |
| `GET /healthz` | `200`, sobald der erste Index steht |
| `GET /stats` | Index, Bauzeiten, Zähler, Speicher, Bearbeitungszeit je Instanz |

Cache-Header: Präfixe bis 3 Zeichen `public, max-age=10, s-maxage=10`, längere `private, max-age=10`. nginx speichert nur das Erste.

## Entscheidungen

- **Index: sortiertes Schlüsselfeld plus gespeicherte Top-10-Listen nur für breite Präfixe.** Ein Präfix ist ein Bereich im sortierten Feld (zwei Binärsuchen). Bereiche mit mehr als 64 Schlüsseln haben beim Bau eine fertige Top-10-Liste, kleinere werden beim Abruf durchsucht (höchstens 64 Einträge, kein Sortieren). Ein Trie mit Liste an jedem Knoten bräuchte viel mehr Speicher für nichts. Gemessen mit `npm run bench` (105.000 Begriffe, 122.000 Schlüssel, 20.000 Abfragen, eigener Rechner, Zahlen schwanken um etwa 30 %):

  | Variante | gespeicherte Listen | Heap | Abfrage p50 / p99 |
  | --- | --- | --- | --- |
  | Liste an jedem Präfix (`scan` 1) | 189.368 | +17,3 MB | 2,4 µs / 6,9 µs |
  | **ab 64 Schlüsseln (gewählt)** | 1.706 | +4,0 MB | 2,3 µs / 10,9 µs |
  | ab 512 Schlüsseln | 605 | +4,2 MB | 2,6 µs / 13,6 µs |
  | keine Listen, immer durchsuchen | 1 | +4,3 MB | 4,7 µs / 105 µs |
  | naiv: alles filtern, alles sortieren | | | 1.571 µs / 5.133 µs |

  Ein Test vergleicht den Index mit der naiven Version, für alle Präfixe jedes 300. Begriffs und für fünf `scan`-Werte.
- **Bauen ohne den Event-Loop zu blockieren.** Die Tabelle wird seitenweise gelesen (2.000 Zeilen, jede Seite ist ein `await`). Sortieren und Bereichsaufteilung laufen in Stücken von höchstens 4 ms, dazwischen gibt `setImmediate` den Loop frei. `Array.sort` lässt sich nicht unterbrechen, deshalb sortiert ein eigener Mergesort in Läufen zu 4.096. Ein Worker-Thread hätte die fertige Struktur zurückkopieren müssen, was die Hauptschleife an anderer Stelle blockiert (nicht gemessen). Gemessen: Bau 484 ms, längster Stillstand 29 ms. Am Stück ohne Pausen: 358 ms Bau, 356 ms Stillstand. Die längsten Pausen im Rest sind Garbage Collection (laut `--trace-gc` höchstens 9 ms) und auf der ausgelasteten Maschine Scheduling: In den Containern lagen sie während der Lastprobe bei 26 bis 115 ms, in einem Lauf bei 230 ms (alle neun Stacks liefen gleichzeitig).
- **Atomar tauschen.** Eine Variable zeigt auf den aktuellen Index. Anfragen sehen den alten oder den neuen, nie einen halben. Ein Test fragt 1.000 Mal während eines gesperrten Neubaus ab.
- **Ranking mit Zerfall.** Jeder Begriff hat einen Wert und den Zeitpunkt, zu dem er galt. Beim Schreiben gilt `neu = alt × 0,5^(Alter / Halbwertszeit) + Treffer`, beim Index-Bau wird derselbe Zerfall bis jetzt gerechnet. Halbwertszeit 72 h (Einstellung). Ein Begriff, der nicht mehr gesucht wird, sinkt von selbst; ein plötzlich beliebter überholt ältere, größere Zähler (Test mit festgesetzter Uhr).
- **Suchen sammeln, in Stapeln schreiben.** Jede Instanz zählt im Speicher, alle 5 s geht ein Stapel als eine Anweisung in die Tabelle, nach Begriff sortiert, damit zwei Instanzen Zeilen in gleicher Reihenfolge sperren (kein Deadlock; ein Test mit sechs parallelen Schreibern bestätigt es). Scheitert das Schreiben, bleiben die Zähler im Speicher. Anders als in Projekt 5 gibt es keine Stapel-ID: kam ein Stapel trotz Zeitüberschreitung doch an, zählt er doppelt. Für Beliebtheit ist das unerheblich, und die Maschinerie entfällt. Der Speicher ist begrenzt (50.000 Begriffe je Intervall), darüber wird verworfen und gezählt.
- **Mindestanzahl gegen private Eingaben.** Ein Begriff wird erst ab 5 Suchen vorgeschlagen. Dieselbe Person zählt je Begriff und Schreibintervall einmal (Hash mit Salt, nur im Speicher, nach dem Schreiben verworfen). Eingaben mit `@`, `://` oder langen Ziffernfolgen werden nie gespeichert, ebenso Begriffe unter 2 oder über 64 Zeichen. Begriffe unter der Mindestanzahl, die 30 Tage still blieben, löscht die App stündlich. Steuerzeichen (auch NUL, das Postgres nicht speichert) ersetzt die Normalisierung vor dem Schreiben durch Leerzeichen (Test).
- **Normalisierung.** NFKC, Kleinschreibung, Steuer- und Nullbreitenzeichen entfernt, Leerraum zusammengefasst. Gesucht wird ohne Akzente (`ß` wird `ss`). Ein Begriff mit Umlaut steht unter zwei Schlüsseln: `munchen` und `muenchen`. Beides, `munchen`, `muenchen` und `München`, findet `münchen`. In der Antwort steht der Begriff doppelt nie, auch wenn beide Schlüssel zum Präfix passen. Angezeigt wird die kleingeschriebene Form.
- **Sperrliste.** `blocklist.txt`, ein Wort oder eine Wendung je Zeile. Gesperrte Begriffe werden weder gezählt noch vorgeschlagen. Die Datei wird bei jedem Neubau neu gelesen, Änderungen brauchen keinen Neustart. Die Liste im Repository besteht nur aus Platzhaltern.
- **Cache: nginx und Browser.** Kurze Präfixe tippen viele Leute, sie bekommen `public, s-maxage=10` und liegen im nginx. Lange sind fast einmalig und `private`; nginx speichert `private` nicht, so entscheidet allein der Header der App. Der Cache-Schlüssel ist nur `q`, zusätzliche Parameter umgehen ihn nicht. `proxy_cache_lock` lässt bei einem Ansturm auf ein neues Präfix nur eine Anfrage zur App. Läuft ein Eintrag ab, liefert nginx die alte Antwort und holt die neue im Hintergrund (`STALE`, `UPDATING`). Gemessen in der Lastprobe: von 2.094 Anfragen mit höchstens 3 Zeichen kamen 1.526 als `HIT` und 174 als `STALE` aus dem Cache; über alle Anfragen sind es 11 % `HIT`, weil die meisten Tastendrücke lange Präfixe erzeugen.
- **Seite ohne Framework.** Entprellen 60 ms. Jeder Tastendruck erhöht einen Zähler; eine Antwort zu einem älteren Tastendruck wird verworfen, auch wenn `abort()` sie nicht mehr zurückholen konnte. `AbortController` bricht die veraltete Anfrage ab. Ein Cache je Präfix (30 s, 200 Einträge) beantwortet wiederholte Eingaben ohne Anfrage. Combobox nach WAI-ARIA Authoring Practices (Liste, manuelle Auswahl): Pfeiltasten mit Umlauf, Enter wählt, Escape schließt und danach leert, `aria-activedescendant`, `aria-expanded`, Statusmeldung mit `aria-live`. Kein `innerHTML`, nur `textContent`; dazu CSP `default-src 'none'`. Hell und dunkel über `prefers-color-scheme`.
- **Ausgabe sicher.** JSON mit `nosniff`, `<`, `>` und `&` zusätzlich als `\u003c` usw. maskiert. Ein gespeicherter Begriff `<script>` bleibt auch im falschen Kontext Text (Test).
- **Datenbank weg: der letzte Index bleibt.** Ein fehlgeschlagener Neubau ändert nichts, `lastError` in `/stats` zeigt den Fehler. Wer Suchen schickt, dem geht nichts verloren; sie bleiben im Speicher und werden nachgeschrieben, sobald die Datenbank zurück ist (geprüft). Die Tabelle wird beim ersten Zugriff angelegt, nicht beim Start. Eine Instanz, die ohne Datenbank startet, hört sofort zu, antwortet `503`, ist nicht gesund und versucht es jede Sekunde neu. nginx probiert dann die nächste Instanz (`proxy_next_upstream http_503`). Sind alle ohne Index, kommt ein `503` mit `Retry-After`, nicht nginx' `502`.
- **Postgres meldet sich zu früh.** Direkt nach dem ersten Start verweigerte die Datenbank noch Verbindungen, obwohl `pg_isready` schon `healthy` meldete (der Docker-Entrypoint startet erst einen Hilfsserver). Der Neuversuch jede Sekunde fängt das ab.
- **Zeitlimits.** Datenbank: 1 s Verbindungsaufbau, 5 s je Abfrage. nginx zur App: 1 s Verbindung, 3 s Antwort.
- **Stoppen.** Bei `SIGTERM` nimmt die App keine Verbindungen mehr an, lässt laufende Anfragen bis zu 3 s fertig werden, schreibt die gesammelten Suchen und beendet sich (geprüft: `Stopped, 0 terms not written`).

## Lastprobe

Alle Zahlen von diesem Rechner (Docker Desktop unter Windows, neun Stacks gleichzeitig, Prozessor zu etwa 85 % ausgelastet, Lastgenerator auf demselben Rechner). Sie zeigen die Größenordnung, nicht die Kapazität. Lauf: 100 Nutzer, 120 ms pro Taste (zufällig ±40 %), 20 s, 3 Instanzen, 105.000 vorgeschlagene Begriffe.

```
13404 Anfragen (654/s), keine Antwort außer 200, keine falsch passenden Vorschläge
alle Tastendrücke      p50 5,3 ms   p95 34,1 ms   p99 73,7 ms   max 519 ms
Präfix 1 bis 3 Zeichen p50 4,1 ms   p95 24,0 ms   p99 56,4 ms
Präfix ab 4 Zeichen    p50 5,5 ms   p95 35,5 ms   p99 75,0 ms
Bearbeitung in der App p50 0,17 ms  p99 3,9 bis 4,7 ms   (Zeit von Anfrage bis Antwort, ohne Netz)
je Instanz: Heap 50 bis 59 MB, RSS 182 bis 188 MB, Index-Bau 545 bis 642 ms
```

Weitere Läufe desselben Aufbaus lagen bei p50 6 bis 10 ms und p99 81 bis 118 ms, mit Spitzen bis 1,2 s. Der allererste Lauf, bei mehr fremder Last, kam auf p50 41 ms und p99 390 ms. Der Unterschied zwischen 0,17 ms in der App und mehreren ms beim Lastgenerator ist Docker-Netz, nginx und eine ausgelastete Maschine, nicht der Index. Ein Nutzer allein: p50 13 ms.

Absichtlich gestört (jeweils beobachtet):

- **Eine Instanz beendet** (`docker kill`): 200 von 200 Anfragen blieben `200`.
- **Datenbank gestoppt:** Vorschläge laufen weiter, `lastError` füllt sich, eine abgeschickte Suche kam nach dem Start der Datenbank an.
- **Alle Instanzen bei gestoppter Datenbank neu gestartet:** `503` mit `Retry-After`. Nach dem Start der Datenbank wieder `200` innerhalb von 12 s.
- Bei einer ersten Fassung der nginx-Konfiguration kam in diesem Fall `502` (58 von 60); die Konfiguration übersetzt es jetzt in `503`.

## Grenzen

- **Keine Tippfehlertoleranz.** `muenchne` findet nichts. Brauchbar wäre ein Index über Trigramme oder eine Levenshtein-Suche im Bereich der Treffer; das wäre ein zweiter Index und mehr Speicher.
- **Die Mindestanzahl ist kein Datenschutz-Beweis.** Dieselbe Person wird je Instanz und Intervall einmal gezählt, bei 3 Instanzen also bis zu 3 Mal in 5 s (geprüft: 7 Anfragen mit derselben Adresse ergaben 3 Treffer). Ohne Kennung des Nutzers lässt sich "mehrere verschiedene Personen" nicht garantieren. Für echte k-Anonymität braucht es eine Sitzungs-ID oder Zählung in Redis.
- **Eine Instanz, die ohne Datenbank neu startet, hat nichts anzubieten.** Ein Abbild des Index auf der Platte oder in Redis würde das beheben.
- **Instanzen können kurz verschieden antworten.** Jede baut alle 30 s für sich; ein neuer Begriff erscheint bis zu 30 s später, nginx und Browser verlängern das um bis zu 10 s je.
- **Der Bau liest die ganze Tabelle.** Bei Millionen Begriffen wäre ein inkrementeller Bau oder ein Index nur über die oberen Ränge nötig. Bei 105.000 Begriffen dauert er rund 0,5 s.
- **Kein Rate-Limit** für `/api/searches` und `/api/suggest`; vor dem Betrieb ergänzen, siehe Projekt 2. Ein Angreifer mit vielen Adressen kann Begriffe aufblähen, bis die Mindestanzahl erreicht ist.
- **Angezeigt wird kleingeschrieben.** Die Groß- und Kleinschreibung der Eingabe geht verloren ("iPhone" wird "iphone").
- **Sprache:** Nur das deutsche Umlautverfahren (`ä` ist `ae`). Andere Sprachen finden unter der Form ohne Akzent.
- **Browser:** Die Seite wurde von Hand in Chromium geprüft (dunkel und hell, Pfeiltasten, Enter, Escape). Mit einem Screenreader nicht getestet. Der Lastgenerator tippt, ruft aber keine Seite auf.
- Zugangsdaten für Postgres nur für lokale Versuche.

## Einstellungen

`APPS` (3), `WEB_PORT` (8080), `MIN_COUNT` (5), `HALF_LIFE_HOURS` (72), `REBUILD_MS` (30000). Zusätzlich für `npm start`: `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `FLUSH_MS` (5000), `CACHE_SECONDS` (10), `BLOCKLIST_FILE`.
