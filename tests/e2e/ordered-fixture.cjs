// Match the extractor's complete PNG text budget, including graph JSON overhead.
const METADATA_BYTES = 8 * 1024 * 1024;
function orderedGraph(name, metadataBytes = null) {
  const graph = {
    n: { class_type: 'OrderNode', inputs: { choice: 'a', text: metadataBytes === null ? 'small' : '' } },
    save: { class_type: 'SaveImage', inputs: { images: ['n', 0], filename_prefix: `ordered/${name}` } },
  };
  if (metadataBytes !== null) {
    const padding = metadataBytes - Buffer.byteLength(JSON.stringify(graph));
    if (!Number.isSafeInteger(padding) || padding < 0) throw new RangeError('Metadata budget cannot hold the graph');
    graph.n.inputs.text = 'x'.repeat(padding);
  }
  return graph;
}
module.exports = { METADATA_BYTES, orderedGraph };
