import type { AgentKind } from '../config/profile-schema';

/**
 * Sentinel selection meaning "don't pass `--model`; let the agent CLI /
 * account decide". Kept as a real option value (rather than empty string)
 * because Feishu's `select_static` requires `initial_option` to match one of
 * the option `value`s exactly and rejects an empty string.
 */
export const DEFAULT_MODEL = 'default';

export interface ModelOption {
  /**
   * Stored in `preferences.model` and forwarded to the agent's `--model`
   * flag. `DEFAULT_MODEL` is special-cased to omit the flag entirely.
   */
  value: string;
  /** Human-facing label shown in the `/config` picker. */
  label: string;
}

/**
 * Claude Code models. Pinned to concrete version ids (Claude Code's `--model`
 * accepts the full model-id string, not just the `opus`/`sonnet` aliases) so
 * the picker names an exact model. Add new ids here when a generation ships;
 * `opusplan` is kept as the one alias with no versioned equivalent (it runs
 * Opus for planning and Sonnet for execution).
 */
const CLAUDE_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'claude-opus-5-5', label: 'Opus 5.5（最新）' },
  { value: 'claude-fable-5-2', label: 'Fable 5.2（最新）' },
  { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5（最新）' },
  { value: 'claude-haiku-5-5', label: 'Haiku 5.5（最新）' },
  { value: 'opusplan', label: 'Opus Plan（规划用 Opus，执行用 Sonnet）' },
];

/**
 * Codex CLI models (`codex debug models`, codex-cli 0.172.0, 2026-12-01).
 * Forwarded to `codex exec --model` / app-server `model`.
 */
const CODEX_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
];

/**
 * Gemini via Antigravity (`agy models`, agy 1.5.21, 2026-12-01). agy's model
 * ids carry the reasoning level in the name, and `--effort` overrides an
 * explicit `--model` back to the default family (measured), so for Gemini the
 * level is chosen through the model and the effort picker stays on default.
 */
const GEMINI_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定，现为 Gemini 4 Neon High）' },
  { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon（XHigh）' },
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon（High）' },
  { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon（Medium）' },
  { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon（Low）' },
  { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen（XHigh）' },
  { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen（High）' },
  { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen（Medium）' },
  { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon（High）' },
  { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon（Medium）' },
];

/** Sentinel effort selection: don't pass an effort flag; the CLI default applies. */
export const DEFAULT_EFFORT = 'default';

const EFFORT_LABELS: Record<string, string> = {
  low: '低（low）',
  medium: '中（medium）',
  high: '高（high）',
  xhigh: '很高（xhigh）',
  max: '最高（max）',
  ultra: '极限（ultra）',
};

function effortOptions(levels: string[]): ModelOption[] {
  return [
    { value: DEFAULT_EFFORT, label: '跟随默认（不指定）' },
    ...levels.map((v) => ({ value: v, label: EFFORT_LABELS[v] ?? v })),
  ];
}

/**
 * Reasoning-effort options per agent kind. Claude: `claude --effort`
 * (low…max). Codex: `model_reasoning_effort` (adds ultra). Gemini: chosen via
 * the model id, so only the default is offered.
 */
export function supportedEfforts(agentKind: AgentKind): ModelOption[] {
  if (agentKind === 'codex') return effortOptions(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  if (agentKind === 'gemini') return effortOptions([]);
  return effortOptions(['low', 'medium', 'high', 'xhigh', 'max']);
}

export function normalizeEffortSelection(agentKind: AgentKind, value: string | undefined): string {
  if (!value || value === DEFAULT_EFFORT) return DEFAULT_EFFORT;
  return supportedEfforts(agentKind).some((e) => e.value === value) ? value : DEFAULT_EFFORT;
}

/** The effort to hand the agent, or `undefined` to omit the flag. */
export function resolveEffortArg(agentKind: AgentKind, value: string | undefined): string | undefined {
  const normalized = normalizeEffortSelection(agentKind, value);
  return normalized === DEFAULT_EFFORT ? undefined : normalized;
}

export function effortLabel(agentKind: AgentKind, value: string | undefined): string {
  const normalized = normalizeEffortSelection(agentKind, value);
  return supportedEfforts(agentKind).find((e) => e.value === normalized)?.label ?? normalized;
}

/** The model picker options for a profile's agent kind. */
export function supportedModels(agentKind: AgentKind): ModelOption[] {
  if (agentKind === 'codex') return CODEX_MODELS;
  if (agentKind === 'gemini') return GEMINI_MODELS;
  return CLAUDE_MODELS;
}

/** True when the selection means "use the agent default" (no `--model`). */
export function isDefaultModel(value: string | undefined): boolean {
  return !value || value === DEFAULT_MODEL;
}

/**
 * Coerce a stored model preference into a value guaranteed to be one of the
 * current agent's picker options — Feishu's `select_static` requires
 * `initial_option` to match an option value exactly. Unknown / cross-agent
 * values (e.g. a Claude alias left over after switching a profile to Codex)
 * fall back to {@link DEFAULT_MODEL}.
 */
export function normalizeModelSelection(
  agentKind: AgentKind,
  value: string | undefined,
): string {
  if (isDefaultModel(value)) return DEFAULT_MODEL;
  return supportedModels(agentKind).some((m) => m.value === value)
    ? (value as string)
    : DEFAULT_MODEL;
}

/**
 * Resolve the concrete model string to hand the agent, or `undefined` to omit
 * the `--model` flag. Cross-agent / unknown values are treated as "default".
 */
export function resolveModelArg(
  agentKind: AgentKind,
  value: string | undefined,
): string | undefined {
  const normalized = normalizeModelSelection(agentKind, value);
  return normalized === DEFAULT_MODEL ? undefined : normalized;
}

/** Picker label for a stored value, for display in the saved-config card. */
export function modelLabel(agentKind: AgentKind, value: string | undefined): string {
  const normalized = normalizeModelSelection(agentKind, value);
  return supportedModels(agentKind).find((m) => m.value === normalized)?.label ?? normalized;
}
