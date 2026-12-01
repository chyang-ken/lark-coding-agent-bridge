import type { CodexSandboxMode } from '../../config/permissions';

/**
 * Per-run Antigravity (`agy`) settings, passed via `--settings` together with
 * `--sandbox`. Never persisted; rebuilt on every turn (including resumes), so
 * a resumed conversation cannot keep a wider fence than the current policy.
 *
 * Measured on agy 1.5.21 (2026-12-01):
 * - With the terminal sandbox on, shell commands may only write where a
 *   `write_file(<path>)` allow rule points; the write tool follows the same rules.
 * - A deny rule beats an allow rule on the same path, so the workspace fence is
 *   expressed purely with allow rules: anything not allowed is auto-denied in
 *   headless mode.
 * - `agentMode: ""` turns off agy's `auto` mode, which would otherwise let
 *   commands escape the sandbox.
 * - `read_url(*)` also governs the sandbox network proxy; without it shell
 *   network access is refused (403).
 */
export interface AgySettings {
  agentMode: '';
  enableTerminalSandbox: true;
  toolPermission: 'proceed-in-sandbox';
  permissions: {
    allow: string[];
    deny: string[];
  };
}

export function buildAgySettings(input: {
  sandbox: CodexSandboxMode | undefined;
  cwdPaths: readonly string[];
}): AgySettings {
  const cwdPaths = unique(input.cwdPaths.filter(Boolean));
  const allow = ['read_file(/)', 'read_file(*)', 'read_url(*)'];
  const deny = ['mcp(*)'];
  const mode = input.sandbox ?? 'read-only';
  if (mode === 'read-only') {
    // Mirrors tools/agent-butler (agy_ro_settings): the workspace must be
    // named explicitly or the sandboxed shell can still write it.
    deny.push(...cwdPaths.map((p) => `write_file(${p})`), 'write_file(/)', 'write_file(*)');
  } else {
    // workspace-write and danger-full-access both stay inside the workspace:
    // the Gemini capability caps access at `workspace`.
    allow.push(...cwdPaths.map((p) => `write_file(${p})`));
  }
  return {
    agentMode: '',
    enableTerminalSandbox: true,
    toolPermission: 'proceed-in-sandbox',
    permissions: { allow, deny },
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
