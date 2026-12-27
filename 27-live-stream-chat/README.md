# Livestream-Chat

Der Chat neben einem großen Livestream. Jede Nachricht erreicht jede zuschauende Person innerhalb von etwa zwei Sekunden, auch wenn mittendrin ein Server ausfällt.

```
Browser <--WebSocket--> nginx --> App (3x) <--> Redis: ein Protokoll je Raum
                                  bündelt alle 0,1 s, ein Paket für alle
```

## Aufgabe

Tag 27 im DevMaxx-Adventskalender: [Live-stream chat](https://www.devmaxx.dev/advent/day/27). In eigenen Worten:

- **Ausgangslage:** Sehr viele schauen zu, viele schreiben gleichzeitig.
- **Ziel:** Jede Nachricht kommt bei allen an, in höchstens etwa zwei Sekunden.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Bei allen | jede App liest das ganze Protokoll und verteilt es an ihre Zuschauer |
| Schnell | Nachrichten werden gebündelt und nur einmal verpackt, nicht einmal je Person |
| Jede Nachricht | jeder Browser kennt seine Stelle im Protokoll und bekommt nach einer Lücke genau das Fehlende |

## Starten

```powershell
docker compose up --build
```

Zwei Fenster öffnen: <http://localhost:8080/?user=Mia> und <http://localhost:8080/?user=Tom>. Die Lastprobe mit 3.000 Personen, und dabei in einem zweiten Terminal eine App abschießen:

```powershell
npm run load
docker kill -s KILL advent27-live-stream-chat-app-1
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Redis werden dann übersprungen. Einer lässt zwölf Personen ständig zwischen zwei Servern wechseln, während 500 Nachrichten laufen, und prüft, dass niemand eine verpasst oder doppelt sieht.

## API

WebSocket `/ws?room=stream&user=Mia`, nach einer Unterbrechung zusätzlich `&after=<position>`.

| Richtung | Nachricht |
| --- | --- |
| hin | `{"key", "text"}`, der Schlüssel macht das Wiederholen ungefährlich |
| zurück | `{"stored": key}` oder `{"refused": key, "reason", "waitMs"}` mit `too-fast`, `busy` oder `banned` |
| zurück | `{"position", "events"}`, ein Bündel aus Nachrichten, `removed` und `banned`; `missed: true`, wenn Älteres fehlt |

Moderation mit `Authorization: Bearer <MOD_TOKEN>`: `DELETE /rooms/:raum/messages/:id` und `POST /rooms/:raum/bans` `{"user"}`.

## Entscheidungen

- **Protokoll statt Zuruf.** Bei Pub/Sub ist eine Nachricht weg, wenn gerade niemand zuhört. Aus dem Protokoll liest jede App dort weiter, wo sie war, auch nach einem Verbindungsabbruch zu Redis.
- **Bündeln.** Alle Zehntelsekunde geht ein Paket hinaus. Mehr Nachrichten machen das Paket größer, aber nicht mehr Pakete. Diese Zehntelsekunde ist der Preis.
- **Die Stelle im Protokoll reicht zum Weitermachen,** und zwar bei jeder App. Eine kann der anderen kurz voraus sein. Dann bekommt die Person vom nächsten Bündel nur den Teil, den sie noch nicht kennt.
- **Wer nicht mitkommt, wird getrennt.** Sonst wächst der Speicher der App für ein einziges schlechtes Handynetz. Der Browser verbindet sich neu und holt den Rest.
- **Nicht alle gleichzeitig zurück.** Nach einem Ausfall warten die Browser zufällig lange. Sonst fällt der nächste Server auch um.
- **Löschen ist auch ein Ereignis.** So verschwindet eine Nachricht bei allen, auch bei denen, die gerade weg waren.
- **Doppelt gesendet, einmal gezeigt.** Jede Nachricht hat einen Schlüssel, den Redis eine Stunde kennt. War ein Browser länger weg, schickt er Unbestätigtes nicht noch einmal, sondern sagt es.
- **Langsamer Modus je Verbindung:** drei Nachrichten am Stück, dann eine je Sekunde.

## Messung

Cloud-Rechner mit 4 Kernen, alles auf einer Maschine, die 3.000 Personen auch.

| | 3.000 Personen, 100 Nachrichten/s | 1.000 Personen, 50/s, dazu eine App abgeschossen |
| --- | --- | --- |
| Zustellungen je Sekunde | 300.000 | 50.000 |
| Verbindungen neu aufgebaut | 600 | 544 |
| Vom Senden bis zum Sehen | p50 86 ms, p99 186 ms, längste 968 ms | p50 64 ms, p99 689 ms, längste 1.402 ms |
| Alle Nachrichten, einmal und in Reihenfolge | 3.000 von 3.000 | 1.000 von 1.000 |

Die Zeiten gelten für verbundene Personen, gemessen bei jeder zwanzigsten. Wer die Verbindung verliert, bekommt das Verpasste beim Wiederkommen, nach höchstens etwa einer Sekunde Pause.

## Grenzen

- Kein Mensch kann hunderte Nachrichten je Sekunde lesen. Große Dienste zeigen ab einer bestimmten Menge nur noch eine Auswahl. Hier war „jede Nachricht“ gefragt.
- Bei sehr vielen Zuschauern reichen drei Apps nicht. Mehr Apps helfen direkt, weil Redis nur je App einmal liefert.
- Ein Raum hängt an einer einzigen Redis. Stürzt sie hart ab, kann die letzte Sekunde fehlen.
- Redis behält je Raum etwa 20.000 Nachrichten und höchstens einen Tag nach der letzten.
- Namen sind frei wählbar. Ohne Anmeldung kann sich jeder als jemand anderes ausgeben und eine Sperre umgehen. Auch der langsame Modus gilt nur je Verbindung.
- Schimpfwörter filtert niemand.

## Einstellungen

`WEB_PORT` (8080), `APPS` (3), `MOD_TOKEN` (nur für lokale Versuche voreingestellt), `SLOW_MODE_MS` (1000). Für `npm start` zusätzlich `PORT`, `HOST`, `REDIS_URL`.
