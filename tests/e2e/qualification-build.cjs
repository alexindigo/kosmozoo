// Preparation owner only; the future runner supplies discovered input coverage.
const fs = require('node:fs');
const path = require('node:path');
const { OwnedStack, checkSignal, failure } = require('./qualification-stack.cjs');
const { createProcessAdapter, createArguments, positive } = require('./qualification-process.cjs');
const { absolute, within, identity, sourceExcluded, discoverSourceBindings, sourceMounts,
  rejectSymlinkAncestors, ownedDirectory, prepareMountTargets } = require('./qualification-materialize.cjs');
const { checkedPath, readMeasured, sha256, clientEntries, staticFiles, imageIdentity, inspectDisk,
  inputJson, validateCapability } = require('./qualification-prerequisites.cjs');

function credentialPart(part) {
  return /^(?:\.env(?:\..*)?|\.envrc.*|\.npmrc|\.netrc|\.ssh|\.gnupg)$/.test(part);
}

function sourcePartExcluded(part) {
  return sourceExcluded(part) || credentialPart(part);
}

function selectedFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('Explicit source file list required');
  const seen = new Set();
  for (const file of files) {
    if (typeof file !== 'string' || !file || path.isAbsolute(file) || /[\\\0\r\n]/.test(file) ||
        file.split('/').some(part => !part || part === '.' || part === '..' || sourcePartExcluded(part))) throw new Error('Excluded or invalid source path');
    if (seen.has(file)) throw new Error('Duplicate source path');
    seen.add(file);
  }
  return [...seen].sort();
}

function sourceSnapshot(descriptor, io = fs) {
  // Validate the ENTIRE list before reading any file, including credentials.
  const files = selectedFiles(descriptor.files), sourceRoot = checkedPath(io, descriptor.sourceRoot, 'directory');
  const sourceManifest = files.map(file => {
    const measured = readMeasured(io, path.join(sourceRoot, file)).observation;
    return { path: file, bytes: measured.bytes, sha256: measured.sha256 };
  });
  return { sourceRoot, sourceManifest, sourceIdentity: sha256(JSON.stringify(sourceManifest)) };
}

function requireBuildInputs(files) {
  for (const file of ['deno.json', 'deno.lock', 'build.mjs', 'dev/vendor-browser.mjs', 'src/main.mjs', 'src/cli.mjs',
    'client-solid/index.html', 'client-solid/main.tsx', ...staticFiles]) {
    if (!files.includes(file)) throw new Error(`Missing selected build input: ${file}`);
  }
  for (const prefix of ['client/vendor/', 'plugins/']) if (!files.some(file => file.startsWith(prefix))) throw new Error(`Missing selected source subtree: ${prefix}`);
  if (!files.some(file => /^tests\/t_.*\.mjs$/.test(file))) throw new Error('Missing selected dependency test entrypoints');
}

