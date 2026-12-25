// Read-only prerequisite ports. Importing this module performs no IO.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { resolveConfiguredProfile } = require('./registry.cjs');
const { checkSignal } = require('./qualification-stack.cjs');
const { absolute, within, identity, rejectSymlinkAncestors, resolveContainerPath, validateArtifactEngine } = require('./qualification-materialize.cjs');
const { runCommand, requireCommand, httpObservation, deadline, exists } = require('./qualification-process.cjs');

// These are exactly the keys read by compareBase in variations-input-scaling.
const scalingKeys = Object.freeze(['.vz-right', '.vz-count-group', '.vz-time-value', '.vz-count-sub',
  '.vz-naming-group', '.vz-prefix', '.vz-suffix', '.vz-output-example', '.vz-seed-mode', '.vz-naming-feedback',
  '.vz-run', '.vz-cancel-run', '.vz-status-group', '.vz-messages', '.vz-job-warnings', '.vz-submitting']);
const rectKeys = Object.freeze(['x', 'y', 'width', 'height', 'top', 'right', 'bottom', 'left']);
const clientEntries = Object.freeze(['index.html', 'main.js']);
const staticFiles = Object.freeze(['client/css/app.css', 'client/logo-64.png', 'client/logo-256.png', 'client/logo-512.png']);

function nonempty(value) { return typeof value === 'string' && value.trim().length > 0; }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function digest(value) { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }
function blockedReason(id, error) { return { id, reason: error.message ?? String(error) }; }

function inputJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('Malformed input JSON'); } // Parser messages may quote private bytes.
}

function validateMomentum(value) {
  const fraction = value?.atStop?.fraction;
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new Error('Momentum atStop.fraction must be finite and within [0,1]');
}

function checkedPath(io, filename, type) {
  const value = absolute(filename);
  rejectSymlinkAncestors(io, value);
  const stat = io.lstatSync(value);
  if (type === 'file' ? !stat.isFile() : type === 'directory' ? !stat.isDirectory() : true) throw new Error(`Expected ${type}: ${value}`);
  return absolute(io.realpathSync(value));
}

function readMeasured(io, filename) {
  const value = checkedPath(io, filename, 'file');
  const fd = io.openSync(value, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = io.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error('Input is not a regular file');
    const bytes = io.readFileSync(fd), after = io.fstatSync(fd, { bigint: true }), current = io.lstatSync(value, { bigint: true });
    for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
      if (before[key] !== after[key] || after[key] !== current[key]) throw new Error('Input changed during inspection');
    }
    if (!current.isFile() || BigInt(bytes.length) !== after.size) throw new Error('Input byte length changed during inspection');
    return { bytes, observation: { path: value, bytes: bytes.length, sha256: sha256(bytes) } };
  } finally { io.closeSync(fd); }
}

function validateScaling(value) {
  for (const size of ['1440x900', '600x800']) {
    const entry = value?.[size];
    if (!entry || !Number.isFinite(entry.columnGap) || !Array.isArray(entry.text) ||
        !entry.anchors || typeof entry.anchors !== 'object' || Array.isArray(entry.anchors)) throw new Error(`Invalid scaling baseline: ${size}`);
    for (const key of scalingKeys) if (!Object.hasOwn(entry.anchors, key)) throw new Error(`Missing comparison anchor: ${size} ${key}`);
    for (const [key, rect] of Object.entries(entry.anchors)) {
      if (rect !== null && (!rect || typeof rect !== 'object' || rectKeys.some(edge => !Number.isFinite(rect[edge])))) {
        throw new Error(`Invalid comparison rectangle: ${size} ${key}`);
      }
    }
  }
}

function inspectTree(io, root) {
  const value = checkedPath(io, root, 'directory'), files = [];
  for (const directory of ['client-solid', 'client/vendor']) checkedPath(io, path.join(value, directory), 'directory');
  for (const file of ['deno.json', 'deno.lock', 'build.mjs', 'src/main.mjs', ...staticFiles]) files.push(readMeasured(io, path.join(value, file)).observation);
  return { path: value, files };
}

