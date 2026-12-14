import { quietUntil } from './schedule.ts';

export type Priority = 'urgent' | 'marketing';

export interface User {
  id: string;
  timeZone: string;
  quietStart: string | null;
  quietEnd: string | null;
  optOut: string[];
  marketingCap: number;
  deviceToken: string | null;
  tokenDisabled: boolean;
}

export interface Job {
  id: string;
  userId: string;
  category: string;
  priority: Priority;
  title: string;
  body: string;
  expiresAt: number;
  attempts: number;
}

export type Decision =
  | { action: 'send' }
  | { action: 'defer'; until: number; reason: string }
  | { action: 'drop'; reason: string };

export const CAP_WINDOW_MS = 24 * 3600 * 1000;

/**
 * Runs at send time with the settings as they are now, not as they were at enqueue time.
 * recentMarketing: send times (ms, ascending) of this user's marketing pushes inside the cap window.
 */
export function decide(job: Job, user: User | undefined, recentMarketing: number[], now: number): Decision {
  if (job.expiresAt <= now) return { action: 'drop', reason: 'expired' };
  if (!user) return { action: 'drop', reason: 'no_user' };
  if (user.optOut.includes(job.category)) return { action: 'drop', reason: 'opted_out' };
  if (!user.deviceToken || user.tokenDisabled) return { action: 'drop', reason: 'no_token' };
  if (job.priority === 'urgent') return { action: 'send' };

  let until = 0;
  let reason = '';
  if (user.quietStart && user.quietEnd) {
    const end = quietUntil(now, user.timeZone, user.quietStart, user.quietEnd);
    if (end !== null) (until = end), (reason = 'quiet_hours');
  }
  if (user.marketingCap > 0 && recentMarketing.length >= user.marketingCap) {
    // The cap-th most recent push leaves the window first; from then on one more fits.
    const free = recentMarketing[recentMarketing.length - user.marketingCap] + CAP_WINDOW_MS;
    if (free > until) (until = free), (reason = 'frequency_cap');
  }
  if (until === 0) return { action: 'send' };
  // A deferral past the expiry would only delay the drop.
  return until >= job.expiresAt ? { action: 'drop', reason: `expired_while_deferred_${reason}` } : { action: 'defer', until, reason };
}

/** Exponential backoff with jitter (50 to 100 % of the step), never shorter than the provider's Retry-After. */
export function retryDelay(attempt: number, baseMs: number, capMs: number, random: () => number, retryAfterMs = 0): number {
  const step = Math.min(capMs, baseMs * 2 ** (attempt - 1));
  return Math.max(retryAfterMs, step * (0.5 + random() * 0.5));
}
