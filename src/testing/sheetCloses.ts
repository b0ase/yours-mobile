/**
 * Reads a screen's source: whatever happens after its approval is confirmed, is the sheet closed when the run ends? An
 * open sheet confirms only once (components/SendConfirmation.tsx), so one left open after a refusal could only be
 * cancelled. Gives the lines where a run can end with the sheet still open.
 */
import ts from 'typescript';

/** `name`: the handler (a const in the file, or a property with an arrow in it). `close`: the setter that closes it. */
export const leftOpen = (source: string, name: string, close: string): string[] => {
  const file = ts.createSourceFile('x.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const at = (n: ts.Node) => `${name}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  let handler: ts.Node | undefined;
  const find = (n: ts.Node): void => {
    const named =
      (ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n)) && n.name.getText() === name
        ? n.initializer
        : undefined;
    if (named && ts.isArrowFunction(named) && ts.isBlock(named.body) && inner(named.body, close))
      handler ??= named.body;
    ts.forEachChild(n, find);
  };
  /** Is the setter called in `n` itself, not in a function made there for later? */
  const inner = (n: ts.Node, fn: string): boolean => {
    if (ts.isCallExpression(n) && n.expression.getText() === fn) return true;
    if (ts.isFunctionLike(n)) return false;
    return ts.forEachChild(n, (c) => inner(c, fn)) ?? false;
  };
  find(file);
  if (!handler) return [`${name}: never closes it`];

  const bad: string[] = [];
  const waits = (n: ts.Node): boolean =>
    ts.isAwaitExpression(n) || (!ts.isFunctionLike(n) && (ts.forEachChild(n, waits) ?? false));
  /** Goes through statements in order; true when the sheet is closed after them on the paths that go on. */
  const walk = (list: readonly ts.Statement[], closed: boolean, caught: boolean): boolean => {
    for (const s of list) {
      // A feature this build doesn't have: its sheet is never offered either.
      if (ts.isIfStatement(s) && /^![A-Z][A-Z0-9_]+$/.test(s.expression.getText())) continue;
      if (ts.isReturnStatement(s)) {
        if (!closed && !inner(s, close)) bad.push(at(s));
        return true; // nothing goes on
      }
      if (ts.isThrowStatement(s)) {
        if (!closed && !caught) bad.push(at(s));
        return true;
      }
      if (ts.isBlock(s)) closed = walk(s.statements, closed, caught);
      else if (ts.isIfStatement(s)) {
        if (waits(s.expression) && !closed && !caught) bad.push(at(s));
        const a = walk(asList(s.thenStatement), closed, caught);
        const b = s.elseStatement ? walk(asList(s.elseStatement), closed, caught) : closed;
        closed = a && b;
      } else if (ts.isTryStatement(s)) {
        const always = !!s.finallyBlock && inner(s.finallyBlock, close);
        const t = walk(s.tryBlock.statements, closed || always, caught || !!s.catchClause);
        const c = s.catchClause ? walk(s.catchClause.block.statements, closed || always, caught) : true;
        closed = always || (t && c);
      } else if (ts.isExpressionStatement(s) && inner(s, close)) closed = true;
      // It may fail right here, and nothing in the handler hears of it.
      else if (waits(s) && !closed && !caught) bad.push(at(s));
    }
    return closed;
  };
  const asList = (s: ts.Statement): readonly ts.Statement[] => (ts.isBlock(s) ? s.statements : [s]);
  if (!walk((handler as ts.Block).statements, false, false)) bad.push(`${name}: ends with it open`);
  return bad;
};
