import { endpointOf } from '../diagnose/trace.js';

export const ALL_OPERATORS = ['status-swap', 'remove-field', 'mutate-value', 'empty-list', 'delay'] as const;
export type MutationOperator = (typeof ALL_OPERATORS)[number];

export interface MutantTargetTest {
  file: string;
  line: number;
  title: string;
  project?: string;
}

export interface Mutant {
  id: string;
  operator: MutationOperator;
  /** Test that observed this call in the baseline report, when discovered from Playwright traces. */
  test?: MutantTargetTest;
  method: string;
  /** Normalized endpoint (`endpointOf(url)`): ids replaced with `:id`, sorted query keys without values. */
  endpoint: string;
  /** Dotted JSON path (`_id`, `user.email`, `produtos.[].preco`, or `$` for root array). */
  field?: string;
  /** Replacement HTTP status for `status-swap`. */
  status?: number;
  /** Artificial latency in ms for `delay`. */
  delayMs?: number;
  description: string;
}

export interface MutationOutcome {
  status: number;
  body: unknown;
  /** True only when the mutation actually modified the status, JSON body, or delayed the response. */
  changed: boolean;
}

export function matchesMutant(mutant: Mutant, method: string, url: string): boolean {
  if (mutant.method.toUpperCase() !== method.toUpperCase()) return false;
  try {
    return endpointOf(url) === mutant.endpoint;
  } catch {
    return false;
  }
}

function mutatePrimitive(value: unknown): { value: unknown; changed: boolean } {
  if (typeof value === 'string') return { value: value === '' ? '__redfirst_mutated__' : `${value}_mutated`, changed: true };
  if (typeof value === 'number') return { value: value === 0 ? 1 : value + 1, changed: true };
  if (typeof value === 'boolean') return { value: !value, changed: true };
  return { value, changed: false };
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

/** Walks a dotted path with optional `[]` wildcard for array elements, returning whether any node changed. */
function walk(
  node: unknown,
  segments: string[],
  action: (parent: Record<string, unknown>, key: string) => boolean,
): boolean {
  if (node === null || node === undefined || segments.length === 0) return false;
  const [head, ...rest] = segments;
  if (head === '[]') {
    if (!Array.isArray(node)) return false;
    let changed = false;
    for (const item of node) {
      if (walk(item, rest, action)) changed = true;
    }
    return changed;
  }
  if (typeof node !== 'object' || Array.isArray(node)) return false;
  const record = node as Record<string, unknown>;
  if (rest.length === 0) {
    if (!Object.prototype.hasOwnProperty.call(record, head!)) return false;
    return action(record, head!);
  }
  return walk(record[head!], rest, action);
}

function emptyArrayAt(node: unknown, segments: string[]): boolean {
  if (segments.length === 0 || (segments.length === 1 && segments[0] === '$')) {
    return false;
  }
  return walk(node, segments, (parent, key) => {
    const current = parent[key];
    if (!Array.isArray(current) || current.length === 0) return false;
    parent[key] = [];
    return true;
  });
}

/** Applies a single mutant purely to an HTTP status + parsed JSON body. */
export function applyResponseMutation(mutant: Mutant, status: number, body: unknown): MutationOutcome {
  if (mutant.operator === 'delay') {
    return { status, body, changed: (mutant.delayMs ?? 0) > 0 };
  }

  if (mutant.operator === 'status-swap') {
    const next = mutant.status ?? (status >= 200 && status < 300 ? 500 : 200);
    return { status: next, body, changed: next !== status };
  }

  if (body === undefined || body === null || typeof body !== 'object') {
    return { status, body, changed: false };
  }

  const copy = cloneJson(body);
  const path = mutant.field ?? '$';

  if (mutant.operator === 'empty-list') {
    if (path === '$') {
      if (Array.isArray(copy) && copy.length > 0) return { status, body: [], changed: true };
      return { status, body: copy, changed: false };
    }
    const changed = emptyArrayAt(copy, path.split('.'));
    return { status, body: copy, changed };
  }

  const segments = path.split('.').filter(Boolean);
  if (mutant.operator === 'remove-field') {
    const changed = walk(copy, segments, (parent, key) => {
      delete parent[key];
      return true;
    });
    return { status, body: copy, changed };
  }

  if (mutant.operator === 'mutate-value') {
    const changed = walk(copy, segments, (parent, key) => {
      const next = mutatePrimitive(parent[key]);
      if (!next.changed) return false;
      parent[key] = next.value;
      return true;
    });
    return { status, body: copy, changed };
  }

  return { status, body: copy, changed: false };
}
