import { createServer, type Server } from 'node:http';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CodexAppServerAdapter,
  resolveCodexTransport,
} from '../../src/agent/codex/app-server.js';
import type { AgentEvent } from '../../src/agent/types.js';

type Msg = { id?: string; method: string; params?: Record<string, unknown> };
type Handler = (msg: Msg, send: (obj: unknown) => void, socket: WebSocket) => void;

interface FakeDaemon {
  socketPath: string;
  requests: Msg[];
  close(): Promise<void>;
}

const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'codex-app-server-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startDaemon(handler: Handler): Promise<FakeDaemon> {
  const dir = await tempDir();
  const socketPath = join(dir, 'd.sock');
  const server: Server = createServer();
  const wss = new WebSocketServer({ server, path: '/rpc' });
  const requests: Msg[] = [];
  wss.on('connection', (socket) => {
    const send = (obj: unknown): void => socket.send(JSON.stringify(obj));
    socket.on('message', (data) => {
      const msg = JSON.parse(data.toString()) as Msg;
      requests.push(msg);
      if (msg.method === 'initialize') return send({ id: msg.id, result: {} });
      if (msg.method === 'initialized') return;
      if (msg.method === 'thread/unsubscribe') return send({ id: msg.id, result: { status: 'unsubscribed' } });
      handler(msg, send, socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const close = async (): Promise<void> => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanup.push(close);
  return { socketPath, requests, close };
}

const T = 'thread-1';
const TURN = 'turn-1';
const note = (method: string, params: Record<string, unknown>) => ({ method, params });

function happyHandler(opts: { idleAfterReads?: number } = {}): Handler {
  let reads = 0;
  return (msg, send) => {
    switch (msg.method) {
      case 'thread/start':
        return send({ id: msg.id, result: { thread: { id: T, source: 'vscode' } } });
      case 'thread/resume':
        return send({ id: msg.id, result: { thread: { id: msg.params?.threadId } } });
      case 'thread/read': {
        reads += 1;
        const type = reads <= (opts.idleAfterReads ?? 0) ? 'active' : 'idle';
        return send({ id: msg.id, result: { thread: { id: T, status: { type } } } });
      }
      case 'turn/start': {
        // Notifications may arrive before the response.
        send(note('turn/started', { threadId: T, turn: { id: TURN, status: 'inProgress' } }));
        send({ id: msg.id, result: { turn: { id: TURN, status: 'inProgress' } } });
        send(note('item/completed', { threadId: T, turnId: TURN, item: { type: 'agentMessage', text: '我先看一下。', phase: 'commentary' } }));
        send(note('item/started', { threadId: T, turnId: TURN, item: { type: 'commandExecution', id: 'cmd-1', command: 'ls' } }));
        send(note('item/completed', { threadId: T, turnId: 'other-turn', item: { type: 'agentMessage', text: 'not mine' } }));
        send(note('item/completed', { threadId: T, turnId: TURN, item: { type: 'commandExecution', id: 'cmd-1', aggregatedOutput: 'a\nb', exitCode: 0 } }));
        send(note('thread/tokenUsage/updated', { threadId: T, turnId: TURN, tokenUsage: { last: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 3, reasoningOutputTokens: 1 } } }));
        send(note('thread/tokenUsage/updated', { threadId: T, turnId: TURN, tokenUsage: { last: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 } } }));
        send(note('item/completed', { threadId: T, turnId: TURN, item: { type: 'agentMessage', text: '好了', phase: 'final_answer' } }));
        send(note('turn/completed', { threadId: 'someone-else', turn: { id: 'x', status: 'completed' } }));
        send(note('turn/completed', { threadId: T, turn: { id: TURN, status: 'completed' } }));
        return;
      }
      default:
        return send({ id: msg.id, error: { code: -32601, message: `unexpected ${msg.method}` } });
    }
  };
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function fakeExec(): Promise<{ path: string; recordPath: string; dir: string }> {
  const dir = await tempDir();
  const path = join(dir, 'fake-codex.mjs');
  const recordPath = join(dir, 'record.json');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { writeFileSync } from "node:fs";',
      'let stdin = "";',
      'process.stdin.on("data", (c) => { stdin += c; });',
      'process.stdin.on("end", () => {',
      `  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));`,
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: "exec-thread" }));',
      '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "from exec" } }));',
      '  console.log(JSON.stringify({ type: "turn.completed" }));',
      '});',
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, recordPath, dir };
}

