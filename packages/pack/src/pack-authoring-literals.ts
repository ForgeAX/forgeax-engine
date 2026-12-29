import { createHash } from 'node:crypto';
import { err, ok, type Result } from '@forgeax/engine-types';
import ts from 'typescript';
import { PackageId } from './guid.js';
import {
  type PackAuthoringError,
  type PackParameterDefinition,
  validateParameterDefinitions,
} from './pack-authoring.js';

export interface PackAuthoringLiteral {
  readonly path: readonly string[];
  readonly start: number;
  readonly end: number;
  readonly value: unknown;
  readonly location: { readonly line: number; readonly column: number };
}

export interface PackAuthoringDeclaration {
  readonly source: string;
  readonly sourcePath: string;
  readonly revision: string;
  readonly packageId: string;
  readonly parameters: readonly PackParameterDefinition[];
  readonly defaults: ReadonlyMap<string, PackAuthoringLiteral>;
  /** Generation source excludes live descriptors, including their default values. */
  readonly generationSource: string;
}

/** Parse TS/JS text into a TypeScript AST with parent pointers enabled. */
export function parseSourceAst(
  path: string,
  text: string,
  options?: { readonly target?: ts.ScriptTarget; readonly scriptKind?: ts.ScriptKind },
): ts.SourceFile {
  return ts.createSourceFile(
    path,
    text,
    options?.target ?? ts.ScriptTarget.Latest,
    true,
    options?.scriptKind,
  );
}

/** Pre-order depth-first AST walk using `ts.forEachChild`. */
export function walkSourceAst(root: ts.Node, visit: (node: ts.Node) => void): void {
  const step = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, step);
  };
  step(root);
}

export function isDynamicImportCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/** Extract the literal module specifier from a static import or re-export declaration. */
export function staticModuleSpecifier(node: ts.Node): string | undefined {
  return (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
    ? node.moduleSpecifier.text
    : undefined;
}

/** Extract static or single-literal dynamic `import(...)` specifiers from any AST node. */
export function literalImportSpecifier(
  node: ts.Node,
): { readonly specifier: string; readonly dynamic: boolean } | undefined {
  const staticSpecifier = staticModuleSpecifier(node);
  if (staticSpecifier !== undefined) return { specifier: staticSpecifier, dynamic: false };
  if (
    isDynamicImportCall(node) &&
    node.arguments.length === 1 &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteral(node.arguments[0])
  )
    return { specifier: node.arguments[0].text, dynamic: true };
  return undefined;
}

/** Top-level `import type` and `export type ... from` literal module specifiers. */
export function typeOnlyModuleSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  for (const statement of parseSourceAst('pack-source.ts', text).statements) {
    const typeOnly =
      (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly === true) ||
      (ts.isExportDeclaration(statement) && statement.isTypeOnly);
    const specifier = typeOnly ? staticModuleSpecifier(statement) : undefined;
    if (specifier !== undefined) specifiers.push(specifier);
  }
  return specifiers;
}

/** Apply one TypeScript AST transformer and print the resulting file, disposing its context. */
export function transformSourceAst(
  file: ts.SourceFile,
  transformer: ts.TransformerFactory<ts.SourceFile>,
  printer: ts.Printer = ts.createPrinter(),
  failureMessage = `AST rewrite failed for ${file.fileName}`,
): string {
  const transformed = ts.transform(file, [transformer]);
  try {
    const rewritten = transformed.transformed[0];
    if (rewritten === undefined) throw new Error(failureMessage);
    return printer.printFile(rewritten);
  } finally {
    transformed.dispose();
  }
}

export function packSourceRevision(source: string): string {
  return `sha256:${createHash('sha256').update(source).digest('hex')}`;
}

export function packSourceFailure(sourcePath: string, reason: string): PackAuthoringError {
  return {
    code: 'pack-source-mutation-unsupported',
    expected: 'a statically editable Pack declaration',
    hint: 'use literal parameter descriptors in definePack to enable source drafts; existing builds remain available',
    detail: { sourcePath, reason },
  };
}

function expression(node: ts.Node): ts.Node {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    node = node.expression;
  return node;
}

function propertyName(name: ts.PropertyName): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name))
    return name.text;
  throw new TypeError('computed property names cannot be edited');
}

