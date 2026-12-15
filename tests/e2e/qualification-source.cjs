// Source identity covers the bytes actually exposed by partitioned readonly binds.
const fs = require('node:fs');
const path = require('node:path');
const { credentialPart, sourcePartExcluded, selectedFiles, sourceSnapshot } = require('./qualification-build.cjs');
const { absolute, discoverSourceBindings, identity } = require('./qualification-materialize.cjs');
const { checkedPath, inputJson, digest, sha256 } = require('./qualification-prerequisites.cjs');
const { runCommand, requireCommand } = require('./qualification-process.cjs');
const { checkSignal, failure } = require('./qualification-stack.cjs');

function readArtifact(filename, io = fs) {
  if (typeof filename !== 'string' || filename.split('/').some(credentialPart)) throw new Error('Credential artifact path rejected');
  return inputJson(io.readFileSync(checkedPath(io, filename, 'file')));
}

function deliveryDescriptor(value) {
  if (value?.version !== 1 || !digest(value.sourceIdentity) || !Array.isArray(value.sourceManifest)) throw new Error('Invalid delivery manifest');
  const files = selectedFiles(value.sourceManifest.map(record => record?.path));
  const records = value.sourceManifest.map((record, index) => {
    if (record.path !== files[index] || !Number.isSafeInteger(record.bytes) || record.bytes < 0 || !digest(record.sha256)) throw new Error('Invalid or unsorted delivery record');
    return { path: record.path, bytes: record.bytes, sha256: record.sha256 };
  });
  if (sha256(JSON.stringify(records)) !== value.sourceIdentity) throw new Error('Delivery manifest identity mismatch');
  return { files, sourceManifest: records, sourceIdentity: value.sourceIdentity };
}

function gitFiles(text, root, io = fs) {
  if (text && !text.endsWith('\0')) throw new Error('Incomplete NUL-delimited git file list');
  const paths = [...new Set(text.split('\0').filter(Boolean))].filter(file => !file.split('/').some(sourcePartExcluded));
  // Validate every name before consulting metadata, then omit dirty deletions.
  return selectedFiles(paths).filter(file => {
    try { io.lstatSync(path.join(root, file)); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
}

function sourceCoverage(root, files, io = fs) {
  const expected = new Set(selectedFiles(files)), visible = new Set();
  const bindings = discoverSourceBindings(root, '/work', io);
  function visit(filename, type) {
    const relative = path.relative(root, filename);
    // Inside a maximal bind even ignored/generated entries are visible. Refuse
    // those names rather than filtering them and falsely claiming full coverage.
    if (relative.split('/').some(sourcePartExcluded)) throw new Error(`Excluded visible source: ${relative}`);
    const stat = io.lstatSync(filename);
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw new Error(`Unsupported visible source: ${relative}`);
    if (type && (type === 'directory') !== stat.isDirectory()) throw new Error(`Changed source type: ${relative}`);
    if (stat.isDirectory()) {
      for (const entry of io.readdirSync(filename, { withFileTypes: true })) visit(path.join(filename, entry.name));
    } else {
      if (!expected.has(relative)) throw new Error(`Unidentified visible source: ${relative}`);
      visible.add(relative);
    }
  }
  for (const binding of bindings) visit(binding.source, binding.type);
  const missing = files.filter(file => !visible.has(file));
  if (missing.length) throw new Error(`Source descriptor not visible: ${missing.join(', ')}`);
  return bindings;
}

async function discoverSource(options, ports = {}) {
  const io = ports.fs ?? fs, command = ports.command ?? runCommand;
  const receipt = { status: 'BLOCKED', sourceRoot: null, files: [], sourceManifest: [], sourceIdentity: null, commands: [], failures: [] };
  try {
    checkSignal(options.signal);
    const root = checkedPath(io, options.sourceRoot, 'directory');
    receipt.sourceRoot = root;
    let expected;
    if (options.sourceManifest) {
      expected = deliveryDescriptor(readArtifact(options.sourceManifest, io));
      receipt.delivery = { path: options.sourceManifest, sourceIdentity: expected.sourceIdentity };
      receipt.files = expected.files;
    } else {
      // A delivery without metadata needs an explicit operator manifest.
      const metadata = io.lstatSync(path.join(root, '.git'));
      if (!metadata.isFile() && !metadata.isDirectory()) throw new Error('Real git worktree metadata required');
      absolute(options.cwd);
      if (!options.env || typeof options.env !== 'object' || Array.isArray(options.env) ||
          Object.values(options.env).some(value => typeof value !== 'string')) throw new Error('Explicit CLI environment required');
      const prefix = path.join(checkedPath(io, options.logDir, 'directory'), identity(options.identity));
      let result;
      try {
        result = await command({ command: 'git', args: ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z'],
          cwd: options.cwd, env: options.env, stdout: prefix + '.stdout', stderr: prefix + '.stderr' },
        { signal: options.signal, timeoutMs: options.commandMs ?? 30000 }, ports);
      } catch (error) { if (error.result) receipt.commands.push(error.result); throw error; }
      receipt.commands.push(result);
      requireCommand(result);
      receipt.files = gitFiles(io.readFileSync(result.stdout, 'utf8'), root, io);
    }
    checkSignal(options.signal);
    sourceCoverage(root, receipt.files, io);
    const measured = sourceSnapshot({ sourceRoot: root, files: receipt.files }, io);
    Object.assign(receipt, measured);
    if (expected && (expected.sourceIdentity !== measured.sourceIdentity || JSON.stringify(expected.sourceManifest) !== JSON.stringify(measured.sourceManifest))) throw new Error('Delivered source bytes differ from manifest');
    receipt.status = 'PASS';
    checkSignal(options.signal);
  } catch (error) { receipt.status = 'BLOCKED'; receipt.failures.push(failure('source', error)); }
  return receipt;
}

function unchangedSource(before, after) {
  return after.status === 'PASS' && before.sourceRoot === after.sourceRoot && before.sourceIdentity === after.sourceIdentity &&
    JSON.stringify(before.files) === JSON.stringify(after.files) && JSON.stringify(before.sourceManifest) === JSON.stringify(after.sourceManifest);
}

module.exports = { readArtifact, deliveryDescriptor, gitFiles, sourceCoverage, discoverSource, unchangedSource };