function approvedNames(value) {
  if (!Array.isArray(value) || !value.includes('real-b.png') || new Set(value).size !== value.length ||
      value.some(name => !nonempty(name) || path.basename(name) !== name || ['.', '..'].includes(name))) throw new Error('Approved basenames including real-b.png required');
  return [...value];
}

function serviceBase(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Plain HTTP(S) service base URL required');
  return url.href.replace(/\/+$/, '');
}

async function inspectInput(declared, supplied, options, ports) {
  const io = ports.fs ?? fs;
  if (!supplied || !nonempty(supplied.provenance)) throw new Error('Caller-supplied provenance required');
  // Allowlist metadata rather than copying arbitrary caller fields/private bytes.
  const metadata = { provenance: supplied.provenance };
  if (supplied.referenceCommit !== undefined) {
    if (!nonempty(supplied.referenceCommit) || (declared.referenceCommit && supplied.referenceCommit !== declared.referenceCommit)) throw new Error('Reference commit mismatch');
    metadata.referenceCommit = supplied.referenceCommit;
  }
  if (declared.id === 'face-service') {
    if (supplied.model !== declared.model || supplied.version !== declared.version) throw new Error('Supplied model/version mismatch');
    const url = serviceBase(supplied.url);
    let health;
    try { health = await httpObservation({ url: url + '/health', json: true }, { signal: options.signal, timeoutMs: options.probeMs ?? 5000 }, ports); }
    catch { checkSignal(options.signal); throw new Error('Service health probe failed'); }
    checkSignal(options.signal);
    if (!health.ready || health.body?.model_ready !== true || health.body?.model !== declared.model) throw new Error('Actual model health is missing, unready or mismatched');
    return { type: 'url', url, ...metadata, supplied: { model: supplied.model, version: supplied.version },
      observed: { status: health.status, model: health.body.model, model_ready: health.body.model_ready } };
  }
  if (declared.id === 'baseline-tree') return { type: 'tree', ...metadata, ...inspectTree(io, supplied.path) };
  if (['private-video', 'momentum-baseline'].includes(declared.id)) {
    const measured = readMeasured(io, supplied.path), observed = measured.observation;
    if (declared.id === 'private-video' && (observed.bytes !== declared.bytes || observed.sha256 !== declared.sha256)) throw new Error('Private video byte length/SHA-256 mismatch');
    if (declared.id === 'momentum-baseline') {
      validateMomentum(inputJson(measured.bytes));
    }
    return { type: 'file', ...metadata, ...observed };
  }
  if (['face-fixtures', 'scaling-baseline'].includes(declared.id)) {
    const root = checkedPath(io, supplied.path, 'directory');
    if (declared.id === 'face-fixtures' && supplied.approved !== true) throw new Error('Explicit caller approval required');
    const names = declared.id === 'face-fixtures' ? approvedNames(supplied.approvedFiles) : declared.files;
    const files = [];
    for (const name of names) {
      checkSignal(options.signal);
      const measured = readMeasured(io, path.join(root, name));
      if (declared.id === 'scaling-baseline') validateScaling(inputJson(measured.bytes));
      files.push({ name, ...measured.observation });
    }
    return { type: 'directory', path: root, ...metadata, files,
      ...(declared.id === 'face-fixtures' ? { approved: true, approvedFiles: names } : {}) };
  }
  throw new Error(`Unknown declared input: ${declared.id}`);
}

function inspectGuestAddress(address, interfaces, enginePort) {
  if (!net.isIPv4(address ?? '') || address.startsWith('127.') || address === '0.0.0.0') throw new Error('Nonloopback guest IPv4 address required');
  for (const [name, records] of Object.entries(interfaces)) {
    if (records?.some(record => record.address === address && record.family === 'IPv4' && !record.internal)) {
      return { interface: name, address, insecureEngine: `http://${address}:${enginePort}` };
    }
  }
  throw new Error('Address is not assigned to an execution guest interface');
}