function preparationLayout(sourceRoot, options, imageKind) {
  const root = absolute(options.preparationRoot), source = absolute(sourceRoot), id = identity(options.identity);
  if (within(root, source)) throw new Error('Preparation root cannot contain selected source');
  if (!/^\d+:\d+$/.test(options.user ?? '')) throw new Error('Explicit uid:gid required');
  absolute(options.cwd);
  if (!options.env || typeof options.env !== 'object' || Array.isArray(options.env) ||
      Object.entries(options.env).some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0'))) throw new Error('Explicit CLI environment required');
  for (const [key, value] of Object.entries(options.budgets ?? {})) positive(value, key);
  const image = options.images?.[imageKind];
  imageIdentity([{ Id: image?.id, RepoDigests: image?.repoDigests }], image?.reference);
  const directories = Object.fromEntries(['view', 'runtime', 'evidence', 'deno-cache', 'roles', 'logs', 'cids']
    .map(name => [name, path.join(root, name)]));
  return { root, sourceRoot: source, id, imageId: image.id, directories };
}

function preparationMounts(layout, bindings) {
  const dirs = layout.directories;
  const sources = sourceMounts(layout.sourceRoot, bindings, '/work');
  for (const mount of sources) if (within(layout.root, mount.source) || within(mount.source, layout.root)) throw new Error('Preparation overlaps readonly source binding');
  return [{ source: dirs.view, target: '/work', type: 'directory', readOnly: false }, ...sources,
    { source: dirs.runtime, target: '/work/runtime', type: 'directory', readOnly: false },
    { source: dirs.evidence, target: '/work/evidence', type: 'directory', readOnly: false },
    { source: dirs['deno-cache'], target: '/work/.deno', type: 'directory', readOnly: false }];
}

function callerCacheDescriptor(value, layout, mounts, runRoot, io = fs) {
  const source = absolute(value);
  const roots = [layout.root, ...(runRoot === undefined ? [] : [absolute(runRoot)])];
  if (within(layout.sourceRoot, source)) {
    // New cache directories must also stay outside future source bindings, not
    // merely outside the bindings present before the directory is created.
    const parts = path.relative(layout.sourceRoot, source).split('/');
    const split = parts[0] === 'tests' ? (parts[1] === 'e2e' ? 2 : 1) : 0;
    if (!sourceExcluded(parts[split])) throw new Error('Caller cache overlaps source or owned root');
  }
  if (roots.some(root => within(root, source) || within(source, root)) ||
      mounts.some(mount => mount.readOnly && (within(mount.source, source) || within(source, mount.source)))) throw new Error('Caller cache overlaps source or owned root');
  inspectCallerCache(source, io);
  return { source, target: '/work/.deno', type: 'directory', readOnly: false };
}

function inspectCallerCache(source, io = fs) {
  absolute(source);
  rejectSymlinkAncestors(io, source);
  let existing = source;
  for (;;) {
    try { checkedPath(io, existing, 'directory'); break; }
    catch (error) { if (error.code !== 'ENOENT' || existing === path.dirname(existing)) throw error; existing = path.dirname(existing); }
  }
  const disk = io.statfsSync(existing, { bigint: true });
  if ([0x01021994n, 0x858458f6n].includes(disk.type)) throw new Error('Caller cache is RAM-backed tmpfs/ramfs');
  return { existing, filesystemType: disk.type.toString() };
}

function prepareCallerCache(cache, io = fs) {
  inspectCallerCache(cache.source, io);
  io.mkdirSync(cache.source, { recursive: true });
  checkedPath(io, cache.source, 'directory');
}

function preparationSpec(layout, options, mounts, role, entrypoint, args, cwd) {
  const spec = { role, kind: 'job', name: `${layout.id}-${role}`, ownership: `${layout.id}/${role}`,
    image: layout.imageId, user: options.user, entrypoint, args, cwd,
    cidfile: path.join(layout.directories.cids, role + '.cid'), logDir: path.join(layout.directories.logs, role),
    caps: { memory: '4g', memorySwap: '4g', pids: 256, cpus: 2 },
    env: { HOME: '/work/.qualification-role/home', TMPDIR: '/work/.qualification-role/tmp',
      XDG_CACHE_HOME: '/work/.qualification-role/xdg-cache', DENO_DIR: '/work/.deno' },
    mounts: [...mounts, { source: path.join(layout.directories.roles, role), target: '/work/.qualification-role', type: 'directory', readOnly: false }] };
  createArguments(spec);
  return spec;
}

function materializeBuild(descriptor, options, io = fs) {
  const files = selectedFiles(descriptor.files);
  requireBuildInputs(files);
  const layout = preparationLayout(checkedPath(io, descriptor.sourceRoot, 'directory'), options, 'deno');
  const mounts = preparationMounts(layout, discoverSourceBindings(layout.sourceRoot, '/work', io));
  checkedPath(io, path.join(layout.sourceRoot, 'client-solid'), 'directory');
  mounts.push({ source: path.join(layout.sourceRoot, 'client-solid'), target: '/work/runtime/build/client-solid', type: 'directory', readOnly: true });
  const externalWritable = options.denoCache === undefined ? [] : [callerCacheDescriptor(options.denoCache, layout, mounts, options.runRoot, io)];
  if (externalWritable.length) mounts[mounts.findIndex(mount => mount.target === '/work/.deno')] = externalWritable[0];
  const specs = [preparationSpec(layout, options, mounts, 'deps', 'deno', ['task', '--config=/work/deno.json', 'deps'], '/work'),
    preparationSpec(layout, options, mounts, 'setup', 'deno', ['task', '--config=/work/deno.json', 'setup'], '/work'),
    preparationSpec(layout, options, mounts, 'build', 'deno', ['run', '--frozen', '--cached-only', '--allow-all',
      '--config=/work/deno.json', '--lock=/work/deno.lock', '/work/build.mjs'], '/work/runtime/build')];
  return { layout, mounts, specs, externalWritable, assets: path.join(layout.directories.runtime, 'build/client-solid-dist'),
    denoCache: externalWritable[0]?.source ?? layout.directories['deno-cache'], denoCacheOwnership: externalWritable.length ? 'caller' : 'run' };
}

function materializeCapability(sourceRoot, options, io = fs) {
  const layout = preparationLayout(checkedPath(io, sourceRoot, 'directory'), options, 'browser');
  for (const file of ['qualification-capabilities.cjs', 'cdp.cjs', 'paths.cjs']) checkedPath(io, path.join(layout.sourceRoot, 'tests/e2e', file), 'file');
  const mounts = preparationMounts(layout, discoverSourceBindings(layout.sourceRoot, '/work', io));
  const output = path.join(layout.directories.evidence, 'capability.json');
  const specs = [preparationSpec(layout, options, mounts, 'capability', 'node',
    ['/work/tests/e2e/qualification-capabilities.cjs', '/work/evidence/capability.json'], '/work')];
  return { layout, mounts, specs, output };
}

function prepareRecipe(recipe, io = fs) {
  const { root, directories } = recipe.layout;
  inspectDisk(io, root, 0);
  rejectSymlinkAncestors(io, root);
  io.mkdirSync(root, { recursive: false });
  for (const directory of Object.values(directories)) ownedDirectory(io, root, directory);
  for (const spec of recipe.specs) {
    ownedDirectory(io, root, spec.logDir);
    for (const child of ['home', 'tmp', 'xdg-cache']) ownedDirectory(io, root, path.join(directories.roles, spec.role, child));
  }
  for (const cache of recipe.externalWritable ?? []) prepareCallerCache(cache, io);
  prepareMountTargets(io, root, [...recipe.mounts, ...recipe.specs.flatMap(spec => spec.mounts.filter(mount => mount.target === '/work/.qualification-role'))], recipe.externalWritable);
}

function measureOutputs(io, assets) {
  const root = checkedPath(io, assets, 'directory'), outputs = [];
  function visit(directory) {
    for (const entry of io.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) { checkedPath(io, filename, 'directory'); visit(filename); }
      else outputs.push(readMeasured(io, filename).observation);
    }
  }
  visit(root);
  for (const name of clientEntries) if (!outputs.some(file => file.path === path.join(root, name))) throw new Error(`Missing client output: ${name}`);
  return outputs;
}

