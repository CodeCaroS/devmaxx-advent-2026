import { ChatError, type Bus, type Client, type Message, type Store } from '../src/chat.ts';

/** In-memory store with the same promises as the Postgres one: seq per conversation, resend returns the same row. */
export function fakeStore() {
  const convs = new Map<string, { members: Map<string, { delivered: number; read: number }>; messages: Message[] }>();
  const hooks = { failSend: false, failFetch: false, beforeFetch: undefined as undefined | (() => Promise<void>), sendGate: undefined as undefined | Promise<void> };
  const calls = { fetch: 0 };
  let clock = 1000;
  const store: Store = {
    async send(conv, user, id, body) {
      if (hooks.sendGate) await hooks.sendGate;
      if (hooks.failSend) throw new Error('db down');
      const c = convs.get(conv);
      if (!c?.members.has(user)) throw new ChatError('forbidden');
      const same = c.messages.find((m) => m.from === user && m.id === id);
      if (same) {
        if (same.body !== body) throw new ChatError('conflict');
        return { message: same, duplicate: true };
      }
      const message = { conv, seq: c.messages.length + 1, id, from: user, body, ts: clock++ };
      c.messages.push(message);
      return { message, duplicate: false };
    },
    async fetchAfter(conv, after, limit) {
      calls.fetch++;
      if (hooks.failFetch) throw new Error('db down');
      // The snapshot is taken now, before a hook may let more messages in: the nasty order for a catch-up.
      const page = (convs.get(conv)?.messages ?? []).filter((m) => m.seq > after).slice(0, limit);
      await hooks.beforeFetch?.();
      return page;
    },
    async positions(conv, user) {
      return convs.get(conv)?.members.get(user) ?? null;
    },
    async setPosition() {
      throw new Error('not used');
    },
    async heads(list) {
      return new Map(list.map((conv) => [conv, convs.get(conv)?.messages.length ?? 0]));
    },
    async createConversation(conv, members) {
      if (convs.has(conv)) return false;
      convs.set(conv, { members: new Map(members.map((m) => [m, { delivered: 0, read: 0 }])), messages: [] });
      return true;
    },
    async ping() {},
  };
  return { store, convs, hooks, calls };
}

/** Stands in for Redis between several hubs. Each hub gets its own bus; drop/down are switches for the tests. */
export function fakeNetwork() {
  const buses: { subs: Set<string>; cb: (m: Message) => void }[] = [];
  const state = { down: false, dropIf: undefined as undefined | ((m: Message) => boolean), published: [] as number[] };
  return {
    state,
    bus(): Bus {
      const me = { subs: new Set<string>(), cb: (_: Message) => {} };
      buses.push(me);
      return {
        async publish(m) {
          if (state.down) throw new Error('Redis down');
          state.published.push(m.seq);
          if (state.dropIf?.(m)) return;
          for (const b of buses) if (b.subs.has(m.conv)) b.cb(m);
        },
        subscribe: (conv) => void me.subs.add(conv),
        unsubscribe: (conv) => void me.subs.delete(conv),
        listen: (cb) => void (me.cb = cb),
        up: () => !state.down,
      };
    },
    subscribed: (index: number) => [...buses[index].subs],
  };
}

export function fakeClient(buffered = 0) {
  const out: any[] = [];
  const state = { buffered, closed: undefined as undefined | number };
  const client: Client = {
    send: (text) => void out.push(JSON.parse(text)),
    buffered: () => state.buffered,
    close: (code) => void (state.closed = code),
  };
  return { client, out, state, msgs: (conv = 'c1') => out.filter((m) => m.t === 'msg' && m.conv === conv).map((m) => m.seq as number) };
}
