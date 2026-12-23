import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';

const SWEEP_INTERVAL_MS = 5_000;
const SWEEP_COUNT = 24;

/**
 * Permanently shut down a channel whose `connect()` rejected.
 *
 * The SDK leaves its WSClient auto-reconnecting after a handshake timeout, and
 * `channel.disconnect()` is a no-op until `connect()` has succeeded. Once the
 * network recovers that orphan comes online next to the real connection, and
 * Feishu splits events between the two; the orphan never learned who the owner
 * is, so it silently denies the owner's messages (seen 2026-12-22).
 *
 * `close()` cannot cancel an attempt already in flight, so repeat it until any
 * such attempt has certainly ended.
 */
export function discardFailedChannel(channel: LarkChannel): void {
  const close = (): void => {
    try {
      channel.rawWsClient?.close({ force: true });
    } catch (err) {
      log.warn('ws', 'discard-failed', { err: String(err) });
    }
  };
  close();
  let left = SWEEP_COUNT;
  const timer = setInterval(() => {
    close();
    if (--left <= 0) clearInterval(timer);
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
}
