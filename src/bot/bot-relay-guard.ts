/**
 * Hard stop for bot-to-bot relays in group chats.
 *
 * The prompt already tells the agent not to @ other bots unless asked, but a
 * prompt is not a guarantee: two bridges that each answer the other's @ can
 * loop forever. This guard counts how many bot-sent messages this bridge has
 * accepted in a chat since the last human message there, and refuses further
 * bot messages once the cap is hit. Any human message in the chat resets it.
 *
 * State is per process (one process per profile / bot) and in memory: a
 * restart resets the count, which only ever allows a fresh budget, never an
 * unbounded loop.
 */
export const BOT_RELAY_MAX_REPLIES = 3;

export type BotRelayVerdict = 'allow' | 'notice' | 'drop';

interface RelayState {
  count: number;
  noticed: boolean;
}

export class BotRelayGuard {
  private readonly state = new Map<string, RelayState>();

  constructor(readonly maxReplies: number = BOT_RELAY_MAX_REPLIES) {}

  /** A human spoke in this chat: the bots get a fresh budget. */
  noteHuman(chatId: string): void {
    this.state.delete(chatId);
  }

  /**
   * A bot message is about to be handled. `allow` = run the agent;
   * `notice` = cap just reached, tell the chat once and skip;
   * `drop` = cap reached and already announced, skip silently.
   */
  admitBot(chatId: string): BotRelayVerdict {
    const s = this.state.get(chatId) ?? { count: 0, noticed: false };
    this.state.set(chatId, s);
    if (s.count < this.maxReplies) {
      s.count += 1;
      return 'allow';
    }
    if (!s.noticed) {
      s.noticed = true;
      return 'notice';
    }
    return 'drop';
  }
}

export function botRelayStopText(maxReplies: number): string {
  return `我和其他机器人在这个群里已经来回 ${maxReplies} 轮了，按规则先停下，等人看一眼再决定要不要继续。`;
}
