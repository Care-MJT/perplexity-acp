export const PERPLEXITY_ORIGIN = 'https://www.perplexity.ai';

export const ENDPOINTS = {
  askSse: '/rest/sse/perplexity_ask',
  reconnectSsePrefix: '/rest/sse/perplexity_ask/reconnect/',
  authSession: '/api/auth/session?version=2.18&source=default',
  rateLimitAll: '/rest/rate-limit/all',
  modelsHintPatterns: ['/rest/models', '/api/config', '/rest/user/settings'],
} as const;

/**
 * Valid Perplexity chat / home routes.
 * Supports both modern `/session/<uuid>` and classic `/search/<slug>` routes
 * so Free, Pro, Max, and Enterprise accounts all work cleanly.
 */
export const ALLOWED_ROUTE_PATTERNS = [
  /^\/$/,
  /^\/session\/[A-Za-z0-9_-]{8,128}\/?$/,
  /^\/search\/[A-Za-z0-9_.-]{2,200}(?:\/[A-Za-z0-9_.-]{2,128})?\/?$/,
] as const;

export function isAllowedPerplexityUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin !== PERPLEXITY_ORIGIN) {
      return false;
    }
    return ALLOWED_ROUTE_PATTERNS.some((re) => re.test(parsed.pathname));
  } catch {
    return false;
  }
}

export function isPerplexityOriginUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === PERPLEXITY_ORIGIN;
  } catch {
    return false;
  }
}

export function isNewChatUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === PERPLEXITY_ORIGIN && parsed.pathname === '/';
  } catch {
    return false;
  }
}

/**
 * Versioned DOM selector fallback chains.
 * Updating a Perplexity frontend change only requires editing this contract file.
 */
export const SELECTOR_CONTRACT_VERSION = '2026-11-v2';

export const DOM_SELECTORS = {
  composer: [
    'main [contenteditable="true"][role="textbox"]',
    '#ask-input[contenteditable="true"]',
    'main textarea[placeholder]',
    '[contenteditable="true"][data-lexical-editor="true"]',
  ],
  submitButton: [
    'main button[aria-label="Submit"]',
    'main button[data-testid="submit-button"]',
    'main button[type="submit"]',
  ],
  stopButton: [
    'main button[aria-label="Stop"]',
    'main button[aria-label="Stop generating"]',
    'main button[aria-label="Stop response"]',
    'main button[data-testid="stop-button"]',
  ],
  searchModeButton: [
    'button[aria-label="Search"]',
    'button[data-testid="search-mode-search"]',
  ],
  deepResearchModeButton: [
    'button[aria-label="Research"]',
    'button[aria-label="Deep Research"]',
    'button[data-testid="search-mode-research"]',
  ],
  modelMenuTrigger: [
    'button[aria-haspopup="menu"]',
    'button[data-testid="model-selector"]',
  ],
  modelMenuItems: [
    '[role="menuitemradio"]',
    '[role="option"]',
  ],
  fileInput: [
    'main input[type="file"]',
    'input[type="file"]',
  ],
  answerContainers: [
    '[data-workflow-final-text]',
    '[data-testid="answer-content"]',
  ],
  answerRenderers: [
    '[data-workflow-final-text] [data-renderer]',
    '[data-renderer]',
    '.prose',
  ],
  cloudflareMarkers: [
    'iframe[src*="challenges.cloudflare.com"]',
    '[class*="cf-turnstile"]',
    '#challenge-form',
    '#cf-challenge-running',
  ],
  modalContainers: [
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
  ],
  toastContainers: [
    '[role="alert"]',
    '[data-sonner-toast]',
  ],
} as const;

export const BLOCKER_PATTERNS = {
  challenge: /verify you are human|just a moment|checking your browser|cloudflare|turnstile|security check/i,
  signin: /sign in to continue|log in to continue|create an account|sign in with google|continue with email/i,
  usage: /limit reached|upgrade to pro|upgrade to max|out of pro searches|rate limit|too many requests|quota exceeded/i,
} as const;