async function inspectScenarioInputs(scenario, supplied = {}, options = {}, ports = {}) {
  const result = { blocked: [], inputs: {}, inputTokens: {}, evidence: {} };
  for (const declared of scenario.inputs) {
    checkSignal(options.signal);
    try {
      const input = await inspectInput(declared, supplied[declared.id], options, ports);
      checkSignal(options.signal);
      result.inputs[declared.id] = input;
      result.evidence[declared.id] = input;
      if (declared.id === 'face-service') result.inputTokens['input.' + declared.id] = input.url;
      if (['momentum-baseline', 'scaling-baseline'].includes(declared.id)) result.inputTokens['input.' + declared.id] = '/work/inputs/' + declared.id;
    } catch (error) { checkSignal(options.signal); result.blocked.push(blockedReason(declared.id, error)); }
  }
  const profile = resolveConfiguredProfile(scenario.profile, options.portSettings);
  if (profile.bindGuestAddress) {
    try {
      const observed = inspectGuestAddress(options.guestAddress, (ports.networkInterfaces ?? os.networkInterfaces)(), profile.enginePort);
      result.evidence.guestAddress = observed; result.inputTokens.insecureEngine = observed.insecureEngine;
    } catch (error) { checkSignal(options.signal); result.blocked.push(blockedReason('guest-address', error)); }
  }
  checkSignal(options.signal);
  return result;
}

function imageIdentity(values, reference) {
  if (!nonempty(reference) || !Array.isArray(values) || values.length !== 1 || !/^sha256:[a-f0-9]{64}$/.test(values[0]?.Id)) throw new Error('Expected one image-inspect identity');
  const value = values[0];
  if (value.RepoDigests !== null && (!Array.isArray(value.RepoDigests) || value.RepoDigests.some(item => typeof item !== 'string' || !/^.+@sha256:[a-f0-9]{64}$/.test(item)))) throw new Error('Invalid image repository digests');
  return { reference, id: value.Id, repoDigests: value.RepoDigests ?? [] };
}

function engineImageIdentity(values, reference, expectedRevision) {
  const image = imageIdentity(values, reference);
  const revisions = values[0].Config?.Env?.filter(value => value.startsWith('KOZMOZOO_REVISION=')) ?? [];
  if (!nonempty(expectedRevision) || revisions.length !== 1 || revisions[0].slice('KOZMOZOO_REVISION='.length) !== expectedRevision) {
    throw new Error('Engine image revision absent or mismatched');
  }
  return { ...image, revision: expectedRevision };
}

async function inspectImages(references, options, ports = {}) {
  const io = ports.fs ?? fs, command = ports.command ?? runCommand;
  const result = { images: {}, blocked: [], commands: [] };
  const logDir = checkedPath(io, options.logDir, 'directory'), callId = identity(options.identity);
  absolute(options.cwd);
  if (!options.env || typeof options.env !== 'object' || Array.isArray(options.env) || Object.values(options.env).some(value => typeof value !== 'string')) throw new Error('Explicit CLI environment required');
  try {
    for (const kind of ['deno', 'browser', ...(references?.engine !== undefined ? ['engine'] : [])]) {
      checkSignal(options.signal);
      try {
        const reference = references?.[kind];
        if (!nonempty(reference) || reference.startsWith('-') || /[\0\r\n]/.test(reference)) throw new Error('Explicit image reference required');
        const prefix = path.join(logDir, `${callId}-${kind}`);
        let receipt;
        try {
          receipt = await command({ command: options.docker ?? 'docker', args: ['image', 'inspect', reference],
            cwd: options.cwd, env: { ...options.env }, stdout: prefix + '.stdout', stderr: prefix + '.stderr' },
          { signal: options.signal, timeoutMs: options.commandMs ?? 30000 }, ports);
        } catch (error) { if (error.result) result.commands.push({ ...error.result, imageKind: kind }); throw error; }
        result.commands.push({ ...receipt, imageKind: kind });
        requireCommand(receipt);
        const values = JSON.parse(io.readFileSync(receipt.stdout, 'utf8'));
        result.images[kind] = kind === 'engine' ? engineImageIdentity(values, reference, options.engineRevision) : imageIdentity(values, reference);
      } catch (error) { checkSignal(options.signal); result.blocked.push(blockedReason('image:' + kind, error)); }
    }
    checkSignal(options.signal);
    return result;
  } catch (error) {
    throw Object.assign(new Error(error.message ?? String(error)), { cause: error, inspection: result });
  }
}

