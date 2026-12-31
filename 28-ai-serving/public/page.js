const [chat, state, text, send, stop] = ['chat', 'state', 'text', 'send', 'stop'].map((id) => document.getElementById(id));
const name = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
const [user, conversation] = [name(), name()];
const messages = [];
let running = null;

function add(message, mine) {
  const item = document.createElement('p');
  if (mine) item.className = 'mine';
  item.textContent = message;
  chat.append(item);
  return item;
}
stop.addEventListener('click', () => running?.abort());
document.querySelector('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const question = text.value.trim();
  if (running || !question) return;
  running = new AbortController();
  [send.hidden, stop.hidden] = [true, false];
  state.textContent = 'Denkt nach …';
  const asked = performance.now();
  let answer = '';
  let item;
  let end;
  try {
    const res = await fetch('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': user },
      body: JSON.stringify({ conversation, messages: [...messages, question] }),
      signal: running.signal,
    });
    if (!res.ok) throw new Error(res.status === 503 ? 'Gerade ist zu viel los. Bitte gleich noch einmal.' : (await res.json()).error);
    add(question, true);
    item = add('', false);
    text.value = '';
    let rest = '';
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      const events = (rest + chunk).split('\n\n');
      rest = events.pop();
      for (const data of events) {
        const piece = JSON.parse(data.slice(6));
        if (piece.end) end = piece.end;
        else {
          if (!answer) state.textContent = `Erstes Wort nach ${Math.round(performance.now() - asked)} ms`;
          item.textContent = answer += piece.text;
        }
      }
    }
    if (!end || end === 'broken') state.textContent = 'Die Antwort ist abgebrochen. Frag gern noch einmal.';
    else if (end === 'length') state.textContent += ', gekürzt';
  } catch (error) {
    state.textContent = error.name === 'AbortError' ? 'Angehalten.' : error.message;
  }
  if (answer) messages.push(question, answer);
  running = null;
  [send.hidden, stop.hidden] = [false, true];
  text.focus();
});
