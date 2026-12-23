import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { PendingQueue } from '../../../src/bot/pending-queue';

const msg = (id: string) => ({ messageId: id }) as NormalizedMessage;

describe('PendingQueue maxBatch', () => {
  afterEach(() => vi.useRealTimers());

  it('hands over one message at a time, in order, including ones queued during a run', () => {
    vi.useFakeTimers();
    const got: string[][] = [];
    const queue: PendingQueue = new PendingQueue(
      10,
      (scope, batch) => {
        got.push(batch.map((m) => m.messageId));
        queue.block(scope);
      },
      1,
    );
    for (const id of ['a', 'b', 'c']) queue.push('s', msg(id));
    vi.advanceTimersByTime(10);
    expect(got).toEqual([['a']]);
    queue.push('s', msg('d'));
    vi.advanceTimersByTime(1000);
    expect(got).toEqual([['a']]);
    for (let i = 0; i < 3; i++) {
      queue.unblock('s');
      vi.advanceTimersByTime(10);
    }
    expect(got).toEqual([['a'], ['b'], ['c'], ['d']]);
  });
});