function cleanReceipt(receipt) {
  return receipt?.status === 'PASS' && ['remaining', 'unresolved', 'unjoined'].every(key => Array.isArray(receipt.cleanup?.[key]) && receipt.cleanup[key].length === 0);
}

function validateCapability(record, browserId, minimum) {
  if (!cleanReceipt(record) || record.imageId !== browserId || !Number.isInteger(record.nodeMajor) || record.nodeMajor < minimum ||
      record.webSocket !== true || record.chromium?.executable !== true) throw new Error('Matching observed browser capability receipt required');
  absolute(record.chromium.path);
}

function validateBuild(record, expected, io) {
  if (!cleanReceipt(record) || !digest(record.sourceIdentity) || record.sourceRoot !== expected.sourceRoot ||
      record.assets !== expected.assets || record.denoCache !== expected.denoCache || !Array.isArray(record.outputs) || !record.outputs.length ||
      !Array.isArray(record.jobs) || record.jobs.some(job => job.code !== 0 || job.signal || job.error) ||
      !['deps', 'setup', 'build'].every(role => record.jobs.some(job => job.role === role && job.code === 0))) throw new Error('Matching successful build receipt required');
  checkedPath(io, record.sourceRoot, 'directory'); checkedPath(io, record.assets, 'directory'); checkedPath(io, record.denoCache, 'directory');
  const paths = new Set();
  for (const output of record.outputs) {
    if (!within(record.assets, absolute(output.path)) || paths.has(output.path) || !digest(output.sha256)) throw new Error('Invalid build output path/identity');
    paths.add(output.path);
    const observed = readMeasured(io, output.path).observation;
    if (observed.sha256 !== output.sha256 || observed.bytes !== output.bytes) throw new Error('Built output byte identity mismatch');
  }
  for (const name of clientEntries) if (!paths.has(path.join(record.assets, name))) throw new Error(`Missing client entry receipt: ${name}`);
  return { sourceRoot: record.sourceRoot, sourceIdentity: record.sourceIdentity, outputs: record.outputs };
}

