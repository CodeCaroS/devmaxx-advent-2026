import type { Actor, Design, Step } from './explore.ts';

export interface Proposal {
  name: string;
  /** What the review should say. */
  good: boolean;
  design: Design<any>;
}
export interface Review {
  title: string;
  /** What the team wants to build, and what must hold. */
  goal: string;
  proposals: Proposal[];
}
const pair = <D>(names: string[], steps: (name: string) => Step<D>[], more: Partial<Actor<D>> = {}): Actor<D>[] => names.map((name) => ({ name, steps: steps(name), ...more }));

// 1 ------------------------------------------------------------------------------------------------
type Likes = { likes: number; memory: Record<string, number> };
const counted = (d: Likes) => d.likes !== 2 && `2 Personen, aber ${d.likes} gezählt`;
const likes: Review = {
  title: 'Gefällt-mir-Zähler',
  goal: 'Jedes Herz zählt genau einmal.',
  proposals: [
    {
      name: 'Zähler lesen, eins dazu, zurückschreiben',
      good: false,
      design: {
        start: { likes: 0, memory: {} } as Likes,
        actors: pair<Likes>(['Anfrage A', 'Anfrage B'], (me) => [
          { name: 'liest den Zähler', run: (d) => void (d.memory[me] = d.likes) },
          { name: 'schreibt den Zähler plus eins', run: (d) => void (d.likes = d.memory[me] + 1) },
        ]),
        atTheEnd: counted,
      },
    },
    {
      name: 'Die Datenbank zählt selbst (likes = likes + 1)',
      good: true,
      design: { start: { likes: 0, memory: {} } as Likes, actors: pair<Likes>(['Anfrage A', 'Anfrage B'], () => [{ name: 'erhöht um eins', run: (d) => void d.likes++ }]), atTheEnd: counted },
    },
  ],
};

// 2 ------------------------------------------------------------------------------------------------
type Names = { rows: string[]; free: Record<string, boolean>; answer: Record<string, string> };
const oneOwner = (d: Names) => d.rows.length > 1 && 'Zwei Konten heißen „mia“';
const names: Review = {
  title: 'Anmeldung mit Wunschnamen',
  goal: 'Jeden Namen gibt es nur einmal.',
  proposals: [
    {
      name: 'Erst nachsehen, ob der Name frei ist, dann anlegen',
      good: false,
      design: {
        start: { rows: [], free: {}, answer: {} } as Names,
        actors: pair<Names>(['Person A', 'Person B'], (me) => [
          { name: 'sieht nach, ob „mia“ frei ist', run: (d) => void (d.free[me] = !d.rows.includes('mia')) },
          { name: 'legt das Konto an, wenn frei', run: (d) => void (d.free[me] && d.rows.push('mia')) },
        ]),
        never: oneOwner,
      },
    },
    {
      name: 'Einfach anlegen, die Datenbank lehnt den zweiten ab (UNIQUE)',
      good: true,
      design: {
        start: { rows: [], free: {}, answer: {} } as Names,
        actors: pair<Names>(['Person A', 'Person B'], (me) => [
          { name: 'legt „mia“ an', run: (d) => void (d.rows.includes('mia') ? (d.answer[me] = 'vergeben') : (d.rows.push('mia'), (d.answer[me] = 'angelegt'))) },
        ]),
        never: oneOwner,
        atTheEnd: (d: Names) => Object.values(d.answer).sort().join() !== 'angelegt,vergeben' && 'Jemand bekam die falsche Antwort',
      },
    },
  ],
};

