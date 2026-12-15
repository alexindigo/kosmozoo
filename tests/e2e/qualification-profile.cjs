// Pure compilation only. These fragments are NOT executable OwnedStack plans:
// the runner must first validate prerequisites, allocate exclusive disk paths,
// bind shared writable shadows/build assets and materialize container specs.
const { resolveConfiguredProfile } = require('./registry.cjs');
const { scenarioEnvironment } = require('./qualification-stack.cjs');

const paths = Object.freeze({ runtime: '/work/runtime', evidence: '/work/evidence',
  fixtures: '/work/tests/fixtures', generatedFixtures: '/work/runtime/fixtures',
  mutable: '/work/tests/.tmp-mutable', comfy: '/work/tests/.tmp-comfy',
  faces: '/work/runtime/faces', restart: '/work/runtime/restart',
  state: '/work/runtime/state', cache: '/work/runtime/cache', emptyPlugins: '/work/runtime/no-plugins' });

function origin(port) { return `http://127.0.0.1:${port}`; }

function denoSpec(role, script, args = [], options = {}) {
  return { role, imageKind: 'deno', entrypoint: 'deno',
    args: ['run', '--frozen', '--cached-only', '--allow-all', script, ...args],
    env: {}, ready: [], caps: { memory: '4g', memorySwap: '4g', pids: 256, cpus: 2 }, ...options };
}

function httpProbe(url, headers = {}) { return { url, status: 200, headers }; }

function primaryFakePort(profile) {
  return profile.receipts || profile.archiveZip ? profile.upstreamPort : profile.primaryPort;
}

