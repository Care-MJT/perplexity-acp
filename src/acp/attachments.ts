import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { ensurePrivateDir } from '../config/paths.js';
import { AdapterError } from '../types/errors.js';
import type { PromptAttachment } from '../types/protocol.js';

const MAX_COMPOSER_CHARS = 32_000;
const INLINE_RESOURCE_LIMIT = 12_000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB safety cap

const T3_ATTACHED_FILE_RE = /\[Attached file "([^"\r\n]+)" is saved at:\s*([^\]\r\n]+)\]/g;
const T3_CONTEXT_FILE_RE = /<context\b[^>]*kind="file"[^>]*>([\s\S]*?)<\/context>/gi;

export interface PreparePromptOptions {
  /** Override allowed directories for T3 Code `[Attached file ... is saved at: ...]` auto-uploads. */
  allowedT3AttachmentDirs?: string[];
}

export interface PreparedPromptInput {
  promptText: string;
  attachments: PromptAttachment[];
  cleanup: () => void;
}

/**
 * Convert ACP ContentBlock[] (`text`, `image`, `resource`, `resource_link`) into
 * Perplexity composer text + `0600` temp file attachments for CDP `DOM.setFileInputFiles`.
 *
 * Also detects T3 Code's local attachment markers
 * (`[Attached file "<name>" is saved at: ~/.t3/userdata/attachments/...]`)
 * strictly sandboxed to T3's attachments directory via `realpathSync`, uploading them
 * directly into Perplexity instead of forwarding an unreadable local macOS/Linux path.
 *
 * Oversized prompts (>32 KB) are automatically split into a clean summary + attached `.md` file.
 */