// 3 ------------------------------------------------------------------------------------------------
type Cache = { db: string; cache: string | null; ticket: number; read: string; mine: number };
const startCache: Cache = { db: 'alt', cache: null, ticket: 0, read: '', mine: 0 };
const fresh = (d: Cache) => d.cache !== null && d.cache !== d.db && `Im Zwischenspeicher steht „${d.cache}“, in der Datenbank „${d.db}“, und daran ändert sich nichts mehr`;
const reader: Actor<Cache> = {
  name: 'Leser',
  steps: [
    { name: 'findet nichts im Zwischenspeicher', run: (d) => (d.cache === null ? undefined : 'end') },
    { name: 'liest die Datenbank', run: (d) => void (d.read = d.db) },
    { name: 'legt das Gelesene in den Zwischenspeicher', run: (d) => void (d.cache = d.read) },
  ],
};
const write: Step<Cache> = { name: 'schreibt „neu“ in die Datenbank', run: (d) => void (d.db = 'neu') };
const clear: Step<Cache> = { name: 'löscht den Zwischenspeicher', run: (d) => void ((d.cache = null), d.ticket++) };
const cache: Review = {
  title: 'Zwischenspeicher für Produkte',
  goal: 'Nach einer Änderung bleibt kein alter Preis hängen.',
  proposals: [
    { name: 'Erst den Zwischenspeicher löschen, dann die Datenbank ändern', good: false, design: { start: startCache, actors: [{ name: 'Änderung', steps: [clear, write] }, reader], atTheEnd: fresh } },
    { name: 'Erst die Datenbank ändern, dann löschen', good: false, design: { start: startCache, actors: [{ name: 'Änderung', steps: [write, clear] }, reader], atTheEnd: fresh } },
    {
      name: 'Dazu ein Zettel: Hineinlegen gilt nur, wenn seit dem Nachsehen niemand gelöscht hat',
      good: true,
      design: {
        start: startCache,
        actors: [
          { name: 'Änderung', steps: [write, clear] },
          {
            name: 'Leser',
            steps: [
              { name: 'findet nichts und merkt sich die Nummer der letzten Löschung', run: (d) => ((d.mine = d.ticket), d.cache === null ? undefined : 'end') },
              reader.steps[1],
              { name: 'legt es hinein, wenn die Nummer noch stimmt', run: (d) => void (d.mine === d.ticket && (d.cache = d.read)) },
            ],
          },
        ],
        atTheEnd: fresh,
      },
    },
  ],
};

// 4 ------------------------------------------------------------------------------------------------
type Orders = { order: boolean; outbox: boolean; queue: number; mails: number; known: boolean };
const startOrders: Orders = { order: false, outbox: false, queue: 0, mails: 0, known: false };
const save: Step<Orders> = { name: 'speichert die Bestellung', run: (d) => void (d.order = true) };
const publish: Step<Orders> = { name: 'meldet „bestellt“ an die Warteschlange', run: (d) => void d.queue++ };
const mailer: Actor<Orders> = {
  name: 'Mailversand',
  kind: 'service',
  steps: [{ name: 'verschickt die Bestätigung', when: (d) => d.queue > 0, run: (d) => void (d.queue--, d.mails++) }],
};
const agree = (d: Orders) => (d.order && !d.mails ? 'Bestellt, aber niemand erfährt davon' : !d.order && d.mails ? 'Bestätigung ohne Bestellung' : false);
const outbox: Review = {
  title: 'Bestellung mit Bestätigungsmail',
  goal: 'Zu jeder Bestellung genau eine Mail, auch wenn der Server im falschen Moment abstürzt.',
  proposals: [
    { name: 'Speichern, dann melden', good: false, design: { start: startOrders, actors: [{ name: 'Shop', crash: 'gone', steps: [save, publish] }, mailer], atTheEnd: agree } },
    { name: 'Melden, dann speichern', good: false, design: { start: startOrders, actors: [{ name: 'Shop', crash: 'gone', steps: [publish, save] }, mailer], atTheEnd: agree } },
    {
      name: 'Meldung in derselben Transaktion ablegen, ein Bote bringt sie weg, der Empfänger erkennt Wiederholungen',
      good: true,
      design: {
        start: startOrders,
        actors: [
          { name: 'Shop', steps: [{ name: 'speichert Bestellung und Meldung zusammen', run: (d) => void ((d.order = true), (d.outbox = true)) }] },
          {
            name: 'Bote',
            crash: 'restart',
            steps: [
              { name: 'findet eine Meldung', when: (d) => d.order, run: (d) => (d.outbox ? undefined : 'end') },
              publish,
              { name: 'streicht sie aus der Ablage', run: (d) => void (d.outbox = false) },
            ],
          },
          // Twice, because after a crash the messenger may bring the same message again.
          ...pair<Orders>(['Mailversand'], () => Array.from({ length: 2 }, () => ({ name: 'nimmt die Meldung und schickt die Mail, wenn er sie noch nicht kennt', when: (d: Orders) => d.queue > 0, run: (d: Orders) => void (d.queue--, d.known || d.mails++, (d.known = true)) })), { kind: 'service' }),
        ],
        never: (d: Orders) => d.mails > 1 && 'Zwei Mails',
        atTheEnd: agree,
      },
    },
  ],
};

