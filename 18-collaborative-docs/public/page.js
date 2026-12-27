import { Session } from './session.js';

const name = /^#[\w-]{1,64}$/.test(location.hash) ? location.hash.slice(1) : 'notizen';
const site = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
const session = new Session(name, site);
const area = document.querySelector('#text');
const state = document.querySelector('#state');
document.querySelector('#name').textContent = name;
addEventListener('hashchange', () => location.reload());

const codePoints = (text) => Array.from(text).length;
const show = () => {
  const open = session.unsent ? `, ${session.unsent} Änderung(en) noch nicht gespeichert` : ', alles gespeichert';
  state.textContent = (session.ready ? 'Verbunden' : 'Offline, Weiterschreiben geht') + open;
};

area.addEventListener('input', () => {
  session.edit(area.value);
  show();
});
addEventListener('beforeunload', (event) => {
  if (session.unsent) event.preventDefault();
});

function draw() {
  const text = session.doc.text();
  if (text === area.value) return;
  area.value = text;
}

function connect(wait = 500) {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => session.connected((message) => ws.send(JSON.stringify(message)));
  ws.onmessage = ({ data }) => {
    // Remember which character the caret stands behind, not its position.
    const before = [area.selectionStart, area.selectionEnd].map((at) => session.doc.idBefore(codePoints(area.value.slice(0, at))));
    session.receive(JSON.parse(data));
    if (session.ready) {
      wait = 500;
      area.disabled = false;
    }
    const changed = area.value !== session.doc.text();
    draw();
    if (changed) {
      const chars = Array.from(area.value);
      const [from, to] = before.map((id) => chars.slice(0, session.doc.indexAfter(id)).join('').length);
      area.setSelectionRange(from, to);
    }
    show();
  };
  ws.onclose = () => {
    session.disconnected();
    show();
    setTimeout(() => connect(Math.min(wait * 2, 10_000)), wait * (0.5 + Math.random()));
  };
}
connect();
