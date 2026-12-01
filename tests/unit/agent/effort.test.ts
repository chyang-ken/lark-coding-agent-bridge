import { describe, expect, it } from 'vitest';
import { buildCodexArgs } from '../../../src/agent/codex/argv.js';
import { configFormCard } from '../../../src/card/config-card.js';
import {
  normalizeEffortSelection,
  resolveEffortArg,
  resolveModelArg,
  supportedEfforts,
  supportedModels,
} from '../../../src/agent/models.js';

describe('per-bot reasoning effort', () => {
  it('offers agent-specific levels', () => {
    expect(supportedEfforts('claude').map((e) => e.value)).toEqual(['default', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(supportedEfforts('codex').map((e) => e.value)).toContain('ultra');
    expect(supportedEfforts('gemini').map((e) => e.value)).toEqual(['default']);
  });

  it('drops unknown or cross-agent values back to the default', () => {
    expect(resolveEffortArg('claude', 'ultra')).toBeUndefined();
    expect(resolveEffortArg('codex', 'ultra')).toBe('ultra');
    expect(resolveEffortArg('claude', 'default')).toBeUndefined();
    expect(normalizeEffortSelection('gemini', 'high')).toBe('default');
  });

  it('lists current model ids', () => {
    expect(resolveModelArg('claude', 'claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(resolveModelArg('codex', 'gpt-6.2-astra')).toBe('gpt-6.2-astra');
    expect(resolveModelArg('gemini', 'gemini-4-neon-xhigh')).toBe('gemini-4-neon-xhigh');
    expect(supportedModels('codex').some((m) => m.value === 'gpt-5')).toBe(false);
  });

  it('passes Codex effort as a config override', () => {
    const args = buildCodexArgs({ cwd: '/w', sandbox: 'workspace-write', model: 'gpt-6.2-sol', effort: 'medium' });
    const i = args.indexOf('model_reasoning_effort="medium"');
    expect(i).toBeGreaterThan(0);
    expect(args[i - 1]).toBe('-c');
    expect(buildCodexArgs({ cwd: '/w', sandbox: 'workspace-write', effort: 'bad"x' }).join(' ')).not.toContain('model_reasoning_effort');
  });

  it('shows an effort picker in /config', () => {
    const card = JSON.stringify(
      configFormCard({
        agentKind: 'codex', mode: 'personal', model: 'default', effort: 'high', messageReply: 'markdown',
        showToolCalls: true, cotMessages: 'off', maxConcurrentRuns: 1, runIdleTimeoutMinutes: 0,
        requireMentionInGroup: true, larkCliIdentity: 'bot-only', allowedUsers: [], allowedChats: [], admins: [], knownChats: [],
      }),
    );
    expect(card).toContain('"name":"effort"');
    expect(card).toContain('"initial_option":"high"');
  });
});
