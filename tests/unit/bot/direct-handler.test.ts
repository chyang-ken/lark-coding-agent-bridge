import { describe, expect, it } from 'vitest';
import { directHandlerCommand, runDirectHandler } from '../../../src/bot/direct-handler';

const node = (code: string) => [process.execPath, '-e', code];
const echo = `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const m=JSON.parse(s);console.log(JSON.stringify({handled:m.resources===0,reply:m.text}))})`;

describe('direct handler', () => {
  it('is off unless configured, and rejects a malformed setting', () => {
    expect(directHandlerCommand({})).toBeUndefined();
    expect(directHandlerCommand({ LARK_CHANNEL_DIRECT_HANDLER: '["a","b"]' })).toEqual(['a', 'b']);
    expect(() => directHandlerCommand({ LARK_CHANNEL_DIRECT_HANDLER: '"a"' })).toThrow();
  });

  it('hands over the exact text and returns the verdict', async () => {
    const text = '第一行 "引号" `x` ${y}\n第二行 \\n';
    expect(await runDirectHandler(node(echo), { text, resources: 0 })).toEqual({ handled: true, reply: text });
    expect((await runDirectHandler(node(echo), { text, resources: 1 })).handled).toBe(false);
  });

  it('rejects on a crash, bad output, or timeout', async () => {
    const input = { text: 'x', resources: 0 };
    await expect(runDirectHandler(node('process.exit(3)'), input)).rejects.toThrow('exited with 3');
    await expect(runDirectHandler(node('console.log("{}")'), input)).rejects.toThrow('no verdict');
    await expect(runDirectHandler(node('setTimeout(()=>{},9e3)'), input, 100)).rejects.toThrow('timed out');
  });
});
