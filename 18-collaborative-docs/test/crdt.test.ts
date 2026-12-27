import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Doc, type Op } from '../src/crdt.ts';
import { checkOps } from '../src/rooms.ts';

const pick = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
function randomEdit(text: string) {
  const chars = Array.from(text);
  const at = Math.floor(Math.random() * (chars.length + 1));
  if (Math.random() < 0.35) chars.splice(at, Math.floor(Math.random() * 4));
  else chars.splice(at, 0, ...Array.from(pick(['a', 'xyz', 'ö', '👩‍🚀', '\n', 'word '])));
  return chars.join('');
}

test('half an emoji and NUL become replacement characters, because no database stores them', () => {
  const doc = new Doc();
  doc.edit('a\ud83d\0b', 'aaaaaaaa');
  assert.equal(doc.text(), 'a\uFFFD\uFFFDb');
});

test('edits: insert, delete, replace, emoji', () => {
  const doc = new Doc();
  for (const text of ['hello', 'help', '', 'a👍b', 'a👎b', 'a👎👎b', 'b']) {
    doc.edit(text, 'site0001');
    assert.equal(doc.text(), text);
  }
  assert.deepEqual(doc.edit('b', 'site0001'), []);
});

test('two people type at the same place: both words survive in one piece', () => {
  const a = new Doc();
  const ops = a.edit('Start  End', 'base0000');
  const b = new Doc();
  ops.forEach((op) => b.apply(op));
  const fromA = a.edit('Start hello End', 'aaaaaaaa');
  const fromB = b.edit('Start world End', 'bbbbbbbb');
  fromB.forEach((op) => a.apply(op));
  fromA.forEach((op) => b.apply(op));
  assert.equal(a.text(), b.text());
  assert.match(a.text(), /^Start (helloworld|worldhello) End$/);
});

test('any order of delivery ends in the same text (200 random histories)', () => {
  for (let round = 0; round < 200; round++) {
    const sites = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'];
    const docs = sites.map(() => new Doc());
    // Per receiver one queue per author: the order of one author is kept, authors mix at random.
    const queues = docs.map(() => sites.map((): Op[][] => []));
    // An operation may arrive before the one it refers to. Then that queue has to wait.
    const deliver = (to: number, from: number) => {
      const ops = queues[to][from][0];
      if (!ops) return false;
      const own = new Set(ops.filter((o) => o.t === 'i').map((o) => o.id));
      const known = (id: string | null) => id === null || docs[to].has(id) || own.has(id);
      if (!ops.every((o) => known(o.t === 'i' ? o.after : o.id))) return false;
      queues[to][from].shift();
      ops.forEach((op) => docs[to].apply(op));
      if (Math.random() < 0.2) ops.forEach((op) => docs[to].apply(op)); // twice is harmless
      return true;
    };
    for (let step = 0; step < 60; step++) {
      const i = Math.floor(Math.random() * 4);
      if (Math.random() < 0.5) {
        const ops = docs[i].edit(randomEdit(docs[i].text()), sites[i]);
        docs.forEach((_, j) => j !== i && queues[j][i].push(ops));
      } else deliver(i, Math.floor(Math.random() * 4));
    }
    for (let moved = true; moved; ) moved = docs.some((_, to) => sites.some((_, from) => deliver(to, from)));
    assert.ok(queues.flat().every((q) => q.length === 0));
    assert.equal(new Set(docs.map((d) => d.text())).size, 1);
    // A snapshot continues exactly like the original.
    const copy = Doc.from(JSON.parse(JSON.stringify(docs[0].snapshot())));
    const more = docs[1].edit(randomEdit(docs[1].text()), sites[1]);
    more.forEach((op) => (copy.apply(op), docs[0].apply(op)));
    assert.equal(copy.text(), docs[0].text());
  }
});

test('the caret stays behind its character', () => {
  const doc = new Doc();
  doc.edit('abc', 'aaaaaaaa');
  const caret = doc.idBefore(2);
  doc.edit('XXabc', 'bbbbbbbb');
  assert.equal(doc.indexAfter(caret), 4);
  doc.edit('XXac', 'bbbbbbbb');
  assert.equal(doc.indexAfter(caret), 3, 'its character is gone: the place where it was');
  assert.equal(doc.indexAfter(null), 0);
});

test('the server refuses operations that would break other copies', () => {
  const doc = new Doc();
  doc.edit('ab', 'aaaaaaaa');
  const site = 'bbbbbbbb';
  const ok = { t: 'i', id: `3.${site}`, after: '2.aaaaaaaa', ch: 'x' };
  assert.equal(checkOps([ok, { t: 'd', id: ok.id }], site, doc).length, 2);
  for (const bad of [
    { ...ok, id: '3.aaaaaaaa' }, { ...ok, id: `2.${site}` }, { ...ok, after: '9.zzzzzzzz' }, { ...ok, ch: 'xy' }, { ...ok, ch: '' }, { ...ok, ch: '\0' },
    { ...ok, id: `99999999.${site}` }, { ...ok, id: `03.${site}` }, { t: 'd', id: '7.aaaaaaaa' }, { t: 'x' }, null,
  ]) assert.throws(() => checkOps([bad], site, doc), JSON.stringify(bad));
  assert.throws(() => checkOps([], site, doc));
});