function validateInputEvidence(declared, input, io) {
  if (!input || !nonempty(input.provenance)) throw new Error('Validated scenario input evidence required');
  if (input.referenceCommit !== undefined && declared.referenceCommit && input.referenceCommit !== declared.referenceCommit) throw new Error('Reference commit mismatch');
  const type = { 'face-service': 'url', 'face-fixtures': 'directory', 'scaling-baseline': 'directory',
    'private-video': 'file', 'momentum-baseline': 'file', 'baseline-tree': 'tree' }[declared.id];
  if (!type || input.type !== type) throw new Error('Scenario input type mismatch');
  if (type === 'url') {
    if (serviceBase(input.url) !== input.url || input.supplied?.model !== declared.model || input.supplied?.version !== declared.version ||
        input.observed?.status !== 200 || input.observed.model_ready !== true || input.observed.model !== declared.model) throw new Error('Validated service observation required');
    return;
  }
  const files = type === 'file' ? [input] : input.files;
  if (type !== 'file') checkedPath(io, input.path, 'directory');
  if (!Array.isArray(files) || !files.length) throw new Error('Input file identities required');
  if (declared.id === 'face-fixtures') {
    if (input.approved !== true) throw new Error('Explicit caller approval required');
    const names = approvedNames(input.approvedFiles);
    if (files.length !== names.length || !names.every(name => files.some(file => file.name === name && file.path === path.join(input.path, name)))) throw new Error('Approved file identities mismatch');
  }
  if (declared.id === 'scaling-baseline' && !declared.files.every(name => files.some(file => file.path === path.join(input.path, name)))) throw new Error('Missing scaling baseline file');
  if (declared.id === 'baseline-tree') inspectTree(io, input.path);
  for (const file of files) {
    if (!within(input.path, absolute(file.path))) throw new Error('Input observation outside supplied root');
    const measured = readMeasured(io, file.path), observed = measured.observation;
    if (observed.sha256 !== file.sha256 || observed.bytes !== file.bytes) throw new Error('Input changed after inspection');
    if (declared.id === 'private-video' && (observed.sha256 !== declared.sha256 || observed.bytes !== declared.bytes)) throw new Error('Private video byte length/SHA-256 mismatch');
    if (declared.id === 'momentum-baseline') validateMomentum(inputJson(measured.bytes));
    if (declared.id === 'scaling-baseline') validateScaling(inputJson(measured.bytes));
  }
}

// Node 22 close invalidates pending listen's generation, including DNS lookup.
// Join the close callback even after bind failure/abort; no early Promise.race.
async function probePort(claim, options = {}, ports = {}) {
  checkSignal(options.signal);
  if (!Number.isInteger(claim.port) || claim.port < 1 || claim.port > 65535) throw new Error('Invalid claimed port');
  const scope = deadline(options.signal, options.probeMs ?? 5000, ports.timers);
  const timers = ports.timers ?? { setTimeout, clearTimeout };
  const observation = { ...claim, host: '0.0.0.0', listening: false, closed: false, errors: [] };
  try {
    await new Promise((resolve, reject) => {
      const server = (ports.createServer ?? net.createServer)();
      let closing = false, joinTimer;
      function onConnection(socket) { socket.destroy(); }
      function onError(error) { observation.errors.push({ code: error.code, message: error.message }); close(); }
      function onListening() { observation.listening = true; close(); }
      function close() {
        if (closing) return;
        closing = true;
        joinTimer = timers.setTimeout(() => {
          observation.errors.push({ message: 'Port probe close was not joined' });
          // Keep event handlers until the outstanding close callback arrives.
          reject(Object.assign(new Error('Port probe close was not joined'), { observation }));
        }, options.probeMs ?? 5000);
        server.close(error => {
          timers.clearTimeout(joinTimer);
          // ERR_SERVER_NOT_RUNNING is the documented callback after failed or pending bind.
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') observation.errors.push({ code: error.code, message: error.message });
          observation.closed = !server.listening;
          scope.signal.removeEventListener('abort', close);
          server.removeListener('listening', onListening); server.removeListener('error', onError); server.removeListener('connection', onConnection);
          if (!observation.closed) reject(Object.assign(new Error('Port probe listener did not close'), { observation })); else resolve();
        });
      }
      server.on('error', onError); server.on('listening', onListening); server.on('connection', onConnection);
      scope.signal.addEventListener('abort', close, { once: true });
      try {
        if (scope.signal.aborted) close();
        else server.listen({ host: '0.0.0.0', port: claim.port, exclusive: true });
      } catch (error) { onError(error); }
    });
    if (scope.signal.aborted) throw Object.assign(new Error(String(scope.signal.reason?.message ?? scope.signal.reason)), { observation });
    if (observation.errors.length || !observation.listening) throw Object.assign(new Error('Port unavailable: ' + JSON.stringify(observation.errors)), { observation });
    return observation;
  } finally { scope.close(); }
}

