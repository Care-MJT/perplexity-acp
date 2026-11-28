import crypto from 'node:crypto';
import type { CitationSource, CitationStyle, GeneratedFileRef } from '../types/protocol.js';

const USER_UPLOAD_CITATION_RE = /ppl-ai-file-upload|\/web\/direct-files\/attachments\//i;

export function isUserUploadCitationUrl(url: string): boolean {
  return USER_UPLOAD_CITATION_RE.test(url);
}

/**
 * Resolve Perplexity inline `[1]` / `[2]` citation markers into clickable Markdown links
 * and/or append a clean deduplicated Sources footer, while strictly ignoring fenced code
 * blocks, inline code spans, existing Markdown links `[text](url)`, and unsigned private
 * user-upload S3 URLs (which return 403 if clicked).
 */
export function formatAnswerWithCitations(
  rawMarkdown: string,
  sources: CitationSource[],
  style: CitationStyle,
): string {
  const trimmed = rawMarkdown.trim();
  if (!trimmed || style === 'off' || sources.length === 0) {
    return trimmed;
  }

  const byIndex = new Map<number, CitationSource>();
  for (const src of sources) {
    if (src && typeof src.index === 'number' && src.index >= 1 && isSafeHttpUrl(src.url)) {
      if (!byIndex.has(src.index)) {
        byIndex.set(src.index, src);
      }
    }
  }
  if (byIndex.size === 0) {
    return trimmed;
  }

  const citedIndices = new Set<number>();
  let body = trimmed;

  if (style === 'inline') {
    body = transformOutsideCode(trimmed, (segment) =>
      segment.replace(/(?<!\[)\[(\d{1,3})\](?!\()/g, (match, numStr: string) => {
        const idx = Number.parseInt(numStr, 10);
        const src = byIndex.get(idx);
        if (!src) {
          return match;
        }
        citedIndices.add(idx);
        if (isUserUploadCitationUrl(src.url)) {
          return match;
        }
        return `[[${idx}]](${escapeMarkdownUrl(src.url)})`;
      }),
    );
  } else {
    // footer mode: still discover which citations are referenced
    transformOutsideCode(trimmed, (segment) => {
      for (const m of segment.matchAll(/(?<!\[)\[(\d{1,3})\](?!\()/g)) {
        const idx = Number.parseInt(m[1]!, 10);
        if (byIndex.has(idx)) {
          citedIndices.add(idx);
        }
      }
      return segment;
    });
  }

  const orderedSources =
    citedIndices.size > 0
      ? [...citedIndices]
          .sort((a, b) => a - b)
          .map((idx) => byIndex.get(idx)!)
          .filter(Boolean)
      : [...byIndex.values()].sort((a, b) => a.index - b.index).slice(0, 12);

  if (orderedSources.length === 0) {
    return body;
  }

  const footerLines = orderedSources.map((src) => {
    const label = sanitizeLinkLabel(src.title || hostnameOf(src.url) || src.url);
    if (isUserUploadCitationUrl(src.url)) {
      return `${src.index}. ${label} *(uploaded attachment)*`;
    }
    return `${src.index}. [${label}](${escapeMarkdownUrl(src.url)})`;
  });

  return `${body}\n\n---\n**Sources**\n${footerLines.join('\n')}`;
}

/**
 * Stateful streaming citation resolver that turns `[1]` markers into clickable `[[1]](url)`
 * links on the fly during `agent_message_chunk` streaming (buffering only a tiny trailing
 * `[12` partial marker or `[1]` waiting to see if `(` follows), while skipping fenced code
 * blocks, inline code spans, and private user-upload S3 URLs.
 */
export class StreamingCitationResolver {
  private readonly byIndex = new Map<number, CitationSource>();
  private tail = '';
  private inFence: string | null = null;
  private atLineStart = true;
  private inlineDelimiterLength = 0;
  private fenceDelimiterLength = 0;
  private fenceLine = false;
  private closingFence = false;
  private lastChar = '';

  constructor(private readonly enabled: boolean) {}

  setSources(sources: CitationSource[]): void {
    for (const src of sources) {
      if (src && typeof src.index === 'number' && src.index >= 1 && isSafeHttpUrl(src.url)) {
        if (!this.byIndex.has(src.index)) {
          this.byIndex.set(src.index, src);
        }
      }
    }
  }

  push(chunk: string): string {
    if (!this.enabled) {
      return chunk;
    }
    if (!chunk) return '';
    const combined = this.tail + chunk;
    this.tail = '';

    return this.transformChunk(combined);
  }

  flush(): string {
    const rem = this.tail;
    this.tail = '';
    return this.enabled ? this.transformChunk(rem, true) : rem;
  }

  private transformChunk(text: string, final = false): string {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '\n') {
        if (this.fenceLine && this.closingFence) this.inFence = null;
        this.fenceLine = false;
        this.closingFence = false;
        this.inlineDelimiterLength = 0;
        out += ch;
        i++;
        this.atLineStart = true;
        this.lastChar = ch;
        continue;
      }

      // Whitespace may precede a fence, including when the delimiter arrives later.
      if (this.atLineStart && (ch === ' ' || ch === '\t')) {
        out += ch;
        i++;
        this.lastChar = ch;
        continue;
      }

      if (this.fenceLine) {
        if (ch !== ' ' && ch !== '\t' && ch !== '\r') this.closingFence = false;
      } else if (ch === '`' || (ch === '~' && this.atLineStart)) {
        let end = i + 1;
        while (text[end] === ch) end++;
        // A run can be split at any boundary, including after its third character.
        if (end === text.length && !final) {
          this.tail = text.slice(i);
          break;
        }
        const length = end - i;
        if (this.atLineStart && !this.inlineDelimiterLength && length >= 3 &&
            (!this.inFence || (this.inFence === ch && length >= this.fenceDelimiterLength))) {
          this.closingFence = this.inFence !== null;
          if (!this.inFence) {
            this.inFence = ch;
            this.fenceDelimiterLength = length;
          }
          this.fenceLine = true;
        } else if (!this.inFence && ch === '`') {
          if (!this.inlineDelimiterLength) this.inlineDelimiterLength = length;
          else if (this.inlineDelimiterLength === length) this.inlineDelimiterLength = 0;
        }
        out += text.slice(i, end);
        i = end;
        this.atLineStart = false;
        this.lastChar = ch;
        continue;
      }

      if (!this.inFence && !this.inlineDelimiterLength && ch === '[' && this.lastChar !== '[') {
        const rest = text.slice(i);
        if (!final && /^\[(?:\d{0,3}|\d{1,3}\])$/.test(rest)) {
          this.tail = rest;
          break;
        }
        const m = rest.match(/^\[(\d{1,3})\](?!\()/);
        if (m) {
          const src = this.byIndex.get(Number.parseInt(m[1]!, 10));
          const resolved = src && !isUserUploadCitationUrl(src.url)
            ? `[[${m[1]}]](${escapeMarkdownUrl(src.url)})` : m[0];
          out += resolved;
          this.lastChar = resolved.at(-1)!;
          this.atLineStart = false;
          i += m[0].length;
          continue;
        }
      }

      out += ch;
      i++;
      this.atLineStart = false;
      this.lastChar = ch;
    }
    return out;
  }
}

/**
 * Apply a transform function only to Markdown prose segments outside:
 * - fenced code blocks (``` or ~~~)
 * - inline code spans (`...`)
 */
export function transformOutsideCode(markdown: string, fn: (prose: string) => string): string {
  const lines = markdown.split('\n');
  const outLines: string[] = [];
  let inFence: string | null = null;
  let fenceLength = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = marker;
        fenceLength = fenceMatch[1]!.length;
      } else if (inFence === marker && fenceMatch[1]!.length >= fenceLength &&
                 line.slice(fenceMatch[0].length).trim() === '') {
        inFence = null;
      }
      outLines.push(line);
      continue;
    }
    if (inFence) {
      outLines.push(line);
      continue;
    }
    outLines.push(transformOutsideInlineCode(line, fn));
  }

  return outLines.join('\n');
}

