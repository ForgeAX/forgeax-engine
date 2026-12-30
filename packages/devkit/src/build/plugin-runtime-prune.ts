import MagicString from 'magic-string';
import ts from 'typescript';

export interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export function findDefaultDefinePackStatement(file: ts.SourceFile): ts.Statement | undefined {
  const defineNames = new Set<string>();
  for (const node of file.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      !['@forgeax/engine/pack/source', '@forgeax/engine-pack/source'].includes(
        node.moduleSpecifier.text,
      )
    )
      continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if ((binding.propertyName ?? binding.name).text === 'definePack') {
          defineNames.add(binding.name.text);
        }
      }
    }
  }
  return file.statements.find(
    (node) =>
      ts.isExportAssignment(node) &&
      !node.isExportEquals &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      defineNames.has(node.expression.expression.text),
  );
}

/**
 * Best-effort projection of a `.pack.ts` file to its runtime-reachable source
 * for static build-closure scans (e.g. modeling facade detection). Returns
 * `undefined` if the file does not export a default `definePack(...)`.
 */
export function tryProjectPackRuntimeCode(source: string, filename: string): string | undefined {
  const file = ts.createSourceFile(
    filename,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const declaration = findDefaultDefinePackStatement(file);
  if (!declaration) return undefined;
  const { edits } = computePackRuntimeProjectionPrune(file, declaration);
  const output = new MagicString(source);
  for (const edit of edits) output.overwrite(edit.start, edit.end, edit.text);
  return output.toString();
}

function hasExportModifier(node: ts.Statement): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function collectBindingNames(name: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    collectBindingNames(element.name, out);
  }
}

/**
 * Return the binding names declared by a removable non-exported top-level
 * declaration, or `undefined` if the statement is a root that must be kept.
 */
function removableDeclarationNames(stmt: ts.Statement): readonly string[] | undefined {
  if (ts.isImportDeclaration(stmt) || hasExportModifier(stmt)) return undefined;
  if (ts.isVariableStatement(stmt)) {
    const names: string[] = [];
    for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, names);
    return names.length > 0 ? names : undefined;
  }
  if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
    return stmt.name ? [stmt.name.text] : undefined;
  }
  if (
    ts.isEnumDeclaration(stmt) ||
    ts.isInterfaceDeclaration(stmt) ||
    ts.isTypeAliasDeclaration(stmt) ||
    ts.isImportEqualsDeclaration(stmt)
  ) {
    return [stmt.name.text];
  }
  if (ts.isModuleDeclaration(stmt)) {
    if ((stmt.flags & ts.NodeFlags.GlobalAugmentation) !== 0) return undefined;
    return ts.isIdentifier(stmt.name) ? [stmt.name.text] : undefined;
  }
  return undefined;
}

function isObjectOrClassMemberName(node: ts.Identifier, parent: ts.Node): boolean {
  if (
    ts.isMethodDeclaration(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isEnumMember(parent)
  ) {
    return parent.name === node;
  }
  return false;
}

function isPropertyOrMemberName(node: ts.Identifier, parent: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) {
    return parent.name === node;
  }
  if (ts.isQualifiedName(parent)) return parent.right === node;
  return isObjectOrClassMemberName(node, parent);
}

function isBindingOrParamName(node: ts.Identifier, parent: ts.Node): boolean {
  if (ts.isBindingElement(parent)) return parent.name === node || parent.propertyName === node;
  if (
    ts.isParameter(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isVariableDeclaration(parent)
  ) {
    return parent.name === node;
  }
  return false;
}

function isTypeOrCallableDeclName(node: ts.Identifier, parent: ts.Node): boolean {
  if (
    ts.isFunctionDeclaration(parent) ||
    ts.isFunctionExpression(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isClassExpression(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isModuleDeclaration(parent)
  ) {
    return parent.name === node;
  }
  return false;
}

function isImportOrLabelName(node: ts.Identifier, parent: ts.Node): boolean {
  if (ts.isImportSpecifier(parent)) return true;
  if (ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return parent.name === node;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) {
    return parent.label === node;
  }
  return false;
}

function isDeclarationOrImportName(node: ts.Identifier, parent: ts.Node): boolean {
  return (
    isBindingOrParamName(node, parent) ||
    isTypeOrCallableDeclName(node, parent) ||
    isImportOrLabelName(node, parent)
  );
}

function isExportSpecifierNonRef(node: ts.Identifier, parent: ts.ExportSpecifier): boolean {
  const decl = parent.parent.parent;
  if (ts.isExportDeclaration(decl) && decl.moduleSpecifier !== undefined) return true;
  return parent.propertyName !== undefined && parent.name === node;
}

function isNonReferenceIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  if (ts.isExportSpecifier(parent)) return isExportSpecifierNonRef(node, parent);
  return isPropertyOrMemberName(node, parent) || isDeclarationOrImportName(node, parent);
}

function collectFunctionScopedNames(
  node: ts.SignatureDeclarationBase,
): readonly string[] | undefined {
  const names: string[] = [];
  for (const param of node.parameters) collectBindingNames(param.name, names);
  for (const tp of node.typeParameters ?? []) names.push(tp.name.text);
  if (ts.isFunctionExpression(node) && node.name) names.push(node.name.text);
  return names.length > 0 ? names : undefined;
}

function collectLoopScopedNames(
  node: ts.ForStatement | ts.ForInStatement | ts.ForOfStatement,
): readonly string[] | undefined {
  if (!node.initializer || !ts.isVariableDeclarationList(node.initializer)) return undefined;
  const names: string[] = [];
  for (const decl of node.initializer.declarations) collectBindingNames(decl.name, names);
  return names.length > 0 ? names : undefined;
}

function collectBlockScopedNames(node: ts.Block): readonly string[] | undefined {
  const names: string[] = [];
  for (const stmt of node.statements) {
    const declared = removableDeclarationNames(stmt);
    if (declared) names.push(...declared);
  }
  return names.length > 0 ? names : undefined;
}

function collectScopedNames(node: ts.Node, isRoot: boolean): readonly string[] | undefined {
  if (ts.isFunctionLike(node)) return collectFunctionScopedNames(node);
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const names: string[] = [];
    collectBindingNames(node.variableDeclaration.name, names);
    return names.length > 0 ? names : undefined;
  }
  if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    return collectLoopScopedNames(node);
  }
  if (ts.isBlock(node) && !isRoot) return collectBlockScopedNames(node);
  return undefined;
}

