import type { CitationSource } from '../types/protocol.js';

const SIGNING_PARAMS = new Set([
  'signature', 'policy', 'key-pair-id',
  ...['x-amz-', 'x-goog-'].flatMap((prefix) =>
    ['signature', 'credential', 'security-token', 'date', 'expires', 'signedheaders', 'algorithm'].map((name) => prefix + name)),
]);
const STORAGE_AUTH_PARAMS = new Set(['token', 'access_token', 'id_token', 'auth', 'sig', 'se', 'sp', 'sv']);

/**
 * Strip presigned S3/CloudFront query strings from citation URLs (especially user-upload
 * attachment URLs) before persisting to SQLite, preserving the URL path so attachment detection
 * remains intact on replay.
 */
export function stripSignedSourceUrls(sources: CitationSource[]): CitationSource[] {
  return sources.map((src) => ({
    ...src,
    url: stripSignedUrl(src.url),
    title: stripSignedAnswerUrls(src.title),
    ...(src.snippet !== undefined ? { snippet: stripSignedAnswerUrls(src.snippet) } : {}),
  }));
}

export function stripSignedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const keys = new Set([...parsed.searchParams.keys()].map((key) => key.toLowerCase()));
    const storageHost = /(?:^|\.)(?:amazonaws\.com|cloudfront\.net|blob\.core\.windows\.net|storage\.googleapis\.com)$/i.test(parsed.hostname);
    const storageMetadata = [...parsed.searchParams].some(([key, value]) =>
      /^(?:se|sv)$/i.test(key) || (/^sp$/i.test(key) && /^[racwdxltmeopiyuf]+$/i.test(value)));
    const storageAuth = storageHost || [...keys].some((key) => SIGNING_PARAMS.has(key)) ||
      (keys.has('sig') && storageMetadata);
    const hasSignature = ['signature', 'x-amz-signature', 'x-goog-signature'].some((key) => keys.has(key)) ||
      (storageAuth && keys.has('sig'));
    // Keep untouched parameters byte-for-byte, including their ordering, escaping, and fragment.
    const hashAt = url.indexOf('#');
    const hash = hashAt < 0 ? '' : url.slice(hashAt);
    const base = hashAt < 0 ? url : url.slice(0, hashAt);
    const queryAt = base.indexOf('?');
    if (queryAt < 0) return url;
    const parts = base.slice(queryAt + 1).split('&');
    const kept = parts.filter((part) => {
      const key = [...new URLSearchParams(part).keys()][0]?.toLowerCase() || '';
      return !SIGNING_PARAMS.has(key) && !(key === 'expires' && hasSignature) &&
        !(storageAuth && STORAGE_AUTH_PARAMS.has(key));
    });
    if (kept.length === parts.length) return url;
    return base.slice(0, queryAt) + (kept.length ? `?${kept.join('&')}` : '') + hash;
  } catch {
    return url;
  }
}

/** Remove signing credentials from URLs embedded in persisted Markdown or plain text. */
export function stripSignedAnswerUrls(text: string): string {
  // Selective query filtering is safe in code too: all unrelated URL bytes stay intact.
  return text.replace(/https?:\/\/[^\s<>"'`\[\]]+/gi, (match) => {
    let end = match.length;
    let parentheses = 0;
    for (let i = 0; i < match.length; i++) {
      if (match[i] === '(') parentheses++;
      else if (match[i] === ')') {
        if (parentheses === 0) { end = i; break; }
        parentheses--;
      }
    }
    while (end > 0) {
      const url = match.slice(0, end);
      const last = url.at(-1)!;
      // GFM autolinks exclude trailing punctuation and unmatched closing delimiters.
      if (/[?!.,:*_~]/.test(last)) {
        end--;
      } else if (last === ';') {
        end -= url.match(/&[a-z0-9]+;$/i)?.[0].length || 1;
      } else {
        break;
      }
    }
    return stripSignedUrl(match.slice(0, end)) + match.slice(end);
  });
}
