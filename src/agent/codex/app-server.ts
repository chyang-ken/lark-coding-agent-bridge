import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import type { SandboxMode } from '../../config/profile-schema';
import { log } from '../../core/logger';
import { prefixBridgeSystemPrompt } from '../bridge-system-prompt';
import type { AgentAvailability } from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { CodexAdapter, type CodexAdapterOptions } from './adapter';
import { CodexJsonlTranslator } from './jsonl';

/**
 * Run Codex turns through the local shared Codex app-server (the daemon the
 * Codex desktop app can also attach to) instead of spawning `codex exec`.
 *
 * Why: a thread written by `codex exec` is invisible in the desktop sidebar,
 * and once the shared daemon loads a thread, `codex exec resume` is refused
 * ("already has an active writer"). Going through the same daemon lets the
 * desktop show the Bridge's thread live and lets the user keep talking in it.
 *
 * Fallback: if the daemon cannot be reached (socket missing, connect or
 * initialize fails), the run falls back to the regular exec adapter and logs
 * why. Nothing falls back once a turn may have started, so a message is never
 * run twice. Codex's own single-writer lock refuses an exec resume of a thread
 * the daemon still holds, so the two paths never write the same thread at once.
 *
 * Not officially supported by Codex yet (openai/codex#40134).
 */

export const CODEX_TRANSPORT_ENV = 'LARK_CHANNEL_CODEX_TRANSPORT';
export const CODEX_APP_SERVER_SOCKET_ENV = 'LARK_CHANNEL_CODEX_APP_SERVER_SOCKET';
/** Optional sidebar title for threads the Bridge opens (a date is appended). */
export const CODEX_THREAD_NAME_ENV = 'LARK_CHANNEL_CODEX_THREAD_NAME';

/**
 * `1`: every Feishu message gets its own new thread with no earlier context,
 * messages are never batched, and the thread is archived once it is done so the
 * desktop sidebar stays clean.
 */
export const SESSION_PER_MESSAGE_ENV = 'LARK_CHANNEL_SESSION_PER_MESSAGE';

export function sessionPerMessage(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SESSION_PER_MESSAGE_ENV]?.trim() === '1';
}

export type CodexTransport = 'exec' | 'app-server';

export function resolveCodexTransport(env: NodeJS.ProcessEnv = process.env): CodexTransport {
  return env[CODEX_TRANSPORT_ENV]?.trim() === 'app-server' ? 'app-server' : 'exec';
}

export function defaultAppServerSocket(): string {
  return join(homedir(), '.codex', 'app-server-control', 'app-server-control.sock');
}

export interface CodexAppServerAdapterOptions extends CodexAdapterOptions {
  desktopFallbackModule?: string;
  socketPath?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Poll interval while waiting for a busy thread (e.g. a desktop turn) to go idle. */
  idlePollMs?: number;
  /** Sidebar title for threads the Bridge opens or forks; a date is appended. */
  threadName?: string;
  /** Ignore any earlier thread: one new thread per run, archived afterwards. */
  freshThread?: boolean;
}