function portClaims(profile, scenario) {
  const claims = [];
  function add(port, owner) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port for ${owner}: ${port}`);
    const existing = claims.find(claim => claim.port === port);
    if (existing) throw new Error(`Port ${port} shared by ${existing.owner} and ${owner}`);
    claims.push({ port, owner });
  }
  if (profile.engine !== false) add(profile.enginePort, 'engine');
  if (profile.primaryBulk != null) {
    add(primaryFakePort(profile), 'fake');
    if (profile.receipts) add(profile.primaryPort, 'receipts');
    if (profile.archiveZip) add(profile.primaryPort, 'archive-zip-fake');
  }
  if (profile.secondaryBulk != null) add(profile.secondaryPort, 'fake2');
  if (profile.detector === 'fake') add(profile.detectorPort, 'detector');
  for (const [index, service] of (profile.pexels ?? []).entries()) {
    if (service.imagePort !== service.port + 1) throw new Error('Pexels image port must equal API port + 1');
    add(service.port, `pexels-${index + 1}`); add(service.imagePort, `pexels-${index + 1}-images`);
  }
  for (const port of profile.gates ?? []) add(port, 'gates');
  if (profile.seed) for (const source of profile.sources) add(source.port, `scale-${source.name}`);
  for (const port of scenario.ports) add(port, 'browser');
  return claims;
}

function profileTokens(profile, inputTokens = {}) {
  // Input values are container-visible paths/URLs supplied AFTER validation. No
  // ambient process.env, path guessing, fixture substitution or IO occurs here.
  const tokens = { engine: origin(profile.enginePort), primary: origin(profile.primaryPort),
    secondary: origin(profile.secondaryPort), evidence: paths.evidence, mutable: paths.mutable,
    faces: paths.faces, restart: paths.restart, restartRelative: 'runtime/restart' };
  if (profile.detector === 'fake') tokens.detector = origin(profile.detectorPort);
  for (const [index, service] of (profile.pexels ?? []).entries()) {
    tokens[['pexels', 'pexelsBare', 'pexelsFrames'][index]] = origin(service.port);
  }
  if (profile.seed) tokens.scaleSources = JSON.stringify(Object.fromEntries(profile.sources.map(source => [source.name, origin(source.port)])));
  for (const [name, value] of Object.entries(inputTokens)) {
    if (!name.startsWith('input.') && name !== 'insecureEngine') throw new Error(`Not an external input token: ${name}`);
    if (typeof value !== 'string' || !value) throw new Error(`Empty input token: ${name}`);
    tokens[name] = value;
  }
  return tokens;
}

function sourceHosts(profile, tokens) {
  if (profile.seedSources === false || profile.engine === false || profile.seed) return {};
  if (profile.sources) return Object.fromEntries(Object.entries(profile.sources).map(([name, port]) => [name, `127.0.0.1:${port}`]));
  const hosts = {};
  if (profile.primaryBulk != null) hosts.fake = `127.0.0.1:${profile.primaryPort}`;
  if (profile.secondaryBulk != null) hosts.another = `127.0.0.1:${profile.secondaryPort}`;
  for (const name of profile.folders ?? []) {
    if (!['fixture-dir', 'mut'].includes(name)) throw new Error(`Unknown folder source: ${name}`);
    hosts[name] = 'folder:' + (name === 'mut' ? paths.mutable : paths.fixtures);
  }
  if (profile.seedFaces) hosts.faces = 'folder:' + paths.faces;
  for (const [name, token] of Object.entries(profile.aliases ?? {})) {
    if (!tokens[token]) throw new Error(`Unknown source alias: ${token}`);
    hosts[name] = new URL(tokens[token]).host;
  }
  return hosts;
}

function compileServices(profile, tokens, setup = { beforeServices: [] }) {
  const services = [];
  if (profile.primaryBulk != null) {
    const port = primaryFakePort(profile);
    const args = ['--port', String(port), '--bulk', String(profile.primaryBulk), '--fixtures',
      profile.producer || setup.beforeServices.some(step => step.kind === 'private-video') ? paths.generatedFixtures : paths.fixtures];
    if (profile.bulkUnique) args.push('--bulk-unique');
    if (profile.mutable) args.push('--mutable-dir', paths.comfy);
    services.push(denoSpec('fake', 'tests/fake-comfy.mjs', args, { ready: [httpProbe(origin(port) + '/api/system_stats')] }));
    if (profile.receipts) services.push(denoSpec('receipts', 'tests/helpers/run-receipts.mjs',
      ['--port', String(profile.primaryPort), '--upstream-port', String(profile.upstreamPort),
        '--evidence-dir', paths.evidence, ...(profile.typedDeclarations ? ['--typed'] : [])],
      { ready: [httpProbe(tokens.primary + '/api/system_stats')] }));
    if (profile.archiveZip) services.push(denoSpec('archive-zip-fake', 'tests/e2e/archive-zip-fake.mjs', [],
      { ready: [httpProbe(tokens.primary + '/api/system_stats')] }));
  }
  if (profile.secondaryBulk != null) services.push(denoSpec('fake2', 'tests/fake-comfy.mjs',
    ['--port', String(profile.secondaryPort), '--bulk', String(profile.secondaryBulk), '--fixtures', paths.fixtures],
    { ready: [httpProbe(tokens.secondary + '/api/system_stats')] }));
  if (profile.detector === 'fake') services.push(denoSpec('detector', 'tests/fake-detector.mjs',
    ['--port', String(profile.detectorPort), '--fixtures-dir', paths.faces], { ready: [httpProbe(tokens.detector + '/health')] }));
  for (const [index, service] of (profile.pexels ?? []).entries()) {
    const args = ['--port', String(service.port)];
    if (service.key) args.push('--key', service.key);
    if (service.noCurated) args.push('--no-curated');
    if (service.frames) args.push('--frames');
    services.push(denoSpec(`pexels-${index + 1}`, 'tests/fake-pexels.mjs', args, { ready: [
      httpProbe(origin(service.port) + '/v1/search?query=dogs&page=1', service.key ? { Authorization: service.key } : {}),
      httpProbe(origin(service.imagePort) + '/img/1-medium'),
    ] }));
  }
  if (profile.gates) services.push(denoSpec('gates', 'tests/e2e/source-registry-gates.mjs', [],
    { ready: profile.gates.map(port => httpProbe(origin(port) + '/__gate')) }));
  if (profile.seed) services.push(denoSpec('scale-sources', 'tests/e2e/' + profile.seed,
    ['serve', ...profile.sources.map(source => `${source.name}=${source.port}${source.failing ? '=failing' : ''}`)],
    { ready: profile.sources.map(source => httpProbe(origin(source.port) + '/api/system_stats')) }));
  if (profile.engine !== false) {
    const hosts = sourceHosts(profile, tokens);
    const env = { KOZMOZOO_PORT: String(profile.enginePort), KOZMOZOO_BIND: profile.bindGuestAddress ? '0.0.0.0' : '127.0.0.1',
      KOZMOZOO_STATE: paths.state, KOZMOZOO_CACHE: paths.cache };
    if (Object.keys(hosts).length) env.KOZMOZOO_HOSTS = Object.entries(hosts).map(([name, address]) => `${name}=${address}`).join(',');
    if (profile.plugins) env.KOZMOZOO_PLUGINS = profile.plugins === 'repo' ? '/work/plugins' : paths.emptyPlugins;
    if (profile.revalidate) env.KOZMOZOO_REVALIDATE_MS = String(profile.revalidate);
    services.push(denoSpec('engine', 'src/main.mjs', [], { env,
      ready: [httpProbe(tokens.engine + '/api/runtime'), httpProbe(tokens.engine + '/api/collections')],
      epochUrl: tokens.engine + '/api/runtime' }));
  }
  return services;
}

function compileSetup(profile, scenario, tokens) {
  // Named obligations for the future filesystem/HTTP adapter. No obligation may
  // be ignored: all run before browser legs; fixture production precedes services.
  const beforeServices = [], afterReady = [];
  if (profile.mutable) beforeServices.push({ kind: 'copy-file', source: paths.fixtures + '/flux-basic.png', destination: paths.mutable + '/flux-basic.png' });
  if (profile.producer) beforeServices.push({ kind: 'browser-fixtures', producer: profile.producer,
    fixturesDir: paths.fixtures, outputDir: paths.generatedFixtures, runtimeDir: paths.runtime });
  if (profile.detector === 'external') beforeServices.push({ kind: 'approved-face-copy', input: 'face-fixtures', destination: paths.faces });
  if (scenario.inputs.some(input => input.id === 'private-video')) beforeServices.push({ kind: 'private-video', input: 'private-video', fixtureName: 'e2e-media-real.mp4' });
  if (scenario.setup.inputScalingCapture) beforeServices.push({ kind: 'mkdir', path: paths.evidence + '/input-scaling' });
  if (profile.drainDimensions) {
    // Prime every seeded source before sampling, so startup zero is not drain.
    for (const name of Object.keys(sourceHosts(profile, tokens))) afterReady.push({ kind: 'http',
      ...httpProbe(tokens.engine + '/api/collections/' + encodeURIComponent(name) + '/entries') });
    afterReady.push({ kind: 'json-equals', ...httpProbe(tokens.engine + '/api/prefetch'), field: 'dimsPending', value: 0 });
  }
  if (profile.pausePrefetch) afterReady.push({ kind: 'http', ...httpProbe(tokens.engine + '/api/prefetch', { 'Content-Type': 'application/json' }), method: 'POST', body: '{"paused":true}' });
  return { beforeServices, afterReady };
}

function compileBrowserLegs(scenario, profile, tokens) {
  return (scenario.legs ?? [{}]).map((leg, index) => {
    if (leg.action) return { action: leg.action };
    return { spec: { role: `browser-${index + 1}`, imageKind: 'browser', entrypoint: 'node',
      args: ['/work/tests/e2e/' + scenario.entry, ...scenario.args], env: scenarioEnvironment(scenario, tokens, leg),
      caps: { memory: '4g', memorySwap: '4g', pids: profile.browserPids, cpus: 2 }, nodeMajor: profile.nodeMajor },
      // Explicit history legs restart BETWEEN browsers; no competing watcher.
      ...(profile.restart && !scenario.legs ? { restartProtocol: profile.restart } : {}) };
  });
}

function compileProfile(scenario, inputTokens = {}, portSettings = {}) {
  const profile = resolveConfiguredProfile(scenario.profile, portSettings), tokens = profileTokens(profile, inputTokens);
  const setup = compileSetup(profile, scenario, tokens);
  const preparations = profile.seed ? [denoSpec('scale-seed', 'tests/e2e/' + profile.seed,
    ['seed', paths.state, paths.cache, ...profile.sources.map(source => `${source.name}=${source.port}`)])] : [];
  return { id: scenario.id, mode: scenario.mode, partial: scenario.partial, profile, tokens,
    portClaims: portClaims(profile, scenario), services: compileServices(profile, tokens, setup), preparations,
    setup, browserLegs: compileBrowserLegs(scenario, profile, tokens),
    requirements: { inputs: scenario.inputs, freeBytes: profile.freeBytes ?? 0,
      verifiedGuestAddress: !!profile.bindGuestAddress, nodeMajor: profile.nodeMajor,
      uploadReceipts: !!scenario.setup.uploadReceipts, runtimeFiles: profile.runtimeFiles ?? [] } };
}

module.exports = { paths, origin, denoSpec, httpProbe, portClaims, profileTokens, sourceHosts,
  compileServices, compileSetup, compileBrowserLegs, compileProfile };
