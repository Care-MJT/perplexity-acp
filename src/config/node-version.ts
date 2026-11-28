export interface ParsedNodeVersion {
  major: number;
  minor: number;
  patch: number;
}

export const MIN_NODE_VERSION: Readonly<ParsedNodeVersion> = {
  major: 22,
  minor: 5,
  patch: 0,
};

export function parseNodeVersion(versionStr: string): ParsedNodeVersion | null {
  const cleaned = versionStr.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1]!, 10),
    minor: Number.parseInt(match[2]!, 10),
    patch: Number.parseInt(match[3]!, 10),
  };
}

export function isNodeVersionSupported(versionStr: string = process.versions.node): boolean {
  const parsed = parseNodeVersion(versionStr);
  if (!parsed) return false;
  if (parsed.major !== MIN_NODE_VERSION.major) {
    return parsed.major > MIN_NODE_VERSION.major;
  }
  if (parsed.minor !== MIN_NODE_VERSION.minor) {
    return parsed.minor > MIN_NODE_VERSION.minor;
  }
  return parsed.patch >= MIN_NODE_VERSION.patch;
}

export function formatUnsupportedNodeError(versionStr: string = process.versions.node): string {
  const display = versionStr.startsWith('v') ? versionStr : `v${versionStr}`;
  const minStr = `v${MIN_NODE_VERSION.major}.${MIN_NODE_VERSION.minor}.${MIN_NODE_VERSION.patch}`;
  return (
    `perplexity-acp requires Node.js ${minStr} or newer (found ${display}; needed for built-in node:sqlite).\n` +
    `Upgrade Node.js via \`brew install node\` (macOS) or \`nvm install 22 && nvm use 22\`, then retry.`
  );
}
