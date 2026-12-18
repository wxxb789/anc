/**
 * AST-based timeout-budget scanner for test files under `tests/` and
 * `.harness/tests/`.
 *
 * Ensures no single delegated inner wait (`timeout:` options, `setTimeout`
 * bounds, or imported `tests/support/*.ts` helper calls — including call-site
 * overrides) meets or exceeds the enclosing `test(...)` timeout budget.
 */

import { readFileSync } from 'node:fs';
import ts from 'typescript';

export const GLOBAL_TEST_TIMEOUT = 90_000;

export interface SupportHelperBudget {
  /** 0-based index of the helper's `timeout` parameter, when it has one. */
  timeoutParameter: number | undefined;
  /** Budget when the call omits that parameter (or the helper has no parameter). */
  defaultBudget: number;
  /** Largest wait inside the helper that its `timeout` parameter cannot change. */
  fixedBudget: number;
}

export interface InnerWait {
  value: number;
  line: number;
  kind: string;
}

export interface TimeoutBudgetScan {
  parsed: number;
  examined: { option: number; setTimeout: number; supportHelper: number; callSiteOverride: number };
  offenders: string[];
}

export interface TimeoutBudgetScanner {
  addFile: (file: string, source: string) => void;
  finish: () => TimeoutBudgetScan;
}

const DEFAULT_ROOT = new URL('../../', import.meta.url);

