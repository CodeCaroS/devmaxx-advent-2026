import { spawn } from 'node:child_process';

export type Result = { code: number | null; stdout: string; stderr: string };
export type Tool = (command: string, args: string[], options: { timeoutMs: number; cwd?: string; signal?: AbortSignal }) => Promise<Result>;

/**
 * Runs a program with an argument array (never a shell) and a hard time limit.
 * Output is capped: a hostile file can make ffmpeg write a lot.
 */
export const runTool: Tool = (command, args, { timeoutMs, cwd, signal }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      signal,
    });
    const keep = (limit: number) => {
      let text = '';
      return { add: (chunk: Buffer) => void (text = (text + chunk).slice(-limit)), get: () => text };
    };
    const out = keep(1_000_000);
    const err = keep(4_000);
    child.stdout.on('data', out.add);
    child.stderr.on('data', err.add);
    child.on('error', reject);
    child.on('close', (code, killed) =>
      resolve({ code: killed ? null : code, stdout: out.get(), stderr: killed ? `killed by ${killed} (time limit or lease lost)` : err.get() }),
    );
  });
