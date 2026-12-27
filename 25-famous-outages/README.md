# Berühmte Ausfälle

Sieben echte Ausfälle, nachgelesen in den Berichten der Firmen selbst. Zu jedem gibt es ein kleines Modell und einen Schutz, der den Schaden klein gehalten hätte.

## Aufgabe

Tag 25 im DevMaxx-Adventskalender: [Famous outages](https://www.devmaxx.dev/advent/day/25). In eigenen Worten:

- **Ausgangslage:** Auch große Firmen fallen aus, oft wegen einer Kleinigkeit.
- **Ziel:** Sieben Ausfälle verstehen und zeigen, was sie klein gehalten hätte.

## Starten

Braucht nur Node ab Version 24, sonst nichts:

```powershell
npm start
```

```
Outage                             as it was   protected  damage in the model
Cloudflare, 2 July 2019           12,507,501      10,000  steps to check one request of 5,000 characters
CrowdStrike, 19 July 2024             10,000          10  of 10,000 computers crashed
Amazon S3, 28 February 2017              240           0  minutes until everything runs again
GitLab, 31 January 2017                  544          16  hours of data lost
GitHub, 21 October 2018                  805           0  writes that exist on one side only
Facebook, 4 October 2021                 360           0  minutes offline
Knight Capital, 1 August 2012        269,000           0  shares sent although nobody ordered them
```

**Die Zahlen in dieser Tabelle sind ausgedacht.** Sie zeigen den Mechanismus, nicht die Wirklichkeit. Die echten Zahlen stehen unten und stammen aus den verlinkten Berichten.

Tests: `npm test`.

## Die sieben Ausfälle

„Schutz“ ist das, was hier im Code steht. Wo die Firma selbst etwas anderes oder mehr geändert hat, steht es dabei.

### 1. Cloudflare, 2. Juli 2019: ein Suchmuster frisst alle Prozessoren

- **Was geschah:** Eine neue Regel der Firewall enthielt ein Suchmuster, das bei manchen Texten fast endlos ausprobiert. Sie ging sofort an alle Rechner weltweit. Nach 27 Minuten war die Störung behoben.
- **Warum so groß:** Ein Schutz gegen zu viel Rechenzeit war Wochen vorher versehentlich entfernt worden. Regeln durften außerdem ohne Stufen verteilt werden.
- **Schutz:** ein Limit für Rechenschritte je Anfrage (`createBudget`). Cloudflare hat den alten Schutz wieder eingebaut, Stufen auch für Regeln eingeführt und den Wechsel auf eine Suchmaschine ohne dieses Problem geplant.
- Quelle: [Cloudflare](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/)

### 2. CrowdStrike, 19. Juli 2024: ein Update lässt Windows abstürzen

- **Was geschah:** Um 04:09 UTC ging eine fehlerhafte Inhaltsdatei hinaus. Der Sensor las beim Laden über das Ende eines Speicherbereichs hinaus, und Windows stürzte ab. Um 05:27 UTC wurde sie zurückgezogen.
- **Warum so groß:** Das Prüfprogramm hatte selbst einen Fehler und ließ die Datei durch, und die Beteiligten verließen sich auf diese Prüfung.
- **Schutz:** Verteilen in Wellen, die erste winzig, und nach jeder nachsehen (`rollOut`). Genau das hat CrowdStrike danach für diese Art Update angekündigt.
- Quelle: [CrowdStrike](https://www.crowdstrike.com/en-us/blog/falcon-content-update-preliminary-post-incident-report/)

### 3. Amazon S3, 28. Februar 2017: ein falsch eingegebener Befehl

- **Was geschah:** Jemand wollte wenige Server abschalten und gab einen Wert falsch ein. Viel zu viele gingen aus, zwei zentrale Teile mussten komplett neu starten. Von 9:37 bis 13:54 Uhr Ortszeit war S3 in dieser Region gestört.
- **Warum so groß:** So ein vollständiger Neustart war in den großen Regionen seit Jahren nicht vorgekommen und dauerte viel länger als gedacht. Auch die Statusseite hing an S3.
- **Schutz:** Das Werkzeug kennt den Mindestbestand und nimmt nur kleine Mengen auf einmal weg (`checkRemoval`). Beides hat Amazon eingebaut.
- Quelle: [Amazon](https://aws.amazon.com/message/41926)

### 4. GitLab, 31. Januar 2017: fünf Sicherungen, keine brauchbar

- **Was geschah:** Jemand löschte bei einer nächtlichen Reparatur das Datenverzeichnis auf dem falschen Server, der Hauptdatenbank. Etwa sechs Stunden an Daten gingen verloren, darunter mindestens 5.000 Projekte. GitLab.com war rund 18 Stunden weg.
- **Warum so groß:** Die täglichen Sicherungen schlugen fehl, weil das Werkzeug eine alte Version benutzte. Die Fehlermails dazu wurden vom Empfänger abgewiesen. Gerettet hat ein Abbild, das zufällig sechs Stunden vorher von Hand gemacht worden war.
- **Schutz:** Eine Sicherung zählt erst, wenn sie zurückgespielt wurde, und Schweigen löst Alarm aus (`checkBackups`). GitLab nahm sich danach unter anderem automatische Rückspielproben und eine Überwachung der Sicherungen vor.
- Quelle: [GitLab](https://about.gitlab.com/blog/postmortem-of-database-outage-of-january-31/)

### 5. GitHub, 21. Oktober 2018: 43 Sekunden Trennung, 24 Stunden Folgen

- **Was geschah:** Eine Verbindung war 43 Sekunden unterbrochen. Die Automatik machte Datenbanken an der Westküste zu den neuen Hauptdatenbanken. Danach hatten beide Küsten Einträge, die der anderen fehlten. Bis alles wieder normal lief, vergingen 24 Stunden und 11 Minuten.
- **Warum so groß:** Zurückschalten hätte Daten gekostet. GitHub entschied sich für die Daten und gegen die Schnelligkeit.
- **Schutz:** Übernehmen darf nur eine Kopie in derselben Region, die alles hat (`mayTakeOver`). Der Preis: Während der Trennung nimmt niemand Einträge an. GitHub hat das Übernehmen über Regionen hinweg ebenfalls abgeschaltet.
- Quelle: [GitHub](https://github.blog/2018-10-30-oct21-post-incident-analysis/)

### 6. Facebook, 4. Oktober 2021: ausgesperrt

- **Was geschah:** Ein Befehl bei einer Wartung trennte das gesamte interne Netz. Die Nameserver hielten sich daraufhin für krank und meldeten sich aus dem Internet ab.
- **Warum so groß:** Das Prüfprogramm hätte den Befehl aufhalten müssen, hatte aber einen Fehler. Und die Werkzeuge für die Reparatur brauchten dasselbe Netz, also mussten Leute in die gut gesicherten Rechenzentren fahren.
- **Schutz:** Eine kaputte Prüfung bedeutet Nein. Und eine Änderung, die danach niemand über das Netz bestätigen kann, macht sich selbst rückgängig (`changeSafely`). Das ist meine Folgerung. Der Bericht nennt vor allem Übungen für einen solchen Totalausfall.
- Quelle: [Meta](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/)

### 7. Knight Capital, 1. August 2012: 460 Millionen Dollar in 45 Minuten

- **Was geschah:** Nach einer fehlerhaften Installation lief eine alte Funktion wieder an, die nicht mehr merkte, wann ein Auftrag erfüllt war. Aus 212 Kundenaufträgen wurden über vier Millionen Aufträge an die Börse. Der Verlust lag bei über 460 Millionen Dollar.
- **Warum so groß:** Niemand verglich, was hinausging, mit dem, was bestellt war. 97 automatische Mails nannten den Fehler schon vor Börsenbeginn, aber niemand reagierte.
- **Schutz:** eine unabhängige Stelle, die zählt und bei Überschreitung sofort sperrt (`createReconciler`). Dass ein solcher Vergleich fehlte, hat auch die Börsenaufsicht bemängelt.
- Quelle: [SEC](https://www.sec.gov/news/press-release/2013-222)

## Was sich wiederholt

- **Der Auslöser war klein und alltäglich.** Groß wurde der Schaden, weil nichts ihn begrenzte.
- **Eine Schutzvorrichtung fiel vorher still aus:** bei Cloudflare, CrowdStrike, GitLab und Facebook. Ein Schutz, den niemand regelmäßig auslöst, ist eine Vermutung.
- **Die Hilfe hing am Kaputten:** die Statusseite bei Amazon, die Werkzeuge bei Facebook.
- **Stufen helfen fast immer.** Sie sind langweilig, billig und machen aus einem Totalausfall eine Randnotiz.

## Grenzen

- Die Modelle sind stark vereinfacht. Jedes zeigt eine einzige Ursache, während in Wirklichkeit immer mehrere zusammenkamen.
- Im Nachhinein ist jeder Schutz offensichtlich.
- Die Auswahl ist meine, und sie enthält nur Firmen, die offen berichtet haben oder es mussten.
