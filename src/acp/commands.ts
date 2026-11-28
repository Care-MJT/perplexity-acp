export type SlashCommandName =
  | 'status'
  | 'models'
  | 'usage'
  | 'recover'
  | 'sync'
  | 'abandon'
  | 'doctor';

export interface ParsedSlashCommand {
  name: SlashCommandName;
  args: string;
}

const VALID_COMMANDS = new Set<SlashCommandName>([
  'status',
  'models',
  'usage',
  'recover',
  'sync',
  'abandon',
  'doctor',
]);

export const AVAILABLE_COMMANDS: Array<{
  name: SlashCommandName;
  description: string;
}> = [
  { name: 'status', description: 'Show Perplexity session status, web URL, and Managed Chromium state' },
  { name: 'models', description: 'Refresh and list live Perplexity models from Managed Chromium' },
  { name: 'usage', description: 'Show Perplexity remaining Pro/Research quotas and session turns' },
  { name: 'recover', description: 'Recover an interrupted pending turn without resending' },
  { name: 'sync', description: 'Reconcile local thread history with the live Perplexity web thread' },
  { name: 'abandon', description: 'Clear a stuck pending turn lock without resending' },
  { name: 'doctor', description: 'Run redacted health & frontend contract diagnostics' },
];

/**
 * Extract the effective user text when T3 Code wraps prompts in
 * `<t3_code_instructions>...</t3_code_instructions><user_request>...</user_request>`.
 */
export function unwrapT3UserRequest(rawText: string): string {
  const trimmed = rawText.trim();
  const match = trimmed.match(/<user_request>\s*([\s\S]*?)\s*<\/user_request>\s*$/i);
  if (match && typeof match[1] === 'string') {
    return match[1].trim();
  }
  return trimmed;
}

export function parseSlashCommand(rawText: string): ParsedSlashCommand | null {
  const text = unwrapT3UserRequest(rawText);
  if (!text.startsWith('/')) {
    return null;
  }
  const match = text.match(/^\/([a-z0-9_-]+)(?:\s+([\s\S]*))?$/i);
  if (!match) {
    return null;
  }
  const name = match[1]!.toLowerCase() as SlashCommandName;
  if (!VALID_COMMANDS.has(name)) {
    return null;
  }
  return {
    name,
    args: (match[2] || '').trim(),
  };
}

function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i]![0] = i;
  for (let j = 0; j <= n; j++) d[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2]![j - 2]! + 1);
      }
      d[i]![j] = best;
    }
  }
  return d[m]![n]!;
}

/**
 * Suggest a known slash command for a single-token unknown slash input such as `/recovery`
 * or `/stauts`, leaving paths (`/etc/hosts`), multi-word text, and exact valid commands untouched.
 */
export function suggestSlashCommand(rawText: string): SlashCommandName | null {
  const text = unwrapT3UserRequest(rawText);
  const match = text.match(/^\/([a-z][a-z0-9_-]{2,15})$/i);
  if (!match) {
    return null;
  }
  const token = match[1]!.toLowerCase();
  if (VALID_COMMANDS.has(token as SlashCommandName)) {
    return null;
  }

  for (const cmd of VALID_COMMANDS) {
    if (token.startsWith(cmd)) {
      return cmd;
    }
  }

  if (token.length >= 4) {
    let bestCmd: SlashCommandName | null = null;
    let bestDist = 2;
    for (const cmd of VALID_COMMANDS) {
      const dist = damerauLevenshtein(token, cmd);
      if (dist <= 1 && dist < bestDist) {
        bestDist = dist;
        bestCmd = cmd;
      }
    }
    if (bestCmd) {
      return bestCmd;
    }
  }

  return null;
}
