import path from 'node:path';
import ts from 'typescript';
import { analyze } from '../core/analyze.js';
import { findAssertions, type Assertion, type Strength } from '../core/assertions.js';
import { isFunctionLike, parseSource } from '../core/source.js';
import type { Framework } from '../core/types.js';
import type { FileSource } from './sources.js';

export interface AssertionSnapshot {
  matcher: string;
  subject: string;
  strength: Strength;
  expected: string | null;
  line: number;
  /** Inside an if/switch/ternary/catch/&&/|| branch of the test, so it may never run. */
  conditional: boolean;
  /** Actual source line of the assertion when expanded from a helper (used in G005 diffs). */
  sourceText?: string;
}

function isConditional(node: ts.Node, stop: ts.Node): boolean {
  let child = node;
  for (let parent = node.parent; parent && parent !== stop; child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) && child !== parent.expression) return true;
    if (ts.isConditionalExpression(parent) && child !== parent.condition) return true;
    if (ts.isCaseClause(parent) || ts.isDefaultClause(parent) || ts.isCatchClause(parent)) return true;
    if (
      ts.isBinaryExpression(parent) &&
      child === parent.right &&
      [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(parent.operatorToken.kind)
    ) {
      return true;
    }
  }
  return false;
}

export interface TestSnapshot {
  file: string;
  title: string;
  line: number;
  assertions: AssertionSnapshot[];
  only: boolean;
  skip: boolean;
  fixme: boolean;
  fail: boolean;
}

interface ImportBinding {
  file: string;
  importedName: string;
}

interface HelperTarget {
  body: ts.Node;
  params: readonly ts.ParameterDeclaration[];
  sf: ts.SourceFile;
  text: string;
}

const JS_TO_TS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.jsx': ['.tsx', '.ts', '.jsx', '.js'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
};
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function resolveRelative(fromFile: string, specifier: string, source: FileSource): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  const dir = path.posix.dirname(fromFile);
  const raw = path.posix.normalize(dir === '.' ? specifier : path.posix.join(dir, specifier)).replace(/^\.\//, '');
  const ext = path.posix.extname(raw);
  const candidates: string[] = [];
  if (ext && JS_TO_TS[ext]) {
    const stem = raw.slice(0, -ext.length);
    for (const mapped of JS_TO_TS[ext]!) candidates.push(`${stem}${mapped}`);
  } else {
    if (ext) candidates.push(raw);
    for (const e of EXTENSIONS) candidates.push(`${raw}${e}`);
    for (const e of EXTENSIONS) candidates.push(`${raw}/index${e}`);
  }
  return candidates.find((c) => source.read(c) !== undefined);
}

function collectImports(file: string, sf: ts.SourceFile, source: FileSource): { bindings: Map<string, ImportBinding>; files: string[] } {
  const bindings = new Map<string, ImportBinding>();
  const files = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const resolved = resolveRelative(file, stmt.moduleSpecifier.text, source);
    if (!resolved) continue;
    files.add(resolved);
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) bindings.set(clause.name.text, { file: resolved, importedName: 'default' });
    const named = clause.namedBindings;
    if (!named) continue;
    if (ts.isNamespaceImport(named)) {
      bindings.set(named.name.text, { file: resolved, importedName: '*' });
    } else if (ts.isNamedImports(named)) {
      for (const el of named.elements) {
        bindings.set(el.name.text, { file: resolved, importedName: el.propertyName?.text ?? el.name.text });
      }
    }
  }
  return { bindings, files: [...files] };
}

