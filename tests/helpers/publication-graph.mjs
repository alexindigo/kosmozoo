// Reject accidentally incompatible stock-node links before a scenario can run.
// Unknown classes/inputs remain available to tests of incomplete object info.
export function publicationGraphError(publication, declarations) {
  if (!publication.graph || publication.allowIncompatibleGraph === true) return null;
  const graph = publication.graph;
  for (const [id, node] of Object.entries(graph)) {
    const declaration = declarations[node.class_type];
    if (!declaration) continue;
    const inputs = { ...declaration.input?.required, ...declaration.input?.optional };
    for (const [input, link] of Object.entries(node.inputs ?? {})) {
      if (!Array.isArray(link) || link.length !== 2 || !Number.isInteger(link[1])) continue;
      const source = graph[link[0]];
      const upstream = declarations[source?.class_type];
      if (!upstream || !inputs[input]) continue;
      const expected = inputs[input][0], actual = upstream.output?.[link[1]];
      if (typeof expected !== "string" || actual === undefined || expected === "*" || actual === "*") continue;
      if (expected !== actual) {
        return `Incompatible published graph: ${id}.${input} (${node.class_type}) expects ${expected}, received ${actual} from ${link[0]} (${source.class_type}), slot ${link[1]}`;
      }
    }
  }
  return null;
}
