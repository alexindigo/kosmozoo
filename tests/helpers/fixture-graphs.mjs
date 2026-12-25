import * as BabelNS from "@babel/core";

const Babel = BabelNS.parseSync ? BabelNS : BabelNS.default;

// Read graph structure without executing scenario setup or browser commands.
// Unknown scalar expressions (filenames, seeds, dimensions) are irrelevant to
// socket compatibility. Preserve literal links and lexically bound spreads.
function literalValue(path, visiting = new Set()) {
  if (!path?.node || visiting.has(path.node)) return undefined;
  const next = new Set(visiting).add(path.node);
  if (path.isStringLiteral() || path.isNumericLiteral() || path.isBooleanLiteral()) return path.node.value;
  if (path.isIdentifier()) {
    const binding = path.scope.getBinding(path.node.name);
    return binding?.path.isVariableDeclarator() ? literalValue(binding.path.get("init"), next) : undefined;
  }
  if (path.isArrayExpression()) return path.get("elements").map(item => literalValue(item, next));
  if (!path.isObjectExpression()) return undefined;
  const value = {};
  for (const property of path.get("properties")) {
    if (property.isSpreadElement()) {
      Object.assign(value, literalValue(property.get("argument"), next));
    } else if (property.isObjectProperty()) {
      const key = property.node.computed ? literalValue(property.get("key"), next) :
        property.node.key.name ?? property.node.key.value;
      if (key !== undefined) value[key] = literalValue(property.get("value"), next);
    }
  }
  return value;
}

export function fixtureGraphs(source) {
  const ast = Babel.parseSync(source, { babelrc: false, configFile: false, sourceType: "unambiguous" });
  const graphs = [];
  Babel.traverse(ast, {
    ObjectExpression(path) {
      const graph = literalValue(path);
      if (Object.values(graph).some(node => node && typeof node.class_type === "string" && node.inputs)) {
        graphs.push({ line: path.node.loc.start.line, graph });
      }
    },
  });
  return graphs;
}