// 5 ------------------------------------------------------------------------------------------------
type Pay = { asked: number; charged: number; answer: boolean; silence: boolean; gaveUp: boolean; seen: string[] };
function paying(charge: (d: Pay) => void, retry: boolean): Design<Pay> {
  const trouble = (name: string, when: (d: Pay) => boolean, run: (d: Pay) => void) => ({ name: 'Leitung', kind: 'chance' as const, steps: [{ name, when: (d: Pay) => !d.silence && !d.gaveUp && when(d), run: (d: Pay) => void (run(d), (d.silence = true)) }] });
  return {
    start: { asked: 0, charged: 0, answer: false, silence: false, gaveUp: false, seen: [] },
    actors: [
      {
        name: 'Shop',
        steps: [
          { name: 'bittet um 50 Euro', run: (d) => void d.asked++ },
          { name: 'bekommt die Antwort oder wartet 2 Sekunden vergeblich', when: (d) => d.answer || d.silence, run: (d) => (d.answer || !retry ? ((d.gaveUp = !d.answer), 'end') : undefined) },
          { name: 'bittet noch einmal', run: (d) => void d.asked++ },
          { name: 'bekommt die Antwort', when: (d) => d.answer, run: () => {} },
        ],
      },
      ...pair<Pay>(['Anbieter'], () => Array.from({ length: 2 }, () => ({ name: 'bucht ab und antwortet', when: (d: Pay) => d.asked > 0, run: (d: Pay) => void (d.asked--, charge(d), (d.answer = true)) })), { kind: 'service' }),
      // One of these per run.
      trouble('verliert die Anfrage', (d) => d.asked > 0, (d) => void d.asked--),
      trouble('verliert die Antwort', (d) => d.answer, (d) => void (d.answer = false)),
      trouble('ist gerade langsam', (d) => d.asked > 0, () => {}),
    ],
    never: (d) => d.charged > 1 && 'Der Kunde hat zweimal bezahlt',
    atTheEnd: (d) => (d.gaveUp && d.charged > 0 ? 'Der Kunde hat bezahlt und bekommt nichts' : !d.gaveUp && !d.charged && 'Der Kunde bekommt etwas, ohne zu bezahlen'),
  };
}
const payment: Review = {
  title: 'Bezahlen über einen fremden Anbieter',
  goal: 'Eine Bestellung wird genau einmal bezahlt, auch wenn die Leitung hakt.',
  proposals: [
    { name: 'Keine Antwort? Dann noch einmal abbuchen', good: false, design: paying((d) => void d.charged++, true) },
    { name: 'Keine Antwort? Dann gilt es als nicht bezahlt', good: false, design: paying((d) => void d.charged++, false) },
    { name: 'Noch einmal fragen, mit demselben Schlüssel', good: true, design: paying((d) => void (d.seen.includes('bestellung-1') || (d.seen.push('bestellung-1'), d.charged++)), true) },
  ],
};

