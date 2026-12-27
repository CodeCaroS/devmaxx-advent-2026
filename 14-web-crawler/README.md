# Web-Crawler

Ein Suchmaschinen-Startup braucht jeden Monat eine frische Kopie des öffentlichen Webs. Dieser Crawler holt sehr viele Seiten parallel und fragt trotzdem jede Site höflich: höchstens eine Anfrage gleichzeitig, mit Mindestabstand.

Wichtig: Alles hier läuft nur gegen eine eigene Fake-Welt im geschlossenen Docker-Netz. Der Crawler wird mit einem Fake-Seed gestartet, das Netz hat keinen Weg ins Internet, und der DNS-Server kennt nur die Fake-Domain `web.test`. Echte Seeds stehen nirgends.

```
Status-API (8080) -> Postgres (Frontier: hosts, urls) <- Worker (3x, je 32 parallele Hosts)
                                                           |         |
                                       Volume "bodies" <---+         +--> Fake-Web (300+ Hostnamen)
                                       (gzip nach Hash)                   ^
                                                     Fake-DNS (web.test) -+
```

## Aufgabe

Tag 14 im DevMaxx-Adventskalender: [Web crawler](https://www.devmaxx.dev/advent/day/14). In eigenen Worten:

- **Ausgangslage:** Ein Suchmaschinen-Startup braucht jeden Monat eine frische Kopie des öffentlichen Webs.
- **Ziel:** Ein Crawler, der Milliarden Seiten schnell holt, ohne eine einzelne Website zu überlasten.

| Gefragt | Hier gelöst mit |
| --- | --- |
| Schnell | mehrere Worker, jeder mit vielen Hosts parallel |
| Keine Website überlasten | je Host höchstens eine Anfrage gleichzeitig, mit Mindestabstand, dazu robots.txt |
| Milliarden Seiten | hier nur im Kleinen gegen eine Fake-Welt gemessen und hochgerechnet (siehe Messung und Rechnung) |

## Starten

```powershell
docker compose up --build
```

In einem zweiten Terminal:

```powershell
curl.exe http://localhost:8080/status
```

Der Port lässt sich mit `WEB_PORT` ändern. Die Worker starten sofort mit dem Seed `http://hub.web.test/` (eine Fake-Seite, die auf alle Fake-Hosts verlinkt).

Lastprobe und Prüfung von außen: Das Skript beobachtet den Crawl, wartet auf die ersten 304-Antworten und holt dann das eigene Protokoll des Fake-Webs. Es endet mit Fehler, wenn irgendein Host zu früh oder doppelt gleichzeitig angefragt wurde.

```powershell
docker compose --profile load run --rm --no-deps load
```

Einen Worker mitten im Lauf abschießen (in einem zweiten Terminal). `docker kill` zählt als manuelles Stoppen, der Container käme nicht zurück; deshalb den Prozess beenden:

```powershell
docker compose exec worker sh -c 'kill -9 $(pidof node)'
```

Aufräumen: `docker compose --profile test down -v`.

## Tests

```powershell
docker compose --profile test run --rm --build test
```

Ohne Docker: `npm test`. Die Tests gegen Postgres (Host-Warteschlange, Lease, Budget, kompletter Crawl gegen das Fake-Web) werden dann übersprungen.

## API

Nur lesend, nur Status. Gestartet wird über die Umgebung (`SEEDS`).

| Anfrage | Ergebnis |
| --- | --- |
| `GET /status` | `pagesPerSecond` (Abrufe der letzten 10 s, Wiederholungen eingerechnet), Warteschlange (`new`, `recrawl`, `robotsUnavailable`), `pagesFetched`, `notModified`, `bodiesStored`, `duplicates`, Hosts (`total`, `busy`, `backingOff`), URLs je Zustand |
| `GET /hosts?limit=20&host=<origin>` | je Host: robots-Zustand, Fehlerserie, Anfragen, `busy`, Wartezeit bis zur nächsten Anfrage, bekannte, wartende und geholte URLs. `limit` 1 bis 500, sonst `400` |
| alles andere | `404`; andere Methoden `405`; Datenbank nicht erreichbar `503` |

## Entscheidungen

- **Frontier in Postgres, eine Warteschlange pro Host.** Tabelle `hosts` (Schlüssel: Origin aus Schema, Host und Port) und `urls`. Ein Worker holt sich mit einer einzigen Anweisung einen fälligen Host: `FOR UPDATE SKIP LOCKED` lässt parallele Worker aneinander vorbeigreifen, ohne zu warten, und schreibt die Lease (`lease_owner`, `lease_until`) im selben Statement. Fällig heißt: Wartezeit vorbei, keine gültige Lease, mindestens eine URL fällig. Viele Hosts laufen parallel, ein Host nie zweimal.
- **Eine Anfrage pro Lease, Pause ab Ende.** Nach der Anfrage gibt der Worker den Host zurück und setzt `next_allowed_at = now() + Pause`. Die Zeit kommt aus der Datenbank, nicht aus der Uhr eines Workers. Stürzt ein Worker ab, läuft die Lease ab (`LEASE_S`, länger als jede Anfrage dauern darf) und ein anderer übernimmt. Wer nach Ablauf der Lease noch schreiben will, wird abgewiesen: Das Zurückgeben prüft `lease_owner`. Jede der parallelen Schleifen eines Workers hat ihren eigenen Owner-Namen, sonst könnte eine Schleife die Lease einer anderen beenden. So gilt die Höflichkeit über alle Worker und auch nach einem Absturz.
- **robots.txt nach RFC 9309.** Gruppen aus `User-agent`-Zeilen (mehrere Gruppen desselben Agents werden zusammengefasst, sonst gilt `*`), der längste passende Pfad gewinnt, bei Gleichstand gewinnt Allow, `*` und `$` im Muster (ohne regulären Ausdruck, denn ein bösartiges Muster würde ihn stundenlang beschäftigen), 24 Stunden im Cache, höchstens 500 KiB gelesen, NUL-Bytes entfernt (Postgres-Text nimmt sie nicht an). Antwort 4xx: alles erlaubt. 5xx, Umleitung, Zeitüberschreitung, Fehler: vorerst alles verboten, URLs bleiben in der Warteschlange, neuer Versuch nach `ROBOTS_RETRY_S`. `429` auf robots.txt behandle ich wie 5xx. `Crawl-delay` steht nicht im RFC; ich beachte es als Erweiterung, begrenzt durch `MAX_CRAWL_DELAY_S`, damit ein Host keinen Slot tagelang blockiert. Die Anfrage nach robots.txt läuft wie jede andere durch die Host-Warteschlange.
- **Identität.** `AdventCrawler/1.0 (+https://example.invalid/bot-info)`: generisch, Platzhalter-Kontakt, keine persönlichen Daten. Vor einem echten Crawl ersetzen (`USER_AGENT`).
- **URL-Normalisierung.** Der WHATWG-Parser macht Schema und Host klein, entfernt Standardports, löst `.` und `..` auf und wandelt IDN in Punycode. Zusätzlich: kein Fragment, keine Zugangsdaten in der URL, kein Punkt am Hostende, kein leeres `?`. Die Query wird **nicht** sortiert: Manche Server hängen von der Reihenfolge ab, und der Inhalts-Hash fängt gleiche Seiten ohnehin ab. Ein eindeutiger Index auf `urls.url` verhindert Doppelte.
- **Duplikate und Fallen.** Gleicher SHA-256 des Inhalts bei anderer URL: Ist der Inhalt schon gespeichert, wird die Seite als Duplikat vermerkt, ihr Inhalt nicht noch einmal gespeichert, ihren Links wird nicht gefolgt. Fallenschutz: höchstens `PAGE_BUDGET` bekannte URLs je Host (flachere zuerst), `MAX_DEPTH`, `MAX_URL_LENGTH`, `MAX_LINKS_PER_PAGE`. Das Budget ist weich: Parallele Worker können es um wenige URLs überschreiten.
- **`nofollow` und `noindex`.** Links mit `rel="nofollow"` werden nicht verfolgt. `<meta name="robots">` (auch mit unserem Namen) oder `X-Robots-Tag` mit `nofollow` verwirft alle Links der Seite. Bei `noindex` besuchen wir die Seite, speichern aber den Inhalt nicht (Links werden weiter verfolgt, wenn nicht auch `nofollow` steht). Das ist eine Festlegung: Ein Crawler für eine Suchmaschine soll `noindex` als "nicht aufnehmen" lesen.
- **Weiterleitungen werden nicht im Fetch verfolgt.** Eine 3xx-Antwort legt das Ziel als neue URL in die Frontier (mit Zähler, `MAX_REDIRECTS`). Jeder Sprung läuft so wieder durch robots.txt, Host-Warteschlange und Adressprüfung, auch bei gleichem Host. Kosten: eine Runde durch die Warteschlange mehr.
- **Fetch mit eigenen Grenzen.** Nur `http` und `https`. Gesamtzeit je Anfrage `FETCH_TIMEOUT_MS` (Namensauflösung, Verbindung, Kopf, Inhalt). Größe getrennt für die Bytes auf der Leitung und für den entpackten gzip-Inhalt (`MAX_BODY_BYTES`): 100 KB gzip können 100 MB Text sein. Geparst wird nur `text/html` und `application/xhtml+xml`; anderes wird nach dem Kopf abgebrochen. Nur `gzip` wird angeboten.
- **SSRF-Schutz.** Der Name wird einmal aufgelöst. Jede Antwortadresse wird geprüft (privat, Loopback, Link-Local wie `169.254.169.254`, CGNAT, Multicast, reserviert, IPv6 `fc00::/7`, `fe80::/10`, IPv4 in IPv6 wie `::ffff:127.0.0.1` oder `::127.0.0.1`, dazu 6to4 und Teredo); eine einzige verbotene Adresse verwirft den ganzen Namen. Die Verbindung geht dann genau an die geprüfte Adresse (`lookup`-Option), eine zweite DNS-Antwort (DNS-Rebinding) wird nie erfragt. IP-Literale und Dezimalformen wie `http://2130706433/` werden vom URL-Parser zu `127.0.0.1` und so geprüft. Im Demo-Netz braucht der Crawler `ALLOW_CIDRS=10.114.0.0/24`; ohne diese Einstellung ist kein privater Bereich erlaubt. Die Fake-Welt hat drei Namen (`loopback`, `private`, `metadata`), die auf verbotene Adressen zeigen.
- **Backoff je Host.** Bei 429, 5xx, Zeitüberschreitung oder Verbindungsfehler wartet der ganze Host: das Größte aus Pause, `Retry-After` (Sekunden oder Datum) und exponentiell steigender Wartezeit, begrenzt durch `MAX_BACKOFF_S`. Jede URL hat `MAX_ATTEMPTS` Versuche, danach `failed`. Ein Erfolg setzt die Serie zurück. 404 und andere 4xx machen die URL sofort `failed`.
- **Neu besuchen.** `next_fetch_at` je URL, Abruf mit `If-None-Match` und `If-Modified-Since`. 304 oder gleicher Hash: Intervall verdoppeln, geänderte Seite: halbieren, immer zwischen `RECRAWL_MIN_S` und `RECRAWL_MAX_S` (30 Tage). Ungeholte URLs kommen vor Wiederholungen.
- **Bodies im Volume, nicht in Postgres.** Gzip-Dateien, benannt nach dem Inhalts-Hash, in einem gemeinsamen Volume (`/data/bodies`). Gründe: Postgres bleibt klein und schnell für die heiße Frontier (Seiten von 100 KB würden Tabelle, WAL und Backups aufblähen), gleiche Inhalte liegen nur einmal da, und eine Datei erscheint durch Schreiben und Umbenennen ganz oder gar nicht. Für Milliarden Seiten sind Datei-pro-Seite zu viele Inodes; dort gehören die Inhalte in große Segmentdateien (WARC-artig) in Objektspeicher. Das ist hier bewusst nicht gebaut.
- **Ein Parser als Abhängigkeit: `htmlparser2`.** Links aus HTML mit regulären Ausdrücken zu ziehen bricht an Kommentaren, Attributen ohne Anführungszeichen, `<base>` und Entitäten. `htmlparser2` ist klein, wird gepflegt (Version 12.0.0, Juli 2026), liest streamfähig und verzeiht kaputtes HTML. Sonst nur `pg`.
- **Schema.** Alle Worker legen beim Start die Tabellen an; eine Sperre in Postgres (Advisory Lock) lässt sie nacheinander ran.
- **Sicherheit der Demo.** Netz `internal` (kein Weg nach außen), Fake-DNS antwortet für fremde Namen mit "gibt es nicht", `SCOPE_SUFFIX=.web.test` verwirft andere Hosts schon vor der Auflösung, Postgres ist nicht veröffentlicht. Veröffentlicht wird nur der Status-Port auf `127.0.0.1`.
- **Datenbank weg.** Die Worker melden den Fehler (höchstens alle 5 s), versuchen es jede Sekunde neu und machen weiter, sobald Postgres zurück ist. Was in der Zwischenzeit geholt wurde, geht verloren; die Lease der betroffenen Hosts läuft ab und die URLs kommen noch einmal dran. Der Status-Endpunkt antwortet mit `503`.
- **Herunterfahren.** Bei SIGTERM nimmt ein Worker keine Hosts mehr, wartet auf laufende Anfragen (höchstens Zeitlimit plus 3 s) und schließt den Pool.

## Messung und Rechnung

Gemessen mit `docker compose --profile load run --rm --no-deps load`, 3 Worker mit je 32 Slots, 300 Fake-Hosts, `MIN_DELAY_MS=500`, auf einem Rechner, auf dem gleichzeitig acht weitere Stacks liefen. Die Zahlen sind also grob.

| Messung (Lauf mit Worker-Absturz bei 20 s und Postgres-Stopp von etwa 8 s) | Wert |
| --- | --- |
| Erste Runde (neue URLs) | 10.202 Seiten in 114 s, im Schnitt 75,7 Seiten/s |
| Spitze (10-s-Fenster) | 479,8 Seiten/s |
| Anfragen laut Protokoll des Fake-Webs | 25.557 an 305 Hosts, Spitze 562 in einer Sekunde |
| Gleichzeitige Anfragen auf einem Host (Maximum) | 1 |
| Verstöße gegen Pause, gleichzeitige Anfragen, Retry-After, robots.txt, nofollow | 0 |
| Kleinster Abstand über der Pflicht | 5 ms (505 ms bei 500 ms Pflicht) |
| Antworten 429 / 304 / Verbindung gekappt | 24 / 8.425 / 15 |

Der Durchschnitt liegt weit unter der Spitze, weil die Runde am Ende auf wenige langsame Hosts wartet (Crawl-Delay bis 3 s, Backoff, Zeitüberschreitungen). Das ist die Höflichkeit, kein Engpass der Worker. Im selben Test blieb Postgres bei etwa 200 % CPU (`docker stats`, anderer Lauf), vermutlich der Engpass; das ist nicht nachgewiesen.

Rechnung (nicht gemessen), mit meiner Spitze von 480 Seiten/s als Ausgangspunkt und diesen Annahmen: mittlere Seite 100 KB HTML, gzip auf 25 KB, 30 KB auf der Leitung, 0,5 s mittlere Antwortzeit, 1 s Pause je Host.

| | 1 Milliarde Seiten/Monat | 10 Milliarden Seiten/Monat |
| --- | --- | --- |
| Rate (30 Tage = 2.592.000 s) | 386 Seiten/s | 3.858 Seiten/s |
| Hosts gleichzeitig nötig (1 Seite/s/Host) | mindestens 386 | mindestens 3.858 |
| Offene Verbindungen (Rate mal 0,5 s) | etwa 190 | etwa 1.900 |
| Datenrate auf der Leitung | etwa 12 MB/s (93 Mbit/s) | etwa 116 MB/s (0,93 Gbit/s) |
| Gespeicherte Seiten (25 KB) | etwa 25 TB | etwa 250 TB |
| Postgres-Anweisungen (rund 8 je Seite, geschätzt aus dem Code) | etwa 3.100/s | etwa 31.000/s |

Mit meiner Spitze von 480/s wäre eine Milliarde rechnerisch schon mit einer Instanz wie dieser Demo zu schaffen, vorausgesetzt Postgres und Netz skalieren mit. Bei 10 Milliarden ist es das 8-Fache: Die Frontier muss nach Host-Hash auf mehrere Postgres-Instanzen verteilt werden, und die `urls`-Tabelle (Milliarden Zeilen, Index auf die ganze URL) braucht einen Hash statt Text als Schlüssel. Außerdem trägt die Höflichkeit eine Grenze: Ein Host mit 1 Million Seiten braucht bei 1 Seite/s fast 12 Tage. Große Hosts brauchen deshalb ein Budget oder mit dem Betreiber vereinbarte kürzere Pausen.

## Grenzen

- Die Warteschlange gilt je Origin (Schema, Host, Port). `http://` und `https://` desselben Hosts, oder viele Namen auf einer IP, werden nicht zusammengefasst. Höflichkeit je IP fehlt.
- Die Abfrage für fällige Hosts prüft je Host mit `EXISTS` auf `urls`. Das trägt Zehntausende Hosts; darüber braucht es eine Spalte "nächste fällige URL" oder Sharding.
- `GET /status` zählt mit vollen Abfragen auf `urls`. Für die Demo gut, für Milliarden Zeilen müssten es Zähler sein.
- robots.txt: Umleitungen werden nicht verfolgt (der RFC empfiehlt bis zu fünf); ich behandle sie vorsichtig wie "nicht erreichbar". Prozent-Kodierung wird beim Mustervergleich nicht angeglichen. Eine robots.txt über 500 KiB gilt als nicht verfügbar. Die RFC-Regel, nach 30 Tagen Nichterreichbarkeit alles zu erlauben, fehlt.
- HTML wird als UTF-8 gelesen, `charset` wird ignoriert. Nur `a[href]` zählt als Link; Frames, Formulare, Sitemaps und JavaScript fehlen.
- Jede Anfrage baut eine neue Verbindung auf (`Connection: close`). Mit Keep-Alive wäre es schneller, aber die Adress-Pinnung je Anfrage wäre schwerer zu prüfen.
- Alte Fassungen geänderter Seiten bleiben im Volume liegen; es gibt keine Bereinigung.
- Der Mindestabstand gilt zwischen dem Ende einer Anfrage und dem Beginn der nächsten. Wer 1 Anfrage pro Sekunde zählt, bekommt dadurch etwas weniger.
- `https` ist nicht gegen echtes TLS getestet; der Code-Pfad ist derselbe wie bei `http`, die Demo läuft nur über `http`.
- Rebinding ist so getestet, dass pro Anfrage genau eine Namensauflösung stattfindet und die Verbindung zur geprüften Adresse geht, nicht gegen einen DNS-Server, der seine Antwort wechselt.
- Die Fake-Welt ist klein und gleichförmig (etwa 1 KB je Seite). Aussagen über Kompressionsrate oder Antwortzeiten echter Seiten lassen sich daraus nicht ableiten.
- Die Demo-Einstellungen in `compose.yaml` (kurze Pausen, kleines Budget, Recrawl nach 40 s) sind keine Produktionswerte.
- Zugangsdaten für Postgres nur für lokale Versuche.

## Einstellungen

Standardwerte in Klammern (die Demo in `compose.yaml` weicht ab, siehe dort). `WEB_PORT` (8080) und `WORKERS` (3) gelten für Compose.

| Variable | Bedeutung |
| --- | --- |
| `DATABASE_URL`, `BODY_DIR` (`./bodies`) | Postgres und Ordner für Inhalte |
| `SEEDS` (leer) | Start-URLs, kommagetrennt. Leer heißt: es wird nichts geholt |
| `SCOPE_SUFFIX` (leer) | nur Hosts mit diesem Namensende werden verfolgt |
| `ALLOW_CIDRS` (leer) | private Bereiche, die erlaubt sind (nur Demo-Netz) |
| `USER_AGENT` | Kennung mit Platzhalter-Kontakt |
| `CONCURRENCY` (32) | parallele Hosts je Worker |
| `MIN_DELAY_MS` (1000), `MAX_CRAWL_DELAY_S` (30) | Mindestpause je Host, Obergrenze für `Crawl-delay` |
| `LEASE_S` (60), `FETCH_TIMEOUT_MS` (10000) | Lease-Dauer (muss länger sein als die Anfrage), Gesamtzeit je Anfrage |
| `MAX_BODY_BYTES` (2 MiB) | Grenze für Leitung und entpackten Inhalt |
| `MAX_DEPTH` (10), `MAX_URL_LENGTH` (2000), `PAGE_BUDGET` (200), `MAX_LINKS_PER_PAGE` (100), `MAX_REDIRECTS` (5) | Fallenschutz |
| `MAX_ATTEMPTS` (4), `MAX_BACKOFF_S` (3600), `ROBOTS_RETRY_S` (600) | Wiederholungen und Wartezeiten |
| `RECRAWL_INITIAL_S` (86400), `RECRAWL_MIN_S` (3600), `RECRAWL_MAX_S` (30 Tage) | Intervall für das erneute Besuchen |
| `PORT`, `HOST` | für Status (3000) und Worker-Gesundheitsprüfung (3001) |
