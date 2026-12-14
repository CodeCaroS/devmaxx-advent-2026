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

## Voraussetzungen

- Docker mit Compose
- Node.js ab Version 24 (nur für Tests ohne Docker; TypeScript läuft direkt, ohne Build-Schritt)

## Starten

Jedes Projekt startet in seinem Ordner:

```
docker compose up --build
```

## Testen

Unit-Tests, ohne externe Dienste:

```
npm install
npm test
```

Integrationstests gegen echte Dienste (Projekte 2 bis 14):

```
docker compose --profile test run --rm --build test
```

Beides läuft bei jedem Push und Pull Request in [GitHub Actions](.github/workflows/ci.yml).