/** Locally imported files referenced by `file` in `source`. */
export function importedFiles(file: string, text: string, source: FileSource): string[] {
  if (!/from\s+['"]\.\.?\//.test(text)) return [];
  return collectImports(file, parseSource(file, text), source).files;
}

const isDefaultExport = (node: ts.HasModifiers) =>
  !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

function memberName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function findFunctionInFile(sf: ts.SourceFile, text: string, name: string): HelperTarget | undefined {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.body) {
      if ((name === 'default' && isDefaultExport(stmt)) || stmt.name?.text === name) {
        return { body: stmt.body, params: stmt.parameters, sf, text };
      }
    }
    if (name === 'default' && ts.isExportAssignment(stmt) && !stmt.isExportEquals && isFunctionLike(stmt.expression)) {
      return { body: stmt.expression.body, params: stmt.expression.parameters, sf, text };
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer && isFunctionLike(decl.initializer)) {
          return { body: decl.initializer.body, params: decl.initializer.parameters, sf, text };
        }
      }
    }
  }
  return undefined;
}

function methodInClass(cls: ts.ClassLikeDeclaration, methodName: string, sf: ts.SourceFile, text: string): HelperTarget | undefined {
  for (const member of cls.members) {
    if (memberName(member.name) !== methodName) continue;
    if (ts.isMethodDeclaration(member) && member.body) {
      return { body: member.body, params: member.parameters, sf, text };
    }
    if (ts.isPropertyDeclaration(member) && member.initializer && isFunctionLike(member.initializer)) {
      return { body: member.initializer.body, params: member.initializer.parameters, sf, text };
    }
  }
  return undefined;
}

function methodInObject(obj: ts.ObjectLiteralExpression, methodName: string, sf: ts.SourceFile, text: string): HelperTarget | undefined {
  for (const prop of obj.properties) {
    if (memberName(prop.name) !== methodName) continue;
    if (ts.isMethodDeclaration(prop) && prop.body) {
      return { body: prop.body, params: prop.parameters, sf, text };
    }
    if (ts.isPropertyAssignment(prop) && isFunctionLike(prop.initializer)) {
      return { body: prop.initializer.body, params: prop.initializer.parameters, sf, text };
    }
  }
  return undefined;
}

function findMethodInFile(sf: ts.SourceFile, text: string, ownerName: string | undefined, methodName: string): HelperTarget | undefined {
  const matches: HelperTarget[] = [];
  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt)) {
      const nameMatches =
        ownerName === undefined ||
        (ownerName === 'default' && isDefaultExport(stmt)) ||
        stmt.name?.text === ownerName;
      if (nameMatches) {
        const hit = methodInClass(stmt, methodName, sf, text);
        if (hit) matches.push(hit);
      }
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        if (ownerName !== undefined && decl.name.text !== ownerName) continue;
        if (ts.isClassExpression(decl.initializer)) {
          const hit = methodInClass(decl.initializer, methodName, sf, text);
          if (hit) matches.push(hit);
        } else if (ts.isObjectLiteralExpression(decl.initializer)) {
          const hit = methodInObject(decl.initializer, methodName, sf, text);
          if (hit) matches.push(hit);
        }
      }
    }
  }
  if (ownerName !== undefined) return matches[0];
  return matches.length === 1 ? matches[0] : undefined;
}

function typeRefName(type: ts.TypeNode | undefined): string | undefined {
  return type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) ? type.typeName.text : undefined;
}

/** Infers the class/owner name of a receiver identifier (e.g. `const cart = new CartPage(page)` -> `CartPage`). */
function inferOwner(name: string, scope: ts.Node, sf: ts.SourceFile): string | undefined {
  let found: string | undefined;
  const checkDecl = (node: ts.Node): void => {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      if (node.initializer && ts.isNewExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)) {
        found = node.initializer.expression.text;
        return;
      }
      found = typeRefName(node.type);
      return;
    }
    if (ts.isParameter(node)) {
      if (ts.isIdentifier(node.name) && node.name.text === name) {
        found = typeRefName(node.type);
        return;
      }
      if (ts.isObjectBindingPattern(node.name) && node.type && ts.isTypeLiteralNode(node.type)) {
        for (const member of node.type.members) {
          if (ts.isPropertySignature(member) && memberName(member.name) === name) {
            found = typeRefName(member.type);
            return;
          }
        }
      }
    }
    node.forEachChild(checkDecl);
  };
  checkDecl(scope);
  if (!found && scope !== sf) checkDecl(sf);
  return found;
}

