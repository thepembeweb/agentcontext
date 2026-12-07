import ts from "typescript";

export function dependencyErrors(name, manifest, packages, allowed, allowedDev) {
  const errors = [];
  const runtimeDependencies = {
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies
  };
  for (const dependency of Object.keys(runtimeDependencies)) {
    if (dependency.startsWith("@agentcontext/")) {
      if (!packages.has(dependency) || !allowed.includes(dependency)) {
        errors.push(`${name} may not depend on ${dependency}.`);
      }
    } else if ((dependency === "openai" && name !== "@agentcontext/adapters-openai") ||
        name === "@agentcontext/domain" || name === "@agentcontext/application") {
      errors.push(`${name} may not depend on external package ${dependency}.`);
    }
  }
  for (const dependency of Object.keys(manifest.devDependencies ?? {})) {
    if (dependency.startsWith("@agentcontext/") &&
        (!packages.has(dependency) || (!allowed.includes(dependency) && !allowedDev.includes(dependency)))) {
      errors.push(`${name} may not have a development dependency on ${dependency}.`);
    }
  }
  return errors;
}

export function sourceImports(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const imports = [];
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression;
      imports.push(expression && ts.isStringLiteral(expression) ? expression.text : null);
    } else if (ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const argument = node.arguments[0];
      imports.push(argument && ts.isStringLiteral(argument) ? argument.text : null);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return imports;
}

export function importsProtectedOnboardingWorkload(packageName, specifier) {
  return packageName !== "@agentcontext/credential-worker" &&
    (specifier === "@agentcontext/credential-worker/github-onboarding" ||
      specifier === "@agentcontext/adapters-mongodb/github-onboarding" ||
      specifier === "@agentcontext/credential-worker/atlassian-onboarding" ||
      specifier === "@agentcontext/adapters-mongodb/atlassian-onboarding");
}
