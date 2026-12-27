// Asks again by itself, as often as the server suggests. So nobody has to press refresh.
const NAMES = {
  announced: 'Angekündigt',
  picked_up: 'Abgeholt',
  in_transit: 'Unterwegs',
  out_for_delivery: 'Wird heute zugestellt',
  failed_attempt: 'Niemand angetroffen',
  delivered: 'Zugestellt',
  returned: 'Zurück an den Absender',
};
const form = document.querySelector('form');
const [status, history, checked] = ['status', 'history', 'checked'].map((id) => document.getElementById(id));
const time = (value) => new Date(value).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
let round = 0;
let timer;
let shown = '';

async function show(id, mine = ++round) {
  clearTimeout(timer);
  let wait = 60;
  try {
    // no-cache: the browser asks with the version it knows and mostly gets a tiny "nothing new".
    const res = await fetch(`/packages/${encodeURIComponent(id)}`, { cache: 'no-cache' });
    if (mine !== round) return; // another number was entered meanwhile
    if (res.status === 404) {
      status.textContent = 'Noch nicht bekannt. Oft dauert es bis zum ersten Scan ein paar Stunden.';
      history.replaceChildren();
    } else if (!res.ok) throw new Error(res.status);
    else {
      const view = await res.json();
      status.textContent = `${NAMES[view.status]}: ${view.place}, ${time(view.at)}`;
      history.replaceChildren(
        ...view.history.map((step) => {
          const item = document.createElement('li');
          item.textContent = `${time(step.at)}: ${NAMES[step.status]}, ${step.place}`;
          return item;
        }),
      );
      wait = view.askAgainSeconds;
    }
    checked.textContent = `Stand ${new Date().toLocaleTimeString('de-DE')}`;
  } catch {
    if (mine !== round) return;
    checked.textContent = status.textContent ? 'Gerade keine Verbindung, der letzte Stand bleibt stehen.' : 'Gerade keine Verbindung. Der nächste Versuch kommt von selbst.';
  }
  // A bit of chance, or everybody who opened the page at noon would ask in the same second.
  if (wait) timer = setTimeout(() => show(id, mine), wait * 1000 * (0.8 + Math.random() * 0.4));
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const id = form.elements.package.value.trim();
  // The same number again changes no address, so there would be no hashchange.
  if (location.hash === `#${id}`) fromAddress();
  else location.hash = id;
});
function fromAddress() {
  const id = location.hash.slice(1);
  if (!/^[\w-]{4,40}$/.test(id)) return;
  // What stands there belongs to another package and must not be read as the answer for this one.
  if (id !== shown) for (const part of [status, history, checked]) part.replaceChildren();
  shown = id;
  form.elements.package.value = id;
  show(id);
}
addEventListener('hashchange', fromAddress);
fromAddress();
