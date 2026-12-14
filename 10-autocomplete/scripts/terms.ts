// Own generator for realistic search terms: German and English words, cities with umlauts, products,
// questions, and a long tail of invented brand names. Nothing here is copied from a data set.
// The order of the result is the popularity order: simple terms first, odd ones last (Zipf counts).

export type Term = { term: string; hits: number };

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const cities = 'berlin hamburg münchen köln frankfurt stuttgart düsseldorf dortmund essen leipzig bremen dresden hannover nürnberg duisburg bochum wuppertal bielefeld bonn münster karlsruhe mannheim augsburg wiesbaden gelsenkirchen mönchengladbach braunschweig kiel chemnitz aachen halle magdeburg freiburg krefeld lübeck mainz erfurt rostock kassel hagen saarbrücken potsdam ludwigshafen oldenburg osnabrück leverkusen heidelberg darmstadt würzburg regensburg ingolstadt ulm göttingen wolfsburg zürich wien salzburg graz innsbruck linz basel bern luzern paris london rom madrid lissabon prag amsterdam kopenhagen stockholm'.split(' ');
const places = 'wetter hotel restaurant apotheke zahnarzt kino flughafen bahnhof stadtplan museum schwimmbad theater arzt bäckerei friseur fahrradladen buchhandlung park zoo eishalle weihnachtsmarkt ferienwohnung autovermietung busbahnhof sehenswürdigkeiten immobilien jobs'.split(' ');
const things = 'laptop handy kopfhörer fernseher kaffeemaschine staubsauger waschmaschine kühlschrank monitor tastatur maus drucker tablet smartwatch kamera lautsprecher router fahrrad rucksack laufschuhe winterjacke matratze schreibtisch bürostuhl regal sofa lampe teppich bohrmaschine grill zelt schlafsack kinderwagen spielzeug puzzle brettspiel gitarre keyboard'.split(' ');
const brands = 'nordlicht kaelber voltaro brenner ostwind lindner havelock mörike sternberg tauber felsner quarz amsel birkenau canto delmare ebersol falke gerlach hartung iltis jasmin kronos lorenz merkur nadel orbis pinguin rabe saturn tulpe urban vektor walnuss xenon yarrow zinnober'.split(' ');
const modifiers = 'test preis angebot gebraucht kaufen vergleich günstig neu bewertung erfahrungen anleitung reparieren zubehör ersatzteile rabatt lieferzeit garantie'.split(' ');
const dishes = 'käsespätzle schnitzel rouladen kartoffelsalat gulasch currywurst apfelstrudel kaiserschmarrn sauerbraten linsensuppe flammkuchen pfannkuchen lebkuchen bratkartoffeln rotkohl semmelknödel spargel grünkohl maultaschen reibekuchen'.split(' ');
const verbs = 'kochen backen reparieren installieren löschen verbinden zurücksetzen aktualisieren übersetzen berechnen'.split(' ');
const subjects = 'drucker router passwort konto handy rezept kalender lebenslauf steuererklärung'.split(' ');
const english = 'weather news football recipes translate calculator timer map flights tickets music lyrics movies shopping banking calendar email'.split(' ');
const syllables = 'ba be bi bo bu ka ke ki ko ku la le li lo lu ma me mi mo mu na ne ni no nu ra re ri ro ru sa se si so su ta te ti to tu va ve vi vo vu za ze zi zo zu'.split(' ');

export function generateTerms(count: number, seed = 1): Term[] {
  const rand = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(rand() * list.length)];
  const brand = () => {
    const parts = 2 + Math.floor(rand() * 2);
    return Array.from({ length: parts }, () => pick(syllables)).join('');
  };
  const model = () => `${pick(['pro', 'max', 'mini', 'air', 'plus', 'lite', 'x', 's'])} ${100 + Math.floor(rand() * 900)}`;
  // Tiers from common to rare. Within a tier the draw is random; duplicates are skipped.
  const tiers: (() => string)[] = [
    () => pick([...cities, ...places, ...things, ...dishes, ...english]),
    () => `${pick(places)} ${pick(cities)}`,
    () => `${pick(things)} ${pick(modifiers)}`,
    () => `${pick(dishes)} rezept`,
    () => `wie ${pick(verbs)} ${pick(subjects)}`,
    () => `${pick(things)} ${pick(brands)} ${pick(modifiers)}`,
    () => `${pick(brands)} ${pick(things)} ${model()}`,
    () => `${brand()} ${pick(things)} ${pick(modifiers)}`,
    () => `${brand()} ${brand()} ${model()}`,
  ];
  const share = [0.0002, 0.03, 0.12, 0.01, 0.01, 0.2, 0.2, 0.2, 0.2257]; // of the final count; the last tier fills the rest
  const seen = new Set<string>();
  const out: string[] = [];
  let attempts = 0;
  for (let t = 0; t < tiers.length && out.length < count; t++) {
    const goal = t === tiers.length - 1 ? count : Math.min(count, out.length + Math.max(1, Math.round(share[t] * count)));
    // A tier can have fewer combinations than its share; after many repeated draws it gives up.
    for (let misses = 0; out.length < goal && misses < 20_000 && attempts < count * 50; attempts++) {
      const term = tiers[t]();
      if (seen.has(term)) misses++;
      else {
        seen.add(term);
        out.push(term);
        misses = 0;
      }
    }
  }
  // Zipf: the n-th term is searched about 1,500,000 / n^1.1 times in the "window", never fewer than once.
  return out.map((term, i) => ({ term, hits: Math.max(1, Math.round(1_500_000 / (i + 1) ** 1.1)) }));
}
