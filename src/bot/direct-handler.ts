import { spawn } from 'node:child_process';

/**
 * Optional local program that gets first look at every accepted message, for
 * bots whose common case needs no model. Value: a JSON argv array.
 *
 * It reads `{"text": string, "resources": number}` on stdin and prints one JSON
 * line: `{"handled": false}` passes the message on to the agent, and
 * `{"handled": true, "reply"?: string}` finishes it here.
 */
export const DIRECT_HANDLER_ENV = 'LARK_CHANNEL_DIRECT_HANDLER';

export interface DirectHandlerResult {
  handled: boolean;
  reply?: string;
}

export function directHandlerCommand(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const raw = env[DIRECT_HANDLER_ENV]?.trim();
  if (!raw) return undefined;
  const argv: unknown = JSON.parse(raw);
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) {
    throw new Error(`${DIRECT_HANDLER_ENV} must be a JSON array of strings`);
  }
  return argv as string[];
}

/** Rejects when the program fails; its side effect may or may not have happened. */
export function runDirectHandler(
  argv: string[],
  input: { text: string; resources: number },
  timeoutMs = 10_000,
): Promise<DirectHandlerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('direct handler timed out'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      out += chunk;
    });
    child.stdin.on('error', () => undefined);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error(`direct handler exited with ${code}`);
        const res = JSON.parse(out) as Partial<DirectHandlerResult>;
        if (typeof res.handled !== 'boolean') throw new Error('direct handler returned no verdict');
        resolve({ handled: res.handled, ...(typeof res.reply === 'string' ? { reply: res.reply } : {}) });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
