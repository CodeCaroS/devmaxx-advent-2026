import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApi, HttpError, need } from './http.ts';
import { tokenize } from './model.ts';
import { Busy, type Pool } from './pool.ts';

/** The same first words in every question, so every GPU has to read them only once. Nothing that changes belongs in here, like the time. */
export const SYSTEM = `Du bist ein freundlicher Assistent. ${'Antworte kurz, ehrlich und auf Deutsch. Sage es, wenn du etwas nicht weißt. '.repeat(20)}`.trim();

const page = (name: string, type: string) => {
  const body = readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
  return () => ({ body, headers: { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache', 'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff' } });
};

export function createApp(pool: Pool, { perPerson = 2, maxPrompt = 6000 } = {}) {
  const busy = new Map<string, number>();
  return createApi([
    ['GET', /^\/$/, page('index.html', 'text/html')],
    ['GET', /^\/page\.js$/, page('page.js', 'text/javascript')],
    ['GET', /^\/health$/, () => ({ body: { ok: true } })],
    ['GET', /^\/status$/, () => ({ body: { gpus: pool.status() } })],
    ['POST', /^\/chat$/, async ({ headers, body, res }) => {
      const user = headers['x-user'];
      need(typeof user === 'string' && /^[\w-]{1,40}$/.test(user), 'x-user required');
      const { messages, maxTokens = 400, conversation } = await body();
      need(Array.isArray(messages) && messages.length > 0 && messages.length <= 200 && messages.every((m) => typeof m === 'string' && m.trim()), 'messages: texts in turn, yours first');
      need(messages.length % 2 === 1, 'The last message must be yours');
      need(Number.isInteger(maxTokens) && (maxTokens as number) >= 1 && (maxTokens as number) <= 1000, 'maxTokens must be 1 to 1000');
      need(typeof conversation === 'string' && /^[\w-]{1,40}$/.test(conversation), 'conversation required');
      const prompt = messages.map((text, i) => `\n${i % 2 ? 'Assistent' : 'Mensch'}: ${text}`).join('') + '\nAssistent:';
      need(tokenize(prompt).length <= maxPrompt, `The conversation is too long, at most ${maxPrompt} words`);
      // One person with a hundred tabs must not take the GPU from ninety-nine others.
      if ((busy.get(user) ?? 0) >= perPerson) throw new HttpError(429, 'Please wait for your other answers');

      busy.set(user, (busy.get(user) ?? 0) + 1);
      const gone = new AbortController();
      res.on('close', () => gone.abort());
      if (res.destroyed) gone.abort();
      const send = (data: object) => {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };
      try {
        for await (const piece of pool.answer({ id: randomUUID(), conversation: `${user} ${conversation}`, system: SYSTEM, prompt, maxTokens: maxTokens as number, owner: user }, gone.signal)) send(piece);
      } catch (error) {
        if (!(error instanceof Busy)) throw error;
        if (!res.headersSent) return { status: 503, body: { error: 'All busy, please try again in a moment' }, headers: { 'retry-after': '3' } };
        send({ end: 'broken' }); // some words are there already, and nobody can go on
      } finally {
        const left = busy.get(user)! - 1;
        if (left) busy.set(user, left);
        else busy.delete(user);
      }
      res.end();
    }],
  ], 256 * 1024);
}