function substituteSubject(subject: string, replacements: [string, string][]): string {
  for (const [from, to] of replacements) {
    if (subject === from) return to;
    if (subject.startsWith(`${from}.`) || subject.startsWith(`${from}[`)) return `${to}${subject.slice(from.length)}`;
  }
  return subject;
}

function resolveHelper(
  assertion: Assertion,
  testFn: ts.Node,
  sf: ts.SourceFile,
  text: string,
  imports: { bindings: Map<string, ImportBinding>; files: string[] },
  loadFile: (file: string) => { sf: ts.SourceFile; text: string } | undefined,
): { target: HelperTarget; receiver?: string } | undefined {
  if (!ts.isCallExpression(assertion.node)) return undefined;
  const callee = assertion.node.expression;

  // Direct call: `verifyTotal(...)`
  if (ts.isIdentifier(callee)) {
    const name = callee.text;
    const local = findFunctionInFile(sf, text, name);
    if (local) return { target: local };
    const binding = imports.bindings.get(name);
    if (binding && binding.importedName !== '*') {
      const mod = loadFile(binding.file);
      if (mod) {
        const hit = findFunctionInFile(mod.sf, mod.text, binding.importedName);
        if (hit) return { target: hit };
      }
    }
    return undefined;
  }

  // Member call: `cart.verifyTotal(...)`, `helpers.verifyTotal(...)`, `new CartPage(page).verifyTotal(...)`
  if (ts.isPropertyAccessExpression(callee)) {
    const methodName = callee.name.text;
    const receiverNode = callee.expression;
    const receiverText = receiverNode.getText(sf).replace(/\s+/g, ' ');

    if (ts.isNewExpression(receiverNode) && ts.isIdentifier(receiverNode.expression)) {
      const clsName = receiverNode.expression.text;
      const local = findMethodInFile(sf, text, clsName, methodName);
      if (local) return { target: local, receiver: receiverText };
      const binding = imports.bindings.get(clsName);
      if (binding && binding.importedName !== '*') {
        const mod = loadFile(binding.file);
        if (mod) {
          const hit = findMethodInFile(mod.sf, mod.text, binding.importedName, methodName);
          if (hit) return { target: hit, receiver: receiverText };
        }
      }
      return undefined;
    }

    if (ts.isIdentifier(receiverNode)) {
      const recv = receiverNode.text;
      // Namespace import or imported object: `helpers.verifyTotal(...)`
      const directBinding = imports.bindings.get(recv);
      if (directBinding) {
        const mod = loadFile(directBinding.file);
        if (mod) {
          const hit =
            directBinding.importedName === '*'
              ? findFunctionInFile(mod.sf, mod.text, methodName)
              : findMethodInFile(mod.sf, mod.text, directBinding.importedName, methodName);
          if (hit) return { target: hit, receiver: receiverText };
        }
      }

      // Same-file object/class receiver or typed/constructed instance (`const cart = new CartPage(page)`)
      const localDirect = findMethodInFile(sf, text, recv, methodName);
      if (localDirect) return { target: localDirect, receiver: receiverText };

      const owner = inferOwner(recv, testFn, sf);
      if (owner) {
        const localOwned = findMethodInFile(sf, text, owner, methodName);
        if (localOwned) return { target: localOwned, receiver: receiverText };
        const ownerBinding = imports.bindings.get(owner);
        if (ownerBinding && ownerBinding.importedName !== '*') {
          const mod = loadFile(ownerBinding.file);
          if (mod) {
            const hit = findMethodInFile(mod.sf, mod.text, ownerBinding.importedName, methodName);
            if (hit) return { target: hit, receiver: receiverText };
          }
        }
      }

      // Fallback for untyped fixtures (`async ({ cartPage }) => { await cartPage.verifyTotal(); }`):
      // resolve only when a unique class/object across same file and local imports defines this method.
      const uniqueHits: HelperTarget[] = [];
      const sameFileHit = findMethodInFile(sf, text, undefined, methodName);
      if (sameFileHit) uniqueHits.push(sameFileHit);
      for (const dep of imports.files) {
        const mod = loadFile(dep);
        if (!mod) continue;
        const hit = findMethodInFile(mod.sf, mod.text, undefined, methodName);
        if (hit) uniqueHits.push(hit);
      }
      if (uniqueHits.length === 1) return { target: uniqueHits[0]!, receiver: receiverText };
    }
  }

  return undefined;
}

