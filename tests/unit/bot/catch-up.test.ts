import { createLarkChannel, type NormalizedMessage } from '@larksuite/channel';
import { describe, expect, it } from 'vitest';
import { catchUpChats, catchUpMissed } from '../../../src/bot/catch-up';

const item = (id: string, agoMs: number, sender_type = 'user') => ({
  message_id: id,
  create_time: String(Date.now() - agoMs),
  chat_id: 'oc_a',
  chat_type: 'p2p',
  msg_type: 'text',
  body: { content: JSON.stringify({ text: `text ${id}` }) },
  sender: { id: 'ou_user', sender_type },
});

describe('catch up after a reconnect', () => {
  it('reads the chat list from the environment', () => {
    expect(catchUpChats({})).toEqual([]);
    expect(catchUpChats({ LARK_CHANNEL_CATCH_UP_CHATS: 'oc_a, oc_b' })).toEqual(['oc_a', 'oc_b']);
  });

  it('delivers each missed user message once, oldest first, through the real channel', async () => {
    // Real SDK class: fails if an upgrade renames the internals this relies on.
    const channel = createLarkChannel({
      appId: 'cli_x', appSecret: 'x',
      policy: { dmMode: 'open' },
      safety: { chatQueue: { enabled: false } },
    } as Parameters<typeof createLarkChannel>[0]);
    // What connect() does once the bot identity is known.
    (channel as unknown as { registerDispatcherHandlers(): void }).registerDispatcherHandlers();
    const got: NormalizedMessage[] = [];
    channel.on({ message: async (m) => void got.push(m) });
    const items = [item('m3', 1_000), item('bot', 1_500, 'app'), item('m2', 2_000), item('old', 60_000)];
    Object.defineProperty(channel, 'rawClient', { value: { request: async () => ({ data: { items } }) } });

    await catchUpMissed(channel, ['oc_a'], Date.now() - 10_000);
    await new Promise((r) => setTimeout(r, 900));
    await catchUpMissed(channel, ['oc_a'], Date.now() - 10_000);
    await new Promise((r) => setTimeout(r, 900));

    expect(got.map((m) => [m.messageId, m.content, m.senderId, m.chatType])).toEqual([
      ['m2', 'text m2', 'ou_user', 'p2p'],
      ['m3', 'text m3', 'ou_user', 'p2p'],
    ]);
  });

  it('does nothing without chats and survives a failed read', async () => {
    const channel = { rawClient: { request: async () => { throw new Error('down'); } } } as never;
    await expect(catchUpMissed(channel, [], 0)).resolves.toBeUndefined();
    await expect(catchUpMissed(channel, ['oc_a'], 0)).resolves.toBeUndefined();
  });
});
