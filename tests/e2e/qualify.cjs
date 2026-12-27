// Canonical sequential qualification entry. Importing this module performs no IO.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const registry = require('./registry.cjs');
const source = require('./qualification-source.cjs');
const build = require('./qualification-build.cjs');
const prerequisites = require('./qualification-prerequisites.cjs');
const materialize = require('./qualification-materialize.cjs');
const { compileProfile } = require('./qualification-profile.cjs');
const { createProcessAdapter } = require('./qualification-process.cjs');
const { runOwnedScenario, qualificationResult, failure, checkSignal } = require('./qualification-stack.cjs');

const scalarOptions = { '--source-root': 'sourceRoot', '--source-manifest': 'sourceManifest', '--inputs': 'inputsFile',
  '--run-root': 'runRoot', '--run-id': 'runId', '--deno-image': 'denoImage', '--browser-image': 'browserImage',
  '--guest-address': 'guestAddress', '--guest-uuid': 'guestUuid', '--deno-cache': 'denoCache',
  '--engine-image': 'engineImage', '--engine-revision': 'engineRevision', ...registry.portOptions };
const environmentNames = ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'TZ'];

function cliEnvironment(environment) {
  return Object.fromEntries(environmentNames.filter(name => typeof environment[name] === 'string').map(name => [name, environment[name]]));
}

function parseArguments(args) {
  const options = {}, selectors = [], seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i], key = Object.hasOwn(scalarOptions, arg) ? scalarOptions[arg] : undefined;
    if (key || arg === '--group' || arg === '--scenario') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      if (arg !== '--scenario' && seen.has(arg)) throw new Error(`Duplicate option: ${arg}`);
      seen.add(arg);
      if (Object.hasOwn(registry.portOptions, arg)) (options.portSettings ??= {})[key] = registry.parsePort(value);
      else if (key) options[key] = value; else selectors.push(arg, value);
    } else selectors.push(arg);
  }
  Object.assign(options, registry.parseSelectors(selectors));
  validateEngineOptions(options);
  if (options.runId) materialize.identity(options.runId);
  return options;
}

function validateEngineOptions(options) {
  if ((options.engineImage !== undefined) !== (options.engineRevision !== undefined) ||
      (options.engineImage !== undefined && (!prerequisites.nonempty(options.engineImage) || !prerequisites.nonempty(options.engineRevision)))) {
    throw new Error('--engine-image and --engine-revision must be supplied together');
  }
}

function runOptions(parsed, context = process) {
  validateEngineOptions(parsed);
  const sourceRoot = materialize.absolute(parsed.sourceRoot ?? path.resolve(__dirname, '../..'));
  const runId = materialize.identity(parsed.runId ?? 'qualification-' + randomUUID());
  return { ...parsed, sourceRoot, runId, portSettings: parsed.portSettings ?? {},
    ...(parsed.denoCache !== undefined ? { denoCache: materialize.absolute(parsed.denoCache) } : {}),
    runRoot: materialize.absolute(parsed.runRoot ?? path.join(sourceRoot, 'runtime/browser-qualification', runId)),
    cwd: sourceRoot, env: cliEnvironment(context.env), user: `${context.getuid()}:${context.getgid()}`,
    nodeMajor: Number(context.versions.node.split('.')[0]),
    images: { deno: parsed.denoImage ?? 'denoland/deno:latest', browser: parsed.browserImage ?? 'mcr.microsoft.com/playwright:v1.49.1-noble',
      ...(parsed.engineImage !== undefined ? { engine: parsed.engineImage } : {}) } };
}