/** Tests of a file keyed by full title. Repeated titles get a `#2`, `#3` suffix so each stays distinct. */
export function snapshotFile(file: string, text: string, framework?: Framework, source?: FileSource): Map<string, TestSnapshot> {
  const analysis = analyze(file, text, framework);
  const imports = source ? collectImports(file, analysis.sf, source) : { bindings: new Map<string, ImportBinding>(), files: [] };
  const parsedCache = new Map<string, { sf: ts.SourceFile; text: string } | undefined>();
  const loadFile = (dep: string) => {
    if (!source) return undefined;
    if (!parsedCache.has(dep)) {
      const depText = source.read(dep);
      parsedCache.set(dep, depText === undefined ? undefined : { sf: parseSource(dep, depText), text: depText });
    }
    return parsedCache.get(dep);
  };

  const tests = new Map<string, TestSnapshot>();
  for (const { block, assertions } of analysis.tests) {
    let key = block.fullTitle;
    for (let n = 2; tests.has(key); n++) key = `${block.fullTitle} #${n}`;

    const expanded: AssertionSnapshot[] = [];
    for (const a of assertions) {
      const callConditional = isConditional(a.node, block.fn);
      if (a.kind === 'helper') {
        const resolved = resolveHelper(a, block.fn, analysis.sf, text, imports, loadFile);
        if (resolved) {
          const { target, receiver } = resolved;
          const replacements: [string, string][] = [];
          if (receiver) replacements.push(['this', receiver]);
          const callArgs = ts.isCallExpression(a.node) ? a.node.arguments : [];
          target.params.forEach((param, idx) => {
            const arg = callArgs[idx];
            if (ts.isIdentifier(param.name) && arg) {
              replacements.push([param.name.text, arg.getText(analysis.sf).replace(/\s+/g, ' ')]);
            }
          });
          const helperLines = target.text.split(/\r?\n/);
          for (const inner of findAssertions(target.body, target.sf)) {
            expanded.push({
              matcher: inner.matcher,
              subject: substituteSubject(inner.subject, replacements),
              strength: inner.strength,
              expected: inner.expected,
              line: a.line,
              conditional: callConditional || isConditional(inner.node, target.body),
              sourceText: (helperLines[inner.line - 1] ?? '').trim(),
            });
          }
          continue;
        }
      }
      expanded.push({
        matcher: a.matcher,
        subject: a.subject,
        strength: a.strength,
        expected: a.expected,
        line: a.line,
        conditional: callConditional,
      });
    }

    tests.set(key, {
      file,
      title: key,
      line: block.line,
      assertions: expanded,
      ...block.effective,
    });
  }
  return tests;
}

/** Longest common subsequence of two assertion lists by subject (what is checked), as index pairs. */
export function alignAssertions(base: AssertionSnapshot[], head: AssertionSnapshot[]): [number, number][] {
  const rows = base.length;
  const cols = head.length;
  const table = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = cols - 1; j >= 0; j--) {
      table[i]![j] = base[i]!.subject === head[j]!.subject ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (base[i]!.subject === head[j]!.subject) {
      pairs.push([i++, j++]);
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}
