import type { AgentEvent } from '../types';

/**
 * Translate Antigravity (`agy --output-format stream-json`) NDJSON lines into
 * bridge AgentEvents. Shape observed on agy 1.5.21 (2026-12-01):
 *
 *   {"event":"init","conversation_id":"…","init":{"cwd":"…","tools":[…]}}
 *   {"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE",
 *      "step_type":"agent_response","text_delta":"…"}}
 *   {"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE|DONE|ERROR",
 *      "step_type":"tool","tool_name":"read_file","tool_info":{"parameters":{…},
 *      "output":"…","error":{"message":"…"}}}}
 *   {"event":"result","result":{"conversation_id":"…","status":"SUCCESS|ERROR",
 *      "response":"…","error":"…","usage":{…},"denied_actions":[{"action":"write_file"}]}}
 *
 * agy can end a turn with `status: SUCCESS`, an empty `response` and
 * `denied_actions` when a tool needed a permission headless mode could not ask
 * for. That must not become a silent empty reply in Feishu, so it is turned
 * into a visible explanation.
 */

interface AgyStepUpdate {
  conversation_id?: string;
  step_index?: number;
  state?: string;
  step_type?: string;
  text_delta?: string;
  tool_name?: string;
  tool_info?: {
    name?: string;
    parameters?: unknown;
    output?: unknown;
    error?: { type?: string; message?: string } | string;
  };
}

interface AgyResult {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  finished_reason?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
  };
  denied_actions?: Array<{ action?: string; display_name?: string }>;
}

interface AgyRawEvent {
  event?: string;
  conversation_id?: string;
  init?: { cwd?: string; model?: string };
  step_update?: AgyStepUpdate;
  result?: AgyResult;
}

export class GeminiStreamTranslator {
  private conversationId: string | undefined;
  private streamedText = '';
  private readonly openTools = new Set<string>();
  private sawResult = false;

  get result(): { seen: boolean; conversationId?: string } {
    return { seen: this.sawResult, conversationId: this.conversationId };
  }

  *translate(raw: unknown): Generator<AgentEvent> {
    if (!raw || typeof raw !== 'object') return;
    const evt = raw as AgyRawEvent;

    if (evt.event === 'init') {
      this.conversationId = evt.conversation_id ?? this.conversationId;
      yield {
        type: 'system',
        sessionId: this.conversationId,
        cwd: evt.init?.cwd,
        model: evt.init?.model,
      };
      return;
    }

    if (evt.event === 'step_update' && evt.step_update) {
      yield* this.translateStep(evt.step_update);
      return;
    }

    if (evt.event === 'result' && evt.result) {
      this.sawResult = true;
      yield* this.translateResult(evt.result);
    }
  }

  private *translateStep(step: AgyStepUpdate): Generator<AgentEvent> {
    if (step.step_type === 'agent_response') {
      if (typeof step.text_delta === 'string' && step.text_delta) {
        this.streamedText += step.text_delta;
        yield { type: 'text', delta: step.text_delta };
      }
      return;
    }
    if (step.step_type !== 'tool') return;
    const id = `agy-step-${step.step_index ?? 'x'}`;
    const name = step.tool_name ?? step.tool_info?.name ?? 'tool';
    if (!this.openTools.has(id)) {
      this.openTools.add(id);
      yield { type: 'tool_use', id, name, input: step.tool_info?.parameters ?? {} };
    }
    if (step.state === 'DONE' || step.state === 'ERROR') {
      this.openTools.delete(id);
      const isError = step.state === 'ERROR';
      const err = step.tool_info?.error;
      const output = isError
        ? (typeof err === 'string' ? err : err?.message) ?? 'tool failed'
        : stringify(step.tool_info?.output);
      yield { type: 'tool_result', id, output, isError };
    }
  }

  private *translateResult(result: AgyResult): Generator<AgentEvent> {
    this.conversationId = result.conversation_id ?? this.conversationId;
    if (result.usage) {
      yield {
        type: 'usage',
        inputTokens: result.usage.input_tokens,
        outputTokens: result.usage.output_tokens,
        cachedInputTokens: result.usage.cache_read_tokens,
        reasoningOutputTokens: result.usage.thinking_tokens,
      };
    }
    if (result.status && result.status !== 'SUCCESS') {
      yield {
        type: 'error',
        message: `Gemini (agy) 这一轮失败：${result.error || result.finished_reason || result.status}`,
        terminationReason: 'failed',
      };
      return;
    }
    const response = (result.response ?? '').trim() ? result.response ?? '' : '';
    const denied = deniedActionNames(result.denied_actions);
    if (response) {
      // The Claude-style reply path renders streamed text blocks; Codex-style
      // paths read final_text. Emit both shapes so either path shows the answer.
      if (!this.streamedText.trim()) yield { type: 'text', delta: response };
      yield { type: 'final_text', content: response };
    } else if (denied.length) {
      const sep = this.streamedText.trim() ? '\n\n' : '';
      yield {
        type: 'text',
        delta: `${sep}（这一轮有操作没被放行：${denied.join('、')}。Gemini 只能改工作目录里的文件、不能用 MCP 工具，这一轮没能给出完整回复。）`,
      };
    } else if (!this.streamedText.trim()) {
      yield { type: 'text', delta: '（Gemini 这一轮结束了，但没有给出回复。）' };
    }
    yield { type: 'done', sessionId: this.conversationId, terminationReason: 'normal' };
  }
}

function deniedActionNames(
  actions: AgyResult['denied_actions'],
): string[] {
  if (!Array.isArray(actions)) return [];
  return [
    ...new Set(
      actions
        .map((a) => a?.action ?? a?.display_name)
        .filter((a): a is string => typeof a === 'string' && a.length > 0),
    ),
  ];
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}
