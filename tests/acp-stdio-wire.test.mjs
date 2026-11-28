import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function startAcpChild(homeDir) {
  const child = spawn(process.execPath, [path.resolve('dist/cli.js'), 'serve'], {
    env: { ...process.env, PERPLEXITY_ACP_HOME: homeDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buffer = '';
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        // ignore
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 8000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const close = () => {
    child.stdin.end();
    child.kill('SIGTERM');
  };

  return { child, rpc, close };
}

test('ACP stdio advertises terminal auth method when client supports auth.terminal, and omits it otherwise', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pplx-acp-wire-'));
  try {
    // Case 1: client supports auth.terminal (e.g. T3 Code)
    const c1 = startAcpChild(tmpDir);
    try {
      const init = await c1.rpc('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 't3-code', version: '1.0.0' },
        clientCapabilities: { auth: { terminal: true } },
      });
      assert.equal(init.error, undefined);
      assert.equal(init.result.agentInfo.name, 'perplexity-acp');
      assert.equal(init.result.agentCapabilities.promptCapabilities.image, true);
      assert.equal(init.result.agentCapabilities.promptCapabilities.embeddedContext, true);

      const methods = init.result.authMethods;
      const terminalMethod = methods.find((m) => m.type === 'terminal');
      assert.ok(terminalMethod, 'Expected terminal auth method to be advertised');
      assert.equal(terminalMethod.id, 'perplexity-login');
      assert.deepEqual(terminalMethod.args, ['login']);

      // Unsupported method returns typed `kind: unsupported`
      const badMethod = await c1.rpc('foo/bar', {});
      assert.equal(badMethod.error.code, -32601);
      assert.equal(badMethod.error.data.kind, 'unsupported');

      // Invalid authenticate methodId returns typed `kind: invalid_request`
      const badAuth = await c1.rpc('authenticate', { methodId: 'safari' });
      assert.equal(badAuth.error.data.kind, 'invalid_request');
    } finally {
      c1.close();
    }

    // Case 2: client does NOT advertise auth.terminal
    const c2 = startAcpChild(tmpDir);
    try {
      const init = await c2.rpc('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'minimal-client', version: '0.1.0' },
        clientCapabilities: {},
      });
      const methods = init.result.authMethods;
      assert.equal(
        methods.some((m) => m.type === 'terminal'),
        false,
        'MUST NOT advertise terminal auth when client did not declare auth.terminal',
      );
      assert.equal(methods[0].id, 'chromium');
    } finally {
      c2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