export class CodexAppServerAdapter implements AgentAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';

  private readonly desktopFallbackModule?: string;
  private readonly exec: CodexAdapter;
  private readonly socketPath: string;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly idlePollMs: number;
  private readonly sandbox: SandboxMode;
  private readonly defaultStopGraceMs: number;
  private readonly ineligibleReason: string | undefined;
  private readonly threadName: string | undefined;
  private readonly freshThread: boolean;
  private botIdentity: AgentBotIdentity | undefined;

  constructor(opts: CodexAppServerAdapterOptions) {
    this.desktopFallbackModule = opts.desktopFallbackModule;
    this.exec = new CodexAdapter(opts);
    this.socketPath = opts.socketPath ?? defaultAppServerSocket();
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 3000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.idlePollMs = opts.idlePollMs ?? 1000;
    this.sandbox = opts.sandbox ?? 'danger-full-access';
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.threadName = opts.threadName?.trim() || undefined;
    this.freshThread = opts.freshThread === true;
    // The shared daemon always uses the user's own Codex home and config.
    if (opts.codexHome) this.ineligibleReason = 'profile sets codexHome';
    else if (opts.inheritCodexHome === false) this.ineligibleReason = 'profile isolates CODEX_HOME';
    else if (opts.ignoreUserConfig === true) this.ineligibleReason = 'profile ignores user config';
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
    this.exec.setBotIdentity(identity);
  }

  isAvailable(): Promise<boolean> {
    return this.exec.isAvailable();
  }

  checkAvailability(): Promise<AgentAvailability> {
    return this.exec.checkAvailability();
  }

  prepareRun(): Promise<void> {
    // The exec binary stays the fallback, so it must stay healthy.
    return this.exec.prepareRun();
  }

  run(input: AgentRunOptions): AgentRun {
    const opts = this.freshThread ? { ...input, threadId: undefined } : input;
    if (!opts.cwd) {
      throw new Error('cwd is required for CodexAppServerAdapter.run');
    }
    const queue = new AsyncQueue<AgentEvent>();
    const state: RunState = { stopRequested: false, turnDone: false };
    const finished = deferred<void>();
    const stopGraceMs = opts.stopGraceMs ?? this.defaultStopGraceMs;

    void this.drive(opts, queue, state)
      .catch((err: unknown) => {
        log.warn('agent', 'app-server-run-failed', {
          message: errorText(err),
          threadId: state.threadId ?? opts.threadId ?? null,
          turnStarted: Boolean(state.turnId),
        });
        if (!state.terminal && state.stopRequested) {
          queue.push({
            type: 'done',
            threadId: state.threadId ?? opts.threadId,
            terminationReason: 'interrupted',
          });
        } else if (!state.terminal) {
          queue.push({
            type: 'error',
            message: truncate(`codex shared app-server: ${errorText(err)}`, 4096),
            terminationReason: 'failed',
          });
        }
      })
      .finally(() => {
        state.conn?.close();
        queue.end();
        finished.resolve();
      });

    return {
      runId: opts.runId,
      events: queue,
      async stop() {
        state.stopRequested = true;
        state.desktopAbort?.abort();
        state.wake?.();
        if (state.execRun) {
          await state.execRun.stop();
          return;
        }
        const { conn, threadId, turnId } = state;
        if (conn && threadId && turnId && !state.turnDone) {
          log.info('agent', 'app-server-interrupt', { threadId, turnId, graceMs: stopGraceMs });
          await conn
            .request('turn/interrupt', { threadId, turnId }, stopGraceMs)
            .catch((err: unknown) => log.warn('agent', 'app-server-interrupt-failed', { message: errorText(err) }));
          await Promise.race([finished.promise, sleep(stopGraceMs)]);
        }
        state.conn?.close();
      },
      async waitForExit(timeoutMs: number): Promise<boolean> {
        if (state.execRun) return state.execRun.waitForExit(timeoutMs);
        return Promise.race([finished.promise.then(() => true), sleep(timeoutMs).then(() => false)]);
      },
    };
  }

  private async drive(opts: AgentRunOptions, queue: AsyncQueue<AgentEvent>, state: RunState): Promise<void> {
    if (this.ineligibleReason) {
      log.warn('agent', 'app-server-skipped', { reason: this.ineligibleReason, fallback: 'exec' });
      return this.runExec(opts, queue, state);
    }

    let conn: AppServerConnection;
    try {
      conn = await AppServerConnection.open(this.socketPath, this.connectTimeoutMs);
      state.conn = conn;
      await conn.request(
        'initialize',
        {
          clientInfo: { name: 'lark_channel_bridge', version: '1' },
          capabilities: { experimentalApi: true },
        },
        this.connectTimeoutMs,
      );
      conn.notify('initialized');
    } catch (err) {
      state.conn?.close();
      state.conn = undefined;
      log.warn('agent', 'app-server-unavailable', {
        socket: this.socketPath,
        message: errorText(err),
        fallback: 'exec',
      });
      return this.runExec(opts, queue, state);
    }

    const translator = new CodexJsonlTranslator();
    const emit = (events: AgentEvent[]): void => {
      for (const event of events) queue.push(event);
      if (translator.terminalEmitted()) state.terminal = true;
    };

    if (state.stopRequested) {
      emit(translator.finish('interrupted'));
      return;
    }

    // Buffer this connection's notifications from here on: a turn's first
    // notifications can arrive before the turn/start response does.
    const notes = conn.subscribe();

    const sandbox = opts.sandbox ?? this.sandbox;
    const threadParams = {
      cwd: opts.cwd,
      sandbox,
      approvalPolicy: 'never',
      config: { shell_environment_policy: { inherit: 'all' } },
      ...(opts.model ? { model: opts.model } : {}),
    };
    let threadId: string;
    let forkedFrom: string | undefined;
    if (opts.threadId) {
      const meta = await conn.request('thread/read', { threadId: opts.threadId }, this.requestTimeoutMs);
      if (stringAt(meta, 'thread', 'source') === 'exec') {
        // A thread written by `codex exec` stays hidden from the desktop
        // sidebar even after the daemon resumes it. Continue in a visible copy
        // with the full history; the original is left untouched (and not
        // locked), so the exec path can still use it after a rollback.
        const res = await conn.request(
          'thread/fork',
          { threadId: opts.threadId, ...threadParams },
          this.requestTimeoutMs,
        );
        const id = stringAt(res, 'thread', 'id');
        if (!id) throw new Error('thread/fork returned no thread id');
        forkedFrom = opts.threadId;
        threadId = id;
        log.info('agent', 'app-server-fork-exec-thread', { from: forkedFrom, to: threadId });
        await this.nameThread(conn, threadId);
      } else {
        try {
          const res = await conn.request(
            'thread/resume',
            { threadId: opts.threadId, excludeTurns: true, ...threadParams },
            this.requestTimeoutMs,
          );
          threadId = stringAt(res, 'thread', 'id') ?? opts.threadId;
        } catch (err) {
          const rpc = err instanceof RpcError ? err.detail : undefined;
          if (!this.desktopFallbackModule || rpc?.code !== -32600 ||
              rpc.message !== `thread ${opts.threadId} already has an active writer`) throw err;
          if (state.stopRequested) {
            emit(translator.finish('interrupted'));
            return;
          }
          state.threadId = opts.threadId;
          const controller = new AbortController();
          state.desktopAbort = controller;
          queue.push({ type: 'notice', content: '这条会话正由 Codex 桌面端接管，飞书桥正在尝试通过桌面端继续。你有空时重启一下 Codex 桌面端即可。' });
          log.info('agent', 'app-server-desktop-fallback', { threadId: opts.threadId });
          const desktop = await import(pathToFileURL(this.desktopFallbackModule).href);
          const answer = await desktop.runDesktopTurn({ ...opts, sandbox }, controller.signal);
          if (typeof answer !== 'string' || !answer.trim()) throw new Error('桌面端未返回本次请求的回复。');
          if (!state.stopRequested) queue.push({ type: 'final_text', content: answer });
          queue.push({ type: 'done', threadId: opts.threadId, terminationReason: state.stopRequested ? 'interrupted' : 'normal' });
          state.terminal = true;
          return;
        }
      }
    } else {
      const res = await conn.request('thread/start', threadParams, this.requestTimeoutMs);
      const id = stringAt(res, 'thread', 'id');
      if (!id) throw new Error('thread/start returned no thread id');
      threadId = id;
      await this.nameThread(conn, threadId);
    }
    state.threadId = threadId;
    emit(translator.translate({ type: 'thread.started', thread_id: threadId }));
    log.info('agent', 'app-server-thread', {
      threadId,
      resumed: Boolean(opts.threadId),
      forkedFrom: forkedFrom ?? null,
      cwd: opts.cwd,
      sandbox,
      model: opts.model,
    });

    // A turn/start on a busy thread is merged into the running turn, so a
    // Feishu message must wait until e.g. a desktop turn has finished.
    if (opts.threadId && !forkedFrom && !(await this.waitUntilIdle(conn, threadId, state))) {
      emit(translator.finish('interrupted'));
      return;
    }

    const prompt = opts.threadId ? opts.prompt : prefixBridgeSystemPrompt(opts.prompt, this.botIdentity);
    const input = [
      { type: 'text', text: prompt, text_elements: [] },
      ...(opts.images ?? []).map((path) => ({ type: 'localImage', path })),
    ];
    const activeBefore = new Set(notes.drainTurnStarts(threadId));
    const turn = await conn.request(
      'turn/start',
      {
        threadId,
        input,
        cwd: opts.cwd,
        approvalPolicy: 'never',
        sandboxPolicy: sandboxPolicyFor(sandbox),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
      },
      this.requestTimeoutMs,
    );
    const turnId = stringAt(turn, 'turn', 'id');
    if (!turnId) throw new Error('turn/start returned no turn id');
    state.turnId = turnId;
    log.info('agent', 'app-server-turn', {
      threadId,
      turnId,
      promptChars: opts.prompt.length,
      images: opts.images?.length ?? 0,
    });
    if (activeBefore.has(turnId)) {
      log.warn('agent', 'app-server-turn-merged', { threadId, turnId });
    }
    if (state.stopRequested) {
      await conn.request('turn/interrupt', { threadId, turnId }, this.requestTimeoutMs).catch(() => undefined);
    }

    const usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
    let sawUsage = false;
    for await (const note of notes) {
      const params = recordValue(note.params);
      if (!params || params.threadId !== threadId) continue;
      if (note.method === 'turn/completed') {
        const done = recordValue(params.turn);
        if (done?.id !== turnId) continue;
        state.turnDone = true;
        const status = done.status;
        if (status === 'completed') {
          emit(translator.translate({ type: 'turn.completed', ...(sawUsage ? { usage } : {}) }));
        } else if (status === 'failed') {
          const message = stringAt(done, 'error', 'message') ?? 'codex turn failed';
          emit(translator.translate({ type: 'turn.failed', error: { message } }));
        } else {
          emit(translator.finish('interrupted'));
        }
        break;
      }
      if (params.turnId !== turnId) continue;
      switch (note.method) {
        case 'item/started': {
          const item = recordValue(params.item);
          if (item?.type === 'commandExecution') {
            emit(
              translator.translate({
                type: 'item.started',
                item: { type: 'command_execution', id: item.id, command: commandText(item.command) },
              }),
            );
          }
          break;
        }
        case 'item/completed': {
          const item = recordValue(params.item);
          if (item?.type === 'agentMessage') {
            emit(translator.translate({ type: 'item.completed', item: { type: 'agent_message', text: item.text } }));
          } else if (item?.type === 'commandExecution') {
            emit(
              translator.translate({
                type: 'item.completed',
                item: {
                  type: 'command_execution',
                  id: item.id,
                  aggregated_output: item.aggregatedOutput ?? '',
                  exit_code: item.exitCode,
                },
              }),
            );
          }
          break;
        }
        case 'thread/tokenUsage/updated': {
          const last = recordValue(recordValue(params.tokenUsage)?.last);
          if (last) {
            sawUsage = true;
            usage.input_tokens += numberValue(last.inputTokens);
            usage.cached_input_tokens += numberValue(last.cachedInputTokens);
            usage.output_tokens += numberValue(last.outputTokens);
            usage.reasoning_output_tokens += numberValue(last.reasoningOutputTokens);
          }
          break;
        }
        case 'error': {
          if (params.willRetry !== true) {
            emit(
              translator.translate({
                type: 'error',
                message: stringAt(params, 'error', 'message') ?? 'codex error',
              }),
            );
          }
          break;
        }
        default:
          break;
      }
    }

    if (!translator.terminalEmitted()) {
      if (state.stopRequested) {
        emit(translator.finish('interrupted'));
      } else {
        emit(translator.fail(`codex shared app-server connection closed before the turn finished${conn.closeDetail()}`));
      }
    }
    await conn.request('thread/unsubscribe', { threadId }, 3000).catch(() => undefined);
    if (this.freshThread) {
      await conn
        .request('thread/archive', { threadId }, 3000)
        .catch((err: unknown) => log.warn('agent', 'app-server-archive-failed', { threadId, message: errorText(err) }));
    }
  }

  private async runExec(opts: AgentRunOptions, queue: AsyncQueue<AgentEvent>, state: RunState): Promise<void> {
    const execRun = this.exec.run(opts);
    state.execRun = execRun;
    if (state.stopRequested) await execRun.stop();
    for await (const event of execRun.events) {
      queue.push(event);
      if (event.type === 'done' || event.type === 'error') state.terminal = true;
    }
  }

  /** Give a new thread a readable sidebar title instead of the bridge prompt. */
  private async nameThread(conn: AppServerConnection, threadId: string): Promise<void> {
    if (!this.threadName) return;
    const stamp = new Date();
    const name = `${this.threadName} ${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`;
    await conn
      .request('thread/name/set', { threadId, name }, this.requestTimeoutMs)
      .catch((err: unknown) => log.warn('agent', 'app-server-name-failed', { threadId, message: errorText(err) }));
  }

  private async waitUntilIdle(conn: AppServerConnection, threadId: string, state: RunState): Promise<boolean> {
    let logged = false;
    for (;;) {
      if (state.stopRequested) return false;
      const res = await conn.request('thread/read', { threadId }, this.requestTimeoutMs);
      const status = stringAt(res, 'thread', 'status', 'type');
      if (status !== 'active') {
        if (logged) log.info('agent', 'app-server-thread-idle', { threadId });
        return true;
      }
      if (!logged) {
        log.info('agent', 'app-server-wait-idle', { threadId });
        logged = true;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.idlePollMs);
        state.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      state.wake = undefined;
    }
  }
}