function inspectDisk(io, root, freeBytes) {
  const parent = checkedPath(io, path.dirname(absolute(root)), 'directory');
  rejectSymlinkAncestors(io, root);
  if (exists(io, root)) throw new Error('Existing scenario directory preserved');
  const stat = io.statfsSync(parent, { bigint: true });
  if (stat.type === 0x01021994n || stat.type === 0x858458f6n) throw new Error('Scenario parent is RAM-backed tmpfs/ramfs');
  const available = stat.bavail * stat.bsize;
  if (!Number.isSafeInteger(freeBytes) || freeBytes < 0 || available < BigInt(freeBytes)) throw new Error('Insufficient scenario disk space');
  return { parent, filesystemType: stat.type.toString(), freeBytes: available.toString(), requiredBytes: freeBytes };
}

function inspectSetup(step, metadata, io) {
  function source(value, type) { return checkedPath(io, resolveContainerPath(metadata.mounts, value), type); }
  function destination(value) { return resolveContainerPath(metadata.mounts, value, { write: true, root: metadata.layout.root }); }
  if (step.kind === 'copy-file') { source(step.source, 'file'); destination(step.destination); }
  else if (step.kind === 'browser-fixtures') {
    source(step.fixturesDir, 'directory'); destination(step.outputDir); destination(step.runtimeDir);
  } else if (step.kind === 'mkdir') destination(step.path);
  else if (step.kind === 'approved-face-copy') destination(step.destination);
  else if (step.kind === 'private-video') {
    const root = source('/work/tests/fixtures', 'directory');
    destination('/work/runtime/fixtures');
    if (step.fixtureName !== 'e2e-media-real.mp4') throw new Error('Private fixture name mismatch');
    for (const entry of io.readdirSync(root, { withFileTypes: true })) {
      if (entry.name === step.fixtureName || entry.isSymbolicLink()) throw new Error('Private fixture collision or stock symlink');
      if (entry.isFile()) checkedPath(io, path.join(root, entry.name), 'file');
    }
  } else throw new Error('Unknown setup prerequisite');
}