export const createTimeoutBudgetScanner = (root: URL = DEFAULT_ROOT): TimeoutBudgetScanner => {
  const supportCache = new Map<string, Map<string, SupportHelperBudget>>();
  const examined = { option: 0, setTimeout: 0, supportHelper: 0, callSiteOverride: 0 };
  const offenders: string[] = [];
  let parsed = 0;

  const numericValue = (node: ts.Node | undefined, constants: ReadonlyMap<string, number>): number | undefined => {
    if (node === undefined) return undefined;
    if (ts.isNumericLiteral(node)) return Number(node.getText().replaceAll('_', ''));
    if (ts.isParenthesizedExpression(node)) return numericValue(node.expression, constants);
    if (ts.isIdentifier(node)) return constants.get(node.text);
    return undefined;
  };

  const readConstants = (sourceFile: ts.SourceFile): Map<string, number> => {
    const constants = new Map<string, number>();
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
        const value = numericValue(declaration.initializer, constants);
        if (value !== undefined) constants.set(declaration.name.text, value);
      }
    }
    return constants;
  };

  const propertyName = (name: ts.PropertyName): string | undefined =>
    ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;

  const isSetTimeoutCall = (node: ts.CallExpression): boolean => {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return callee.text === 'setTimeout';
    return ts.isPropertyAccessExpression(callee) && callee.name.text === 'setTimeout';
  };

  const isTestCallee = (expression: ts.Expression): boolean => {
    if (ts.isIdentifier(expression)) return expression.text === 'test';
    if (ts.isPropertyAccessExpression(expression)) return isTestCallee(expression.expression);
    if (ts.isCallExpression(expression)) return isTestCallee(expression.expression);
    return false;
  };

  const readSupportHelpers = (supportFile: string): Map<string, SupportHelperBudget> => {
    const cached = supportCache.get(supportFile);
    if (cached !== undefined) return cached;
    const sourceFile = ts.createSourceFile(
      supportFile,
      readFileSync(new URL(supportFile, root), 'utf8'),
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.TS,
    );
    const constants = readConstants(sourceFile);
    const helpers = new Map<string, SupportHelperBudget>();

    const addHelper = (
      name: string,
      parameters: readonly ts.ParameterDeclaration[],
      body: ts.Node | undefined,
    ): void => {
      let timeoutParameter: number | undefined;
      let timeoutName: string | undefined;
      let defaultTimeout: number | undefined;
      parameters.forEach((parameter, index) => {
        if (!ts.isIdentifier(parameter.name) || parameter.name.text !== 'timeout') return;
        timeoutParameter = index;
        timeoutName = parameter.name.text;
        if (parameter.initializer !== undefined) defaultTimeout = numericValue(parameter.initializer, constants);
      });
      let fixedBudget = 0;
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'timeout') {
          const parameterized =
            timeoutName !== undefined && ts.isIdentifier(node.initializer) && node.initializer.text === timeoutName;
          if (!parameterized) {
            const value = numericValue(node.initializer, constants);
            if (value !== undefined) fixedBudget = Math.max(fixedBudget, value);
          }
        } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'timeout' && timeoutName === undefined) {
          const value = constants.get(node.name.text);
          if (value !== undefined) fixedBudget = Math.max(fixedBudget, value);
        } else if (ts.isCallExpression(node) && isSetTimeoutCall(node)) {
          const value = numericValue(node.arguments[1], constants);
          if (value !== undefined && value >= 1_000) fixedBudget = Math.max(fixedBudget, value);
        }
        ts.forEachChild(node, visit);
      };
      if (body !== undefined) visit(body);
      if (timeoutParameter === undefined && fixedBudget === 0) return;
      helpers.set(name, {
        timeoutParameter,
        defaultBudget: Math.max(defaultTimeout ?? 0, fixedBudget),
        fixedBudget,
      });
    };

    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
        addHelper(statement.name.text, statement.parameters, statement.body);
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
          const initializer = declaration.initializer;
          if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
            addHelper(declaration.name.text, initializer.parameters, initializer.body);
          }
        }
      }
    }
    supportCache.set(supportFile, helpers);
    return helpers;
  };

  const importedSupportHelpers = (file: string, sourceFile: ts.SourceFile): Map<string, SupportHelperBudget> => {
    const imported = new Map<string, SupportHelperBudget>();
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause === undefined) continue;
      if (statement.importClause.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier;
      if (!ts.isStringLiteral(specifier)) continue;
      const spec = specifier.text;
      if (!spec.startsWith('.') || !spec.includes('support/')) continue;
      const resolved = new URL(spec, new URL(file, root));
      if (!resolved.href.startsWith(root.href)) continue;
      const supportFile = decodeURIComponent(resolved.href.slice(root.href.length));
      const named = statement.importClause.namedBindings;
      if (named === undefined || !ts.isNamedImports(named)) continue;
      const available = readSupportHelpers(supportFile);
      for (const element of named.elements) {
        if (element.isTypeOnly) continue;
        const original = (element.propertyName ?? element.name).text;
        const local = element.name.text;
        const budget = available.get(original);
        if (budget !== undefined) imported.set(local, budget);
      }
    }
    return imported;
  };

  const scanFile = (file: string, source: string): void => {
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const constants = readConstants(sourceFile);
    const supportHelpers = importedSupportHelpers(file, sourceFile);
    const lineOf = (node: ts.Node): number =>
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const scanTest = (
      call: ts.CallExpression,
      name: string,
      callback: ts.ArrowFunction | ts.FunctionExpression,
    ): void => {
      let outer: number | undefined;
      for (const argument of call.arguments.slice(1)) {
        if (argument === callback) continue;
        if (ts.isObjectLiteralExpression(argument)) {
          for (const property of argument.properties) {
            if (!ts.isPropertyAssignment(property) || propertyName(property.name) !== 'timeout') continue;
            const value = numericValue(property.initializer, constants);
            if (value !== undefined) outer = value;
          }
        } else {
          const value = numericValue(argument, constants);
          if (value !== undefined) outer = value;
        }
      }
      const outerBudget = outer ?? GLOBAL_TEST_TIMEOUT;
      const inner: InnerWait[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'timeout') {
          const value = numericValue(node.initializer, constants);
          if (value !== undefined) {
            inner.push({ value, line: lineOf(node), kind: '`timeout:` option' });
            examined.option += 1;
          }
        } else if (ts.isCallExpression(node) && isSetTimeoutCall(node)) {
          const value = numericValue(node.arguments[1], constants);
          if (value !== undefined && value >= 1_000) {
            inner.push({ value, line: lineOf(node), kind: '`setTimeout` bound' });
            examined.setTimeout += 1;
          }
        } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          const helper = supportHelpers.get(node.expression.text);
          if (helper !== undefined) {
            const argument =
              helper.timeoutParameter === undefined ? undefined : node.arguments[helper.timeoutParameter];
            const explicit = numericValue(argument, constants);
            if (explicit !== undefined) examined.callSiteOverride += 1;
            const value = Math.max(explicit ?? helper.defaultBudget, helper.fixedBudget);
            if (value > 0) {
              inner.push({
                value,
                line: lineOf(node),
                kind:
                  explicit === undefined
                    ? `support helper \`${node.expression.text}\``
                    : `support helper \`${node.expression.text}\` call-site timeout`,
              });
              examined.supportHelper += 1;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(callback.body);
      if (inner.length === 0) return;
      const largest = inner.reduce((current, candidate) => (candidate.value > current.value ? candidate : current));
      if (largest.value >= outerBudget) {
        offenders.push(
          `${file}:${largest.line} > ${name}: ${largest.kind} waits ${largest.value} ms inside a ${outerBudget} ms budget`,
        );
      }
    };

    const findTests = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isTestCallee(node.expression)) {
        const first = node.arguments[0];
        const callback = node.arguments.find(
          (argument): argument is ts.ArrowFunction | ts.FunctionExpression =>
            ts.isArrowFunction(argument) || ts.isFunctionExpression(argument),
        );
        if (first !== undefined && callback !== undefined && first !== callback) {
          const name =
            ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)
              ? first.text
              : first.getText(sourceFile);
          parsed += 1;
          scanTest(node, name, callback);
          return;
        }
      }
      ts.forEachChild(node, findTests);
    };
    findTests(sourceFile);
  };

  return { addFile: scanFile, finish: (): TimeoutBudgetScan => ({ parsed, examined, offenders }) };
};
