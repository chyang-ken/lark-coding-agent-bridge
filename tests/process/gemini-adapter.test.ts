import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GeminiAdapter } from '../../src/agent/gemini/adapter.js';
import type { AgentEvent } from '../../src/agent/types.js';

describe('GeminiAdapter process contract', () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it('sends the prompt via stdin with the bridge prompt and a sandbox fence', async () => {
    const fake = await createFakeAgy([
      { event: 'init', conversation_id: 'conv-new', init: { cwd: '.' } },
      { event: 'result', result: { conversation_id: 'conv-new', status: 'SUCCESS', response: '收到' } },
    ]);
    cleanup.push(fake.dir);
    const run = new GeminiAdapter({ binary: fake.path }).run({
      runId: 'r1',
      prompt: '你好 <bridge_context>',
      cwd: fake.dir,
      sandbox: 'workspace-write',
    });
    const events = await collect(run.events);
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'conv-new', terminationReason: 'normal' });
    expect(events).toContainEqual({ type: 'text', delta: '收到' });

    const record = await readRecord(fake.recordPath);
    expect(record.argv.slice(0, 6)).toEqual([
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox', '--settings',
    ]);
    expect(record.argv).not.toContain('--conversation');
    expect(record.argv).not.toContain('--mode');
    expect(record.argv).not.toContain('--dangerously-skip-permissions');
    expect(record.argv.join(' ')).not.toContain('你好');
    const settings = JSON.parse(record.argv[6]!);
    const real = await realpath(fake.dir);
    expect(settings.permissions.allow).toContain(`write_file(${real})`);
    expect(settings.permissions.deny).toEqual(['mcp(*)']);

    const msg = JSON.parse(record.stdin.trim());
    expect(msg.event).toBe('user');
    expect(msg.message.role).toBe('user');
    expect(msg.message.content).toContain('lark-channel-bridge 运行约定');
    expect(msg.message.content).toContain('你好 <bridge_context>');
    expect(record.env.LARK_CHANNEL).toBe('1');
  });

  it('resumes with --conversation, re-sends the fence and skips the bridge prompt', async () => {
    const fake = await createFakeAgy([
      { event: 'result', result: { conversation_id: 'conv-old', status: 'SUCCESS', response: 'ok' } },
    ]);
    cleanup.push(fake.dir);
    const run = new GeminiAdapter({ binary: fake.path }).run({
      runId: 'r2',
      prompt: '第二轮',
      cwd: fake.dir,
      sessionId: 'conv-old',
      sandbox: 'read-only',
    });
    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.argv).toContain('--sandbox');
    expect(record.argv.slice(record.argv.indexOf('--conversation'), record.argv.indexOf('--conversation') + 2)).toEqual(['--conversation', 'conv-old']);
    const settings = JSON.parse(record.argv[record.argv.indexOf("--settings") + 1]!);
    expect(settings.permissions.deny).toContain('write_file(*)');
    expect(JSON.parse(record.stdin.trim()).message.content).toBe('第二轮');
  });

  it('reports an error when agy exits without a result', async () => {
    const fake = await createFakeAgy([], { exitCode: 2, stderr: 'not logged in\n' });
    cleanup.push(fake.dir);
    const events = await collect(
      new GeminiAdapter({ binary: fake.path }).run({ runId: 'r3', prompt: 'x', cwd: fake.dir }).events,
    );
    expect(events.at(-1)).toMatchObject({ type: 'error', terminationReason: 'failed' });
    expect((events.at(-1) as { message: string }).message).toContain('not logged in');
  });
});

async function createFakeAgy(lines: unknown[], opts: { exitCode?: number; stderr?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-adapter-test-'));
  const path = join(dir, 'fake-agy.mjs');
  const recordPath = join(dir, 'record.json');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { writeFileSync } from "node:fs";',
      'let stdin = "";',
      'process.stdin.on("data", (c) => { stdin += c; });',
      'process.stdin.on("end", () => {',
      `  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv: process.argv.slice(2), stdin, env: { LARK_CHANNEL: process.env.LARK_CHANNEL } }));`,
      `  for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l));`,
      opts.stderr ? `  process.stderr.write(${JSON.stringify(opts.stderr)});` : '',
      `  process.exit(${opts.exitCode ?? 0});`,
      '});',
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { dir, path, recordPath };
}

async function readRecord(path: string): Promise<{ argv: string[]; stdin: string; env: Record<string, string | undefined> }> {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe('GeminiAdapter model and effort', () => {
  it('passes --effort only when no model is pinned', async () => {
    const lines = [{ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }];
    const a = await createFakeAgy(lines);
    const b = await createFakeAgy(lines);
    try {
      for await (const _ of new GeminiAdapter({ binary: a.path }).run({ runId: 'e1', prompt: 'x', cwd: a.dir, effort: 'low' }).events) void _;
      for await (const _ of new GeminiAdapter({ binary: b.path }).run({ runId: 'e2', prompt: 'x', cwd: b.dir, effort: 'low', model: 'gemini-4-carbon-high' }).events) void _;
      const ra = await readRecord(a.recordPath);
      const rb = await readRecord(b.recordPath);
      expect(ra.argv.slice(ra.argv.indexOf('--effort'), ra.argv.indexOf('--effort') + 2)).toEqual(['--effort', 'low']);
      expect(rb.argv).toContain('gemini-4-carbon-high');
      expect(rb.argv).not.toContain('--effort');
    } finally {
      await rm(a.dir, { recursive: true, force: true });
      await rm(b.dir, { recursive: true, force: true });
    }
  });
});
