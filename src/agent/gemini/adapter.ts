import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { log } from '../../core/logger';
import { mergeProcessEnv, spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import { prefixBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { buildAgySettings } from './settings';
import { GeminiStreamTranslator } from './stream-json';

export const GEMINI_BIN_ENV = 'LARK_CHANNEL_GEMINI_BIN';

export interface GeminiAdapterOptions {
  binary?: string;
  larkChannel?: LarkChannelEnvContext;
}

type GeminiChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

/**
 * Gemini via the Antigravity CLI (`agy`), headless print mode.
 *
 * Session semantics match Claude: agy reports a `conversation_id` that is
 * stored as the bridge sessionId and resumed with `--conversation`. agy has no
 * system-prompt flag, so (like Codex) the bridge prompt is prefixed to the
 * first message of a new conversation only.
 *
 * The prompt goes through stdin as one stream-json message, never argv.
 * Permissions are re-sent on every turn as `--sandbox --settings <json>`; the
 * adapter never passes `--mode` or `--dangerously-skip-permissions`.
 */
export class GeminiAdapter implements AgentAdapter {
  readonly id = 'gemini';
  readonly displayName = 'Gemini (Antigravity)';

  private readonly binary: string;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: GeminiAdapterOptions = {}) {
    this.binary = opts.binary ?? process.env[GEMINI_BIN_ENV] ?? 'agy';
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: 'gemini',
      agentName: this.displayName,
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for GeminiAdapter.run');
    }

    const settings = buildAgySettings({
      sandbox: opts.sandbox,
      cwdPaths: [opts.cwd, safeRealpath(opts.cwd)],
    });
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--sandbox',
      '--settings',
      JSON.stringify(settings),
    ];
    if (opts.sessionId) args.push('--conversation', opts.sessionId);
    if (opts.model) args.push('--model', opts.model);
    // agy's --effort re-selects the default family even when --model is given
    // (measured on 1.5.21), so it is only passed when no model is pinned.
    else if (opts.effort) args.push('--effort', opts.effort);

    const prompt = opts.sessionId
      ? opts.prompt
      : prefixBridgeSystemPrompt(opts.prompt, this.botIdentity);
    const stdinLine = `${JSON.stringify({
      event: 'user',
      message: { role: 'user', content: prompt },
    })}\n`;

    const child = spawnProcess(this.binary, args, {
      cwd: opts.cwd,
      env: mergeProcessEnv(process.env, buildLarkChannelEnv(this.larkChannel)),
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as GeminiChild;

    log.info('agent', 'spawn', {
      agent: 'gemini',
      pid: child.pid ?? null,
      cwd: opts.cwd,
      hasSession: Boolean(opts.sessionId),
      promptChars: prompt.length,
      sandbox: opts.sandbox,
      model: opts.model,
    });

    const stderrChunks: Buffer[] = [];
    let runtimeError: Error | null = null;
    let stderrBuffer = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
      stderrBuffer += chunk.toString('utf8');
      let nl = stderrBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = stderrBuffer.slice(0, nl);
        stderrBuffer = stderrBuffer.slice(nl + 1);
        if (line.trim()) log.warn('agent', 'stderr', { agent: 'gemini', line });
        nl = stderrBuffer.indexOf('\n');
      }
    });
    child.on('error', (err) => {
      runtimeError = err;
    });
    child.on('exit', (code, signal) => {
      log.info('agent', 'exit', { agent: 'gemini', pid: child.pid ?? null, code, signal });
    });
    child.stdin.on('error', (err) => {
      log.warn('agent', 'stdin-error', { agent: 'gemini', message: err.message });
    });
    child.stdin.end(stdinLine, 'utf8');

    const stopGraceMs = opts.stopGraceMs ?? 5000;

    return {
      runId: opts.runId,
      events: createEventStream(child, stderrChunks, () => runtimeError),
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        log.info('agent', 'stop-sigterm', { agent: 'gemini', pid: child.pid ?? null, graceMs: stopGraceMs });
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              log.warn('agent', 'stop-sigkill', {
                agent: 'gemini',
                pid: child.pid ?? null,
                graceMs: stopGraceMs,
                reason: 'grace-period-expired',
              });
              child.kill('SIGKILL');
            }
            resolve();
          }, stopGraceMs);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          const onExit = (): void => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            child.removeListener('exit', onExit);
            resolve(false);
          }, timeoutMs);
          child.once('exit', onExit);
        });
      },
    };
  }
}

async function* createEventStream(
  child: GeminiChild,
  stderrChunks: Buffer[],
  getError: () => Error | null,
): AsyncGenerator<AgentEvent> {
  if (!child.pid) {
    const err = getError();
    yield {
      type: 'error',
      message: err ? `failed to spawn agy: ${err.message}` : 'spawn returned no pid',
      terminationReason: 'failed',
    };
    return;
  }

  const translator = new GeminiStreamTranslator();
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let terminal = false;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      for (const evt of translator.translate(parsed)) {
        if (evt.type === 'done' || evt.type === 'error') terminal = true;
        yield evt;
      }
    }
  } finally {
    rl.close();
  }

  const exitCode = await new Promise<number | null>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
    } else {
      child.once('exit', (code) => resolve(code));
    }
  });

  if (terminal) return;
  const runtimeError = getError();
  const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
  const detail = stderr ? `: ${stderr.slice(0, 500)}` : '';
  if (runtimeError) {
    yield { type: 'error', message: `agy runtime error: ${runtimeError.message}${detail}`, terminationReason: 'failed' };
  } else if (exitCode !== 0 && exitCode !== null) {
    yield { type: 'error', message: `agy exited with code ${exitCode}${detail}`, terminationReason: 'failed' };
  } else if (child.signalCode === null) {
    yield {
      type: 'error',
      message: `agy ended without a result${detail}`,
      terminationReason: 'failed',
    };
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
