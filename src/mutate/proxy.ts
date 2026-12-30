import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { endpointOf, shapeOf } from '../diagnose/trace.js';
import { applyResponseMutation, matchesMutant, type Mutant } from './apply.js';
import type { ObservedCall } from './plan.js';

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'host']);

export interface MutationProxyStats {
  /** Number of requests matching the armed mutant's method + endpoint. */
  hits: number;
  /** Number of responses actually mutated (status/body changed or delay applied). */
  applied: number;
}

export interface MutationProxy {
  /** Local proxy base URL (e.g. `http://127.0.0.1:54321`). */
  url: string;
  /** Arms a single mutant (or `null` for transparent baseline recording) and resets hit counters. */
  setMutant(mutant: Mutant | null): void;
  /** Stats for the currently armed mutant. */
  stats(): MutationProxyStats;
  /** Calls observed while running in baseline mode (`mutant === null`). */
  observed(): ObservedCall[];
  /** Stops the local proxy and closes idle sockets. */
  close(): Promise<void>;
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks);
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseJsonBody(buffer: Buffer, contentType: string): { isJson: boolean; value: unknown } {
  if (!buffer.length) return { isJson: false, value: undefined };
  const looksJson = /json/i.test(contentType) || /^\s*[\[{]/.test(buffer.toString('utf8', 0, Math.min(32, buffer.length)));
  if (!looksJson) return { isJson: false, value: undefined };
  try {
    return { isJson: true, value: JSON.parse(buffer.toString('utf8')) };
  } catch {
    return { isJson: false, value: undefined };
  }
}

/**
 * Client-side HTTP interception proxy for network response mutation.
 * Sits in front of `upstream` so shared environments are never modified: responses are mutated only
 * on the way back to the test client. When no mutant is armed, transparently records observed calls
 * and response shapes so mutants can be planned automatically from the baseline run.
 */
export async function startMutationProxy(upstream: string): Promise<MutationProxy> {
  let active: Mutant | null = null;
  let hits = 0;
  let applied = 0;
  const recorded: ObservedCall[] = [];

  const server = http.createServer(async (req, res) => {
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const method = (req.method ?? 'GET').toUpperCase();
      const target = new URL(req.url ?? '/', upstream);
      const reqBody = await readBody(req);
      const headers = Object.fromEntries(
        Object.entries(req.headers)
          .filter(([k, v]) => !HOP_HEADERS.has(k.toLowerCase()) && v !== undefined)
          .map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v!]),
      );

      const started = Date.now();
      const upstreamRes = await fetch(target, {
        method,
        headers: { ...headers, 'accept-encoding': 'identity' },
        body: method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(reqBody),
        signal: ac.signal,
      });
      const elapsed = Date.now() - started;

      const outHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        if (!HOP_HEADERS.has(key.toLowerCase())) outHeaders[key] = value;
      });
      if (req.headers.origin && !outHeaders['access-control-allow-origin']) {
        outHeaders['access-control-allow-origin'] = '*';
      }

      const contentType = upstreamRes.headers.get('content-type') ?? '';
      let status = upstreamRes.status;
      let payload = Buffer.from(await upstreamRes.arrayBuffer());
      const parsed = parseJsonBody(payload, contentType);

      if (!active && method !== 'OPTIONS') {
        recorded.push({
          method,
          endpoint: endpointOf(target.toString()),
          status,
          ms: elapsed,
          response: parsed.isJson ? shapeOf(parsed.value) : undefined,
        });
      }

      if (active && method !== 'OPTIONS' && matchesMutant(active, method, target.toString())) {
        hits += 1;
        if (active.operator === 'delay') {
          applied += 1;
          const completed = await waitAbortable(active.delayMs ?? 5000, ac.signal);
          if (!completed || res.writableEnded) return;
        } else {
          const outcome = applyResponseMutation(active, status, parsed.isJson ? parsed.value : undefined);
          if (outcome.changed) {
            applied += 1;
            status = outcome.status;
            if (parsed.isJson) {
              payload = Buffer.from(JSON.stringify(outcome.body));
              outHeaders['content-type'] = 'application/json; charset=utf-8';
            }
          }
        }
      }

      if (!res.writableEnded) {
        res.writeHead(status, outHeaders);
        res.end(payload);
      }
    } catch (error) {
      if (!res.writableEnded && !ac.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(599, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`redfirst mutate proxy error: ${message}`);
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    setMutant(mutant) {
      active = mutant;
      hits = 0;
      applied = 0;
    },
    stats() {
      return { hits, applied };
    },
    observed() {
      return [...recorded];
    },
    close() {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