export function readPackLiteral(node: ts.Node): unknown {
  node = expression(node);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken)
  ) {
    const value = readPackLiteral(node.operand);
    if (typeof value === 'number')
      return node.operator === ts.SyntaxKind.MinusToken ? -value : value;
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(readPackLiteral);
  if (ts.isObjectLiteralExpression(node)) {
    const value: Record<string, unknown> = Object.create(null);
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property))
        throw new TypeError('only literal properties can be edited');
      const name = propertyName(property.name);
      if (Object.hasOwn(value, name) || ['__proto__', 'constructor', 'prototype'].includes(name))
        throw new TypeError('duplicate or unsafe property');
      value[name] = readPackLiteral(property.initializer);
    }
    return value;
  }
  throw new TypeError('computed values cannot be edited');
}

function property(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.PropertyAssignment | undefined {
  const matches = object.properties.filter(
    (entry) => entry.name && propertyName(entry.name) === name,
  );
  if (matches.length > 1) throw new TypeError(`duplicate ${name}`);
  const value = matches[0];
  if (value === undefined) return undefined;
  if (!ts.isPropertyAssignment(value)) throw new TypeError(`${name} must be a literal property`);
  return value;
}

/** Resolve only file-local const aliases for identity; never evaluate imports or user code. */
function packageIdentity(file: ts.SourceFile, object: ts.ObjectLiteralExpression): unknown {
  const members = object.properties.filter(
    (entry) => entry.name && propertyName(entry.name) === 'packageId',
  );
  if (members.length !== 1) throw new TypeError('expected one packageId');
  const member = members[0];
  let value: ts.Node | undefined =
    member && ts.isShorthandPropertyAssignment(member)
      ? member.name
      : member && ts.isPropertyAssignment(member)
        ? member.initializer
        : undefined;
  const visited = new Set<string>();
  while (value && ts.isIdentifier(expression(value))) {
    const name = (expression(value) as ts.Identifier).text;
    if (visited.has(name) || visited.size >= 32)
      throw new TypeError('cyclic or too deeply aliased packageId');
    visited.add(name);
    const declarations = file.statements.flatMap((statement) =>
      ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const
        ? statement.declarationList.declarations.filter(
            (declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name,
          )
        : [],
    );
    if (declarations.length !== 1)
      throw new TypeError('packageId must be a literal UUID or a file-local const');
    value = declarations[0]?.initializer;
  }
  if (!value) throw new TypeError('packageId is absent');
  value = expression(value);
  if (
    ts.isCallExpression(value) &&
    ts.isIdentifier(value.expression) &&
    value.expression.text === 'definePackageId'
  )
    value = value.arguments[0];
  return value && readPackLiteral(value);
}

function location(file: ts.SourceFile, node: ts.Node) {
  const at = file.getLineAndCharacterOfPosition(node.getStart(file));
  return { line: at.line + 1, column: at.character + 1 };
}

export function packAuthoringLiteral(
  file: ts.SourceFile,
  node: ts.Node,
  path: readonly string[],
  value: unknown,
): PackAuthoringLiteral {
  return { path, start: node.getStart(file), end: node.end, value, location: location(file, node) };
}

export function patchPackLiterals(
  source: string,
  edits: { readonly start: number; readonly end: number; readonly text: string }[],
): string {
  for (const edit of edits.sort((a, b) => b.start - a.start))
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  return source;
}

export function patchPackLiteralValues(
  sourcePath: string,
  source: string,
  literals: ReadonlyMap<string, PackAuthoringLiteral>,
  changes: ReadonlyMap<string, unknown>,
): Result<string, PackAuthoringError> {
  const edits: { start: number; end: number; text: string }[] = [];
  for (const [name, value] of changes) {
    const literal = literals.get(name);
    if (!literal)
      return err(packSourceFailure(sourcePath, `field ${name} is not an editable literal`));
    const text = JSON.stringify(value);
    if (text === undefined)
      return err(packSourceFailure(sourcePath, `field ${name} is not serializable`));
    edits.push({ start: literal.start, end: literal.end, text });
  }
  return ok(patchPackLiterals(source, edits));
}

function formatPackSyntaxDiagnostic(
  file: ts.SourceFile,
  sourcePath: string,
  diag: ts.Diagnostic,
): PackAuthoringError {
  const pos = diag.start !== undefined ? file.getLineAndCharacterOfPosition(diag.start) : undefined;
  const line = pos === undefined ? undefined : pos.line + 1;
  const column = pos === undefined ? undefined : pos.character + 1;
  const locationText =
    line !== undefined && column !== undefined ? `${sourcePath}:${line}:${column}` : sourcePath;
  const diagnosticMessage = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
  return {
    code: 'pack-source-syntax-error',
    expected: 'valid TypeScript syntax in Pack source module',
    hint: `fix the TypeScript syntax error at ${locationText}, then inspect the Pack again`,
    detail: {
      filePath: sourcePath,
      sourcePath,
      phase: 'declaration-parse',
      reason: 'syntax-error',
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      diagnostic: `${locationText}: ${diagnosticMessage}`,
      diagnosticMessage,
    },
  };
}

/** Parsing never imports or executes user code, including module initialization. */
export function readPackAuthoringDeclaration(
  sourcePath: string,
  source: string,
): Result<PackAuthoringDeclaration, PackAuthoringError> {
  try {
    const file = parseSourceAst(sourcePath, source, { scriptKind: ts.ScriptKind.TS });
    const syntax = (file as ts.SourceFile & { readonly parseDiagnostics: readonly ts.Diagnostic[] })
      .parseDiagnostics;
    if (syntax[0]) return err(formatPackSyntaxDiagnostic(file, sourcePath, syntax[0]));
    const exportNode = file.statements.find(ts.isExportAssignment);
    const call = exportNode && expression(exportNode.expression);
    if (
      !call ||
      !ts.isCallExpression(call) ||
      !ts.isIdentifier(call.expression) ||
      call.expression.text !== 'definePack'
    )
      throw new TypeError('expected export default definePack({...})');
    const object = call.arguments[0] && expression(call.arguments[0]);
    if (
      !object ||
      !ts.isObjectLiteralExpression(object) ||
      object.properties.some(ts.isSpreadAssignment)
    )
      throw new TypeError('Pack definition must be an object literal without spreads');
    const packageId = packageIdentity(file, object);
    if (typeof packageId !== 'string' || !PackageId.parse(packageId).ok)
      throw new TypeError('packageId must be a literal UUID');
    const parametersNode = property(object, 'parameters');
    const array = parametersNode && expression(parametersNode.initializer);
    if (array && !ts.isArrayLiteralExpression(array))
      throw new TypeError('parameters must be an array literal');
    const parameters = array
      ? validateParameterDefinitions(readPackLiteral(array))
      : ok([] as readonly PackParameterDefinition[]);
    if (!parameters.ok) {
      const path = String(parameters.error.detail?.propertyPath ?? '');
      const match = /^\$\.parameters\[(\d+)\](?:\.(\w+))?/.exec(path);
      const descriptor =
        match && array && ts.isArrayLiteralExpression(array)
          ? array.elements[Number(match[1])]
          : undefined;
      const field =
        descriptor && ts.isObjectLiteralExpression(expression(descriptor)) && match?.[2]
          ? property(expression(descriptor) as ts.ObjectLiteralExpression, match[2])?.initializer
          : undefined;
      return err({
        ...parameters.error,
        hint: 'fix the declaration at the reported source location, then inspect parameters again',
        detail: {
          ...parameters.error.detail,
          sourcePath,
          location: location(file, field ?? descriptor ?? array ?? object),
        },
      });
    }
    const defaults = new Map<string, PackAuthoringLiteral>();
    const generationDescriptors: string[] = [];
    if (array && ts.isArrayLiteralExpression(array)) {
      for (const [index, element] of array.elements.entries()) {
        const descriptor = expression(element);
        if (!ts.isObjectLiteralExpression(descriptor))
          throw new TypeError('parameter must be an object literal');
        const parameter = parameters.value[index];
        const value = property(descriptor, 'default')?.initializer;
        if (!parameter || !value) throw new TypeError('Parameter default is absent');
        defaults.set(
          parameter.name,
          packAuthoringLiteral(
            file,
            value,
            ['parameters', String(index), 'default'],
            parameter.default,
          ),
        );
        if (typeof parameter.apply !== 'object') generationDescriptors.push(element.getText(file));
      }
    }
    const hasLive = parameters.value.some((parameter) => typeof parameter.apply === 'object');
    let generationSource = source;
    if (hasLive && array && parametersNode) {
      // Retain an empty generation context without introducing an empty parameter declaration.
      if (generationDescriptors.length > 0)
        generationSource =
          source.slice(0, array.getStart(file)) +
          `[${generationDescriptors.join(',')}]` +
          source.slice(array.end);
      else {
        let end = parametersNode.end;
        while (/\s/.test(source[end] ?? '') && end < source.length) end++;
        if (source[end] === ',') end++;
        generationSource = source.slice(0, parametersNode.getStart(file)) + source.slice(end);
      }
    }
    return ok({
      source,
      sourcePath,
      revision: packSourceRevision(source),
      packageId,
      parameters: parameters.value,
      defaults,
      generationSource,
    });
  } catch (cause) {
    return err(
      packSourceFailure(sourcePath, cause instanceof Error ? cause.message : String(cause)),
    );
  }
}
