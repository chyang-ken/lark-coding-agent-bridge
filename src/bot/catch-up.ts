import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

/**
 * Comma-separated chat ids to re-read after every reconnect. A long connection
 * can be dead for a while before the ping watchdog notices, and Feishu does not
 * reliably push what it sent in that window again.
 */
export const CATCH_UP_CHATS_ENV = 'LARK_CHANNEL_CATCH_UP_CHATS';

/** The channel drops anything older than this as stale. */
const MAX_WINDOW_MS = 30 * 60_000;
const RECEIVE_EVENT = 'im.message.receive_v1';

interface ApiMessage {
  message_id: string;
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  create_time: string;
  chat_id: string;
  chat_type?: string;
  msg_type: string;
  deleted?: boolean;
  body?: { content?: string };
  mentions?: unknown[];
  sender: { id: string; sender_type: string; tenant_key?: string };
}

interface ChannelInternals {
  rawClient: { request(opts: unknown): Promise<{ data?: { items?: ApiMessage[] } }> };
  dispatchToHandlers(eventType: string, raw: unknown): Promise<unknown>;
}

export function catchUpChats(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env[CATCH_UP_CHATS_ENV] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Feed user messages sent since `sinceMs` through the normal receive path. That
 * path drops ids it has already seen, so only the missed ones take effect, and
 * a late push of the same message is dropped too.
 */
export async function catchUpMissed(channel: LarkChannel, chats: string[], sinceMs: number): Promise<void> {
  const internals = channel as unknown as ChannelInternals;
  const from = Math.max(sinceMs, Date.now() - MAX_WINDOW_MS);
  for (const chatId of chats) {
    try {
      const res = await internals.rawClient.request({
        method: 'GET',
        url: '/open-apis/im/v1/messages',
        params: {
          container_id_type: 'chat',
          container_id: chatId,
          start_time: String(Math.floor(from / 1000)),
          sort_type: 'ByCreateTimeDesc',
          page_size: 50,
        },
      });
      const items = (res.data?.items ?? [])
        .filter((m) => m.sender.sender_type === 'user' && !m.deleted && Number(m.create_time) >= from)
        .reverse();
      log.info('catchup', 'checked', { chatId, messages: items.length });
      for (const m of items) await internals.dispatchToHandlers(RECEIVE_EVENT, toReceiveEvent(m));
    } catch (err) {
      log.fail('catchup', err, { chatId });
    }
  }
}

function toReceiveEvent(m: ApiMessage): unknown {
  return {
    event_type: RECEIVE_EVENT,
    sender: {
      sender_id: { open_id: m.sender.id },
      sender_type: m.sender.sender_type,
      tenant_key: m.sender.tenant_key,
    },
    message: {
      message_id: m.message_id,
      root_id: m.root_id,
      parent_id: m.parent_id,
      thread_id: m.thread_id,
      create_time: m.create_time,
      chat_id: m.chat_id,
      chat_type: m.chat_type ?? 'p2p',
      message_type: m.msg_type,
      content: m.body?.content ?? '',
      mentions: m.mentions,
    },
  };
}
