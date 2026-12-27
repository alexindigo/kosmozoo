// Concrete filesystem/setup ports, with no import-time IO or prerequisite guesses.
const fs = require('node:fs');
const path = require('node:path');
const { paths, denoSpec } = require('./qualification-profile.cjs');
const { validateOwnedPlan, checkSignal } = require('./qualification-stack.cjs');
const { httpObservation, deadline, waitTick, createArguments, defaults } = require('./qualification-process.cjs');

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\0\r\n,]/.test(value) ||
      value.split('/').some(part => part === '..' || part === '.')) throw new Error(`Invalid absolute path: ${value}`);
  return path.resolve(value);
}

function within(root, value) { return value === root || value.startsWith(root + '/'); }

function identity(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) throw new Error(`Invalid identity: ${value}`);
  return value;
}

function sourceExcluded(name) {
  return ['.git', '.envrc', 'runtime', 'evidence', 'artifacts', 'client-solid-dist', 'node_modules', 'coverage'].includes(name) ||
    /^\.(?:tmp|cache|shots|deno|qualification)(?:[-.]|$)/.test(name);
}

// Only enumerate root, tests, tests/e2e. Other subtrees remain maximal binds.
// Entries (including .envrc) are classified by name/type, never opened here.
function discoverSourceBindings(sourceRoot, target = '/work', io = fs) {
  const root = absolute(sourceRoot), base = absolute(target), bindings = [];
  function visit(relative) {
    for (const entry of io.readdirSync(path.join(root, relative), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (sourceExcluded(entry.name)) continue;
      const next = path.posix.join(relative, entry.name);
      if (next === 'tests' || next === 'tests/e2e') {
        if (!entry.isDirectory()) throw new Error(`Source split must be a directory: ${next}`);
        visit(next);
      } else {
        if (!entry.isDirectory() && !entry.isFile()) throw new Error(`Source binding must be a regular file/directory: ${next}`);
        bindings.push({ source: path.join(root, next), target: path.posix.join(base, next), type: entry.isDirectory() ? 'directory' : 'file', readOnly: true });
      }
    }
  }
  visit('');
  return bindings;
}

function sourceMounts(root, bindings, target) {
  absolute(root);
  if (!Array.isArray(bindings) || !bindings.length) throw new Error('Missing source bindings');
  return bindings.map(binding => {
    const source = absolute(binding.source), destination = absolute(binding.target);
    const relative = path.relative(target, destination);
    if (!relative || !within(target, destination) || source !== path.join(root, relative) ||
        relative.split('/').some(sourceExcluded) || ['tests', 'tests/e2e'].includes(relative) ||
        !['file', 'directory'].includes(binding.type) || binding.readOnly !== true) throw new Error('Invalid partitioned source binding');
    return { ...binding, source, target: destination };
  });
}

function scenarioLayout(options) {
  const root = absolute(options.scenarioRoot), sourceRoot = absolute(options.sourceRoot);
  if (within(root, sourceRoot)) throw new Error('Scenario directory cannot contain the source tree');
  const id = identity(options.identity);
  if (!/^\d+:\d+$/.test(options.user ?? '')) throw new Error('Explicit uid:gid required');
  if (!options.images?.deno || !options.images?.browser) throw new Error('Explicit image IDs required');
  const directories = Object.fromEntries(['view', 'runtime', 'evidence', 'artifacts', 'mutable', 'comfy', 'shots', 'logs', 'cids', 'roles', 'engine-view']
    .map(name => [name, path.join(root, name)]));
  return { root, sourceRoot, id, directories, restartDirectory: path.join(directories.runtime, 'restart') };
}

function inputMounts(inputs) {
  if (!inputs || typeof inputs !== 'object') throw new Error('Explicit validated input map required');
  return Object.entries(inputs).flatMap(([id, input]) => {
    identity(id);
    if (input.type === 'url' || input.type === 'tree') return [];
    if (!['file', 'directory'].includes(input.type)) throw new Error(`Input type required: ${id}`);
    return [{ source: absolute(input.path), target: '/work/inputs/' + id, type: input.type, readOnly: true }];
  });
}

function sharedMounts(fragment, options, layout) {
  const dirs = layout.directories;
  const mounts = [{ source: dirs.view, target: '/work', type: 'directory', readOnly: false },
    ...sourceMounts(layout.sourceRoot, options.bindings, '/work'),
    { source: absolute(options.assets), target: '/work/client-solid-dist', type: 'directory', readOnly: true },
    { source: absolute(options.denoCache), target: '/work/.deno', type: 'directory', readOnly: true },
    ...Object.entries({ '/work/runtime': 'runtime', '/work/tests/.tmp-runtime': 'runtime', '/work/evidence': 'evidence',
      '/work/artifacts': 'artifacts', '/work/tests/.tmp-mutable': 'mutable', '/work/tests/.tmp-comfy': 'comfy', '/work/tests/e2e/.shots': 'shots' })
      .map(([target, key]) => ({ source: dirs[key], target, type: 'directory', readOnly: false })),
    ...inputMounts(options.inputs)];
  if (fragment.requirements.inputs.some(input => input.id === 'baseline-tree')) {
    const baseline = options.baseline;
    if (!baseline) throw new Error('Explicit baseline tree/bindings/assets/cache required');
    mounts.push({ source: dirs['engine-view'], target: '/engine', type: 'directory', readOnly: false },
      ...sourceMounts(absolute(baseline.sourceRoot), baseline.bindings, '/engine'),
      { source: absolute(baseline.assets), target: '/engine/client-solid-dist', type: 'directory', readOnly: true },
      { source: absolute(baseline.denoCache), target: '/engine/.deno', type: 'directory', readOnly: true });
  }
  const seen = new Set();
  for (const mount of mounts) {
    if (seen.has(mount.target)) throw new Error(`Duplicate mount: ${mount.target}`);
    seen.add(mount.target);
    if (mount.readOnly && (within(layout.root, mount.source) || within(mount.source, layout.root))) throw new Error('Readonly inputs must be separate from fresh scenario directory');
    const parent = mounts.filter(other => other !== mount && within(other.target, mount.target)).sort((a, b) => b.target.length - a.target.length)[0];
    if (parent?.readOnly) throw new Error(`Mount below readonly ancestor: ${mount.target}`);
  }
  return mounts;
}

function fixturePreparation(step) {
  return denoSpec('browser-fixtures', 'tests/helpers/browser-fixtures.mjs', ['--profile', step.producer,
    '--fixtures-dir', step.fixturesDir, '--output-dir', step.outputDir, '--runtime-dir', step.runtimeDir]);
}

function artifactMounts(layout, mounts) {
  const targets = new Set([paths.fixtures, paths.runtime, paths.mutable, paths.comfy]);
  return [...mounts.filter(mount => targets.has(mount.target)),
    ...['state', 'cache'].map(name => ({ source: path.join(layout.directories.runtime, name), target: '/data/' + name, type: 'directory', readOnly: false })),
    { source: path.join(layout.directories.roles, 'engine'), target: '/work/.qualification-role', type: 'directory', readOnly: false }];
}

function artifactEngine(spec, artifact, layout, mounts) {
  if (!/^sha256:[a-f0-9]{64}$/.test(artifact?.id) || typeof artifact.revision !== 'string' || !artifact.revision.trim()) throw new Error('Inspected engine artifact identity required');
  const env = { ...spec.env, DENO_DIR: '/deno-dir', KOZMOZOO_STATE: '/data/state', KOZMOZOO_CACHE: '/data/cache' };
  if (env.KOZMOZOO_PLUGINS === '/work/plugins') env.KOZMOZOO_PLUGINS = '/opt/kosmozoo/plugins';
  return { ...spec, imageKind: 'engine', image: artifact.id, artifact: { ...artifact }, cwd: '/app', entrypoint: 'deno',
    args: ['run', '--frozen', '--cached-only', '--allow-all', 'src/main.mjs'], env, mounts: artifactMounts(layout, mounts) };
}

function validateArtifactEngine(spec, artifact, metadata, profile) {
  const expected = artifactEngine(spec, artifact, metadata.layout, metadata.mounts);
  if (spec.imageKind !== 'engine' || spec.image !== artifact.id || spec.artifact?.id !== artifact.id || spec.artifact?.revision !== artifact.revision ||
      spec.cwd !== expected.cwd || spec.entrypoint !== expected.entrypoint || JSON.stringify(spec.args) !== JSON.stringify(expected.args)) throw new Error('Artifact engine execution contract mismatch');
  for (const [key, value] of Object.entries({ DENO_DIR: '/deno-dir', KOZMOZOO_STATE: '/data/state', KOZMOZOO_CACHE: '/data/cache',
    HOME: '/work/.qualification-role/home', TMPDIR: '/work/.qualification-role/tmp', XDG_CACHE_HOME: '/work/.qualification-role/xdg-cache' })) {
    if (spec.env[key] !== value) throw new Error('Artifact engine environment mismatch: ' + key);
  }
  if (Object.hasOwn(spec.env, 'DENO_SQLITE_PATH') || Object.hasOwn(spec.env, 'KOZMOZOO_REVISION') ||
      spec.env.KOZMOZOO_PLUGINS !== (profile.plugins === 'repo' ? '/opt/kosmozoo/plugins' : profile.plugins ? paths.emptyPlugins : undefined)) throw new Error('Artifact engine installed configuration overridden');
  if (spec.mounts.length !== expected.mounts.length || expected.mounts.some(mount => !spec.mounts.some(item => sameMount(item, mount)))) throw new Error('Artifact engine mount contract mismatch');
  for (const mount of spec.mounts) {
    if (['/app', '/deno-dir', '/opt/kosmozoo'].some(protectedPath => within(mount.target, protectedPath) || within(protectedPath, mount.target))) throw new Error('Artifact engine protected mount');
    if (mount.target !== paths.fixtures && !within(metadata.layout.root, mount.source)) throw new Error('Artifact engine mount outside owner');
  }
}

function materializeSpec(spec, kind, options, layout, mounts, baseline) {
  const role = identity(spec.role), roleRoot = path.join(layout.directories.roles, role);
  const engineRoot = role === 'engine' && baseline ? '/engine' : '/work';
  let result = { ...spec, kind, name: `${layout.id}-${role}`, ownership: `${layout.id}/${role}`,
    cidfile: path.join(layout.directories.cids, role + '.cid'), logDir: path.join(layout.directories.logs, role),
    image: options.images[spec.imageKind], user: options.user, cwd: engineRoot,
    env: { ...spec.env, HOME: '/work/.qualification-role/home', TMPDIR: '/work/.qualification-role/tmp',
      XDG_CACHE_HOME: '/work/.qualification-role/xdg-cache', DENO_DIR: engineRoot + '/.deno' },
    mounts: [...mounts, { source: roleRoot, target: '/work/.qualification-role', type: 'directory', readOnly: false }] };
  if (role === 'engine' && baseline) {
    // Current fake/driver imports stay /work; only engine execution/config moves.
    result.args = spec.args.map(arg => arg === 'src/main.mjs' ? '/engine/src/main.mjs' : arg);
    result.args.splice(1, 0, '--config=/engine/deno.json');
    if (result.env.KOZMOZOO_PLUGINS === '/work/plugins') result.env.KOZMOZOO_PLUGINS = '/engine/plugins';
  }
  if (role === 'engine' && options.engineArtifact) result = artifactEngine(result, options.engineArtifact, layout, mounts);
  createArguments(result); // Pure adapter contract validation, no process launch.
  return result;
}

const directoryEnvironment = new Set(['E2E_EVIDENCE', 'KZ_TIME_EVIDENCE', 'KZ_GENERATION_EVIDENCE', 'OVF_ARTIFACTS',
  'FACE_EVIDENCE', 'E2E_LAYER_OUTPUT', 'TF_CAPTURE', 'VS_CAPTURE', 'E2E_INPUT_SCALING_OUTPUT', 'E2E_SHOTS']);
const fileEnvironment = new Set(['E2E_CHECKBOX_SHOT', 'E2E_DYNAMIC_SHOT', 'E2E_ENUM_TEXT_SHOT', 'VF_SCREENSHOT',
  'E2E_DROP_SHOT', 'E2E_IMAGE_SHOT', 'E2E_BLANK_NUMBER_SHOT', 'E2E_NAMING_SHOT', 'E2E_ROW_FRAME_SHOT',
  'E2E_VALUE_SHOT', 'E2E_SOUND_SHOT', 'E2E_OPEN_SHOT', 'E2E_SIDES_SHOT', 'E2E_SCREENSHOT', 'E2E_PICKER_SCREENSHOT', 'E2E_MOMENTUM_RESULT']);

function outputDirectories(legs) {
  const result = new Set([paths.generatedFixtures, paths.faces, paths.state, paths.cache, paths.restart, paths.emptyPlugins]);
  for (const leg of legs) for (const [key, value] of Object.entries(leg.spec?.env ?? {})) {
    if (directoryEnvironment.has(key)) result.add(absolute(value));
    if (fileEnvironment.has(key)) result.add(path.dirname(absolute(value)));
    if (['SQUARE_EVIDENCE', 'ALIGN_EVIDENCE', 'PINCH_EVIDENCE'].includes(key)) result.add(absolute('/work/artifacts/' + value));
  }
  return [...result];
}

function materializeProfile(fragment, options) {
  const layout = scenarioLayout(options), mounts = sharedMounts(fragment, options, layout);
  const before = fragment.setup.beforeServices;
  for (const step of before) if (!['copy-file', 'mkdir', 'approved-face-copy', 'private-video', 'browser-fixtures'].includes(step.kind)) throw new Error(`Unknown setup kind: ${step.kind}`);
  for (const input of fragment.requirements.inputs) if (!options.inputs[input.id]) throw new Error(`Missing validated input: ${input.id}`);
  for (const mount of mounts.filter(item => item.target.startsWith('/work/inputs/'))) {
    const id = path.basename(mount.target), token = fragment.tokens['input.' + id];
    if (token !== undefined && token !== mount.target) throw new Error(`Input token does not name its mount: ${id}`);
  }
  const baseline = fragment.requirements.inputs.some(input => input.id === 'baseline-tree');
  if (baseline && options.engineArtifact) throw new Error('Artifact engine cannot use a historical baseline-tree');
  const materialize = (spec, kind) => materializeSpec(spec, kind, options, layout, mounts, baseline);
  const preparations = [...before.filter(step => step.kind === 'browser-fixtures').map(fixturePreparation), ...fragment.preparations].map(spec => materialize(spec, 'job'));
  const services = fragment.services.map(spec => materialize(spec, 'service'));
  const legs = fragment.browserLegs.map(leg => leg.spec ? { ...leg, spec: materialize(leg.spec, 'job') } : { ...leg });
  const specs = [...preparations, ...services, ...legs.flatMap(leg => leg.spec ? [leg.spec] : [])];
  if (new Set(specs.map(spec => spec.role)).size !== specs.length) throw new Error('Duplicate acquisition role');
  const plan = { ...fragment, preparations, services, legs, filesystem: { layout, mounts, specs, inputs: options.inputs, engineArtifact: options.engineArtifact,
    directories: outputDirectories(legs) } };
  validateOwnedPlan(plan);
  return plan;
}

function resolveContainerPath(mounts, containerPath, { write = false, root } = {}) {
  const value = absolute(containerPath);
  const mount = mounts.filter(item => within(item.target, value)).sort((a, b) => b.target.length - a.target.length)[0];
  if (!mount || (mount.type === 'file' && value !== mount.target)) throw new Error(`Unmapped container path: ${value}`);
  const resolved = path.join(mount.source, path.relative(mount.target, value));
  if (!within(mount.source, resolved)) throw new Error('Mount escape');
  if (write && (mount.readOnly || !root || !within(absolute(root), resolved))) throw new Error(`Write outside owned writable mount: ${value}`);
  return resolved;
}

function rejectSymlinkAncestors(io, filename) {
  const value = absolute(filename), pieces = value.split('/').filter(Boolean);
  let current = '/';
  for (const piece of pieces) {
    current = path.join(current, piece);
    try { if (io.lstatSync(current).isSymbolicLink()) throw new Error(`Symlink path refused: ${current}`); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
  }
}

function ownedDirectory(io, root, directory) {
  if (!within(root, absolute(directory))) throw new Error('Directory outside scenario owner');
  rejectSymlinkAncestors(io, directory);
  io.mkdirSync(directory, { recursive: true });
}

function copySetupFile(io, metadata, source, destination) {
  const input = resolveContainerPath(metadata.mounts, source), output = resolveContainerPath(metadata.mounts, destination, { write: true, root: metadata.layout.root });
  rejectSymlinkAncestors(io, input); rejectSymlinkAncestors(io, output);
  if (!io.lstatSync(input).isFile()) throw new Error(`Copy source is not a regular file: ${source}`);
  ownedDirectory(io, metadata.layout.root, path.dirname(output));
  io.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
}

function sameMount(left, right) {
  return left.source === right.source && left.target === right.target && left.type === right.type && left.readOnly === right.readOnly;
}

function prepareMountTargets(io, root, mounts, externalWritable = []) {
  absolute(root);
  const targets = new Map();
  for (const external of externalWritable) {
    absolute(external.source); absolute(external.target);
    if (external.readOnly !== false || external.type !== 'directory' || within(root, external.source) || within(external.source, root) ||
        !mounts.some(mount => sameMount(mount, external))) throw new Error('Invalid external writable mount');
    if (mounts.some(mount => mount.target !== external.target && within(external.target, mount.target))) throw new Error('External writable mount cannot be an ancestor');
    if (mounts.some(mount => mount.target === external.target && !sameMount(mount, external))) throw new Error('Ambiguous external writable mount');
  }
  for (const mount of mounts) {
    absolute(mount.source); absolute(mount.target);
    if (!['file', 'directory'].includes(mount.type)) throw new Error('Invalid mount type');
    const previous = targets.get(mount.target);
    if (previous && previous.type !== mount.type) throw new Error('Inconsistent mount target types');
    if (!mount.readOnly && !within(root, mount.source) && !externalWritable.some(external => sameMount(mount, external))) throw new Error('Writable mount outside owner');
    if (!previous) targets.set(mount.target, mount);
  }
  for (const mount of [...targets.values()].sort((a, b) => a.target.length - b.target.length)) {
    const parents = mounts.filter(other => other.target !== mount.target && within(other.target, mount.target));
    if (!parents.length) {
      if (mount.readOnly || mount.type !== 'directory' || !within(root, mount.source)) throw new Error('Root view must be an owned writable directory');
      ownedDirectory(io, root, mount.source);
      continue;
    }
    const parent = parents.sort((a, b) => b.target.length - a.target.length)[0];
    if (parents.some(other => other.target === parent.target && (other.source !== parent.source || other.readOnly !== parent.readOnly))) throw new Error('Ambiguous mount ancestor');
    if (parent.readOnly || parent.type !== 'directory') throw new Error('Mount below readonly or file ancestor');
    const destination = resolveContainerPath([parent], mount.target, { write: true, root });
    ownedDirectory(io, root, path.dirname(destination));
    rejectSymlinkAncestors(io, destination);
    if (mount.type === 'directory') ownedDirectory(io, root, destination);
    else io.writeFileSync(destination, '', { flag: 'wx', mode: 0o600 });
  }
}

function prepareMountpoints(io, metadata) {
  const { root, directories } = metadata.layout;
  for (const directory of Object.values(directories)) ownedDirectory(io, root, directory);
  const allMounts = [...metadata.mounts, ...metadata.specs.flatMap(spec => spec.mounts.filter(mount => mount.target === '/work/.qualification-role' || mount.target.startsWith('/data/')))];
  prepareMountTargets(io, root, allMounts);
  for (const spec of metadata.specs) {
    ownedDirectory(io, root, spec.logDir);
    const role = path.join(directories.roles, spec.role);
    for (const child of ['home', 'tmp', 'xdg-cache']) ownedDirectory(io, root, path.join(role, child));
  }
}

function performSetup(io, metadata, step) {
  const { root } = metadata.layout;
  if (step.kind === 'mkdir') return ownedDirectory(io, root, resolveContainerPath(metadata.mounts, step.path, { write: true, root }));
  if (step.kind === 'copy-file') return copySetupFile(io, metadata, step.source, step.destination);
  if (step.kind === 'browser-fixtures') return; // OwnedStack preparation job, not local evaluation.
  if (step.kind === 'approved-face-copy') {
    const input = metadata.inputs[step.input];
    if (input?.type !== 'directory' || !Array.isArray(input.approvedFiles) || !input.approvedFiles.includes('real-b.png')) throw new Error('Explicit approved face files including real-b.png required');
    if (new Set(input.approvedFiles).size !== input.approvedFiles.length) throw new Error('Duplicate approved face file');
    for (const file of input.approvedFiles) {
      if (path.basename(file) !== file || file === '.' || file === '..') throw new Error('Approved face file must be a basename');
      copySetupFile(io, metadata, `/work/inputs/${step.input}/${file}`, `${step.destination}/${file}`);
    }
    return;
  }
  if (step.kind === 'private-video') {
    if (metadata.inputs[step.input]?.type !== 'file' || step.fixtureName !== 'e2e-media-real.mp4') throw new Error('Invalid private video input');
    const source = resolveContainerPath(metadata.mounts, paths.fixtures);
    rejectSymlinkAncestors(io, source);
    const entries = io.readdirSync(source, { withFileTypes: true });
    if (entries.some(entry => entry.name === step.fixtureName)) throw new Error('Private fixture name collides with stock input');
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error('Stock fixture symlink refused');
      if (entry.isFile()) copySetupFile(io, metadata, `${paths.fixtures}/${entry.name}`, `${paths.generatedFixtures}/${entry.name}`);
    }
    copySetupFile(io, metadata, '/work/inputs/' + step.input, paths.generatedFixtures + '/' + step.fixtureName);
    return;
  }
  throw new Error(`Unknown setup kind: ${step.kind}`);
}

async function waitSetupStep(step, options, ports, signal) {
  const retryable = (step.method ?? 'GET') === 'GET';
  const tracksProgress = step.kind === 'json-equals';
  const budget = tracksProgress ? 1800000 : (options.readyMs ?? defaults.readyMs);
  const scope = deadline(signal, budget, ports.timers);
  let progress = tracksProgress ? deadline(scope.signal, 60000, ports.timers) : null;
  let lowest = Infinity;
  let last = 'no reply';
  try {
    for (;;) {
      const activeSignal = progress?.signal ?? scope.signal;
      checkSignal(activeSignal);
      let observation;
      try {
        observation = await httpObservation(step, { signal: activeSignal,
          timeoutMs: retryable ? (options.probeMs ?? defaults.probeMs) : budget }, ports);
      } catch (error) {
        last = error.message;
        checkSignal(activeSignal);
        if (!retryable) throw error;
      }
      if (observation) {
        last = `HTTP ${observation.status}` + (step.field ? ` ${step.field}=${JSON.stringify(observation.body?.[step.field])}` : '');
        if (observation.status !== (step.status ?? 200)) throw new Error('Unexpected HTTP status');
        if (observation.ready) return;
        if (!retryable) throw new Error('Required response value missing');
        const pending = observation.body?.[step.field];
        // Only a new low is progress. Oscillation or a growing backlog must
        // not keep an otherwise stalled size pass alive.
        if (progress && Number.isFinite(pending) && pending < lowest) {
          lowest = pending;
          progress.close();
          progress = deadline(scope.signal, 60000, ports.timers);
        }
      }
      await waitTick({ signal: progress?.signal ?? scope.signal, ms: options.tickMs ?? defaults.tickMs }, ports.timers);
    }
  } catch (error) {
    throw new Error(`Required HTTP setup failed: ${step.method ?? 'GET'} ${step.url}: ${error.message}; last observed: ${last}`, { cause: error });
  } finally { progress?.close(); scope.close(); }
}

function createSetupAdapter(options = {}, ports = {}) {
  const io = ports.fs ?? fs;
  async function prepare(plan, { signal } = {}) {
    checkSignal(signal);
    const metadata = plan.filesystem, root = metadata.layout.root;
    rejectSymlinkAncestors(io, root);
    // Parent must exist; even a partial prior setup is preserved on EEXIST.
    io.mkdirSync(root, { recursive: false });
    prepareMountpoints(io, metadata);
    for (const directory of metadata.directories) {
      checkSignal(signal);
      ownedDirectory(io, root, resolveContainerPath(metadata.mounts, directory, { write: true, root }));
    }
    for (const step of plan.setup.beforeServices) { checkSignal(signal); performSetup(io, metadata, step); }
    checkSignal(signal);
  }
  async function afterReady(plan, { signal } = {}) {
    checkSignal(signal);
    for (const step of plan.setup.afterReady) {
      checkSignal(signal);
      if (!['http', 'json-equals'].includes(step.kind)) throw new Error(`Unknown after-ready kind: ${step.kind}`);
      await waitSetupStep(step, options, ports, signal);
    }
  }
  return { prepare, afterReady };
}

module.exports = { absolute, within, identity, sourceExcluded, discoverSourceBindings, sourceMounts, scenarioLayout,
  inputMounts, sharedMounts, fixturePreparation, artifactMounts, artifactEngine, validateArtifactEngine, materializeSpec, outputDirectories, materializeProfile,
  resolveContainerPath, rejectSymlinkAncestors, ownedDirectory, copySetupFile, sameMount, prepareMountTargets, prepareMountpoints, performSetup, waitSetupStep, createSetupAdapter };
