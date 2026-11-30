import { describe, expect, it } from 'vitest';
import { BotRelayGuard, BOT_RELAY_MAX_REPLIES, botRelayStopText } from '../../../src/bot/bot-relay-guard.js';

describe('BotRelayGuard', () => {
  it('allows up to the cap, then notices once, then drops', () => {
    const g = new BotRelayGuard(3);
    expect([g.admitBot('oc_a'), g.admitBot('oc_a'), g.admitBot('oc_a')]).toEqual(['allow', 'allow', 'allow']);
    expect(g.admitBot('oc_a')).toBe('notice');
    expect(g.admitBot('oc_a')).toBe('drop');
    expect(g.admitBot('oc_a')).toBe('drop');
  });

  it('a human message resets the budget for that chat only', () => {
    const g = new BotRelayGuard(1);
    expect(g.admitBot('oc_a')).toBe('allow');
    expect(g.admitBot('oc_b')).toBe('allow');
    expect(g.admitBot('oc_a')).toBe('notice');
    g.noteHuman('oc_a');
    expect(g.admitBot('oc_a')).toBe('allow');
    expect(g.admitBot('oc_b')).toBe('notice');
  });

  it('defaults to 3 and names the cap in the stop text', () => {
    expect(new BotRelayGuard().maxReplies).toBe(BOT_RELAY_MAX_REPLIES);
    expect(BOT_RELAY_MAX_REPLIES).toBe(3);
    expect(botRelayStopText(3)).toContain('3 轮');
  });
});