// 6 ------------------------------------------------------------------------------------------------
type Lock = { holder: string | null; number: number; mine: Record<string, number>; highest: number; writes: string[]; sure: Record<string, boolean> };
const startLock: Lock = { holder: null, number: 0, mine: {}, highest: 0, writes: [], sure: {} };
const take = (me: string): Step<Lock> => ({ name: 'nimmt die Sperre', when: (d) => d.holder === null, run: (d) => void ((d.holder = me), (d.mine[me] = ++d.number)) });
const release = (me: string): Step<Lock> => ({ name: 'gibt die Sperre zurück', run: (d) => void (d.holder === me && (d.holder = null)) });
const expiry: Actor<Lock> = { name: 'Zeit', kind: 'chance', steps: [{ name: 'die Sperre läuft ab, weil ihr Besitzer gerade stockt', when: (d) => d.holder !== null, run: (d) => void (d.holder = null) }] };
/** The one with the older number must not write after the newer one. */
const inOrder = (d: Lock) => d.writes.some((w, i) => i > 0 && d.mine[w] < d.mine[d.writes[i - 1]]) && `${d.writes.at(-1)} überschreibt das neuere Ergebnis von ${d.writes.at(-2)}`;
const lock: Review = {
  title: 'Sperre mit Ablaufzeit',
  goal: 'Nur einer schreibt die Datei, und niemand überschreibt etwas Neueres.',
  proposals: [
    {
      name: 'Sperre nehmen, schreiben, zurückgeben',
      good: false,
      design: { start: startLock, actors: [...pair<Lock>(['Worker A', 'Worker B'], (me) => [take(me), { name: 'schreibt die Datei', run: (d) => void d.writes.push(me) }, release(me)]), expiry], never: inOrder },
    },
    {
      name: 'Direkt vor dem Schreiben nachsehen, ob die Sperre noch gilt',
      good: false,
      design: {
        start: startLock,
        actors: [
          ...pair<Lock>(['Worker A', 'Worker B'], (me) => [
            take(me),
            { name: 'sieht nach: Die Sperre gehört noch ihm', run: (d) => (d.holder === me ? undefined : 'end') },
            { name: 'schreibt die Datei', run: (d) => void d.writes.push(me) },
            release(me),
          ]),
          expiry,
        ],
        never: inOrder,
      },
    },
    {
      name: 'Jede Sperre hat eine höhere Nummer, und der Speicher lehnt ältere Nummern ab',
      good: true,
      design: {
        start: startLock,
        actors: [
          ...pair<Lock>(['Worker A', 'Worker B'], (me) => [
            take(me),
            { name: 'schreibt mit seiner Nummer', run: (d) => void (d.mine[me] >= d.highest && ((d.highest = d.mine[me]), d.writes.push(me))) },
            release(me),
          ]),
          expiry,
        ],
        never: inOrder,
      },
    },
  ],
};

// 7 ------------------------------------------------------------------------------------------------
type Jobs = { waiting: boolean; taken: boolean; points: number; done: boolean };
const startJobs: Jobs = { waiting: true, taken: false, points: 0, done: false };
const pick: Step<Jobs> = { name: 'holt den Auftrag', run: (d) => (d.waiting ? undefined : 'end') };
const tick: Step<Jobs> = { name: 'hakt ihn ab', run: (d) => void (d.waiting = false) };
const credit: Step<Jobs> = { name: 'schreibt 100 Punkte gut', run: (d) => void (d.points += 100) };
const paid = (d: Jobs) => d.points !== 100 && (d.points ? `${d.points} Punkte statt 100` : 'Der Auftrag ist abgehakt, aber die Punkte fehlen');
const jobs: Review = {
  title: 'Treuepunkte aus der Warteschlange',
  goal: 'Jeder Auftrag wirkt genau einmal, auch wenn der Worker abstürzt.',
  proposals: [
    { name: 'Auftrag abhaken, dann Punkte gutschreiben', good: false, design: { start: startJobs, actors: [{ name: 'Worker', crash: 'restart', steps: [pick, tick, credit] }], atTheEnd: paid } },
    { name: 'Punkte gutschreiben, dann abhaken', good: false, design: { start: startJobs, actors: [{ name: 'Worker', crash: 'restart', steps: [pick, credit, tick] }], atTheEnd: paid } },
    {
      name: 'Punkte und den Vermerk „Auftrag erledigt“ in einer Transaktion, danach abhaken',
      good: true,
      design: {
        start: startJobs,
        actors: [{ name: 'Worker', crash: 'restart', steps: [pick, { name: 'schreibt Punkte und Vermerk, wenn der Vermerk noch fehlt', run: (d) => void (d.done || ((d.points += 100), (d.done = true))) }, tick] }],
        atTheEnd: paid,
      },
    },
  ],
};

