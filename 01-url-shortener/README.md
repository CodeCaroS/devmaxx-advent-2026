# URL-Shortener

Kurzlinks für Kampagnen, mit Klickzähler. Node.js ab Version 24, keine Abhängigkeiten.

## Aufgabe

Tag 1 im DevMaxx-Adventskalender: [URL shortener](https://www.devmaxx.dev/advent/day/1). In eigenen Worten:

- **Ausgangslage:** Das Marketing möchte für jede Anzeigenkampagne einen Kurzlink und wissen, wie oft er geklickt wird.
- **Ziel:** Ein Dienst, der aus einer langen URL eine kurze macht und Besucher zum Ziel weiterleitet.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Kurzer Link aus langer URL | zufälliger Code mit 7 Zeichen, bei Kollision neu gewürfelt |
| Klicks je Kampagne zählen | eigener Code je Kampagne, Zählen und Nachschlagen in einer SQLite-Anweisung |
| Jeder Klick kommt an | Weiterleitung mit `302` und `no-store`, damit Browser sie nicht behalten |

## Starten

```powershell
docker compose up --build
```

Ohne Docker: `npm start`. In Docker liegen die Links im Volume `links`.

Danach http://localhost:3000 öffnen. Tests: `npm test`

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /api/links` mit `{"url": "...", "campaign": "..."}` | `201` mit Kurzlink (`campaign` ist optional) |
| `GET /api/links` | die neuesten 100 Links |
| `GET /api/links/:code` | ein Link mit Klickzahl |
| `GET /:code` | `302` zum Ziel, zählt einen Klick |

Falsche Methoden bekommen `405` mit `Allow`-Header, zu große Bodys (über 8 KB) `413`.

## Entscheidungen

- **Zufälliger Code (7 Zeichen, Base62):** nicht durchzählbar, rund 3,5 Billionen Möglichkeiten. Bei Kollision wird neu gewürfelt.
- **Gleiche URL, neuer Code:** so hat jede Kampagne einen eigenen Zähler.
- **`302` mit `no-store`:** ein gecachtes `301` würde weitere Klicks am Zähler vorbeileiten.
- **SQLite:** Zählen und Nachschlagen sind eine Anweisung, gleichzeitige Klicks gehen nicht verloren.
- **Content-Security-Policy mit Hashes:** Die Seite darf nur ihr eigenes Skript und CSS ausführen. Der Server berechnet die Hashes beim Start aus `public/index.html`, Änderungen dort brauchen also nur einen Neustart.
- **Sauberes Beenden:** Bei `SIGTERM` (`docker stop`) laufen offene Anfragen zu Ende, dann wird die Datenbank geschlossen.

## Einstellungen

Umgebungsvariablen: `PORT` (3000), `HOST` (127.0.0.1), `BASE_URL` (`http://localhost:PORT`), `DB_PATH` (`links.db`).

Es gibt keine Anmeldung und kein Rate-Limit. Vor einem öffentlichen Betrieb beides ergänzen.
