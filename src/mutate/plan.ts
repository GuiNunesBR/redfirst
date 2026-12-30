import type { Call, Shape } from '../diagnose/trace.js';
import { ALL_OPERATORS, type Mutant, type MutantTargetTest, type MutationOperator } from './apply.js';

export interface ObservedCall {
  method: string;
  endpoint: string;
  status: number;
  ms?: number;
  response?: Shape;
  test?: MutantTargetTest;
}

export interface PlanOptions {
  operators?: MutationOperator[];
  /** Maximum fields mutated per operator per endpoint (default 4) to keep runs focused. */
  maxFieldsPerEndpoint?: number;
  /** Maximum total mutants to emit (optional cap). */
  limit?: number;
  /** Delay in ms for `delay` mutants (default 5000). */
  delayMs?: number;
}

const PRIMITIVE_SHAPES = new Set(['string', 'number', 'boolean']);

function isArrayShape(shape: Shape): shape is { array: number; of?: Shape } {
  return typeof shape === 'object' && shape !== null && 'array' in shape && typeof shape.array === 'number';
}

function isObjectShape(shape: Shape): shape is Record<string, Shape> {
  return typeof shape === 'object' && shape !== null && !isArrayShape(shape);
}

/** Picks a swapped HTTP status that tests should never silently accept. */
export function swappedStatus(status: number): number {
  if (status === 201) return 200;
  if (status >= 200 && status < 300) return 500;
  return 200;
}

interface ShapeTargets {
  lists: string[];
  fields: string[];
  primitives: string[];
}

function inspectShape(shape: Shape | undefined): ShapeTargets {
  const lists: string[] = [];
  const fields: string[] = [];
  const primitives: string[] = [];
  if (!shape || typeof shape === 'string') return { lists, fields, primitives };

  if (isArrayShape(shape)) {
    if (shape.array > 0) lists.push('$');
    if (shape.of && isObjectShape(shape.of)) {
      for (const key of Object.keys(shape.of).sort()) {
        const child = shape.of[key]!;
        fields.push(`[].${key}`);
        if (typeof child === 'string' && PRIMITIVE_SHAPES.has(child)) primitives.push(`[].${key}`);
      }
    }
    return { lists, fields, primitives };
  }

  for (const key of Object.keys(shape).sort()) {
    const child = shape[key]!;
    fields.push(key);
    if (typeof child === 'string' && PRIMITIVE_SHAPES.has(child)) {
      primitives.push(key);
    } else if (isArrayShape(child)) {
      if (child.array > 0) lists.push(key);
      if (child.of && isObjectShape(child.of)) {
        for (const sub of Object.keys(child.of).sort()) {
          const leaf = child.of[sub]!;
          fields.push(`${key}.[].${sub}`);
          if (typeof leaf === 'string' && PRIMITIVE_SHAPES.has(leaf)) primitives.push(`${key}.[].${sub}`);
        }
      }
    } else if (isObjectShape(child)) {
      for (const sub of Object.keys(child).sort()) {
        const leaf = child[sub]!;
        if (typeof leaf === 'string' && PRIMITIVE_SHAPES.has(leaf)) primitives.push(`${key}.${sub}`);
      }
    }
  }
  return { lists, fields, primitives };
}

/** Converts trace `Call` entries (from a passing run) into `ObservedCall` inputs, dropping un-mutable or mocked calls. */
export function observedFromCalls(calls: Call[], test?: MutantTargetTest): ObservedCall[] {
  return calls
    .filter((c): c is Call & { status: number } => typeof c.status === 'number' && !c.answeredBy && c.method !== 'OPTIONS')
    .map((c) => ({ method: c.method.toUpperCase(), endpoint: c.endpoint, status: c.status, ms: c.ms, response: c.response, test }));
}

/** Deterministically generates network response mutants from observed passing API calls. */
export function planMutants(observed: ObservedCall[], options: PlanOptions = {}): Mutant[] {
  const operators = new Set<MutationOperator>(options.operators?.length ? options.operators : ALL_OPERATORS);
  const maxFields = options.maxFieldsPerEndpoint ?? 4;
  const delayMs = options.delayMs ?? 5000;

  const deduped = new Map<string, ObservedCall>();
  for (const call of observed) {
    const testKey = call.test ? `${call.test.project ?? ''}|${call.test.file}|${call.test.title}` : '';
    const key = `${testKey}|${call.method.toUpperCase()}|${call.endpoint}|${call.status}`;
    if (!deduped.has(key)) deduped.set(key, call);
  }

  const mutants: Mutant[] = [];
  const push = (draft: Omit<Mutant, 'id'>) => {
    mutants.push({ id: `m${String(mutants.length + 1).padStart(2, '0')}`, ...draft });
  };

  const ordered = [...deduped.values()].sort(
    (a, b) =>
      (a.test?.file ?? '').localeCompare(b.test?.file ?? '') ||
      (a.test?.title ?? '').localeCompare(b.test?.title ?? '') ||
      a.endpoint.localeCompare(b.endpoint) ||
      a.method.localeCompare(b.method),
  );

  for (const call of ordered) {
    const { method, endpoint, status, test } = call;
    const targets = inspectShape(call.response);

    if (operators.has('status-swap')) {
      const next = swappedStatus(status);
      push({
        operator: 'status-swap',
        test,
        method,
        endpoint,
        status: next,
        description: `Swap status of ${method} ${endpoint} from ${status} to ${next}`,
      });
    }

    if (operators.has('empty-list')) {
      for (const field of targets.lists.slice(0, maxFields)) {
        push({
          operator: 'empty-list',
          test,
          method,
          endpoint,
          field,
          description: `Return empty list for ${field === '$' ? 'root array' : field} on ${method} ${endpoint}`,
        });
      }
    }

    if (operators.has('remove-field')) {
      for (const field of targets.fields.slice(0, maxFields)) {
        push({
          operator: 'remove-field',
          test,
          method,
          endpoint,
          field,
          description: `Remove field "${field}" from ${method} ${endpoint} response`,
        });
      }
    }

    if (operators.has('mutate-value')) {
      for (const field of targets.primitives.slice(0, maxFields)) {
        push({
          operator: 'mutate-value',
          test,
          method,
          endpoint,
          field,
          description: `Mutate value of "${field}" in ${method} ${endpoint} response`,
        });
      }
    }

    if (operators.has('delay') && status >= 200 && status < 300) {
      push({
        operator: 'delay',
        test,
        method,
        endpoint,
        delayMs,
        description: `Delay ${method} ${endpoint} by ${delayMs}ms`,
      });
    }
  }

  return options.limit !== undefined ? mutants.slice(0, options.limit) : mutants;
}