function collectReferencedIdentifiers(root: ts.Node, out: Set<string>): void {
  const visit = (node: ts.Node, shadowed: ReadonlySet<string>, isRoot: boolean): void => {
    if (ts.isIdentifier(node)) {
      if (!shadowed.has(node.text) && !isNonReferenceIdentifier(node)) out.add(node.text);
      return;
    }
    const added = collectScopedNames(node, isRoot);
    const nextShadowed = added ? new Set([...shadowed, ...added]) : shadowed;
    ts.forEachChild(node, (child) => visit(child, nextShadowed, false));
  };
  visit(root, new Set(), true);
}

function isAmbientEmptyImport(clause: ts.ImportClause): boolean {
  return (
    clause.name === undefined &&
    clause.namedBindings !== undefined &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length === 0
  );
}

function pruneImportDeclaration(
  node: ts.ImportDeclaration,
  file: ts.SourceFile,
  referenced: ReadonlySet<string>,
  printer: ts.Printer,
): TextEdit | undefined {
  const clause = node.importClause;
  if (!clause || isAmbientEmptyImport(clause)) return undefined;

  const keepDefault = clause.name !== undefined && referenced.has(clause.name.text);
  const nextDefault = keepDefault ? clause.name : undefined;
  let bindingsChanged = keepDefault !== (clause.name !== undefined);
  let nextBindings: ts.NamedImportBindings | undefined;

  if (clause.namedBindings) {
    if (ts.isNamespaceImport(clause.namedBindings)) {
      if (referenced.has(clause.namedBindings.name.text)) {
        nextBindings = clause.namedBindings;
      } else {
        bindingsChanged = true;
      }
    } else {
      const remaining = clause.namedBindings.elements.filter((el) => referenced.has(el.name.text));
      if (remaining.length !== clause.namedBindings.elements.length) bindingsChanged = true;
      if (remaining.length > 0) {
        nextBindings =
          remaining.length === clause.namedBindings.elements.length
            ? clause.namedBindings
            : ts.factory.updateNamedImports(clause.namedBindings, remaining);
      }
    }
  }

  if (!bindingsChanged) return undefined;
  if (nextDefault === undefined && nextBindings === undefined) {
    return { start: node.getStart(file), end: node.end, text: '' };
  }
  const updatedClause = ts.factory.updateImportClause(
    clause,
    clause.isTypeOnly,
    nextDefault,
    nextBindings,
  );
  const updatedDecl = ts.factory.updateImportDeclaration(
    node,
    node.modifiers,
    updatedClause,
    node.moduleSpecifier,
    node.attributes,
  );
  return {
    start: node.getStart(file),
    end: node.end,
    text: printer.printNode(ts.EmitHint.Unspecified, updatedDecl, file),
  };
}

/**
 * After removing `export default definePack(...)`, compute the minimal set of
 * source edits that also drop unreferenced build-only top-level declarations
 * and dead import bindings (e.g. `definePackageId`, `@forgeax/engine/modeling/*`
 * helpers used only inside `definePack({ build })`).
 */
export function computePackRuntimeProjectionPrune(
  file: ts.SourceFile,
  removedPackDeclaration: ts.Statement,
): { readonly keptStatements: ReadonlySet<ts.Statement>; readonly edits: readonly TextEdit[] } {
  const candidates: Array<{ readonly stmt: ts.Statement; readonly names: readonly string[] }> = [];
  const imports: ts.ImportDeclaration[] = [];
  const kept = new Set<ts.Statement>();
  const referenced = new Set<string>();

  for (const stmt of file.statements) {
    if (stmt === removedPackDeclaration) continue;
    if (ts.isImportDeclaration(stmt)) {
      imports.push(stmt);
      continue;
    }
    const names = removableDeclarationNames(stmt);
    if (names !== undefined) {
      candidates.push({ stmt, names });
    } else {
      kept.add(stmt);
      collectReferencedIdentifiers(stmt, referenced);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of candidates) {
      if (kept.has(candidate.stmt)) continue;
      if (candidate.names.some((name) => referenced.has(name))) {
        kept.add(candidate.stmt);
        collectReferencedIdentifiers(candidate.stmt, referenced);
        changed = true;
      }
    }
  }

  const edits: TextEdit[] = [
    { start: removedPackDeclaration.getStart(file), end: removedPackDeclaration.end, text: '' },
  ];
  for (const candidate of candidates) {
    if (!kept.has(candidate.stmt)) {
      edits.push({ start: candidate.stmt.getStart(file), end: candidate.stmt.end, text: '' });
    }
  }
  const printer = ts.createPrinter();
  for (const imp of imports) {
    const edit = pruneImportDeclaration(imp, file, referenced, printer);
    if (edit !== undefined) {
      edits.push(edit);
      if (edit.text !== '') kept.add(imp);
    } else {
      kept.add(imp);
    }
  }
  return { keptStatements: kept, edits };
}
