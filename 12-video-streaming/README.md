# Videostreaming: Premiere am Freitag

Upload, Umwandlung in einen HLS-Stream, Auslieferung über ein CDN. Ziel: Ein hochgeladenes Video startet schnell und läuft auf jeder Verbindung. Zur Premiere sehen viele Zuschauer dasselbe Video gleichzeitig.

```
Upload  -> CDN (nginx) -> App -> Object Storage (uploads) + Postgres (Video, Job)
                                          |
Worker (ffmpeg) <- Job mit Lease ---------+--> Object Storage (streams)
Zuschauer -> CDN (nginx, Cache) -> Origin (nginx, zählt) -> Object Storage (streams)
```

## Aufgabe

Tag 12 im DevMaxx-Adventskalender: [Video streaming](https://www.devmaxx.dev/advent/day/12). In eigenen Worten:

- **Ausgangslage:** Das Unternehmen startet einen Streaming-Dienst, die erste Premiere ist am Freitag.
- **Ziel:** Der Weg vom Upload zum Stream, der schnell startet und auf jeder Verbindung weiterläuft.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Vom Upload zum Stream | Upload in den Object Storage, Umwandlung durch ffmpeg-Worker |
| Läuft auf jeder Verbindung | HLS mit 240p, 480p und 720p, der Player wechselt die Stufe |
| Schneller Start, viele Zuschauer | Segmente von 4 s aus dem CDN-Cache |

## Starten

```powershell
docker compose up --build
```

Die API und die Wiedergabeseite liegen unter `http://localhost:8080` (anderer Port: Umgebungsvariable `WEB_PORT`). Die folgenden Befehle laufen in einem zweiten Terminal.

Video hochladen und ansehen (der Dateiname spielt keine Rolle, der Inhalt wird geprüft):

```powershell
curl.exe -X POST --data-binary "@film.mp4" "http://localhost:8080/api/videos?title=Premiere"
curl.exe http://localhost:8080/api/videos/<id>
```

Die Antwort nennt `watchUrl`. Die Seite fragt den Status ab, bis das Video fertig ist.

Prüfung mit Testvideos (ffmpeg erzeugt sie: Querformat mit Ton, ohne Ton, Hochformat, kaputt, Playlist als `.mp4` getarnt). Sie lädt hoch, wartet, prüft das Ergebnis mit ffprobe und spielt jede Qualitätsstufe durch das CDN ab:

```powershell
docker compose exec worker node scripts/verify.ts
```

Lastprobe zur Premiere. Zuerst ein frisches Video anlegen, das noch niemand abgerufen hat (kalter Cache), dann viele Zuschauer starten:

```powershell
docker compose exec worker node scripts/verify.ts http://cdn --premiere   # gibt die id aus
docker compose run --rm --no-deps app node scripts/load.ts <id> http://cdn 300 1000
```

Jeder Zuschauer holt Master-Playlist, eine Medien-Playlist, das Init-Segment und alle Segmente. Gemessen werden die Zeit bis zum ersten Segment (p50, p99) und die Zahl der Anfragen, die den Origin erreichen. Vom Host aus geht es auch (`npm run load -- <id> http://localhost:8080 300 1000`), dann misst man aber den Docker-Desktop-Port mit.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen echtes Postgres, Object Storage und ffmpeg werden dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /api/videos?title=...` mit der Datei als Body (höchstens 200 MB) | `202` mit `id`, `statusUrl`, `watchUrl`; `400` leer; `413` zu groß; `503` zu viele Uploads gleichzeitig (mit `Retry-After`) oder Speicher gestört |
| `GET /api/videos/<id>` | `processing`; `ready` mit `playlist`, `poster`, `renditions`, `durationSeconds`; `failed` mit `reason`; `404` |
| `GET /watch/<id>` | Wiedergabeseite |
| `GET /stream/<id>/<versuch>/master.m3u8` und weitere Dateien | HLS über das CDN |

## Entscheidungen

- **Upload als Strom:** Der Body geht in Teilen zu 8 MB per Multipart-Upload in den Storage. Der Speicher wächst nicht mit der Dateigröße. Die Schleife liest erst weiter, wenn der Teil gespeichert ist (Rückstau). Beim Abbruch der Verbindung, bei Speicherfehlern und bei Überschreitung des Limits wird der Multipart-Upload abgebrochen. Kleine Dateien gehen mit einem einzigen `PutObject`. Das Limit prüft die App über `Content-Length` und beim Zählen, nginx zusätzlich (`client_max_body_size`). nginx reicht den Body ohne Zwischenspeicherung weiter. Höchstens 4 Uploads gleichzeitig pro App-Instanz.
- **Zeile erst nach dem Upload:** Video und Job entstehen in einer Transaktion, nachdem die Datei komplett im Storage liegt. Ein gescheiterter Upload hinterlässt keine Zeile, die auf eine fehlende Datei zeigt.
- **Typ nach Inhalt, nicht nach Name:** Die ersten Bytes wählen genau einen Demuxer (MP4/MOV, Matroska/WebM, AVI). Dieser wird bei ffprobe und ffmpeg mit `-f` erzwungen. Textformate, die ffmpeg zu anderen Dateien weiterleiten würde (HLS, concat), kommen so nie ins Spiel. Danach muss ffprobe eine echte Videospur, eine Dauer und erlaubte Maße bestätigen (höchstens 4096 px, 30 Minuten). Die Ablehnung steht als `reason` im Status.
- **Worker mit Lease:** `FOR UPDATE SKIP LOCKED` nimmt den nächsten Job und setzt eine Lease von 60 s auf Datenbank-Zeit (keine Uhrenabweichung zwischen Workern). Während ffmpeg läuft, verlängert ein Herzschlag alle 20 s. Jede Zustandsänderung nennt die Nummer des Versuchs. Ein Worker, der die Lease verloren hat, ändert dadurch nichts mehr, und ffmpeg wird beendet. Stirbt ein Worker, übernimmt nach Ablauf der Lease ein anderer. Nach 3 Versuchen steht das Video auf `failed`. Mehr Worker: `docker compose up --scale worker=2`.
- **Sichtbar erst, wenn vollständig:** Der Worker schreibt erst Init-Dateien und Segmente, dann die Playlists der Stufen, das Poster und ganz zuletzt `master.m3u8`. Erst danach setzt die Datenbank `ready`. Geht deren Antwort verloren, fragt der Worker nach, statt die Dateien zu löschen: Das Video kann schon fertig sein. Die Playlist-URL kennt der Client erst dann.
- **Idempotent durch Versuchs-Präfix:** Ein Versuch schreibt nach `<id>/<versuch>/`. Ein Wiederholungsversuch fasst die Dateien des vorigen nie an, und der Pfad, der im Status steht, ändert sich danach nie. Darum sind alle Dateien unveränderlich. Nach Erfolg werden ältere Präfixe gelöscht, nach einem Fehler der eigene.
- **ffmpeg ohne Shell:** Aufruf mit Argument-Array, `-protocol_whitelist file`, erzwungenem Demuxer, `-t` (Dauer laut ffprobe plus 2 s) und hartem Zeitlimit (900 s, danach SIGKILL). Die Ausgabe wird auf 4 KB (stderr) und 1 MB (stdout) begrenzt. Der Dateiname im Scratch-Verzeichnis kommt nie vom Nutzer.
- **Leiter:** 240p, 480p, 720p, gemessen an der kürzeren Seite (Hochformat funktioniert gleich). Keine Stufe ist größer als die Quelle. Unter 240p gibt es nur die Quelle selbst. Drehungs-Metadaten (Handyvideos) werden berücksichtigt. H.264 Main und AAC, `-crf 23` mit `maxrate` (400, 1000, 2500 kbit/s Video; 64, 96, 128 kbit/s Audio, Werte aus `src/ladder.ts`). Die Stufen stehen aufsteigend im Master, Player beginnen mit der kleinsten.
- **Ein ffmpeg-Lauf für alle Stufen:** Ein Decoder, eine Uhr. Keyframes werden zu festen Zeiten erzwungen (`expr:gte(t,n_forced*4)`, `-sc_threshold 0`), darum beginnt jedes Segment in jeder Stufe an derselben Stelle. Das ist die Voraussetzung für verzögerungsfreies Umschalten. Segmente zu 4 s: Ein kürzeres Segment startet schneller, kostet aber mehr Anfragen und Overhead. Der Test prüft, dass alle Stufen dieselben Segmentlängen haben.
- **fMP4 statt MPEG-TS:** Weniger Overhead, ein Init-Segment je Stufe, und hls.js sowie Safari lesen es. Der Preis: sehr alte Geräte, die nur TS lesen, bleiben außen vor (siehe Grenzen).
- **CDN:** Segmente, Playlists und Poster sind nie veränderlich, deshalb `Cache-Control: public, max-age=31536000, immutable`, ein Jahr im Cache. `proxy_cache_lock` lässt bei einem kalten Segment nur eine Anfrage zum Origin, alle anderen warten auf diese Kopie. Segmente laufen über `slice 2m`: Eine Range-Anfrage (Safari, Seek) wird zu 2-MB-Stücken, jedes wird nur einmal geholt. Bei Segmenten unter 2 MB ist es genau eine Anfrage je Segment. Der Content-Type kommt aus dem Dateinamen (nginx `map`), nicht aus dem Storage. CORS inklusive `OPTIONS` und `Range`, `Access-Control-Expose-Headers` für `Content-Range`. Gibt der Origin etwas nicht her, liefert das CDN veraltete Kopien weiter (`proxy_cache_use_stale`). Fehlende Dateien (404) hält es 5 s, damit falsche URLs den Origin nicht fluten.
- **Strikte Routen:** Das CDN lässt nur Pfade nach genau diesem Muster durch (12 Zeichen id, Versuch, `vN/seg_NNNNN.m4s` usw.). Der Bucket mit den Originaldateien (`uploads`) hat im Origin keine Route.
- **Origin als eigener nginx:** Er kennt das Bucket-Layout und zählt Anfragen (`stub_status`). So lässt sich messen, wie viele Anfragen den Origin wirklich erreichen. Die Health-Prüfung dort ist ein TCP-Connect, damit sie den Zähler nicht verfälscht.
- **Wiedergabeseite:** hls.js (npm-Abhängigkeit, wird von der App ausgeliefert, kein fremder Host) wenn der Browser Media Source Extensions hat, sonst natives HLS (Safari auf dem iPhone). Das `<video>`-Element mit eigenen Bedienelementen des Browsers, eine beschriftete Auswahl der Qualität, die aktuelle Stufe im Text, Statusmeldungen über `role="status"`. Hell und dunkel über `prefers-color-scheme`. Strenge CSP ohne Inline-Skripte.
- **Zeitlimits:** Postgres 2 s Verbindungsaufbau, 5 s je Abfrage. Storage 1 s Verbindung, 30 s je Anfrage (ein Teil zu 8 MB oder ein Segment braucht mehr als die 1,5 s aus dem Pastebin). Beim Start wartet jeder Prozess bis zu 60 s auf den Storage.
- **Mehrere Instanzen beim Start:** Das Schema entsteht unter einer Advisory Lock, wie in Projekt 5.
- **Worker begrenzt:** `cpus: 1.0`, 1 GB RAM und 2 ffmpeg-Threads, weil auf dem Rechner andere Stacks laufen und die API nicht verhungern soll.
- **Stoppen:** Die App wartet bis zu 7 s auf laufende Uploads, trennt dann die übrigen und bricht deren Multipart-Upload im Storage ab (insgesamt unter den 10 s von `stop_grace_period`). Der Worker bekommt 30 s, ein laufender Job darf fertig werden. Reicht das nicht, läuft die Lease ab und ein anderer Worker wiederholt den Job. Das Job-Verzeichnis des getöteten Workers bleibt auf dem Scratch-Volume liegen, bis ein Worker startet: Er löscht dort Verzeichnisse, die älter sind als das Doppelte des Zeitlimits (Standard: 1.800 s).

## Gemessen

Alle Werte stammen von diesem Rechner, auf dem gleichzeitig neun Stacks liefen. Es sind Größenordnungen, keine Benchmarks. Testvideo: 24 s, 1280x720, 3 Stufen, 25 Dateien (Master, 3 Playlists, 3 Init, 18 Segmente, ohne Poster). Zuschauer starten innerhalb von 1 s, Last aus einem Container im selben Docker-Netz, kalter Cache.

| Zuschauer | Anfragen | Zeit bis erstes Segment p50 / p99 | Einzelanfrage p50 / p99 | Anfragen beim Origin |
| --- | --- | --- | --- | --- |
| 300 | 2.700 | 1.291 ms / 2.582 ms | 506 ms / 1.311 ms | 25 |
| 1.000 | 9.000 | 2.853 ms / 5.471 ms | 1.312 ms / 3.466 ms | 25 |

Der Origin sieht jede Datei genau einmal, unabhängig von der Zuschauerzahl. Ein zweiter Durchlauf (Cache warm): 0 Origin-Anfragen. Die Latenzen sind hoch, weil der Lastgenerator (ein einzelner Node-Prozess) und nginx auf demselben Rechner um dieselben Kerne konkurrieren. Ein erster Lauf mit 300 Zuschauern vom Host durch den Docker-Desktop-Port gab 2.247 / 8.817 ms, ein weiterer im Docker-Netz 2.300 / 4.562 ms: Die Streuung zwischen Läufen ist groß.

Weitere Messungen:
- Upload von 190 MB (Nullbytes): 2 s, Speicher der App stieg von 33 auf 63 MiB (grobe Stichprobe von `docker stats`). 210 MB: `413` von nginx.
- Transcodierung eines Videos mit 24 s Länge in 3 Stufen auf einem Kern: Upload bis `ready` zusammen etwa 36 s, einschließlich der Erzeugung des Testvideos.
- Worker mit `docker compose kill` mitten in einem 90-s-Job beendet: Nach Ablauf der Lease übernahm er nach dem Neustart als Versuch 2, `ready` mit Pfad `/stream/<id>/2/...`.
- Storage gestoppt: bereits gecachte Segmente kommen weiter (18 ms), nicht gecachte `504` nach 1 s, Uploads `503`, Status-Abfragen laufen. App gestoppt: Segmente kommen weiter, die API antwortet `504`.

## Grenzen

- **Kein Wiederaufnehmen:** Ein abgebrochener Upload beginnt von vorn. Resumable Uploads (tus oder S3-Teile mit Client-Zustand) sind ein eigenes Protokoll und hier nicht gebaut. Für Dateien bis 200 MB ist das tragbar, für große Filme nicht.
- **Verwaiste Daten:** Stürzt die App mitten im Multipart-Upload ab, bleiben die Teile im Storage liegen (kein Lifecycle-Regel). Die Originaldateien bleiben nach der Umwandlung erhalten (auch bei `failed`), ohne Aufbewahrungsfrist. Ein Worker, der hart stirbt, hinterlässt Dateien seines Versuchs.
- **Keine Anmeldung, kein Rate-Limit, keine Rechte:** Jeder kann hochladen und jede Video-ID ansehen. Kein Schutz gegen Missbrauch, kein Virenscan, keine Inhaltsprüfung.
- **Kein DRM, kein Token für Segmente:** Wer die URL hat, kann sie abrufen.
- **fMP4 only, nur H.264/AAC:** Kein HEVC, kein AV1, kein TS-Fallback für alte Geräte. Es gibt eine Tonspur (die erste), keine Untertitel. Eingabeformate: MP4/MOV, MKV/WebM, AVI.
- **ffprobe und ffmpeg lesen untrusted Dateien:** Whitelist, Demuxer-Zwang, Zeitlimit und begrenzte Ausgabe senken das Risiko, ersetzen aber keine Sandbox. Für den Betrieb: eigener Container ohne Netz (der Worker braucht nur Storage und Datenbank), Speicher- und Prozesslimits, seccomp.
- **Ein Job ist ein Video, ein Worker:** Das Zeitlimit von 900 s ist eine Annahme. Ein 30-Minuten-Film braucht auf einem Kern länger. Dafür wäre Segmentierung auf mehrere Worker nötig, sie ist nicht gebaut.
- **Kein Live-Fortschritt:** Der Status kennt nur `processing`, `ready`, `failed`.
- **Ein nginx als CDN**, kein Netz aus Standorten. `/_origin-status` ist nur für lokale Versuche gedacht und gehört nicht an ein öffentliches CDN.
- **Die Wiedergabeseite wurde in einem Browser mit Media Source Extensions geprüft** (hls.js, Stufen, Poster, Anzeige der Stufe). Der Weg über natives HLS (Safari) ist nicht ausprobiert.
- Zugangsdaten für Postgres und Storage nur für lokale Versuche.

## Einstellungen

`MAX_UPLOAD_MB` (200, in `compose.yaml`; nginx hat 200m fest), `MAX_UPLOADS` (4), `MAX_SECONDS` (1800), `TRANSCODE_TIMEOUT_S` (900), `LEASE_S` (60), `FFMPEG_THREADS` (2), `POSTGRES_PASSWORD`, `WEB_PORT` (8080). Für `npm start` und `npm run worker` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `S3_ENDPOINT`, `SCRATCH_DIR`.