function transformOutsideInlineCode(line: string, fn: (prose: string) => string): string {
  let out = '';
  let start = 0;
  let delimiterLength = 0;
  for (const match of line.matchAll(/`+/g)) {
    const length = match[0].length;
    if (!delimiterLength) {
      out += fn(line.slice(start, match.index));
      start = match.index;
      delimiterLength = length;
    } else if (length === delimiterLength) {
      const end = match.index + length;
      out += line.slice(start, end);
      start = end;
      delimiterLength = 0;
    }
  }
  return out + fn(line.slice(start));
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function escapeMarkdownUrl(url: string): string {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');
}

function sanitizeLinkLabel(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim().slice(0, 140);
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function formatByteSize(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Normalize prompt text for resilient comparison across Lexical editor quirks:
 * - CRLF / CR -> LF
 * - Bare URL auto-linkification `[https://x](https://x)` -> `https://x`
 * - GitHub `#123` -> `owner/repo#123` rich link expansion
 * - Trailing spaces / repeated blank line normalization
 */
export function normalizePromptForMatch(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\[(https?:\/\/[^\]\s]+)\]\(\1\)/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
      if (label === url) return url;
      return label;
    })
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

export function promptsMatch(expected: string, actual: string): boolean {
  if (expected === actual) {
    return true;
  }
  const a = normalizePromptForMatch(expected);
  const b = normalizePromptForMatch(actual);
  if (a === b) {
    return true;
  }
  // Handle GitHub issue/PR rich expansion: `#123` -> `owner/repo#123`
  const collapseGithub = (s: string) => s.replace(/\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#\d+)\b/g, '$1');
  if (collapseGithub(a) === collapseGithub(b)) {
    return true;
  }
  // Handle Lexical whitespace collapse (multiple spaces/newlines normalized to single spaces)
  const collapseWs = (s: string) => collapseGithub(s).replace(/\s+/g, ' ').trim();
  return collapseWs(a) === collapseWs(b);
}

export function hashPrompt(prompt: string): string {
  return crypto.createHash('sha256').update(normalizePromptForMatch(prompt)).digest('hex');
}

/**
 * Format a clear Markdown callout when Perplexity generates one or more downloadable files.
 * - When auto-downloaded locally (`localPath`), renders a 1-click file link for T3 Code's Files viewer.
 * - Otherwise, renders a direct link to the Perplexity web thread plus the Google Drive Connector tip.
 */
export function formatGeneratedFilesCallout(
  files: GeneratedFileRef[],
  webUrl: string | null,
): string {
  if (!files || files.length === 0) {
    return '';
  }

  const saved = files.filter((f) => Boolean(f.localPath));
  const remoteOnly = files.filter((f) => !f.localPath);
  const webLink =
    webUrl && isSafeHttpUrl(webUrl) ? `[Perplexity Web](${escapeMarkdownUrl(webUrl)})` : null;

  const lines: string[] = [];

  if (saved.length > 0) {
    const savedLinks = saved
      .slice(0, 6)
      .map((f) => {
        const label = sanitizeLinkLabel(f.filename);
        const absPath = f.localPath!.replace(/\\/g, '/');
        const sizeLabel = formatByteSize(f.byteSize);
        return `[${label}](${escapeMarkdownUrl(absPath)})${sizeLabel ? ` (${sizeLabel})` : ''}`;
      })
      .join(', ');
    const extra = saved.length > 6 ? ` (+${saved.length - 6} more)` : '';
    lines.push(`> **Saved Perplexity file${saved.length === 1 ? '' : 's'}:** ${savedLinks}${extra}`);
    if (webLink && remoteOnly.length === 0) {
      lines.push(`> Also available in ${webLink}.`);
    }
  }

  if (remoteOnly.length > 0) {
    const names = remoteOnly
      .map((f) => `\`${f.filename.replace(/`/g, '')}\``)
      .slice(0, 6)
      .join(', ');
    const extra = remoteOnly.length > 6 ? ` (+${remoteOnly.length - 6} more)` : '';
    lines.push(
      `> **Downloadable file${remoteOnly.length === 1 ? '' : 's'} generated in Perplexity:** ${names}${extra}`,
    );
    lines.push(
      webLink
        ? `> Open the thread in ${webLink} to download (or ask Perplexity to paste the full Markdown here).`
        : `> Open this thread in Perplexity Web to download (or ask Perplexity to paste the full Markdown here).`,
    );
    lines.push(
      `> *Tip:* Connect **Google Drive** in Perplexity (**Settings → Connectors**) and ask Perplexity to save generated files directly to Google Drive.`,
    );
  }

  return lines.join('\n');
}

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function normalizedStartsWith(text: string, prefix: string): boolean {
  return normalizeWhitespace(text).startsWith(normalizeWhitespace(prefix));
}

function decodeAnswerEntities(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ndash: '–', mdash: '—', hellip: '…', times: '×', le: '≤', ge: '≥' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (!name.startsWith('#')) return named[name.toLowerCase()] ?? whole;
    const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const ANSWER_MATH_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ',
  mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', varpi: 'π', rho: 'ρ', varrho: 'ρ',
  sigma: 'σ', varsigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ',
  Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', sum: '∑', prod: '∏', int: '∫', partial: '∂', nabla: '∇',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  approx: '≈', neq: '≠', ne: '≠', in: '∈', notin: '∉', cdot: '·', times: '×',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', pm: '±', mp: '∓', equiv: '≡',
};

const TEX_LAYOUT_COMMANDS = new Set([
  'quad', 'qquad', 'displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle',
  'limits', 'nolimits', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr',
  'mathit', 'mathsf', 'mathtt', 'mathbb', 'mathcal', 'mathfrak', 'boldsymbol', 'hat', 'bar',
  'vec', 'tilde', 'dot', 'ddot', 'overline', 'underline', 'begin', 'end', 'hline', 'nonumber',
]);

function projectAnswerMath(text: string): string {
  return text.replace(/\\(?:frac|dfrac|tfrac|sqrt|left|right|mathrm|mathbf|text|operatorname)(?![a-z])/g, '')
    // Known math symbols project to their glyphs and known layout-only TeX commands
    // (spacing/styling that never renders as words) disappear. Any other backslash
    // word (paths, escapes, unmapped macros) keeps its word so a held answer never
    // loses real tokens; that can only make DOM recovery refuse, never accept.
    .replace(/\\([a-z]+)(?![a-z])/gi, (_whole, command: string) =>
      Object.hasOwn(ANSWER_MATH_SYMBOLS, command) ? ANSWER_MATH_SYMBOLS[command]!
        : TEX_LAYOUT_COMMANDS.has(command) ? ' ' : ` ${command} `)
    .replace(/[ϵϑϖϱςϕ]/g, (glyph) => ({ 'ϵ': 'ε', 'ϑ': 'θ', 'ϖ': 'π', 'ϱ': 'ρ', 'ς': 'σ', 'ϕ': 'φ' })[glyph]!)
    .replace(/([\p{L}\p{N}])[\^_]\{?([\p{L}\p{N}]+)\}?/gu, '$1$2')
    .replace(/[{}$]|\\[()[\]]/g, ' ');
}

export function normalizeAnswerTokens(text: string): string[] {
  const stripped = projectAnswerMath(decodeAnswerEntities(text)
    .replace(/<\/?(?:br|sup|sub|span|div|p|b|i|u|em|strong|small|mark|kbd)(?:\s+[a-z][\w-]*=(?:"[^"\n]{0,200}"|'[^'\n]{0,200}'))*\s*\/?>/gi, ' '))
    .replace(/\n\n---\n\*\*Sources\*\*[\s\S]*$/i, '')
    .replace(/^[ \t]*\d{1,9}[.)](?=[ \t])/gm, ' ')
    .replace(/!\[[^\]]*\]\([^\n]*?\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^\s)]+(?:\s+\"[^\"]*\")?\)/g, '$1')
    .replace(/\[\d{1,3}\]/g, ' ')
    .replace(/```[\w-]*\n?/g, ' ')
    .replace(/[`*_~#>|]/g, ' ')
    .toLowerCase();
  return stripped.match(/[\p{L}\p{N}]+/gu) || [];
}

export type AnswerTokenRelation = 'equal' | 'first_is_prefix' | 'second_is_prefix' | 'diverged';

/**
 * Compare two answers by their word tokens only, ignoring Markdown syntax, citation
 * markers, link targets and whitespace. Used to reconcile streamed Markdown against
 * rendered DOM `innerText`, which can never match byte-for-byte.
 */
export function compareAnswerTokens(first: string, second: string): AnswerTokenRelation {
  const a = normalizeAnswerTokens(first);
  const b = normalizeAnswerTokens(second);
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return 'diverged';
  }
  if (a.length === b.length) return 'equal';
  return a.length < b.length ? 'first_is_prefix' : 'second_is_prefix';
}

/**
 * Resiliently compare a rendered Perplexity DOM answer (`innerText`) against a
 * locally stored Markdown answer (`rawAnswer` or `answer`) to distinguish benign
 * DOM virtualization from true out-of-band conversation divergence.
 */
export function answersRoughlyMatch(domText: string, localMarkdown: string): boolean {
  const a = normalizeAnswerTokens(domText);
  const b = normalizeAnswerTokens(localMarkdown);
  if (a.length === 0 || b.length === 0) {
    return false;
  }

  const joinedA = a.join(' ');
  const joinedB = b.join(' ');
  if (joinedA === joinedB) {
    return true;
  }
  if (Math.min(joinedA.length, joinedB.length) >= 4) {
    if (joinedA.includes(joinedB) || joinedB.includes(joinedA)) {
      return true;
    }
  }

  // Compare token overlap on both head/tail windows and overall multiset containment
  const overlapRatio = (left: string[], right: string[]): number => {
    if (left.length === 0 || right.length === 0) return 0;
    const counts = new Map<string, number>();
    for (const tok of right) {
      counts.set(tok, (counts.get(tok) || 0) + 1);
    }
    let matched = 0;
    for (const tok of left) {
      const rem = counts.get(tok) || 0;
      if (rem > 0) {
        matched++;
        counts.set(tok, rem - 1);
      }
    }
    return matched / Math.min(left.length, right.length);
  };

  const overall = overlapRatio(a, b);
  if (overall >= 0.72) {
    return true;
  }

  const headA = a.slice(0, 40);
  const headB = b.slice(0, 40);
  const tailA = a.slice(-40);
  const tailB = b.slice(-40);
  return overlapRatio(headA, headB) >= 0.75 && overlapRatio(tailA, tailB) >= 0.65;
}
