import { describe, expect, it } from 'vitest';
import { capabilityForProfile, geminiCapability } from '../../../src/agent/capability.js';
import { buildAgySettings } from '../../../src/agent/gemini/settings.js';
import { GeminiStreamTranslator } from '../../../src/agent/gemini/stream-json.js';
import { supportedModels } from '../../../src/agent/models.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import { normalizeProfileConfig } from '../../../src/config/profile-schema.js';
import { agentKindFromString } from '../../../src/config/profile-store.js';

function run(lines: unknown[]): AgentEvent[] {
  const t = new GeminiStreamTranslator();
  return lines.flatMap((l) => [...t.translate(l)]);
}

const init = { event: 'init', conversation_id: 'conv-1', init: { cwd: '/w' } };

describe('GeminiStreamTranslator', () => {
  it('maps init, text deltas, tools and result', () => {
    const events = run([
      init,
      { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '收' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/w/a' } } } },
      { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/w/a' }, output: '1 lines' } } },
      { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '到' } },
      { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '收到', usage: { input_tokens: 5, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 0 } } },
    ]);
    expect(events).toEqual([
      { type: 'system', sessionId: 'conv-1', cwd: '/w', model: undefined },
      { type: 'text', delta: '收' },
      { type: 'tool_use', id: 'agy-step-2', name: 'read_file', input: { Path: '/w/a' } },
      { type: 'tool_result', id: 'agy-step-2', output: '1 lines', isError: false },
      { type: 'text', delta: '到' },
      { type: 'usage', inputTokens: 5, outputTokens: 2, cachedInputTokens: 0, reasoningOutputTokens: 1 },
      { type: 'final_text', content: '收到' },
      { type: 'done', sessionId: 'conv-1', terminationReason: 'normal' },
    ]);
  });

  it('marks failed tool steps as errors', () => {
    const events = run([
      init,
      { event: 'step_update', step_update: { step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'write_file', tool_info: { error: { message: 'permission check failed' } } } },
    ]);
    expect(events.slice(1)).toEqual([
      { type: 'tool_use', id: 'agy-step-4', name: 'write_file', input: {} },
      { type: 'tool_result', id: 'agy-step-4', output: 'permission check failed', isError: true },
    ]);
  });

  it('turns an empty reply with denied actions into a visible notice', () => {
    const events = run([
      init,
      { event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] } },
    ]);
    const text = events.filter((e) => e.type === 'text');
    expect(text).toHaveLength(1);
    expect((text[0] as { delta: string }).delta).toContain('write_file');
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'conv-1', terminationReason: 'normal' });
  });

  it('emits the response as text when nothing was streamed', () => {
    const events = run([init, { event: 'result', result: { status: 'SUCCESS', response: '好' } }]);
    expect(events).toContainEqual({ type: 'text', delta: '好' });
  });

  it('maps an ERROR result to an error event', () => {
    const events = run([init, { event: 'result', result: { status: 'ERROR', error: 'boom' } }]);
    expect(events.at(-1)).toMatchObject({ type: 'error', terminationReason: 'failed' });
    expect((events.at(-1) as { message: string }).message).toContain('boom');
  });
});

describe('buildAgySettings', () => {
  it('workspace: allows writes only to the cwd paths and never denies them', () => {
    const s = buildAgySettings({ sandbox: 'workspace-write', cwdPaths: ['/w', '/real/w', '/w'] });
    expect(s.agentMode).toBe('');
    expect(s.enableTerminalSandbox).toBe(true);
    expect(s.toolPermission).toBe('proceed-in-sandbox');
    expect(s.permissions.allow).toEqual(['read_file(/)', 'read_file(*)', 'read_url(*)', 'write_file(/w)', 'write_file(/real/w)']);
    expect(s.permissions.deny).toEqual(['mcp(*)']);
  });

  it('read-only: denies writes everywhere including the named cwd', () => {
    const s = buildAgySettings({ sandbox: 'read-only', cwdPaths: ['/w'] });
    expect(s.permissions.allow.some((r) => r.startsWith('write_file'))).toBe(false);
    expect(s.permissions.deny).toEqual(['mcp(*)', 'write_file(/w)', 'write_file(/)', 'write_file(*)']);
  });

  it('defaults to read-only when no sandbox is given', () => {
    expect(buildAgySettings({ sandbox: undefined, cwdPaths: ['/w'] }).permissions.deny).toContain('write_file(*)');
  });
});

describe('gemini profile wiring', () => {
  const base = {
    schemaVersion: 2,
    agentKind: 'gemini',
    accounts: { app: { id: 'cli_x', secret: 's', tenant: 'feishu' } },
  };

  it('accepts gemini profiles and the --agent gemini flag', () => {
    expect(normalizeProfileConfig(base).agentKind).toBe('gemini');
    expect(agentKindFromString('gemini')).toBe('gemini');
  });

  it('caps access at workspace and uses the claude session protocol', () => {
    const profile = normalizeProfileConfig({ ...base, permissions: { defaultAccess: 'full', maxAccess: 'full' } });
    const cap = capabilityForProfile(profile);
    expect(cap).toEqual(geminiCapability(profile));
    expect(cap.agentId).toBe('claude');
    expect(cap.promptInjection).toBe('stdin-prefix');
    expect(cap.permissions.maxAccess).toBe('workspace');
  });

  it('keeps read-only profiles read-only', () => {
    const profile = normalizeProfileConfig({ ...base, permissions: { defaultAccess: 'read-only', maxAccess: 'read-only' } });
    expect(capabilityForProfile(profile).permissions.maxAccess).toBe('read-only');
  });

  it('offers Gemini model ids led by the default', () => {
    const ids = supportedModels('gemini').map((m) => m.value);
    expect(ids[0]).toBe('default');
    expect(ids.every((id) => id === 'default' || id.startsWith('gemini-'))).toBe(true);
  });
});
