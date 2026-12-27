# Pastebin

Text einfügen, Link teilen. Wer den Link hat, kann lesen. Pastes ändern sich nie, laufen nach einem Jahr ab und lassen sich vom Ersteller löschen.

```
Browser -> CDN (nginx) -> App -> Postgres (Zeile) + Object Storage (Text)
```

## Aufgabe

Tag 4 im DevMaxx-Adventskalender: [Pastebin](https://www.devmaxx.dev/advent/day/4). In eigenen Worten:

- **Ausgangslage:** Entwickler teilen Logs und Code-Schnipsel über Links, und diese Links verbreiten sich weit.
- **Ziel:** Ein Dienst, der Texte speichert und sie jedem mit dem Link schnell ausliefert.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Viele Texte speichern | Metadaten in Postgres, Text im Object Storage |
| Schnell ausliefern | CDN vor der App, beliebte Pastes zusätzlich im Speicher der App |
| Zugriff nur mit Link | zufällige ID mit 12 Zeichen, praktisch nicht zu erraten |

## Starten

```powershell
docker compose up --build
```

Ausprobieren:

```powershell
curl.exe --data-binary "@README.md" -H "content-type: text/plain" http://localhost:8080/pastes
curl.exe -i http://localhost:8080/<id>
```

Beim zweiten Abruf steht `X-CDN-Cache: HIT`: Die App sieht die Anfrage gar nicht.

Löschen mit dem `deleteToken` aus der Antwort beim Anlegen:

```powershell
curl.exe -i -X DELETE -H "Authorization: Bearer <deleteToken>" http://localhost:8080/<id>
```

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Der Test gegen echtes Postgres und Object Storage wird dann übersprungen.

## API

| Anfrage | Ergebnis |
| --- | --- |
| `POST /pastes` mit Text (höchstens 1 MB) | `201` mit `id`, `url`, `expiresAt`, `deleteToken` |
| `GET /<id>` | der Text, `404` wenn unbekannt, abgelaufen oder gelöscht |
| `DELETE /<id>` mit `Authorization: Bearer <deleteToken>` | `204`, ohne Token `401`, falscher Token `403`, `503` wenn Storage oder CDN gerade nicht löschen können (dann nochmal schicken) |
| `GET /stats` | Pastes, Lesezugriffe, Treffer im Speicher, Zugriffe auf den Storage |

## Entscheidungen

- **Zeile und Text getrennt:** Postgres hält pro Paste nur ID, Größe und Ablaufdatum. Der Text liegt im Object Storage (hier SeaweedFS mit S3-Schnittstelle). Ein Jahr Pastes sind rund 3,65 TB: klein für Object Storage, groß für eine Datenbank.
- **Erst Zeile, dann Upload:** Die ID wird in der Datenbank reserviert, bevor der Text hochgeladen wird. So überschreibt ein Upload nie eine fremde Paste. Scheitert der Upload, wird die Zeile wieder gelöscht, und ein womöglich doch angekommener Text auch.
- **ID:** 12 zufällige Zeichen aus 62, rund 3·10²¹ Möglichkeiten. Der Link ist der Schlüssel, darum reichen 8 Zeichen nicht: Bei hunderten Millionen Pastes träfe schon jeder millionste geratene Link. Mit 12 Zeichen braucht es selbst bei einer Milliarde Pastes rund 3·10¹² Versuche pro Treffer. Kollision wird neu gewürfelt.
- **CDN lange, Browser kurz:** `Cache-Control: public, s-maxage=<bis Ablauf>, max-age=60`. Das CDN hält eine Paste bis zum Ablauf, denn es lässt sich purgen. Browser lassen sich nicht purgen, sie behalten sie höchstens 1 Minute.
- **Löschen:** Wer anlegt, bekommt einmal einen Lösch-Token; die Datenbank speichert nur dessen Hash. Beim Löschen gehen Text, Zeile und Kopie im App-Speicher weg, danach wird die URL im CDN gepurgt. Ein Abruf, der genau beim Löschen läuft, bringt die Paste nicht zurück.
- **404 kurz cachen:** „Gibt es nicht“ darf das CDN 1 Minute behalten. Ein gelöschter viraler Link schickt so nicht jede Anfrage zur App.
- **Purge im Stand-in:** nginx OSS hat keine Purge-API. Eine Anfrage mit `X-Purge-Token` überspringt die Kopie, die frische Antwort (404) ersetzt sie. Ohne Token geht das nicht. Scheitert der Purge auch beim dritten Versuch, bekommt der Besitzer `503` statt `204`. Lesen kann die Paste dann schon niemand mehr aus dem Storage, die Zeile in Postgres bleibt aber stehen, damit ein zweites `DELETE` den Purge nachholt.
- **Viraler Link:** Das CDN beantwortet fast alle Abrufe. Verpasst es, lässt es nur eine Anfrage zur App durch (`proxy_cache_lock`). In der App teilen sich gleichzeitige Abrufe einen Storage-Zugriff, beliebte Pastes bleiben im Speicher (64 MB, LRU, große Pastes ausgenommen).
- **Sicher ausliefern:** immer `text/plain`, mit `nosniff` und `sandbox`. Ein eingefügtes `<script>` wird nie ausgeführt.
- **Storage gestört:** höchstens 2 Versuche mit 0,5 s für den Verbindungsaufbau und 1,5 s pro Anfrage. Ist der Storage weg, kommt nach rund 1 s ein `503`, hängt er, nach rund 3 s, auch wenn er mitten im Text stehen bleibt. Ohne Grenzen wartete ein Leser fast 12 s. Postgres bekommt 2 s für den Verbindungsaufbau und 5 s pro Abfrage, der Purge beim CDN 2 s. Beim Start wartet die App, bis der Storage schreiben kann; ein frisches SeaweedFS braucht dafür einige Sekunden.
- **Ablauf:** Abgelaufene Pastes sind sofort weg. Einmal pro Stunde löscht die App Text und Zeile.
- **Stoppen:** Bei `docker stop` nimmt die App keine neuen Anfragen mehr an, beendet laufende (höchstens 8 s) und schließt dann die Datenbankverbindungen. Ein halber Upload hinterlässt so keine leere Zeile.

## Grenzen

- Keine Anmeldung, kein Rate-Limit, kein Missbrauchsschutz. Wer den Lösch-Token verliert, kann nicht mehr löschen.
- Der voreingestellte `PURGE_TOKEN` ist öffentlich, nur für lokale Versuche.
- Das CDN ist ein einzelner nginx, kein Netz aus vielen Standorten.
- Object Storage läuft ohne Zugangsschutz, Postgres mit dem öffentlichen Passwort `paste` (änderbar über `POSTGRES_PASSWORD`), nur für lokale Versuche.

## Einstellungen

`LIFETIME_DAYS` (365), `HOT_MB` (64), `BASE_URL`, `PURGE_TOKEN`. Für `npm start` zusätzlich `PORT` (3000), `HOST` (127.0.0.1), `DATABASE_URL`, `S3_ENDPOINT`, `S3_BUCKET` (`pastes`).