interface RunState {
  desktopAbort?: AbortController;
  stopRequested: boolean;
  turnDone: boolean;
  terminal?: boolean;
  conn?: AppServerConnection;
  execRun?: AgentRun;
  threadId?: string;
  turnId?: string;
  wake?: () => void;
}

interface RpcNotification {
  method: string;
  params?: unknown;
}

class NotificationStream implements AsyncIterable<RpcNotification> {
  private readonly queue = new AsyncQueue<RpcNotification>();
  private readonly turnStarts: { threadId: string; turnId: string }[] = [];

  push(note: RpcNotification): void {
    if (note.method === 'turn/started') {
      const params = recordValue(note.params);
      const threadId = typeof params?.threadId === 'string' ? params.threadId : undefined;
      const turnId = stringAt(params, 'turn', 'id');
      if (threadId && turnId) this.turnStarts.push({ threadId, turnId });
    }
    this.queue.push(note);
  }

  end(): void {
    this.queue.end();
  }

  /** Turn ids that started on this thread so far (e.g. a desktop turn). */
  drainTurnStarts(threadId: string): string[] {
    return this.turnStarts.filter((t) => t.threadId === threadId).map((t) => t.turnId);
  }

  [Symbol.asyncIterator](): AsyncIterator<RpcNotification> {
    return this.queue[Symbol.asyncIterator]();
  }
}

