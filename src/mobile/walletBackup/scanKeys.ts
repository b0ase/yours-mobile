/**
 * Test support: every name the wallet's source stores something under, found by reading the source with the TypeScript
 * parser. keys.test.ts holds the result against the two lists (keys.ts, and NOT_SAVED in the test), so a new
 * storage key fails the tests until somebody decides whether the backup carries it.
 *
 * A key is followed through constants, imports, template strings, small helpers that build it and helpers it is passed
 * to. The part that varies (an account, a site) becomes `*`. What can't be followed is reported as `?file: expression`,
 * which has to be listed too: nothing is skipped quietly.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

export type Area = 'local' | 'session' | 'chrome' | 'idb' | 'named';
/** `area name` → the files that use it. */
export type Found = Map<string, Set<string>>;

const isSource = (f: string) =>
  /\.tsx?$/.test(f) && !/\.(test|spec|d)\.tsx?$/.test(f) && !/(^|\/)(testing|test)\//.test(f);

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : isSource(p) ? [p] : [];
  });

type Fn = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration;
const isFn = (n: ts.Node): n is Fn =>
  ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);

const unwrap = (n: ts.Node): ts.Node =>
  ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)
    ? unwrap(n.expression)
    : n;

const nameOfFn = (f: Fn): string | undefined => {
  if (f.name && ts.isIdentifier(f.name)) return f.name.text;
  let p: ts.Node = f.parent;
  while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p)) p = p.parent;
  if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) return p.name.text;
  // const save = useCallback((k) => …)
  if (ts.isCallExpression(p) && ts.isVariableDeclaration(p.parent) && ts.isIdentifier(p.parent.name))
    return p.parent.name.text;
  return undefined;
};