function createPreflightAdapter(options, ports = {}) {
  const io = ports.fs ?? fs;
  let observations = {};
  async function preflight(plan, { signal } = {}) {
    checkSignal(signal);
    const blocked = [], metadata = plan.filesystem;
    observations = { ports: [], mounts: [], builds: {}, images: options.imageInspection, capability: options.capability };
    async function inspect(id, action) {
      checkSignal(signal);
      try { return await action(); }
      catch (error) {
        if (error.observation) observations.ports.push(error.observation);
        checkSignal(signal); blocked.push(blockedReason(id, error));
      }
    }
    for (const kind of ['deno', 'browser', ...(options.imageInspection?.images?.engine || metadata.engineArtifact ? ['engine'] : [])]) await inspect('image:' + kind, () => {
      const evidence = options.imageInspection, image = evidence?.images?.[kind];
      if (!image || !Array.isArray(evidence.blocked) || evidence.blocked.length || !Array.isArray(evidence.commands)) throw new Error('Successful image inspection evidence required');
      imageIdentity([{ Id: image.id, RepoDigests: image.repoDigests }], image.reference);
      const receipt = evidence.commands.find(item => item.imageKind === kind);
      if (!receipt || receipt.args?.join('\0') !== ['image', 'inspect', image.reference].join('\0')) throw new Error('Missing image command receipt');
      requireCommand(receipt);
      if (kind === 'engine') {
        if (!nonempty(options.engineRevision) || image.revision !== options.engineRevision ||
            metadata.engineArtifact?.id !== image.id || metadata.engineArtifact?.revision !== image.revision ||
            plan.requirements.inputs.some(input => input.id === 'baseline-tree')) throw new Error('Artifact engine identity/revision mismatch');
        for (const spec of metadata.specs.filter(item => item.role === 'engine')) validateArtifactEngine(spec, image, metadata, plan.profile);
      }
      for (const spec of metadata.specs.filter(item => item.imageKind === kind)) if (spec.image !== image.id) throw new Error('Materialized image must match inspected immutable ID');
    });
    await inspect('browser-capability', () => validateCapability(options.capability, options.imageInspection?.images?.browser?.id, plan.requirements.nodeMajor));
    await inspect('scenario-disk', () => { observations.disk = inspectDisk(io, metadata.layout.root, plan.requirements.freeBytes); });
    const mounts = [...metadata.mounts, ...metadata.specs.flatMap(spec => spec.mounts)];
    const seen = new Set();
    for (const mount of mounts) {
      const key = JSON.stringify(mount);
      if (seen.has(key)) continue;
      seen.add(key);
      await inspect('mount:' + mount.target, () => {
        if (mount.readOnly) observations.mounts.push({ target: mount.target, path: checkedPath(io, mount.source, mount.type), type: mount.type });
        else {
          if (!within(metadata.layout.root, absolute(mount.source))) throw new Error('Writable mount outside owned scenario area');
          rejectSymlinkAncestors(io, mount.source);
        }
      });
    }
    for (const [name, target, sourceRoot] of [['candidate', '/work', metadata.layout.sourceRoot],
      ...(plan.requirements.inputs.some(item => item.id === 'baseline-tree') ? [['baseline', '/engine', metadata.inputs['baseline-tree']?.path]] : [])]) {
      await inspect('build:' + name, () => {
        const expected = { sourceRoot, assets: resolveContainerPath(metadata.mounts, target + '/client-solid-dist'), denoCache: resolveContainerPath(metadata.mounts, target + '/.deno') };
        observations.builds[name] = validateBuild(options.builds?.[name], expected, io);
        for (const file of staticFiles) checkedPath(io, resolveContainerPath(metadata.mounts, target + '/' + file), 'file');
      });
    }
    for (const step of plan.setup.beforeServices) await inspect('setup:' + step.kind, () => inspectSetup(step, metadata, io));
    for (const directory of metadata.directories) await inspect('output:' + directory, () => resolveContainerPath(metadata.mounts, directory, { write: true, root: metadata.layout.root }));
    // Inputs are validated before compilation; recheck their evidence, without
    // inferring approval or contacting unrelated services at this stage.
    for (const declared of plan.requirements.inputs) await inspect('input:' + declared.id, () => validateInputEvidence(declared, metadata.inputs[declared.id], io));
    if (plan.requirements.verifiedGuestAddress) await inspect('guest-address', () => {
      const observed = inspectGuestAddress(options.guestAddress, (ports.networkInterfaces ?? os.networkInterfaces)(), plan.profile.enginePort);
      if (observed.insecureEngine !== plan.tokens.insecureEngine) throw new Error('Compiled guest address mismatch');
      observations.guestAddress = observed;
    });
    for (const claim of plan.portClaims) await inspect('port:' + claim.port, async () => {
      observations.ports.push(await probePort(claim, { signal, probeMs: options.probeMs }, ports));
    });
    checkSignal(signal);
    observations.blocked = blocked;
    return blocked;
  }
  function diagnostics() { return observations; }
  return { preflight, diagnostics };
}

module.exports = { scalingKeys, rectKeys, clientEntries, staticFiles, nonempty, sha256, digest, blockedReason, inputJson, validateMomentum,
  checkedPath, readMeasured, validateScaling, inspectTree, approvedNames, serviceBase, inspectInput, inspectGuestAddress,
  inspectScenarioInputs, imageIdentity, engineImageIdentity, inspectImages, cleanReceipt, validateCapability, validateBuild, validateInputEvidence, probePort, inspectDisk, inspectSetup, createPreflightAdapter };