/** Minimal JSON-RPC client over the daemon's WebSocket-on-unix-socket endpoint. */
class RpcError extends Error {
  readonly detail: Record<string, unknown> | undefined;
  constructor(value: unknown) {
    super(JSON.stringify(value));
    this.detail = recordValue(value) ?? undefined;
  }
}

class AppServerConnection {
  private seq = 0;
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private stream: NotificationStream | undefined;
  private closed = false;
  private closeReason = '';

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => this.onMessage(data.toString()));
    ws.on('close', (code, reason) => this.onClose(`code ${code}${reason.length ? ` ${reason.toString()}` : ''}`));
    ws.on('error', (err) => this.onClose(err.message));
  }

  static open(socketPath: string, timeoutMs: number): Promise<AppServerConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${socketPath}:/rpc`, {
        handshakeTimeout: timeoutMs,
        maxPayload: 64 * 1024 * 1024,
      });
      const fail = (err: Error): void => {
        ws.removeAllListeners();
        ws.on('error', () => undefined);
        ws.terminate();
        reject(err);
      };
      ws.once('open', () => {
        ws.removeAllListeners();
        resolve(new AppServerConnection(ws));
      });
      ws.once('error', fail);
      ws.once('unexpected-response', (_req, res) => fail(new Error(`unexpected HTTP ${res.statusCode}`)));
    });
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`connection closed${this.closeDetail()}`));
    const id = `bridge-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.closed) this.ws.send(JSON.stringify(params === undefined ? { method } : { method, params }));
  }

  subscribe(): NotificationStream {
    this.stream = new NotificationStream();
    if (this.closed) this.stream.end();
    return this.stream;
  }

  closeDetail(): string {
    return this.closeReason ? ` (${this.closeReason})` : '';
  }

  close(): void {
    if (this.closed) return;
    this.ws.close();
    this.onClose('closed by bridge');
  }

  private onMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? String(msg.id) : undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (id !== undefined && method === undefined) {
      const waiter = this.pending.get(id);
      if (!waiter) return;
      this.pending.delete(id);
      if (msg.error !== undefined) {
        waiter.reject(new RpcError(msg.error));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }
    if (method === undefined) return;
    if (id !== undefined) {
      // Server-initiated request (approval, elicitation...). The Bridge runs
      // with approvalPolicy "never" and never answers these; the desktop may.
      log.warn('agent', 'app-server-server-request', { method });
      return;
    }
    this.stream?.push({ method, params: msg.params });
  }

  private onClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const waiter of this.pending.values()) waiter.reject(new Error(`connection closed (${reason})`));
    this.pending.clear();
    this.stream?.end();
  }
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((r: IteratorResult<T>) => void)[] = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => Promise.resolve({ value: undefined, done: true }),
    };
  }
}

function sandboxPolicyFor(mode: SandboxMode): Record<string, unknown> {
  if (mode === 'read-only') return { type: 'readOnly' };
  if (mode === 'workspace-write') return { type: 'workspaceWrite' };
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  throw new Error(`unsafe sandbox mode: ${String(mode)}`);
}

function commandText(command: unknown): string {
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.map(String).join(' ');
  return '';
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function stringAt(value: unknown, ...path: string[]): string | undefined {
  let cur: unknown = value;
  for (const key of path) cur = recordValue(cur)?.[key];
  return typeof cur === 'string' ? cur : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === 'number' ? value : 0;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