export function preparePromptInput(
  blocks: ContentBlock[],
  tempDir: string,
  options: PreparePromptOptions = {},
): PreparedPromptInput {
  const textParts: string[] = [];
  const attachments: PromptAttachment[] = [];
  const tempPathsToDelete: string[] = [];
  const allowedDirs = resolveAllowedAttachmentDirs(options.allowedT3AttachmentDirs);
  const uploadedSourcePaths = new Set<string>();

  const cleanup = () => {
    for (const targetPath of tempPathsToDelete) {
      try {
        fs.rmSync(targetPath, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  };

  const writeTempAttachment = (
    kind: 'image' | 'file',
    filename: string,
    mimeType: string,
    buf: Buffer,
  ): void => {
    if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new AdapterError(
        'invalid_request',
        `Attachment "${filename}" exceeds the 25 MB limit (${Math.round(buf.byteLength / 1024 / 1024)} MB).`,
      );
    }
    ensurePrivateDir(tempDir);
    const safeName = sanitizeFilename(filename);
    // Isolate each file in a unique 0700 subdir so Perplexity sees the clean original filename
    // without a timestamp/hex prefix.
    const uniqueDir = path.join(tempDir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    ensurePrivateDir(uniqueDir);
    tempPathsToDelete.push(uniqueDir);

    const uniquePath = path.join(uniqueDir, safeName);
    fs.writeFileSync(uniquePath, buf, { mode: 0o600 });
    attachments.push({
      kind,
      filename: safeName,
      mimeType,
      tempPath: uniquePath,
      byteSize: buf.byteLength,
    });
  };

  try {
    for (const block of blocks) {
      if (block.type === 'text') {
        if (block.text) {
          const mimeByName = extractT3ContextMimeMap(block.text);
          const rewritten = block.text.replace(
            T3_ATTACHED_FILE_RE,
            (fullMatch, rawName: string, rawPath: string) => {
              const displayName = rawName.trim() || path.basename(rawPath.trim());
              const verifiedPath = resolveAllowedAttachmentFile(rawPath.trim(), allowedDirs);
              if (!verifiedPath) {
                return fullMatch;
              }
              if (!uploadedSourcePaths.has(verifiedPath)) {
                const stat = fs.statSync(verifiedPath);
                if (stat.size > MAX_ATTACHMENT_BYTES) {
                  throw new AdapterError(
                    'invalid_request',
                    `Attachment "${displayName}" exceeds the 25 MB limit (${Math.round(stat.size / 1024 / 1024)} MB).`,
                  );
                }
                const buf = fs.readFileSync(verifiedPath);
                const mime =
                  mimeByName.get(displayName) ||
                  mimeFromFilename(displayName) ||
                  mimeFromFilename(verifiedPath) ||
                  'application/octet-stream';
                const isImage =
                  mime.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(displayName);
                writeTempAttachment(isImage ? 'image' : 'file', displayName, mime, buf);
                uploadedSourcePaths.add(verifiedPath);
              }
              return `[Attached file "${displayName}" uploaded directly to Perplexity.]`;
            },
          );
          textParts.push(rewritten);
        }
        continue;
      }

      if (block.type === 'image') {
        const mime = block.mimeType || 'image/png';
        const ext = extForMime(mime, 'png');
        const buf = decodeAttachmentBase64(block.data);
        writeTempAttachment('image', `image.${ext}`, mime, buf);
        continue;
      }

      if (block.type === 'resource') {
        const res = block.resource;
        const name = nameFromUri(res.uri) || 'context.txt';
        if ('text' in res && typeof res.text === 'string') {
          if (res.text.length <= INLINE_RESOURCE_LIMIT) {
            textParts.push(`\n\n--- File: ${name} ---\n\`\`\`\n${res.text}\n\`\`\``);
          } else {
            validateTextSize(res.text);
            writeTempAttachment(
              'file',
              name,
              res.mimeType || 'text/plain',
              Buffer.from(res.text, 'utf8'),
            );
          }
        } else if ('blob' in res && typeof res.blob === 'string') {
          const mime = res.mimeType || 'application/octet-stream';
          writeTempAttachment('file', name, mime, decodeAttachmentBase64(res.blob));
        }
        continue;
      }

      if (block.type === 'resource_link') {
        const uri = block.uri;
        let localFile: { name: string; buf: Buffer } | null = null;
        if (uri.startsWith('file://')) {
          try {
            const localPath = fileURLToPath(uri);
            const stat = fs.statSync(localPath);
            if (stat.isFile()) {
              const name = block.name || path.basename(localPath);
              if (stat.size > MAX_ATTACHMENT_BYTES) {
                throw new AdapterError('invalid_request', `Attachment "${name}" exceeds the 25 MB limit.`);
              }
              localFile = { name, buf: fs.readFileSync(localPath) };
            }
          } catch (err) {
            if (err instanceof AdapterError) throw err;
            // Unreadable/non-file URIs can still be referenced in the prompt.
          }
        }
        if (localFile) {
          const { name, buf } = localFile;
          const mime = block.mimeType || mimeFromFilename(name) || 'application/octet-stream';
          const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name);
          writeTempAttachment(isImage ? 'image' : 'file', name, mime, buf);
        } else {
          textParts.push(`[Referenced resource: ${block.name || uri} (${uri})]`);
        }
        continue;
      }

      if (block.type === 'audio') {
        throw new AdapterError(
          'unsupported',
          'Audio content blocks are not supported by Perplexity ACP.',
        );
      }
    }

    let promptText = textParts.join('\n').trim();

    if (!promptText && attachments.length > 0) {
      promptText = 'Please analyze the attached file(s).';
    }

    if (!promptText) {
      throw new AdapterError('invalid_request', 'Prompt must contain non-empty text or an attachment.');
    }

    // Automatically attach oversized (>32 KB) prompts as a Markdown file so large diffs/logs work cleanly!
    if (promptText.length > MAX_COMPOSER_CHARS) {
      validateTextSize(promptText);
      const fullBuffer = Buffer.from(promptText, 'utf8');
      writeTempAttachment('file', 'prompt-context.md', 'text/markdown', fullBuffer);
      const preview = promptText.slice(0, 1200).trim();
      promptText =
        `${preview}\n\n[Full prompt (${fullBuffer.byteLength.toLocaleString()} bytes) attached as prompt-context.md. Please read the attached file completely and answer.]`;
    }

    return { promptText, attachments, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function resolveAllowedAttachmentDirs(override?: string[]): string[] {
  const candidates = override ?? [
    path.join(os.homedir(), '.t3', 'userdata', 'attachments'),
    ...(process.env.T3_ATTACHMENTS_DIR ? [process.env.T3_ATTACHMENTS_DIR] : []),
  ];
  const resolved: string[] = [];
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const real = fs.realpathSync(dir);
      if (fs.statSync(real).isDirectory()) {
        resolved.push(real);
      }
    } catch {
      // Directory may not exist yet; skip cleanly.
    }
  }
  return resolved;
}

function resolveAllowedAttachmentFile(rawPath: string, allowedDirs: string[]): string | null {
  if (!rawPath || !path.isAbsolute(rawPath) || allowedDirs.length === 0) {
    return null;
  }
  try {
    const realFile = fs.realpathSync(rawPath);
    const stat = fs.statSync(realFile);
    if (!stat.isFile()) {
      return null;
    }
    const isAllowed = allowedDirs.some((dir) => {
      const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
      return realFile.startsWith(prefix);
    });
    return isAllowed ? realFile : null;
  } catch {
    return null;
  }
}

function extractT3ContextMimeMap(text: string): Map<string, string> {
  const map = new Map<string, string>();
  T3_CONTEXT_FILE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = T3_CONTEXT_FILE_RE.exec(text)) !== null) {
    const body = m[1] || '';
    const nameMatch = body.match(/^\s*name:\s*(.+)$/m);
    const mimeMatch = body.match(/^\s*mimeType:\s*(.+)$/m);
    if (nameMatch?.[1] && mimeMatch?.[1]) {
      map.set(nameMatch[1].trim(), mimeMatch[1].trim());
    }
  }
  return map;
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^A-Za-z0-9._ -]/g, '_').replace(/\s+/g, ' ').trim();
  return base.slice(0, 120) || 'attachment.bin';
}

function nameFromUri(uri: string): string {
  try {
    const parsed = new URL(uri);
    const base = path.basename(parsed.pathname);
    return base || 'context.txt';
  } catch {
    return path.basename(uri) || 'context.txt';
  }
}

function mimeFromFilename(name: string): string | null {
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case '.md':
    case '.markdown':
      return 'text/markdown';
    case '.txt':
    case '.log':
      return 'text/plain';
    case '.pdf':
      return 'application/pdf';
    case '.json':
      return 'application/json';
    case '.csv':
      return 'text/csv';
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case '.xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case '.pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.html':
    case '.htm':
      return 'text/html';
    default:
      return null;
  }
}

function extForMime(mime: string, fallback: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('pdf')) return 'pdf';
  if (lower.includes('markdown')) return 'md';
  if (lower.includes('json')) return 'json';
  return fallback;
}

function decodeAttachmentBase64(data: string): Buffer {
  if (data.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) {
    throw new AdapterError('invalid_request', 'Attachment exceeds the 25 MB limit.');
  }
  return Buffer.from(data, 'base64');
}

function validateTextSize(text: string): void {
  if (Buffer.byteLength(text, 'utf8') > MAX_ATTACHMENT_BYTES) {
    throw new AdapterError('invalid_request', 'Attachment exceeds the 25 MB limit.');
  }
}
