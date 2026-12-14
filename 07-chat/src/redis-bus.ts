import { createClient } from 'redis';
import type { Bus, Message } from './chat.ts';

/**
 * Pub/Sub on one channel per conversation. Publishing and subscribing use two connections, as Redis requires.
 * Nothing waits for Redis: with no connection, commands fail at once and the hub falls back to the database.
 */
export function connectRedisBus(url: string, onReady: () => void = () => {}) {
  const options = {
    url,
    disableOfflineQueue: true,
    commandOptions: { timeout: 200 },
    socket: { connectTimeout: 1000, reconnectStrategy: (retries: number) => Math.min(100 * 2 ** retries, 2000) },
  };
  const pub = createClient(options);
  const sub = createClient(options);
  let callback: (message: Message) => void = () => {};
  const wanted = new Set<string>();
  const channel = (conv: string) => `chat:${conv}`;
  const listener = (text: string) => {
    try {
      callback(JSON.parse(text));
    } catch {
      /* a malformed event is ignored; the database has the message */
    }
  };
  const subscribe = (conv: string) => sub.subscribe(channel(conv), listener).catch(() => {}); // retried on 'ready'

  for (const client of [pub, sub]) client.on('error', () => {});
  // After a reconnect: subscribe again, then let the hub compare with the database for what was missed meanwhile.
  sub.on('ready', () => {
    for (const conv of wanted) subscribe(conv);
    onReady();
  });
  pub.connect().catch(() => {});
  sub.connect().catch(() => {});

  const bus: Bus = {
    publish: async (message) => void (await pub.publish(channel(message.conv), JSON.stringify(message))),
    subscribe(conv) {
      wanted.add(conv);
      if (sub.isReady) subscribe(conv);
    },
    unsubscribe(conv) {
      wanted.delete(conv);
      if (sub.isReady) sub.unsubscribe(channel(conv), listener).catch(() => {});
    },
    listen: (cb) => void (callback = cb),
    up: () => pub.isReady && sub.isReady,
  };
  return { bus, close: () => Promise.all([pub.close(), sub.close()]).then(() => {}, () => {}) };
}
