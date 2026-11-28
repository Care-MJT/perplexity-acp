// Exact injected bridge from v2.0.5 (ddfefe0); keep frozen for compatibility tests.
const ACP_BINDING_NAME = "__pplxAcpEvent";

export function buildLegacyFetchBridgeScript() {
  return `(() => {
    if (window.__pplxAcpFetchBridgeInstalled) return;
    window.__pplxAcpFetchBridgeInstalled = true;

    const emit = (payload) => {
      try {
        if (typeof window.${ACP_BINDING_NAME} === 'function') {
          window.${ACP_BINDING_NAME}(JSON.stringify(payload));
        }
      } catch {}
    };

    const origFetch = window.fetch.bind(window);
    window.fetch = async function patchedFetch(input, init) {
      let urlStr = '';
      try {
        urlStr = typeof input === 'string'
          ? input
          : (input && typeof input === 'object' && 'url' in input ? String(input.url) : String(input));
      } catch {}

      let pathname = '';
      try {
        pathname = new URL(urlStr, window.location.origin).pathname;
      } catch {}

      const isAskSse = pathname.startsWith('/rest/sse/perplexity_ask');
      if (!isAskSse) {
        return origFetch(input, init);
      }

      const streamId = 's_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      let requestModelPreference = null;
      try {
        const bodyText = typeof init?.body === 'string' ? init.body : null;
        if (bodyText) {
          const parsedBody = JSON.parse(bodyText);
          requestModelPreference = parsedBody?.params?.model_preference ?? null;
        }
      } catch {}

      emit({
        kind: 'sse_open',
        streamId,
        pathname,
        requestModelPreference,
      });

      let response;
      try {
        response = await origFetch(input, init);
      } catch (err) {
        emit({
          kind: 'sse_network_error',
          streamId,
          pathname,
          message: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }

      if (!response.ok) {
        emit({
          kind: 'sse_http_error',
          streamId,
          pathname,
          status: response.status,
          statusText: response.statusText || '',
        });
        return response;
      }

      if (!response.body || typeof response.body.tee !== 'function') {
        emit({ kind: 'sse_close', streamId, pathname, status: response.status });
        return response;
      }

      const [uiBranch, observerBranch] = response.body.tee();
      const reader = observerBranch.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            if (buffer.length > 8 * 1024 * 1024) throw new Error('SSE frame exceeds the 8 MB limit');
            const blocks = buffer.split(/\\r?\\n\\r?\\n/);
            buffer = blocks.pop() || '';
            for (const block of blocks) {
              const dataLines = [];
              let eventName = 'message';
              for (const line of block.split(/\\r?\\n/)) {
                if (line.startsWith('event:')) {
                  eventName = line.slice(6).trim();
                } else if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).trimStart());
                }
              }
              if (dataLines.length === 0) continue;
              const rawData = dataLines.join('\\n');
              if (rawData === '[DONE]') {
                emit({ kind: 'sse_done_marker', streamId, pathname });
                continue;
              }
              try {
                const parsed = JSON.parse(rawData);
                emit({ kind: 'sse_frame', streamId, pathname, eventName, data: parsed });
              } catch {
                // Ignore non-JSON keepalive frames
              }
            }
          }
          if (buffer.trim().length > 0) {
            const dataLines = buffer
              .split(/\\r?\\n/)
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trimStart());
            if (dataLines.length > 0) {
              try {
                emit({
                  kind: 'sse_frame',
                  streamId,
                  pathname,
                  eventName: 'message',
                  data: JSON.parse(dataLines.join('\\n')),
                });
              } catch {}
            }
          }
        } catch (err) {
          emit({
            kind: 'sse_read_error',
            streamId,
            pathname,
            message: err instanceof Error ? err.message : String(err),
          });
        } finally {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
          emit({ kind: 'sse_close', streamId, pathname, status: response.status });
        }
      })();

      return new Response(uiBranch, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  })();`;
}
