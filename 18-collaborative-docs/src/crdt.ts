// A text as a replicated list of characters (RGA, "replicated growable array").
// Every character has an id that is unique forever. An insert says "after that character", never "at position 17",
// so it means the same thing on every copy, no matter what others typed in between.
// This file runs on the server and, with the types stripped, in the browser.

/** "counter.site". The counter is always higher than any the author has seen. */
export type Id = string;
export type Op = { t: 'i'; id: Id; after: Id | null; ch: string } | { t: 'd'; id: Id };
/** All characters in order, deleted ones without text. */
export type Snapshot = [id: Id, ch: string | null][];

interface Node {
  id: Id;
  ch: string;
  deleted: boolean;
  next: Node | null;
}

export const counterOf = (id: Id) => Number(id.slice(0, id.indexOf('.')));
function higher(a: Id, b: Id) {
  const [x, y] = [counterOf(a), counterOf(b)];
  return x === y ? a > b : x > y;
}

export class Doc {
  private head: Node = { id: '', ch: '', deleted: true, next: null };
  private nodes = new Map<Id, Node>();
  /** Highest counter seen. */
  clock = 0;

  has(id: Id) {
    return this.nodes.has(id);
  }

  /** Is this already part of the text? */
  includes(op: Op) {
    const node = this.nodes.get(op.id);
    return node !== undefined && (op.t === 'i' || node.deleted);
  }

  /** Doing the same operation twice changes nothing. */
  apply(op: Op) {
    if (op.t === 'd') {
      const node = this.nodes.get(op.id);
      if (!node) throw new Error(`Delete of unknown ${op.id}`);
      // The character stays as a tombstone: others may still insert after it.
      node.deleted = true;
      node.ch = '';
      return;
    }
    if (this.nodes.has(op.id)) return;
    let left = op.after === null ? this.head : this.nodes.get(op.after);
    if (!left) throw new Error(`Insert after unknown ${op.after}`);
    // Several people inserted at the same place: the higher id goes first, on every copy.
    // Whatever hangs on such a character has an even higher id, so words stay together.
    while (left.next && higher(left.next.id, op.id)) left = left.next;
    const node: Node = { id: op.id, ch: op.ch, deleted: false, next: left.next };
    left.next = node;
    this.nodes.set(op.id, node);
    this.clock = Math.max(this.clock, counterOf(op.id));
  }

  private *visible() {
    for (let n = this.head.next; n; n = n.next) if (!n.deleted) yield n;
  }
  chars() {
    return Array.from(this.visible(), (n) => n.ch);
  }
  text() {
    return this.chars().join('');
  }

  /** Turns "the text now looks like this" into operations and applies them here. */
  edit(target: string, site: string): Op[] {
    const now = [...this.visible()];
    // Whole code points: an emoji is never torn in two. Half ones and NUL, which no database stores as text, are replaced.
    const want = Array.from(target.toWellFormed().replaceAll('\0', '\uFFFD'));
    let start = 0;
    while (start < now.length && start < want.length && now[start].ch === want[start]) start++;
    let end = 0;
    while (end < now.length - start && end < want.length - start && now[now.length - 1 - end].ch === want[want.length - 1 - end]) end++;
    const ops: Op[] = now.slice(start, now.length - end).map((n) => ({ t: 'd', id: n.id }));
    let after = start ? now[start - 1].id : null;
    let counter = this.clock;
    for (const ch of want.slice(start, want.length - end)) {
      const id = `${++counter}.${site}`;
      ops.push({ t: 'i', id, after, ch });
      after = id;
    }
    ops.forEach((op) => this.apply(op));
    return ops;
  }

  /** The caret as "after this character", so that it stays put while others type. */
  idBefore(index: number): Id | null {
    let i = 0;
    for (const n of this.visible()) if (++i === index) return n.id;
    return null;
  }
  indexAfter(id: Id | null) {
    let index = 0;
    if (id === null) return 0;
    for (let n = this.head.next; n; n = n.next) {
      if (!n.deleted) index++;
      if (n.id === id) return index;
    }
    return index;
  }

  snapshot(): Snapshot {
    const out: Snapshot = [];
    for (let n = this.head.next; n; n = n.next) out.push([n.id, n.deleted ? null : n.ch]);
    return out;
  }
  static from(snapshot: Snapshot) {
    const doc = new Doc();
    let last = doc.head;
    for (const [id, ch] of snapshot) {
      last = last.next = { id, ch: ch ?? '', deleted: ch === null, next: null };
      doc.nodes.set(id, last);
      doc.clock = Math.max(doc.clock, counterOf(id));
    }
    return doc;
  }
}