function allocateRun(options, io = fs) {
  const root = materialize.absolute(options.runRoot);
  if (root.split('/').includes('Documents')) throw new Error('Run output cannot be under Documents');
  if (materialize.within(root, options.sourceRoot)) throw new Error('Run root cannot contain source');
  materialize.rejectSymlinkAncestors(io, root);
  let ancestor = path.dirname(root);
  for (;;) {
    try { prerequisites.checkedPath(io, ancestor, 'directory'); break; }
    catch (error) { if (error.code !== 'ENOENT' || ancestor === path.dirname(ancestor)) throw error; ancestor = path.dirname(ancestor); }
  }
  const disk = io.statfsSync(ancestor, { bigint: true });
  if ([0x01021994n, 0x858458f6n].includes(disk.type)) throw new Error('Run parent is RAM-backed tmpfs/ramfs');
  io.mkdirSync(path.dirname(root), { recursive: true });
  materialize.rejectSymlinkAncestors(io, root);
  io.mkdirSync(root, { recursive: false });
  try {
    for (const child of ['logs', 'preparations', 'scenarios', 'receipts']) io.mkdirSync(path.join(root, child));
  } catch (error) { throw Object.assign(error, { ownedRunRoot: root }); }
  return root;
}

function readInputs(filename, io = fs) {
  if (!filename) return {};
  const value = source.readArtifact(filename, io);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Inputs must be a JSON object keyed by input ID');
  return value;
}