function finishOwnership(receipt, owner, adapter) {
  receipt.events = owner.events;
  receipt.failures.push(...owner.failures);
  try { receipt.process = adapter.diagnostics(); }
  catch (error) { receipt.failures.push(failure('diagnostics', error)); }
  receipt.cleanup = { remaining: [...new Set([...owner.resources.filter(item => !item.removed).map(item => item.id), ...receipt.process.remaining])],
    unresolved: receipt.process.acquisitions.filter(item => item.status === 'unresolved'),
    unjoined: receipt.process.commands.filter(item => item.closed === false) };
  for (const job of receipt.jobs) {
    const exit = owner.events.find(event => event.action === 'exit' && event.role === job.role);
    if (exit) { job.code = exit.result.code; if (exit.result.signal) job.signal = exit.result.signal; }
  }
}

function emptyReceipt() {
  return { status: 'FAIL', jobs: [], cleanup: { remaining: [], unresolved: [], unjoined: [] }, failures: [], events: [],
    process: { acquisitions: [], commands: [], remaining: [] } };
}

async function executePreparation(recipe, options, ports, receipt) {
  const adapter = ports.process ?? createProcessAdapter({ cwd: options.cwd, env: options.env, docker: options.docker,
    budgets: options.budgets }, ports);
  const owner = new OwnedStack(adapter);
  try {
    if (typeof adapter.diagnostics !== 'function') throw new Error('Process diagnostics required');
    checkSignal(options.signal);
    prepareRecipe(recipe, ports.fs ?? fs);
    for (const spec of recipe.specs) {
      checkSignal(options.signal);
      receipt.jobs.push({ role: spec.role, code: null });
      await owner.job(spec, options.signal);
    }
    checkSignal(options.signal);
  } catch (error) { receipt.failures.push(failure('preparation', error)); }
  finally {
    await owner.close();
    finishOwnership(receipt, owner, adapter);
  }
}