describe('resolveCodexTransport', () => {
  it('only opts in on the exact value', () => {
    expect(resolveCodexTransport({})).toBe('exec');
    expect(resolveCodexTransport({ LARK_CHANNEL_CODEX_TRANSPORT: 'app-server' })).toBe('app-server');
    expect(resolveCodexTransport({ LARK_CHANNEL_CODEX_TRANSPORT: 'yes' })).toBe('exec');
  });
});

describe('CodexAppServerAdapter', () => {
  it.each([
    ['exact conflict', -32600, `thread ${T} already has an active writer`, true],
    ['another thread', -32600, 'thread other already has an active writer', false],
    ['another error', -32001, `thread ${T} already has an active writer`, false],
  ] as const)('routes only the matching resume failure: %s', async (_case, code, message, fallback) => {
    const daemon = await startDaemon((msg, send) => {
      if (msg.method === 'thread/read') return send({ id: msg.id, result: { thread: { id: T, source: 'vscode' } } });
      send({ id: msg.id, error: { code, message } });
    });
    const cwd = await tempDir();
    const mod = join(cwd, 'desktop.mjs');
    await writeFile(mod, 'export async function runDesktopTurn(opts) { return opts.threadId + " " + opts.prompt; }');
    const adapter = new CodexAppServerAdapter({
      binary: '/nonexistent/codex', profileStateDir: cwd, sandbox: 'read-only',
      desktopFallbackModule: mod, socketPath: daemon.socketPath,
    });
    const events = await collect(adapter.run({ cwd, runId: 'fallback', threadId: T, prompt: 'hello' }).events);
    expect(daemon.requests.filter(req => req.method === 'turn/start')).toHaveLength(0);
    if (fallback) {
      expect(events).toEqual([
        { type: 'notice', content: expect.stringContaining('有空时重启一下 Codex 桌面端') },
        { type: 'final_text', content: T + ' hello' },
        { type: 'done', threadId: T, terminationReason: 'normal' },
      ]);
    } else {
      expect(events).toEqual([{ type: 'error', message: expect.stringContaining(message), terminationReason: 'failed' }]);
    }
  });

  it('starts a thread, runs one turn and translates it like exec output', async () => {
    const daemon = await startDaemon(happyHandler());
    const cwd = await tempDir();
    const run = new CodexAppServerAdapter({
      binary: '/nonexistent/codex',
      profileStateDir: cwd,
      sandbox: 'read-only',
      socketPath: daemon.socketPath,
    }).run({ runId: 'r1', prompt: 'hello from lark', cwd, images: ['/tmp/a.png'] });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: T },
      { type: 'text', delta: '我先看一下。' },
      { type: 'tool_use', id: 'cmd-1', name: 'command_execution', input: { command: 'ls' } },
      { type: 'tool_result', id: 'cmd-1', output: 'a\nb', isError: false },
      { type: 'final_text', content: '好了' },
      { type: 'usage', inputTokens: 15, outputTokens: 5, cachedInputTokens: 4, reasoningOutputTokens: 1 },
      { type: 'done', threadId: T, terminationReason: 'normal' },
    ]);
    expect(await run.waitForExit(1000)).toBe(true);

    const start = daemon.requests.find((m) => m.method === 'thread/start');
    expect(start?.params).toMatchObject({
      cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      config: { shell_environment_policy: { inherit: 'all' } },
    });
    const turn = daemon.requests.find((m) => m.method === 'turn/start');
    expect(turn?.params).toMatchObject({
      threadId: T,
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly' },
    });
    const input = turn?.params?.input as { type: string; text?: string; path?: string }[];
    expect(input[0]?.text).toContain('lark-channel-bridge 运行约定');
    expect(input[0]?.text).toContain('hello from lark');
    expect(input[1]).toEqual({ type: 'localImage', path: '/tmp/a.png' });
    expect(daemon.requests.some((m) => m.method === 'thread/read')).toBe(false);
  });

  it('resumes the thread, waits for a busy thread to go idle, and does not repeat the bridge prompt', async () => {
    // First read is the source check, the next two see a busy (desktop) turn.
    const daemon = await startDaemon(happyHandler({ idleAfterReads: 3 }));
    const cwd = await tempDir();
    const run = new CodexAppServerAdapter({
      binary: '/nonexistent/codex',
      profileStateDir: cwd,
      sandbox: 'read-only',
      socketPath: daemon.socketPath,
      idlePollMs: 10,
    }).run({ runId: 'r2', prompt: 'second message', cwd, threadId: T, model: 'm1' });

    const events = await collect(run.events);
    expect(events.at(-1)).toEqual({ type: 'done', threadId: T, terminationReason: 'normal' });
    const methods = daemon.requests.map((m) => m.method);
    expect(methods.filter((m) => m === 'thread/read')).toHaveLength(4);
    expect(methods).not.toContain('thread/fork');
    expect(methods.indexOf('turn/start')).toBeGreaterThan(methods.lastIndexOf('thread/read'));
    const resume = daemon.requests.find((m) => m.method === 'thread/resume');
    expect(resume?.params).toMatchObject({ threadId: T, model: 'm1', sandbox: 'read-only' });
    const turn = daemon.requests.find((m) => m.method === 'turn/start');
    const input = turn?.params?.input as { text: string }[];
    expect(input[0]?.text).toBe('second message');
    expect(turn?.params).toMatchObject({ model: 'm1' });
  });

  it('continues an exec-written thread in a desktop-visible fork and names it', async () => {
    const FORK = 'fork-1';
    const daemon = await startDaemon((msg, send) => {
      if (msg.method === 'thread/read') return send({ id: msg.id, result: { thread: { id: 'old-exec', source: 'exec', status: { type: 'notLoaded' } } } });
      if (msg.method === 'thread/fork') return send({ id: msg.id, result: { thread: { id: FORK, source: 'vscode' } } });
      if (msg.method === 'thread/name/set') return send({ id: msg.id, result: {} });
      if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: TURN } } });
        send(note('item/completed', { threadId: FORK, turnId: TURN, item: { type: 'agentMessage', text: 'ok' } }));
        send(note('turn/completed', { threadId: FORK, turn: { id: TURN, status: 'completed' } }));
        return;
      }
      send({ id: msg.id, error: { message: `unexpected ${msg.method}` } });
    });
    const cwd = await tempDir();
    const events = await collect(
      new CodexAppServerAdapter({
        binary: 'x',
        profileStateDir: cwd,
        socketPath: daemon.socketPath,
        sandbox: 'read-only',
        threadName: '飞书 · 发到 M1max',
      }).run({ runId: 'rf', prompt: 'next', cwd, threadId: 'old-exec' }).events,
    );
    expect(events).toEqual([
      { type: 'system', threadId: FORK },
      { type: 'final_text', content: 'ok' },
      { type: 'done', threadId: FORK, terminationReason: 'normal' },
    ]);
    const methods = daemon.requests.map((m) => m.method);
    expect(methods).not.toContain('thread/resume');
    expect(daemon.requests.find((m) => m.method === 'thread/fork')?.params).toMatchObject({
      threadId: 'old-exec',
      cwd,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    const name = daemon.requests.find((m) => m.method === 'thread/name/set')?.params;
    expect(name?.threadId).toBe(FORK);
    expect(String(name?.name)).toMatch(/^飞书 · 发到 M1max \d\d-\d\d$/);
    const turn = daemon.requests.find((m) => m.method === 'turn/start');
    expect(turn?.params?.threadId).toBe(FORK);
    expect((turn?.params?.input as { text: string }[])[0]?.text).toBe('next');
  });

  it('opens a new thread per run and archives it when asked to', async () => {
    const happy = happyHandler();
    const daemon = await startDaemon((msg, send, socket) =>
      msg.method === 'thread/archive' ? send({ id: msg.id, result: {} }) : happy(msg, send, socket),
    );
    const cwd = await tempDir();
    const events = await collect(
      new CodexAppServerAdapter({
        binary: 'x', profileStateDir: cwd, socketPath: daemon.socketPath, sandbox: 'read-only', freshThread: true,
      }).run({ runId: 'fresh', prompt: 'hello', cwd, threadId: 'earlier-thread' }).events,
    );
    expect(events.at(-1)).toMatchObject({ type: 'done', threadId: T, terminationReason: 'normal' });
    const methods = daemon.requests.map((m) => m.method);
    expect(methods).toContain('thread/start');
    expect(methods).not.toContain('thread/resume');
    expect(daemon.requests.find((m) => m.method === 'thread/archive')?.params).toEqual({ threadId: T });
  });

  it('reports a failed turn as an error', async () => {
    const daemon = await startDaemon((msg, send) => {
      if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: T } } });
      if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: TURN } } });
        send(note('turn/completed', { threadId: T, turn: { id: TURN, status: 'failed', error: { message: 'quota exceeded' } } }));
      }
    });
    const cwd = await tempDir();
    const events = await collect(
      new CodexAppServerAdapter({ binary: 'x', profileStateDir: cwd, socketPath: daemon.socketPath, sandbox: 'read-only' })
        .run({ runId: 'r3', prompt: 'p', cwd }).events,
    );
    expect(events).toEqual([
      { type: 'system', threadId: T },
      { type: 'error', message: 'quota exceeded', terminationReason: 'failed' },
    ]);
  });

  it('interrupts the running turn on stop()', async () => {
    const daemon = await startDaemon((msg, send) => {
      if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: T } } });
      if (msg.method === 'turn/start') return send({ id: msg.id, result: { turn: { id: TURN } } });
      if (msg.method === 'turn/interrupt') {
        send({ id: msg.id, result: {} });
        send(note('turn/completed', { threadId: T, turn: { id: TURN, status: 'interrupted' } }));
      }
    });
    const cwd = await tempDir();
    const run = new CodexAppServerAdapter({ binary: 'x', profileStateDir: cwd, socketPath: daemon.socketPath, sandbox: 'read-only' })
      .run({ runId: 'r4', prompt: 'p', cwd });
    const iterator = run.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({ type: 'system', threadId: T });
    while (!daemon.requests.some((m) => m.method === 'turn/start')) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 20));
    await run.stop();
    expect((await iterator.next()).value).toEqual({ type: 'done', threadId: T, terminationReason: 'interrupted' });
    expect(daemon.requests.find((m) => m.method === 'turn/interrupt')?.params).toEqual({ threadId: T, turnId: TURN });
  });

  it('falls back to codex exec when the shared backend cannot be reached', async () => {
    const exec = await fakeExec();
    const cwd = await tempDir();
    const run = new CodexAppServerAdapter({
      binary: exec.path,
      profileStateDir: cwd,
      sandbox: 'read-only',
      socketPath: join(cwd, 'missing.sock'),
    }).run({ runId: 'r5', prompt: 'hello', cwd, threadId: 'old-thread' });
    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'exec-thread' },
      { type: 'final_text', content: 'from exec' },
      { type: 'done', threadId: 'exec-thread', terminationReason: 'normal' },
    ]);
    const record = JSON.parse(await readFile(exec.recordPath, 'utf8')) as { argv: string[] };
    expect(record.argv).toContain('resume');
    expect(record.argv).toContain('old-thread');
  });

  it('uses exec when the profile isolates its Codex home', async () => {
    const daemon = await startDaemon(happyHandler());
    const exec = await fakeExec();
    const cwd = await tempDir();
    const events = await collect(
      new CodexAppServerAdapter({
        binary: exec.path,
        profileStateDir: cwd,
        sandbox: 'read-only',
        socketPath: daemon.socketPath,
        codexHome: join(cwd, 'home'),
      }).run({ runId: 'r6', prompt: 'hello', cwd }).events,
    );
    expect(events.at(-1)).toEqual({ type: 'done', threadId: 'exec-thread', terminationReason: 'normal' });
    expect(daemon.requests).toHaveLength(0);
  });

  it('does not fall back to exec when the connection drops mid-turn', async () => {
    const exec = await fakeExec();
    const daemon = await startDaemon((msg, send, socket) => {
      if (msg.method === 'thread/start') return send({ id: msg.id, result: { thread: { id: T } } });
      if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: TURN } } });
        setTimeout(() => socket.terminate(), 10);
      }
    });
    const cwd = await tempDir();
    const events = await collect(
      new CodexAppServerAdapter({ binary: exec.path, profileStateDir: cwd, socketPath: daemon.socketPath, sandbox: 'read-only' })
        .run({ runId: 'r7', prompt: 'p', cwd }).events,
    );
    expect(events[0]).toEqual({ type: 'system', threadId: T });
    expect(events[1]).toMatchObject({ type: 'error', terminationReason: 'failed' });
    expect((events[1] as { message: string }).message).toContain('connection closed before the turn finished');
    await expect(stat(exec.recordPath)).rejects.toThrow();
  });
});
