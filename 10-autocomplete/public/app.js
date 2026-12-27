// Combobox with list autocomplete, following the WAI-ARIA Authoring Practices pattern.
// Focus never leaves the input; the highlighted option is announced through aria-activedescendant.
const DEBOUNCE_MS = 60; // short enough to follow fast typing, long enough to skip keys typed together
const CACHE_MS = 30_000;
const CACHE_SIZE = 200;

const form = document.getElementById('form');
const input = document.getElementById('q');
const list = document.getElementById('list');
const status = document.getElementById('status');
const result = document.getElementById('result');

const cache = new Map(); // typed prefix -> { at, items }; Map keeps insertion order, so the first key is the oldest
let items = [];
let active = -1;
let generation = 0; // bumped on every keystroke: an answer to an older keystroke is dropped
let controller = null;
let timer = 0;

function open(show) {
  list.hidden = !show;
  input.setAttribute('aria-expanded', String(show));
  if (!show) setActive(-1);
}

function setActive(index) {
  active = index;
  for (const [i, option] of [...list.children].entries()) option.setAttribute('aria-selected', String(i === index));
  if (index >= 0) {
    input.setAttribute('aria-activedescendant', `opt-${index}`);
    list.children[index].scrollIntoView({ block: 'nearest' });
  } else {
    input.removeAttribute('aria-activedescendant');
  }
}

function render(suggestions, typed) {
  items = suggestions;
  list.replaceChildren();
  suggestions.forEach((text, i) => {
    const option = document.createElement('li');
    option.id = `opt-${i}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    // textContent only: a suggestion is data, never markup.
    const head = text.toLowerCase().startsWith(typed.toLowerCase()) ? typed.length : 0;
    option.append(text.slice(0, head));
    const rest = document.createElement('b');
    rest.textContent = text.slice(head);
    option.append(rest);
    option.addEventListener('mousedown', (event) => event.preventDefault()); // keep focus in the input
    option.addEventListener('click', () => choose(i));
    list.append(option);
  });
  open(suggestions.length > 0);
  status.textContent = suggestions.length > 0 ? `${suggestions.length} Vorschläge verfügbar` : 'Keine Vorschläge';
}

function remember(typed, suggestions) {
  cache.delete(typed);
  cache.set(typed, { at: Date.now(), items: suggestions });
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
}

async function load(typed, mine) {
  controller?.abort();
  controller = new AbortController();
  try {
    const response = await fetch(`/api/suggest?q=${encodeURIComponent(typed)}`, { signal: controller.signal });
    if (!response.ok) throw new Error(String(response.status));
    const data = await response.json();
    const suggestions = Array.isArray(data.suggestions) ? data.suggestions.filter((s) => typeof s === 'string') : [];
    remember(typed, suggestions);
    // abort() cannot recall an answer that has already arrived, so the generation decides.
    if (mine === generation) render(suggestions, typed);
  } catch (error) {
    if (error.name === 'AbortError' || mine !== generation) return;
    open(false);
    status.textContent = 'Vorschläge sind gerade nicht verfügbar';
  }
}

input.addEventListener('input', () => {
  const typed = input.value.trimStart();
  const mine = ++generation;
  clearTimeout(timer);
  controller?.abort();
  if (!typed) return open(false);
  const hit = cache.get(typed);
  if (hit && Date.now() - hit.at < CACHE_MS) return render(hit.items, typed);
  timer = setTimeout(() => load(typed, mine), DEBOUNCE_MS);
});

function choose(index) {
  input.value = items[index];
  open(false);
  submit(items[index]);
}

function submit(term) {
  const text = term.trim();
  if (!text) return;
  result.textContent = `Gesucht: ${text}`;
  generation++;
  clearTimeout(timer);
  controller?.abort();
  open(false);
  // Fire and forget: a lost count is not worth a message.
  fetch('/api/searches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ q: text }),
    keepalive: true,
  }).catch(() => {});
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (active >= 0) choose(active);
  else submit(input.value);
});

input.addEventListener('keydown', (event) => {
  const shown = !list.hidden;
  if (items.length === 0 && event.key.startsWith('Arrow')) return; // nothing to move through
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (!shown && items.length > 0) open(true);
    setActive(active + 1 >= items.length ? 0 : active + 1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (!shown && items.length > 0) open(true);
    setActive(active <= 0 ? items.length - 1 : active - 1);
  } else if (event.key === 'Escape') {
    if (shown) open(false);
    else {
      input.value = '';
      items = [];
      generation++;
      clearTimeout(timer);
      controller?.abort();
    }
    event.preventDefault();
  }
});

input.addEventListener('blur', () => open(false));