export const scanKeys = (src: string): Found => {
  const files = sourceFiles(src);
  const trees = new Map<string, ts.SourceFile>();
  const tree = (f: string): ts.SourceFile => {
    let t = trees.get(f);
    if (!t) {
      const kind = f.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      trees.set(f, (t = ts.createSourceFile(f, readFileSync(f, 'utf8'), ts.ScriptTarget.Latest, true, kind)));
    }
    return t;
  };
  const moduleAt = (from: string, spec: string) => {
    if (!spec.startsWith('.')) return undefined;
    const b = resolve(dirname(from), spec);
    return [`${b}.ts`, `${b}.tsx`, `${b}/index.ts`, `${b}/index.tsx`, b].find(
      (p) => /\.tsx?$/.test(p) && existsSync(p),
    );
  };

  /** Calls by the name they are made with, to follow a key that is a helper's parameter. */
  const calls = new Map<string, (ts.CallExpression | ts.NewExpression)[]>();
  const each = (n: ts.Node, see: (n: ts.Node) => void) => {
    see(n);
    ts.forEachChild(n, (c) => each(c, see));
  };
  for (const f of files)
    each(tree(f), (n) => {
      if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return;
      const c = n.expression;
      const name = ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : undefined;
      if (!name) return;
      const list = calls.get(name);
      if (list) list.push(n);
      else calls.set(name, [n]);
    });

  type Decl =
    | ts.Expression
    | ts.FunctionDeclaration
    | ts.ParameterDeclaration
    | ts.ClassDeclaration
    | ts.VariableDeclaration;
  const topLevel = (f: string, name: string, depth = 0): Decl | undefined => {
    if (depth > 6) return undefined;
    for (const st of tree(f).statements) {
      if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations)
          if (ts.isIdentifier(d.name) && d.name.text === name) return d.initializer ?? d;
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === name) return st;
    }
    for (const st of tree(f).statements) {
      const names =
        ts.isImportDeclaration(st) && st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings)
          ? st.importClause.namedBindings.elements
          : ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)
            ? st.exportClause.elements
            : undefined;
      const spec = (st as ts.ImportDeclaration).moduleSpecifier as ts.StringLiteral | undefined;
      const m = names || ts.isExportDeclaration(st) ? spec && moduleAt(f, spec.text) : undefined;
      if (!m) continue;
      if (!names) {
        const d = topLevel(m, name, depth + 1);
        if (d) return d;
      }
      for (const e of names ?? [])
        if (e.name.text === name) return topLevel(m, (e.propertyName ?? e.name).text, depth + 1);
    }
    return undefined;
  };
  /** What an identifier stands for where it is written: the nearest declaration around it, then the file's, then imports. */
  const declOf = (id: ts.Identifier): Decl | undefined => {
    for (let n: ts.Node = id.parent; n && !ts.isSourceFile(n); n = n.parent) {
      if (isFn(n)) for (const p of n.parameters) if (ts.isIdentifier(p.name) && p.name.text === id.text) return p;
      if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && ts.isVariableDeclarationList(n.initializer)) {
        const d = n.initializer.declarations[0];
        if (ts.isIdentifier(d.name) && d.name.text === id.text) return ts.isForOfStatement(n) ? n.expression : d;
      }
      if (ts.isBlock(n))
        for (const st of n.statements) {
          if (ts.isVariableStatement(st))
            for (const d of st.declarationList.declarations)
              if (ts.isIdentifier(d.name) && d.name.text === id.text) return d.initializer ?? d;
          if (ts.isFunctionDeclaration(st) && st.name?.text === id.text) return st;
        }
    }
    return topLevel(id.getSourceFile().fileName, id.text);
  };

  const unknown = (n: ts.Node) => [
    `?${relative(src, n.getSourceFile().fileName)}: ${n.getText().replace(/\s+/g, ' ').slice(0, 60)}`,
  ];
  const known = (r: string[]) => r.length > 0 && r.every((x) => !x.startsWith('?'));

  const ofParameter = (p: ts.ParameterDeclaration, at: ts.Node, d: number): string[] => {
    const fn = p.parent;
    if (ts.isConstructorDeclaration(fn)) {
      const made = (calls.get(fn.parent.name?.text ?? '') ?? []).filter((c) => ts.isNewExpression(c));
      return made.length ? fromCalls(made, fn.parameters.indexOf(p), p, at, d) : unknown(at);
    }
    if (!isFn(fn)) return unknown(at);
    const i = fn.parameters.indexOf(p);
    // [A, B].forEach((k) => …), LIST.map((k) => …)
    const outer = fn.parent;
    if (ts.isCallExpression(outer) && ts.isPropertyAccessExpression(outer.expression) && i === 0) {
      if (/^(forEach|map|filter|some|every|flatMap)$/.test(outer.expression.name.text))
        return res(outer.expression.expression, d + 1);
    }
    const name = nameOfFn(fn);
    // An adapter ({ get: (k) => storage.get(k) }): any map's .get(…) looks like a call to it. Reported as it stands.
    if (!name || /^(get|set|remove|has|delete|load|save)$/.test(name)) return unknown(at);
    const made = (calls.get(name) ?? []).filter((c) => {
      const e = c.expression;
      if (!ts.isIdentifier(e)) return c.getSourceFile() === fn.getSourceFile();
      const x = declOf(e);
      if (!x) return false;
      if (x === fn || unwrap(x) === fn) return true;
      const u = unwrap(x);
      return ts.isCallExpression(u) && u.arguments.some((a) => unwrap(a) === fn);
    });
    return made.length ? fromCalls(made, i, p, at, d) : unknown(at);
  };
  const fromCalls = (
    made: readonly (ts.CallExpression | ts.NewExpression)[],
    i: number,
    p: ts.ParameterDeclaration,
    at: ts.Node,
    d: number,
  ) =>
    made.flatMap((c) => {
      const a = c.arguments?.[i] ?? p.initializer;
      return a ? res(a, d + 1) : unknown(at);
    });

  const busy = new Set<ts.Node>();
  const done = new Map<ts.Node, string[]>();
  const res = (node: ts.Node, d = 0): string[] => {
    const n = unwrap(node);
    const before = done.get(n);
    if (before) return before;
    if (d > 14 || busy.has(n)) return unknown(n);
    busy.add(n);
    try {
      const r = [...new Set(resolveNode(n, d))];
      done.set(n, r);
      return r;
    } finally {
      busy.delete(n);
    }
  };
  /** A part of a key: its values when there are only a few, otherwise `*`. */
  const part = (n: ts.Node, d: number) => {
    const r = res(n, d + 1);
    return known(r) && r.length <= 12 ? r : ['*'];
  };
  const returned = (f: Fn, d: number): string[] => {
    if (!f.body) return unknown(f);
    if (!ts.isBlock(f.body)) return res(f.body, d + 1);
    const out: string[] = [];
    const walk = (m: ts.Node) => {
      if (ts.isReturnStatement(m) && m.expression) out.push(...res(m.expression, d + 1));
      else if (!ts.isFunctionLike(m)) ts.forEachChild(m, walk);
    };
    walk(f.body);
    return out.length ? out : unknown(f);
  };
  const resolveNode = (n: ts.Node, d: number): string[] => {
    if (ts.isStringLiteralLike(n)) return [n.text];
    if (n.kind === ts.SyntaxKind.NullKeyword) return [];
    // chrome.storage takes an object of what to write: its names are the keys.
    if (ts.isObjectLiteralExpression(n))
      return n.properties.flatMap((p) => {
        if (ts.isSpreadAssignment(p)) return res(p.expression, d + 1);
        if (p.name && ts.isComputedPropertyName(p.name)) return res(p.name.expression, d + 1);
        return p.name ? [(p.name as ts.Identifier).text] : unknown(p);
      });
    if (ts.isTemplateExpression(n)) {
      let out = [n.head.text];
      for (const s of n.templateSpans) {
        const vs = part(s.expression, d);
        out = out.flatMap((o) => vs.map((v) => o + v + s.literal.text));
      }
      return out;
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken) return part(n.left, d).flatMap((a) => part(n.right, d).map((b) => a + b));
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken)
        return [...res(n.left, d + 1), ...res(n.right, d + 1)];
      return unknown(n);
    }
    if (ts.isConditionalExpression(n)) return [...res(n.whenTrue, d + 1), ...res(n.whenFalse, d + 1)];
    if (ts.isArrayLiteralExpression(n)) return n.elements.flatMap((e) => res(e, d + 1));
    if (ts.isSpreadElement(n)) return res(n.expression, d + 1);
    if (ts.isParameter(n)) return ofParameter(n, n, d);
    if (isFn(n)) return returned(n, d);
    if (ts.isIdentifier(n)) {
      const x = declOf(n);
      if (!x || x === n || ts.isVariableDeclaration(x)) return unknown(n);
      if (ts.isParameter(x)) return ofParameter(x, n, d);
      return res(x, d + 1);
    }
    if (ts.isPropertyAccessExpression(n)) {
      const { expression: of, name } = n;
      if (of.kind === ts.SyntaxKind.ThisKeyword) {
        let c: ts.Node = n;
        while (c && !ts.isClassLike(c)) c = c.parent;
        for (const m of c ? (c as ts.ClassLikeDeclaration).members : []) {
          if (ts.isPropertyDeclaration(m) && m.name.getText() === name.text && m.initializer)
            return res(m.initializer, d + 1);
          if (ts.isConstructorDeclaration(m))
            for (const p of m.parameters) if (p.name.getText() === name.text) return ofParameter(p, n, d);
        }
        return unknown(n);
      }
      const x = ts.isIdentifier(of) ? declOf(of) : undefined;
      const o = x && unwrap(x);
      if (o && ts.isObjectLiteralExpression(o))
        for (const p of o.properties)
          if (ts.isPropertyAssignment(p) && p.name.getText() === name.text) return res(p.initializer, d + 1);
      // for (const a of LIST) a.flag
      if (o && ts.isArrayLiteralExpression(o)) {
        const r = o.elements.flatMap((e) => {
          const u = unwrap(e);
          const p =
            ts.isObjectLiteralExpression(u) &&
            u.properties.find((q) => ts.isPropertyAssignment(q) && q.name.getText() === name.text);
          return p ? res((p as ts.PropertyAssignment).initializer, d + 1) : [];
        });
        if (r.length) return r;
      }
      return unknown(n);
    }
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      if (ts.isIdentifier(c)) {
        const x = declOf(c);
        const f = x && unwrap(x);
        if (f && isFn(f)) return returned(f, d);
      }
      if (ts.isPropertyAccessExpression(c)) {
        // KEYS.of(id)
        const x = ts.isIdentifier(c.expression) ? declOf(c.expression) : undefined;
        const o = x && unwrap(x);
        if (o && ts.isObjectLiteralExpression(o))
          for (const p of o.properties) {
            if (p.name?.getText() !== c.name.text) continue;
            if (ts.isMethodDeclaration(p)) return returned(p, d);
            const f = ts.isPropertyAssignment(p) ? unwrap(p.initializer) : undefined;
            if (f && isFn(f)) return returned(f, d);
          }
      }
    }
    return unknown(n);
  };

  const found: Found = new Map();
  const add = (area: Area, keys: string[], file: string) => {
    for (const k of keys) {
      const name = `${area} ${k.replace(/\*+/g, '*')}`;
      found.set(name, (found.get(name) ?? new Set()).add(relative(src, file)));
    }
  };
  for (const f of files)
    each(tree(f), (n) => {
      if (!ts.isCallExpression(n) || !n.arguments.length) return;
      const c = n.expression;
      if (ts.isIdentifier(c) && c.text === 'openDB') return add('idb', res(n.arguments[0]), f);
      if (!ts.isPropertyAccessExpression(c)) return;
      const on = c.expression.getText();
      const method = c.name.text;
      if (/^(getItem|setItem|removeItem)$/.test(method))
        return add(/sessionStorage/.test(on) ? 'session' : 'local', res(n.arguments[0]), f);
      if (/^(get|set|remove)$/.test(method) && /(storage\??\.(local|session)|^Preferences)$/.test(on))
        return add(/session$/.test(on) ? 'session' : 'chrome', res(n.arguments[0]), f);
      if (method === 'open' && /(indexedDB|^idb)$/i.test(on)) return add('idb', res(n.arguments[0]), f);
    });

  // Keys that reach storage through an adapter (services take a `kv`): any constant named like a key, with a key's value.
  const seen = new Set([...found.keys()].map((k) => k.slice(k.indexOf(' ') + 1)));
  for (const f of files)
    each(tree(f), (n) => {
      if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !n.initializer) return;
      if (!/(key|store|storage|prefix|cache)s?$|^(key|kv?|ls|storage|store)s?(_|$)/i.test(n.name.text)) return;
      for (const k of res(n.initializer))
        if (
          /^(bwx?|bwalletx?|yours|bshares|memepool)[A-Z.:_-]/.test(k) &&
          !/\s/.test(k) &&
          !seen.has(k.replace(/\*+/g, '*'))
        )
          add('named', [k], f);
    });

  // The root record's own fields (accounts, salt, …) are written through ChromeStorageService, by type.
  const types = join(src, 'services/types/chromeStorage.types.ts');
  for (const st of existsSync(types) ? tree(types).statements : [])
    if (ts.isInterfaceDeclaration(st) && /^(ChromeStorageObject|Account|Settings)$/.test(st.name.text))
      for (const m of st.members)
        add(
          'chrome',
          [st.name.text === 'ChromeStorageObject' ? m.name!.getText() : `${st.name.text}.${m.name!.getText()}`],
          st.getSourceFile().fileName,
        );
  return found;
};