// 8 ------------------------------------------------------------------------------------------------
/** The columns are "name" (old) and "full_name" (new). undefined: the column does not exist. */
type Table = { old?: string | null; new?: string | null; version: Record<string, number>; wanted: string; broken: string };
/** What each version of the app does. */
interface Version {
  write: ('old' | 'new')[];
  read: 'old' | 'new';
}
function rollout(versions: Version[], deploy: Step<Table>[]): Design<Table> {
  const use = (d: Table, server: string) => versions[d.version[server]];
  // null marks "nothing here yet". A column that is not there at all breaks the request.
  const person = (name: string, server: string, other: string): Actor<Table> => ({
    name,
    steps: [
      { name: `ändert den Namen über ${server}`, run(d) {
        for (const column of use(d, server).write) {
          if (!(column in d)) d.broken = `${server} schreibt in eine Spalte, die es nicht gibt`;
          else d[column] = 'Mia Neu';
        }
        d.wanted = 'Mia Neu';
      } },
      { name: `sieht ihn sich über ${other} an`, run: (d) => check(d, other) },
    ],
  });
  const check = (d: Table, server: string) => {
    const column = use(d, server).read;
    if (!(column in d)) d.broken = `${server} liest eine Spalte, die es nicht gibt`;
    else if (d[column] !== d.wanted) d.broken = `${server} zeigt „${d[column] ?? 'nichts'}“ statt „${d.wanted}“`;
  };
  return {
    start: { old: 'Mia Alt', version: { 'Server 1': 0, 'Server 2': 0 }, wanted: 'Mia Alt', broken: '' },
    actors: [{ name: 'Auslieferung', steps: deploy }, person('Mia', 'Server 1', 'Server 2')],
    never: (d) => d.broken || false,
    // Afterwards both servers must show the right name.
    atTheEnd(d) {
      const copy = structuredClone(d);
      for (const server of ['Server 1', 'Server 2']) check(copy, server);
      return copy.broken || false;
    },
  };
}
const renew = (server: string, version: number, what: string): Step<Table> => ({ name: `${server} bekommt ${what}`, run: (d) => void (d.version[server] = version) });
const both = (version: number, what: string) => [renew('Server 1', version, what), renew('Server 2', version, what)];
const addColumn: Step<Table> = { name: 'legt die neue Spalte an', run: (d) => void (d.new = null) };
const copyAll: Step<Table> = { name: 'kopiert alle Namen in die neue Spalte', run: (d) => void (d.new = d.old) };
const dropColumn: Step<Table> = { name: 'entfernt die alte Spalte', run: (d) => void delete d.old };
const OLD: Version = { write: ['old'], read: 'old' };
const NEW: Version = { write: ['new'], read: 'new' };
const rename: Review = {
  title: 'Spalte umbenennen im laufenden Betrieb',
  goal: 'Während der Auslieferung geht jede Anfrage gut, und keine Änderung verschwindet.',
  proposals: [
    {
      name: 'Spalte umbenennen, dann die Server erneuern',
      good: false,
      design: rollout([OLD, NEW], [{ name: 'benennt die Spalte um', run: (d) => void ((d.new = d.old), delete d.old) }, ...both(1, 'die neue Version')]),
    },
    { name: 'Neue Spalte anlegen, kopieren, Server erneuern, alte Spalte entfernen', good: false, design: rollout([OLD, NEW], [addColumn, copyAll, ...both(1, 'die neue Version'), dropColumn]) },
    {
      name: 'In kleinen Schritten: erst beide Spalten schreiben, dann kopieren, dann die neue lesen, zuletzt die alte entfernen',
      good: true,
      design: rollout(
        [OLD, { write: ['old', 'new'], read: 'old' }, { write: ['old', 'new'], read: 'new' }, NEW],
        [addColumn, ...both(1, 'Version 2 (schreibt beide)'), copyAll, ...both(2, 'Version 3 (liest die neue)'), ...both(3, 'Version 4 (nur noch die neue)'), dropColumn],
      ),
    },
  ],
};

export const reviews: Review[] = [likes, names, cache, outbox, payment, lock, jobs, rename];