function preparationSucceeded(receipt) {
  return !receipt.failures.length && receipt.jobs.length > 0 && receipt.jobs.every(job => job.code === 0 && !job.signal) &&
    Object.values(receipt.cleanup).every(items => items.length === 0);
}

async function buildTree(descriptor, options, ports = {}) {
  const io = ports.fs ?? fs, receipt = { ...emptyReceipt(), sourceRoot: null, sourceIdentity: null,
    sourceManifest: [], assets: null, denoCache: null, denoCacheOwnership: null, outputs: [] };
  let before;
  try {
    checkSignal(options.signal);
    const recipe = materializeBuild(descriptor, options, io);
    before = sourceSnapshot(descriptor, io);
    Object.assign(receipt, before, { assets: recipe.assets, denoCache: recipe.denoCache, denoCacheOwnership: recipe.denoCacheOwnership });
    await executePreparation(recipe, options, ports, receipt);
    if (preparationSucceeded(receipt)) receipt.outputs = measureOutputs(io, recipe.assets);
  } catch (error) { receipt.failures.push(failure('build', error)); }
  finally {
    if (before) {
      try {
        const after = sourceSnapshot(descriptor, io);
        if (after.sourceIdentity !== before.sourceIdentity || after.sourceRoot !== before.sourceRoot) throw new Error('Selected source changed during preparation');
      } catch (error) { receipt.failures.push(failure('source-stability', error)); }
    }
  }
  if (preparationSucceeded(receipt) && receipt.outputs.length) receipt.status = 'PASS';
  return receipt;
}

async function probeBrowserImage(sourceRoot, options, ports = {}) {
  const io = ports.fs ?? fs, receipt = { ...emptyReceipt(), imageId: null, nodeMajor: null,
    webSocket: false, chromium: { path: null, executable: false } };
  try {
    checkSignal(options.signal);
    const recipe = materializeCapability(sourceRoot, options, io);
    receipt.imageId = recipe.layout.imageId;
    await executePreparation(recipe, options, ports, receipt);
    if (preparationSucceeded(receipt)) {
      const observed = inputJson(readMeasured(io, recipe.output).bytes);
      validateCapability({ ...observed, cleanup: receipt.cleanup, imageId: receipt.imageId }, receipt.imageId, 22);
      if (!Array.isArray(observed.failures) || observed.failures.length) throw new Error('Capability observation contains failures');
      Object.assign(receipt, { nodeMajor: observed.nodeMajor, webSocket: observed.webSocket, chromium: observed.chromium, status: 'PASS' });
    }
  } catch (error) { receipt.failures.push(failure('capability', error)); }
  return receipt;
}

module.exports = { credentialPart, sourcePartExcluded, selectedFiles, sourceSnapshot, requireBuildInputs, preparationLayout, preparationMounts,
  callerCacheDescriptor, inspectCallerCache, prepareCallerCache,
  preparationSpec, materializeBuild, materializeCapability, prepareRecipe, measureOutputs, finishOwnership,
  emptyReceipt, executePreparation, preparationSucceeded, buildTree, probeBrowserImage };
