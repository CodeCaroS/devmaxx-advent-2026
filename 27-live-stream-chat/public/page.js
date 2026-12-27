const query = new URLSearchParams(location.search);
const room = query.get('room') ?? 'stream';
const user = query.get('user') ?? `Gast ${1000 + Math.floor(Math.random() * 9000)}`;
const [state, chat, text] = ['state', 'chat', 'text'].map((id) => document.getElementById(id));
const waiting = new Map(); // sent, but not confirmed yet
const GIVE_UP_MS = 50 * 60_000; // the server recognises a repeated message for an hour
let position = null;
let socket;
let tries = 0;

function show({ position: reached, events, fresh, missed }) {
  position = reached;
  tries = 0; // only now: a server that accepts and hangs up at once must not be asked again and again
  if (fresh) chat.replaceChildren();
  // Somebody who scrolled up to read is not pulled down again.
  const following = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 50;
  const added = document.createDocumentFragment();
  const all = (attribute, value) => [...chat.children, ...added.children].filter((item) => item.dataset[attribute] === value);
  if (missed) added.append(Object.assign(document.createElement('li'), { textContent: '… hier fehlen ältere Nachrichten …' }));
  for (const event of events) {
    if (event.removed) all('id', event.removed).forEach((item) => item.remove());
    else if (event.banned) all('user', event.banned).forEach((item) => item.remove());
    else {
      const item = document.createElement('li');
      Object.assign(item.dataset, { id: event.id, user: event.user });
      const name = document.createElement('strong');
      name.textContent = `${event.user}: `;
      item.append(name, event.text);
      added.append(item);
    }
  }
  chat.append(added);
  while (chat.children.length > 300) chat.firstChild.remove();
  if (following) chat.scrollTop = chat.scrollHeight;
}

function connect() {
  const address = new URL('/ws', location.href.replace(/^http/, 'ws'));
  address.search = new URLSearchParams({ room, user, ...(position && { after: position }) });
  socket = new WebSocket(address);
  socket.onopen = () => {
    state.textContent = `Verbunden als ${user}`;
    waiting.forEach(({ message, since }, key) => {
      if (Date.now() - since < GIVE_UP_MS) return socket.send(JSON.stringify({ key, text: message }));
      waiting.delete(key); // did it arrive back then? Better missing than there twice
      state.textContent = `Nicht sicher gesendet: „${message}“`;
    });
  };
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.events) return show(message);
    if (message.stored) return waiting.delete(message.stored);
    const sent = waiting.get(message.refused)?.message;
    if (message.reason === 'banned') {
      waiting.delete(message.refused);
      state.textContent = 'Du kannst hier nicht mehr schreiben.';
    } else setTimeout(() => waiting.has(message.refused) && socket.readyState === 1 && socket.send(JSON.stringify({ key: message.refused, text: sent })), message.waitMs);
  };
  socket.onclose = () => {
    state.textContent = 'Verbindung weg, versuche es wieder …';
    // Not all at once, or the next server falls over too.
    setTimeout(connect, Math.random() * Math.min(10_000, 500 * 2 ** tries++));
  };
}
document.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!text.value.trim()) return;
  const key = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  waiting.set(key, { message: text.value, since: Date.now() });
  if (socket.readyState === 1) socket.send(JSON.stringify({ key, text: text.value }));
  text.value = '';
});
connect();
