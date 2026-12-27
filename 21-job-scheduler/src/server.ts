import { HANDLER_NAMES } from './handlers.ts';
import { createApi, HttpError, need } from './http.ts';
import type { Queue } from './queue.ts';

export function createApp(queue: Queue) {
  const checkWork = ({ handler, payload = {} }: Record<string, unknown>) => {
    need(typeof handler === 'string' && HANDLER_NAMES.includes(handler), `handler must be one of ${HANDLER_NAMES.join(', ')}`);
    need(payload && typeof payload === 'object' && !Array.isArray(payload), 'payload must be an object');
    need(!JSON.stringify(payload).includes('\\u0000'), 'payload must not contain NUL');
    return { handler, payload };
  };
  return createApi([
    ['GET', /^\/(?:health|stats)$/, async () => ({ body: await queue.stats() })],
    ['POST', /^\/jobs$/, async ({ body }) => {
      const input = await body();
      const { at, key } = input;
      need(key === undefined || (typeof key === 'string' && /^[\x21-\x7e]{1,200}$/.test(key)), 'key must have 1 to 200 characters');
      need(at === undefined || (typeof at === 'string' && !Number.isNaN(Date.parse(at))), 'at must be a date like 2026-12-21T09:00:00Z');
      const { id, created } = await queue.enqueue({ ...checkWork(input), key, at: at === undefined ? undefined : new Date(at) });
      return { status: created ? 201 : 200, body: { id, created } };
    }],
    ['GET', /^\/jobs\/(\d{1,18})$/, async ({ params }) => {
      const job = await queue.get(params[0]);
      if (!job) throw new HttpError(404, 'No such job');
      return { body: job };
    }],
    ['POST', /^\/jobs\/(\d{1,18})\/retry$/, async ({ params }) => {
      if (!(await queue.retryDead(params[0]))) throw new HttpError(409, 'Only dead jobs can be started again');
      return { status: 204 };
    }],
    ['GET', /^\/schedules$/, async () => ({ body: await queue.schedules() })],
    ['PUT', /^\/schedules\/([\w-]{1,64})$/, async ({ params, body }) => {
      const input = await body();
      const { cron, zone = 'UTC' } = input;
      need(typeof cron === 'string' && typeof zone === 'string', 'cron required');
      const work = checkWork(input);
      try {
        return { body: { nextAt: await queue.setSchedule({ name: params[0], cron, zone, ...work }) } };
      } catch (error) {
        if ((error as { code?: string }).code && !(error instanceof RangeError)) throw error; // the database, not the input
        throw new HttpError(400, (error as Error).message);
      }
    }],
    ['DELETE', /^\/schedules\/([\w-]{1,64})$/, async ({ params }) => {
      if (!(await queue.removeSchedule(params[0]))) throw new HttpError(404, 'No such schedule');
      return { status: 204 };
    }],
  ]);
}
