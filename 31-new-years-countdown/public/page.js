import { clockOffset, fetchKey, newId, open, patient } from './card.js';

const $ = (id) => document.getElementById(id);
const say = (text) => ($('state').textContent = text);
const time = new Intl.DateTimeFormat('de', { dateStyle: 'medium', timeStyle: 'short' });
const place = (zone) => zone.split('/').at(-1).replaceAll('_', ' ');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function showCard(id) {
  $('card').hidden = false;
  const [res, offset] = await Promise.all([patient(() => fetch(`/cards/${id}`)), clockOffset()]);
  if (!res.ok) {
    $('closed').hidden = true;
    return say('Diese Karte gibt es nicht. Ist der Link vollständig?');
  }
  // From here on the card is on this device. Only the key is still missing.
  const { opensAt, sealed } = await res.json();
  const left = () => opensAt - (Date.now() + offset);
  $('when').textContent = `am ${time.format(opensAt)} Uhr deiner Zeit.`;
  const waited = left() > 0;
  while (left() > 0) {
    const s = Math.ceil(left() / 1000);
    const [days, clock] = [Math.floor(s / 86400), [Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60, s % 60]];
    $('countdown').textContent = `${days ? `${days} T ` : ''}${clock.map((n) => String(n).padStart(2, '0')).join(':')}`;
    await sleep(Math.max(20, Math.min(left(), left() % 1000 || 1000)));
  }
  $('countdown').textContent = 'Jetzt!';
  // Whoever has been waiting asks within two seconds, not all in the same instant.
  if (waited) await sleep(Math.random() * 2000);
  const card = await open(sealed, await fetchKey(opensAt));
  $('greeting').textContent = card.text;
  $('from').textContent = card.from;
  $('closed').hidden = true;
  $('open').hidden = false;
  // The number from the server may be two seconds old. It must not take back the own clink.
  let clinks = 0;
  const show = (n) => ($('clinks').textContent = `${(clinks = Math.max(clinks, n))} Mal angestoßen`);
  const count = async () => {
    const answer = await fetch(`/cards/${id}/clinks`).catch(() => null);
    if (answer?.ok) show((await answer.json()).clinks);
  };
  $('clink').onclick = async () => {
    $('clink').disabled = true;
    const answer = await fetch(`/cards/${id}/clinks`, { method: 'POST' }).catch(() => null);
    if (!answer?.ok) {
      $('clink').disabled = false;
      return say('Das hat nicht geklappt. Bitte noch einmal.');
    }
    say('Prost!');
    show(clinks + 1);
  };
  count();
  setInterval(() => document.hidden || count(), 10_000);
}

async function showForm() {
  const res = await patient(() => fetch('/world'));
  const { waves } = await res.json();
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = [...new Set([own, ...waves.flatMap((w) => w.zones)])].sort((a, b) => place(a).localeCompare(place(b), 'de'));
  const form = $('write');
  form.elements.zone.append(...zones.map((zone) => new Option(`${place(zone)} (${zone.split('/')[0]})`, zone, zone === own, zone === own)));
  form.hidden = false;
  $('world').hidden = false;
  $('world').querySelector('tbody').append(...waves.map((wave) => {
    const row = document.createElement('tr');
    row.className = wave.opensAt < Date.now() ? 'past' : '';
    const few = wave.zones.slice(0, 4).map(place).join(', ');
    for (const text of [time.format(wave.opensAt), wave.zones.length > 4 ? `${few} und ${wave.zones.length - 4} weitere` : few, wave.cards]) row.insertCell().textContent = text;
    return row;
  }));
  // Stays the same until the card is stored. So a second press does not make a second card.
  let id = newId();
  form.oninput = () => (id = newId());
  form.onsubmit = async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    button.disabled = true;
    say('Wird gespeichert …');
    try {
      const body = JSON.stringify(Object.fromEntries(new FormData(form)));
      const answer = await patient(() => fetch(`/cards/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body }), 6);
      if (!answer.ok) throw new Error('Die Karte wurde nicht angenommen.');
      const link = Object.assign(document.createElement('a'), { href: `/#${id}`, textContent: `${location.origin}/#${id}` });
      $('state').replaceChildren('Fertig. Diesen Link verschicken: ', link);
      form.reset();
      id = newId();
    } catch (error) {
      say(error.message);
    }
    button.disabled = false;
  };
}

// The id stands behind the #, so it is never sent along with the page and all cards share one page.
addEventListener('hashchange', () => location.reload());
const id = location.hash.slice(1);
(id ? showCard(id) : showForm()).catch((error) => say(error.message));
