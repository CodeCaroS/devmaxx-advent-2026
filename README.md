# DevMaxx Advent 2026

[![CI](https://github.com/CodeCaroS/devmaxx-advent-2026/actions/workflows/ci.yml/badge.svg)](https://github.com/CodeCaroS/devmaxx-advent-2026/actions/workflows/ci.yml)

Eigene Umsetzungen zu den Themen des [DevMaxx-Adventskalenders](https://www.devmaxx.dev/advent).
Jedes Projekt-README hat einen Abschnitt „Aufgabe“: worum es an dem Tag ging, in eigenen Worten, und womit es hier gelöst ist. Quizfragen, Antworten und Originaltexte liegen nicht hier.

| Nr. | Projekt | Worum es geht | Bausteine |
| --- | --- | --- | --- |
| 1 | [URL-Shortener](01-url-shortener) | Kurzlinks mit Klickzähler | Node.js, keine Abhängigkeiten |
| 2 | [Rate Limiter](02-rate-limiter) | Anfragen pro API-Key begrenzen, über mehrere Gateways | nginx, Redis |
| 3 | [Caching](03-caching) | Produkt-Cache gegen den Ansturm beim Sale-Start | Redis, Postgres |
| 4 | [Pastebin](04-pastebin) | Text teilen, Ablauf nach einem Jahr, Löschen durch Ersteller | Postgres, Object Storage, CDN (nginx) |
| 5 | [URL-Shortener: Launch-Tag](05-url-shortener-launch) | Projekt 1, skaliert für tausende Weiterleitungen pro Sekunde | nginx, Redis, Postgres |
| 6 | [News Feed](06-news-feed) | Startseite mit Beiträgen aller gefolgten Konten, auch bei Prominenten schnell | nginx, Redis, Postgres |
| 7 | [Chat](07-chat) | Nachrichten sofort, in Reihenfolge und nach Funklöchern vollständig | nginx, WebSockets, Redis Pub/Sub, Postgres |
| 8 | [Benachrichtigungen](08-notifications) | Pushes pünktlich, möglichst ohne Doppelte und mit Ruhezeiten | Postgres als Warteschlange |
| 9 | [Ticketverkauf](09-ticket-sale) | Ansturm zum Verkaufsstart, kein Platz doppelt verkauft | nginx, Redis (Warteraum), Postgres |
| 10 | [Autocomplete](10-autocomplete) | Suchvorschläge bei jedem Tastendruck | nginx, Präfix-Index im Speicher, Postgres |
| 11 | [Eindeutige IDs](11-unique-ids) | Zeitlich sortierbare IDs ohne Rückfrage bei einem Server | Snowflake-IDs, Postgres (2 Shards) |
| 12 | [Video-Streaming](12-video-streaming) | Vom Upload zum Stream in mehreren Qualitäten | ffmpeg, HLS, Object Storage, CDN (nginx), Postgres |
| 13 | [Fahrdienst](13-ride-sharing) | Fahrer in der Nähe finden und genau einem die Fahrt geben | nginx, Redis Geo, Postgres |
| 14 | [Web-Crawler](14-web-crawler) | Viele Seiten schnell holen, ohne einzelne Server zu überlasten | Postgres als Warteschlange, robots.txt |
| 15 | [Zahlungen](15-payments) | Nie doppelt belasten, und die Bücher stimmen auf den Cent | nginx, Postgres |
| 16 | [Metrik-Pipeline](16-metrics-pipeline) | Kein Messpunkt geht verloren, ein Jahr Verlauf ist sofort da | nginx, Redis Streams, Postgres |
| 17 | [Sharding](17-sharding) | Bestellungen auf mehrere Datenbanken verteilen, im laufenden Betrieb | nginx, Postgres (4 Shards) |
| 18 | [Gemeinsame Dokumente](18-collaborative-docs) | Viele tippen gleichzeitig im selben Text, auch offline | nginx, WebSockets, eigenes CRDT, Postgres |
| 19 | [Bestenliste](19-leaderboard) | Spitze, eigener Rang und Nachbarn bei einer Million Spielern | nginx, Redis, Postgres |
| 20 | [Zwei Regionen](20-multi-region) | Fällt eine Region aus, übernimmt die andere von selbst | nginx, Postgres mit Replikation |
| 21 | [Job-Scheduler](21-job-scheduler) | Geplante Aufgaben pünktlich, auch wenn Worker abstürzen | Postgres als Warteschlange |
| 22 | [Dateisync](22-file-sync) | Nur Änderungen übertragen, keine Bearbeitung verlieren | nginx, Postgres, Dateistücke nach Inhalt |
| 23 | [Weihnachts-Checkout](23-holiday-checkout) | Ansturm um 9 Uhr, während der Zahlungsanbieter langsam wird | nginx, Postgres als Warteschlange |
| 24 | [Paketverfolgung](24-package-tracking) | Scans kommen durcheinander, und alle laden die Seite neu | nginx (Cache), Postgres |
| 25 | [Berühmte Ausfälle](25-famous-outages) | Sieben echte Ausfälle und was sie klein gehalten hätte | Node.js, keine Abhängigkeiten |
| 26 | [Hotelbuchung](26-hotel-booking) | Keine Nacht doppelt verkaufen und trotzdem schnell suchen | nginx (Cache), Postgres |
| 27 | [Livestream-Chat](27-live-stream-chat) | Jede Nachricht bei allen, in höchstens zwei Sekunden | nginx, WebSockets, Redis Streams |
| 28 | [KI-App betreiben](28-ai-serving) | Antworten beginnen sofort, ohne eine Grafikkarte je Person | nginx, nachgebautes Modell, Warteschlange, Streaming |
| 29 | [Order Matching](29-order-matching) | Käufer und Verkäufer gerecht zusammenbringen, jedes Mal gleich | ein Kern im Speicher, Journal auf der Platte |
| 30 | [Design-Review](30-design-review) | In acht Entwürfen den Fehler finden, bevor es die Nutzer tun | Node.js, probiert alle Reihenfolgen aus |
| 31 | [Neujahrs-Countdown](31-new-years-countdown) | Alle öffnen ihre Karte in derselben Sekunde, Zeitzone für Zeitzone | nginx (Cache), Verschlüsselung, Postgres |

## Voraussetzungen

- Docker mit Compose
- Node.js ab Version 24 (nur für Tests ohne Docker; TypeScript läuft direkt, ohne Build-Schritt)

## Starten

Jedes Projekt startet in seinem Ordner (Projekte 25 und 30 mit `npm start`, ohne Docker):

```
docker compose up --build
```

## Testen

Unit-Tests, ohne externe Dienste:

```
npm install
npm test
```

Integrationstests gegen echte Dienste (alle Projekte außer 1, 25, 28, 29 und 30):

```
docker compose --profile test run --rm --build test
```

Beides läuft bei jedem Push und Pull Request in [GitHub Actions](.github/workflows/ci.yml).