function writeJson(filename, value, io = fs) {
  io.writeFileSync(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

function readRunnerInventory(root, io = fs) {
  // The registry reader opens every census source. Classify names/types first so
  // even listing an unknown tree cannot open credentials or follow symlinks.
  function inspect(directory) {
    for (const entry of io.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name === '.shots') continue;
      if (build.credentialPart(entry.name)) throw new Error('Credential entry in browser inventory');
      if (entry.isDirectory()) inspect(path.join(directory, entry.name));
      else if (!entry.isFile()) throw new Error('Unsupported browser inventory entry');
    }
  }
  prerequisites.checkedPath(io, root, 'directory');
  inspect(root);
  return registry.readInventory(root);
}

function listing(selection, cases = registry.scenarioModes()) {
  function describe(item) { return { id: item.id, mode: item.mode, profile: item.profile, inputs: item.inputs, assertions: item.assertions }; }
  return { group: selection.group, partial: selection.partial,
    selected: selection.selected.map(describe),
    unselected: selection.unselected.map(id => describe(cases.find(item => item.id === id))) };
}

function blockedReceipt(scenario, reason, evidence = {}) {
  return { id: scenario.id, mode: scenario.mode, status: 'BLOCKED', assertions: scenario.assertions,
    sourceIdentity: null, baselineIdentity: null, inputs: {}, images: {}, evidence: {}, process: null, prerequisites: null,
    blocked: [{ id: 'qualification', reason }], failures: [], ...evidence };
}

function unresolvedLifetime(receipt) {
  return Boolean(receipt?.remaining?.length || receipt?.unresolvedAcquisitions?.length ||
    Object.values(receipt?.cleanup ?? {}).some(items => items.length > 0) ||
    receipt?.process?.remaining?.length || receipt?.process?.acquisitions?.some(item => item.status === 'unresolved') ||
    [...(receipt?.commands ?? []), ...(receipt?.process?.commands ?? [])].some(command => command.closed === false) ||
    receipt?.prerequisites?.ports?.some(port => port.closed === false));
}

function composeAdapters(processAdapter, setup, preflight) {
  return { create: processAdapter.create, start: processAdapter.start, wait: processAdapter.wait, ready: processAdapter.ready,
    epoch: processAdapter.epoch, restart: processAdapter.restart, collect: processAdapter.collect, remove: processAdapter.remove,
    readRestart: processAdapter.readRestart, acknowledgeRestart: processAdapter.acknowledgeRestart, waitTick: processAdapter.waitTick,
    diagnostics: processAdapter.diagnostics, prepare: setup.prepare, afterReady: setup.afterReady, preflight: preflight.preflight };
}

function operationPorts(overrides = {}) {
  return { allocateRun, readInputs, writeJson, discoverSource: source.discoverSource, sourceCoverage: source.sourceCoverage,
    unchangedSource: source.unchangedSource, inspectScenarioInputs: prerequisites.inspectScenarioInputs,
    inspectImages: prerequisites.inspectImages, buildTree: build.buildTree, probeBrowserImage: build.probeBrowserImage,
    compileProfile, discoverSourceBindings: materialize.discoverSourceBindings, materializeProfile: materialize.materializeProfile,
    createProcessAdapter, createSetupAdapter: materialize.createSetupAdapter, createPreflightAdapter: prerequisites.createPreflightAdapter,
    runOwnedScenario, ...overrides };
}

function summaryMarkdown(summary) {
  const escape = value => String(value).replace(/[^\x20-\x7e]/g, ' ').replace(/\|/g, '\\|');
  return `# Browser qualification\n\n${escape(summary.status)} - ${escape(summary.localTime)}\n\n` +
    '| # | Scenario | Mode | Result | Receipt |\n|---|---|---|---|---|\n' +
    summary.receipts.map((item, index) => `| ${index + 1} | ${escape(item.id)} | ${escape(item.mode)} | ${item.status} | [JSON](${item.receiptPath ?? 'summary.json'}) |`).join('\n') +
    `\n\nRun failures: ${summary.failures.length}. Unselected modes: ${summary.unselected.length}.\n[Full identity, diagnostics and logs](summary.json)\n`;
}

async function executeScenario(scenario, validated, candidate, baseline, inspection, capability, options, ordinal, ops, ports) {
  const io = ports.fs ?? fs, suffix = String(ordinal).padStart(4, '0');
  let processAdapter, preflight, plan, receipt;
  try {
    checkSignal(options.signal);
    ops.sourceCoverage(candidate.source.sourceRoot, candidate.source.files, io);
    if (baseline) ops.sourceCoverage(baseline.source.sourceRoot, baseline.source.files, io);
    const fragment = ops.compileProfile(scenario, validated.inputTokens, options.portSettings);
    plan = ops.materializeProfile(fragment, { sourceRoot: candidate.source.sourceRoot,
      bindings: ops.discoverSourceBindings(candidate.source.sourceRoot, '/work', io), assets: candidate.build.assets, denoCache: candidate.build.denoCache,
      baseline: baseline && { sourceRoot: baseline.source.sourceRoot, bindings: ops.discoverSourceBindings(baseline.source.sourceRoot, '/engine', io),
        assets: baseline.build.assets, denoCache: baseline.build.denoCache },
      scenarioRoot: path.join(options.runRoot, 'scenarios', suffix), identity: `${options.runId}-scenario-${suffix}`,
      user: options.user, inputs: validated.inputs, engineArtifact: inspection.images.engine,
      images: Object.fromEntries(Object.entries(inspection.images).map(([kind, value]) => [kind, value.id])) });
    processAdapter = ops.createProcessAdapter({ cwd: options.cwd, env: options.env, restartDirectory: plan.filesystem.layout.restartDirectory }, ports);
    const setup = ops.createSetupAdapter({}, ports);
    preflight = ops.createPreflightAdapter({ imageInspection: inspection, capability,
      builds: { candidate: candidate.build, baseline: baseline?.build }, guestAddress: options.guestAddress,
      engineRevision: options.engineRevision }, ports);
    receipt = await ops.runOwnedScenario(plan, composeAdapters(processAdapter, setup, preflight), { signal: options.signal });
  } catch (error) { receipt = { id: scenario.id, mode: scenario.mode, status: 'FAIL', failures: [failure('scenario-composition', error)] }; }
  for (const [key, adapter] of [['process', processAdapter], ['prerequisites', preflight]]) {
    if (adapter) {
      try { receipt[key] = adapter.diagnostics(); }
      catch (error) { receipt.failures.push(failure(key + '-diagnostics', error)); receipt.status = 'FAIL'; receipt.remaining = [...(receipt.remaining ?? []), 'unknown-' + key + '-lifetime']; }
    }
  }
  if (unresolvedLifetime(receipt)) receipt.status = 'FAIL';
  return { ...receipt, assertions: scenario.assertions, sourceIdentity: candidate.source.sourceIdentity,
    baselineIdentity: baseline?.source.sourceIdentity ?? null, inputs: validated.evidence, images: inspection.images,
    portSettings: options.portSettings ?? {}, evidence: plan ? plan.filesystem.layout.directories : {} };
}

async function runQualification(options, selection, ports = {}) {
  const io = ports.fs ?? fs, ops = operationPorts(ports.operations), receipts = new Map(), inspected = new Map(), trees = new Map();
  const failures = [], preparations = [], sources = [];
  let root, unsafe = false, inspection, capability, candidate, supplied = {}, serial = 0, stopReason = 'Shared prerequisite unavailable';
  function recordFailure(stage, error) { failures.push(failure(stage, error)); }
  function savePreparation(kind, receipt) {
    const record = { kind, ...receipt }, filename = `preparation-${String(++serial).padStart(4, '0')}.json`;
    preparations.push({ ...record, receiptPath: 'receipts/' + filename });
    if (unresolvedLifetime(receipt)) unsafe = true;
    try { ops.writeJson(path.join(root, 'receipts', filename), record, io); }
    catch (error) { recordFailure('preparation-receipt', error); throw error; }
  }
  function saveScenario(scenario, receipt) {
    const ordinal = selection.selected.indexOf(scenario) + 1;
    if (receipt.status === 'BLOCKED') {
      receipt.sourceIdentity ??= candidate?.source.sourceIdentity ?? null;
      receipt.images = inspection?.images ?? receipt.images;
      receipt.inputs = inspected.get(scenario.id)?.evidence ?? receipt.inputs;
    }
    receipt.receiptPath = `receipts/scenario-${String(ordinal).padStart(4, '0')}.json`;
    receipts.set(scenario.id, receipt);
    try { ops.writeJson(path.join(root, receipt.receiptPath), receipt, io); }
    catch (error) { recordFailure('scenario-receipt', error); throw error; }
  }
  function commandOptions(label, signal = options.signal) {
    return { cwd: options.cwd, env: options.env, logDir: path.join(root, 'logs'), identity: `${options.runId}-${label}`, signal };
  }
  async function discoverTree(sourceRoot, sourceManifest, label) {
    const descriptor = await ops.discoverSource({ ...commandOptions(label), sourceRoot, sourceManifest }, ports);
    savePreparation(label, descriptor);
    checkSignal(options.signal);
    if (descriptor.status !== 'PASS') throw new Error(`${label}: source discovery blocked`);
    const previous = trees.get(descriptor.sourceRoot);
    if (previous) {
      if (!ops.unchangedSource(previous.source, descriptor)) throw new Error('Conflicting descriptors for the same source root');
      return previous;
    }
    const tree = { source: descriptor, sourceManifest, label, build: null };
    trees.set(descriptor.sourceRoot, tree);
    sources.push(descriptor);
    return tree;
  }
  async function prepareTree(tree, label) {
    if (tree.build) return tree.build;
    checkSignal(options.signal);
    if (unsafe) throw new Error('Unresolved preparation lifetime');
    tree.build = await ops.buildTree(tree.source, { ...commandOptions(label), preparationRoot: path.join(root, 'preparations', label),
      identity: `${options.runId}-${label}`, user: options.user, images: inspection.images,
      ...(tree === candidate && options.denoCache !== undefined ? { denoCache: options.denoCache, runRoot: root } : {}) }, ports);
    savePreparation(label, tree.build);
    return tree.build;
  }
  try {
    checkSignal(options.signal);
    root = ops.allocateRun(options, io);
    if (!Number.isInteger(options.nodeMajor) || options.nodeMajor < 22) throw new Error('Runner requires Node >=22');
    supplied = ops.readInputs(options.inputsFile, io);
    for (const scenario of selection.selected) {
      checkSignal(options.signal);
      if (options.images.engine && scenario.inputs.some(input => input.id === 'baseline-tree')) {
        saveScenario(scenario, blockedReceipt(scenario, 'Artifact engine cannot use a historical baseline-tree'));
        continue;
      }
      const validated = await ops.inspectScenarioInputs(scenario, supplied, { signal: options.signal, guestAddress: options.guestAddress, portSettings: options.portSettings }, ports);
      inspected.set(scenario.id, validated);
      checkSignal(options.signal);
      if (validated.blocked.length) saveScenario(scenario, blockedReceipt(scenario, 'Missing or invalid scenario input', { blocked: validated.blocked, inputs: validated.evidence }));
    }
    const eligible = selection.selected.filter(scenario => !receipts.has(scenario.id));
    if (eligible.length) {
      candidate = await discoverTree(options.sourceRoot, options.sourceManifest, 'candidate-source');
      if (unsafe) throw new Error('Unresolved source discovery command');
      try { inspection = await ops.inspectImages(options.images, { ...commandOptions('images'), engineRevision: options.engineRevision }, ports); }
      catch (error) { if (error.inspection) { inspection = error.inspection; savePreparation('images', inspection); } throw error; }
      savePreparation('images', inspection);
      checkSignal(options.signal);
      if (unsafe || inspection.blocked.length) throw new Error('Image prerequisite blocked or unresolved');
      await prepareTree(candidate, 'candidate-build');
      if (candidate.build.status !== 'PASS' || unsafe) throw new Error('Candidate build prerequisite failed');
      checkSignal(options.signal);
      capability = await ops.probeBrowserImage(candidate.source.sourceRoot, { ...commandOptions('capability'),
        preparationRoot: path.join(root, 'preparations/capability'), identity: `${options.runId}-capability`, user: options.user, images: inspection.images }, ports);
      savePreparation('capability', capability);
      checkSignal(options.signal);
      if (capability.status !== 'PASS' || unsafe) throw new Error('Browser capability prerequisite blocked');
      // Baseline input is shared by ID. Inspect its manifest only for eligible users.
      let baseline, baselineFailure;
      const baselineUsers = eligible.filter(scenario => scenario.inputs.some(input => input.id === 'baseline-tree'));
      if (baselineUsers.length) {
        try {
          const input = inspected.get(baselineUsers[0].id).inputs['baseline-tree'];
          baseline = await discoverTree(input.path, supplied['baseline-tree']?.sourceManifest, 'baseline-source');
          await prepareTree(baseline, 'baseline-build');
          if (baseline.build.status !== 'PASS') throw new Error('Baseline build prerequisite failed');
        } catch (error) { baselineFailure = error.message; }
      }
      for (const scenario of eligible) {
        checkSignal(options.signal);
        if (unsafe) { saveScenario(scenario, blockedReceipt(scenario, 'Earlier unresolved lifetime prevents acquisition')); continue; }
        const needsBaseline = scenario.inputs.some(input => input.id === 'baseline-tree');
        if (needsBaseline && baselineFailure) { saveScenario(scenario, blockedReceipt(scenario, baselineFailure, { inputs: inspected.get(scenario.id).evidence })); continue; }
        const receipt = await executeScenario(scenario, inspected.get(scenario.id), candidate, needsBaseline ? baseline : null,
          inspection, capability, options, selection.selected.indexOf(scenario) + 1, ops, ports);
        if (unresolvedLifetime(receipt)) unsafe = true;
        saveScenario(scenario, receipt);
      }
    }
  } catch (error) {
    root ??= error.ownedRunRoot;
    stopReason = options.signal?.aborted ? 'Qualification interrupted' : error.message;
    recordFailure('qualification', error);
  } finally {
    // These bounded identity observations acquire no container/service. Preserve
    // scenario outcomes; post-run drift is a separate run failure.
    for (const tree of trees.values()) {
      try {
        const after = await ops.discoverSource({ ...commandOptions(tree.label + '-after', null), sourceRoot: tree.source.sourceRoot, sourceManifest: tree.sourceManifest }, ports);
        savePreparation(tree.label + '-after', after);
        if (!ops.unchangedSource(tree.source, after)) throw new Error(`Source drift: ${tree.source.sourceRoot}`);
      } catch (error) { recordFailure('source-stability', error); }
    }
    for (const scenario of selection.selected) {
      if (!receipts.has(scenario.id)) {
        const receipt = blockedReceipt(scenario, options.signal?.aborted ? 'Qualification interrupted' : stopReason,
          { inputs: inspected.get(scenario.id)?.evidence ?? {} });
        try { if (root) saveScenario(scenario, receipt); else receipts.set(scenario.id, receipt); }
        catch (error) { recordFailure('scenario-receipt', error); }
      }
    }
  }
  const now = (ports.now ?? (() => new Date()))();
  const summary = { ...qualificationResult(selection, selection.selected.map(scenario => receipts.get(scenario.id))),
    runId: options.runId, runRoot: root ?? null, portSettings: options.portSettings ?? {}, timestamp: now.toISOString(), localTime: now.toString(),
    interrupted: Boolean(options.signal?.aborted), failures, sources, preparations, images: inspection?.images ?? {},
    guest: { uuid: options.guestUuid ?? null, uuidVerification: options.guestUuid ? 'caller-supplied' : 'absent-unverified', address: options.guestAddress ?? null } };
  function markRunFailure() { if (failures.length || summary.interrupted || unsafe) { summary.status = 'FAIL'; summary.exitCode = 1; } }
  markRunFailure();
  if (root) {
    // Try both outputs independently. An unwritable/partial receipt is itself a
    // failure, reported to the caller even when no durable file can be written.
    try { io.writeFileSync(path.join(root, 'summary.md'), summaryMarkdown(summary), { flag: 'wx' }); }
    catch (error) { recordFailure('summary-markdown', error); markRunFailure(); }
    try { ops.writeJson(path.join(root, 'summary.json'), summary, io); }
    catch (error) { recordFailure('summary-json', error); markRunFailure(); }
  }
  return summary;
}

async function qualificationMain(args, ports = {}) {
  const context = ports.process ?? process, output = ports.output ?? console.log, errors = ports.error ?? console.error;
  let controller, interrupt;
  try {
    const parsed = parseArguments(args), sourceRoot = materialize.absolute(parsed.sourceRoot ?? path.resolve(__dirname, '../..'));
    const inventory = (ports.readInventory ?? readRunnerInventory)(path.join(sourceRoot, 'tests/e2e'));
    const problems = (ports.validateRegistry ?? registry.validateRegistry)(inventory);
    const selection = registry.selectScenarios(parsed);
    if (problems.length) throw new Error(problems.join('\n'));
    if (parsed.list || parsed.checkInventory) {
      output(JSON.stringify({ inventory: 'PASS', ...(parsed.list ? listing(selection) : {}) }, null, 2));
      context.exitCode = 0;
      return;
    }
    const options = runOptions(parsed, context);
    controller = new AbortController();
    interrupt = () => controller.abort(new Error('Qualification interrupted'));
    context.on('SIGINT', interrupt); context.on('SIGTERM', interrupt);
    const summary = await (ports.runQualification ?? runQualification)({ ...options, signal: controller.signal }, selection, ports);
    output(JSON.stringify({ status: summary.status, runRoot: summary.runRoot, failures: summary.failures }));
    context.exitCode = summary.exitCode;
  } catch (error) { errors(error.message ?? String(error)); context.exitCode = 1; }
  finally {
    if (interrupt) { context.removeListener('SIGINT', interrupt); context.removeListener('SIGTERM', interrupt); }
  }
}

if (require.main === module) qualificationMain(process.argv.slice(2));
module.exports = { scalarOptions, environmentNames, cliEnvironment, parseArguments, runOptions, allocateRun, readInputs, writeJson,
  readRunnerInventory, listing, blockedReceipt, unresolvedLifetime, composeAdapters, operationPorts, summaryMarkdown, executeScenario, runQualification, qualificationMain, validateEngineOptions };
