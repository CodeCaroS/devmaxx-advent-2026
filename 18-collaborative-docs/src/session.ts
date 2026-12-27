// One open document on one device: used by the browser page, the tests and the load script alike.
import { Doc, type Op, type Snapshot } from './crdt.ts';

export interface Batch {
  seq: number;
  site: string;
  n: number;
  ops: Op[];
}
export type ServerMessage =
  | { t: 'init'; seq: number; snapshot: Snapshot }
  | { t: 'batches'; batches: Batch[] }
  | { t: 'ready' }
  | { t: 'error'; error: string };

export class Session {
  doc = new Doc();
  /** Last batch of the shared log that is in our copy. */
  seq = 0;
  ready = false;
  private send: ((message: object) => void) | null = null;
  private outbox: { n: number; ops: Op[] }[] = [];
  private n = 0;
  readonly name: string;
  readonly site: string;

  constructor(name: string, site: string) {
    this.name = name;
    this.site = site;
  }

  get unsent() {
    return this.outbox.length;
  }

  connected(send: (message: object) => void) {
    this.send = send;
    send({ t: 'join', doc: this.name, site: this.site, since: this.seq });
  }
  disconnected() {
    this.send = null;
    this.ready = false;
  }

  /** Typing works at once, online or not. */
  edit(text: string) {
    const ops = this.doc.edit(text, this.site);
    // Large pastes go out in pieces the server accepts.
    for (let i = 0; i < ops.length; i += 500) {
      const batch = { n: ++this.n, ops: ops.slice(i, i + 500) };
      this.outbox.push(batch);
      if (this.ready) this.send?.({ t: 'ops', ...batch });
    }
  }

  receive(message: ServerMessage) {
    if (message.t === 'init') {
      this.doc = Doc.from(message.snapshot);
      this.seq = message.seq;
      // The new copy knows nothing of what is still waiting here. What it already contains is stored and will not come back.
      this.outbox = this.outbox.filter((b) => !b.ops.every((op) => this.doc.includes(op)));
      for (const { ops } of this.outbox) ops.forEach((op) => this.doc.apply(op));
    } else if (message.t === 'batches') {
      for (const { seq, site, n, ops } of message.batches) {
        if (seq <= this.seq) continue;
        ops.forEach((op) => this.doc.apply(op));
        this.seq = seq;
        // Our own batch comes back: now it is stored for good.
        if (site === this.site) this.outbox = this.outbox.filter((b) => b.n > n);
      }
    } else if (message.t === 'ready') {
      this.ready = true;
      // Whatever was typed offline or lost on the way. The server recognises what it already has.
      for (const batch of this.outbox) this.send?.({ t: 'ops', ...batch });
    }
  }
}
