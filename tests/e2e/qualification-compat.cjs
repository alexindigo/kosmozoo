// Legacy controls become explicit canonical inputs; importing never starts a run.
const path = require('node:path');
const { qualificationMain, parseArguments } = require('./qualify.cjs');
const { absolute } = require('./qualification-materialize.cjs');

const runPorts = { E2E_ENGINE_PORT: '--engine-port', E2E_FAKE_PORT: '--fake-port', E2E_FAKE_BACKEND_PORT: '--fake-backend-port',
  E2E_FAKE2_PORT: '--fake2-port', E2E_FACE_DETECTOR_PORT: '--face-detector-port', E2E_FRESH_ENGINE_PORT: '--fresh-engine-port',
  E2E_PERF_ENGINE_PORT: '--perf-engine-port', E2E_PERF_FAKE_PORT: '--perf-fake-port', E2E_SCALE_ENGINE_PORT: '--scale-engine-port',
  E2E_PICKER_ENGINE_PORT: '--picker-engine-port', E2E_PICKER_FAKE_PORT: '--picker-fake-port' };

function translateArguments(entry, args, environment = {}, defaultSourceRoot = path.resolve(__dirname, '../..')) {
  if (!['run', 'picker', 'source-registry'].includes(entry)) throw new Error(`Unknown compatibility entry: ${entry}`);
  const explicit = [...args], defaults = [];
  let tree, runId;
  if (entry === 'source-registry') {
    [tree, runId] = explicit.splice(0, 2);
    if (!['candidate', 'baseline'].includes(tree) || !runId || runId.startsWith('--')) throw new Error('Expected candidate or baseline and a run ID');
  }
  // Validate first, so duplicate scalars and malformed values cannot be hidden by
  // a legacy default. Additional selectors keep canonical focused-run semantics.
  const parsed = parseArguments(explicit), sourceRoot = absolute(parsed.sourceRoot ?? defaultSourceRoot);
  function fallback(option, value, relativePath = false) {
    if (!explicit.includes(option) && typeof value === 'string' && value.length) defaults.push(option, relativePath ? path.resolve(sourceRoot, value) : value);
  }
  fallback('--browser-image', environment.PW_IMAGE);
  fallback('--deno-cache', environment.E2E_DENO_DIR, true);
  if (entry === 'run') {
    for (const [name, option] of Object.entries(runPorts)) fallback(option, environment[name]);
  } else if (entry === 'picker') {
    defaults.push('--scenario', 'picker-thumbnail-performance' + (environment.E2E_PERF_MEASURE_ONLY === '1' ? ':measure-only' : ''));
    fallback('--run-root', environment.E2E_PERF_RUN || 'tests/.tmp-picker-thumbnail-performance', true);
    fallback('--picker-engine-port', environment.E2E_ENGINE_PORT);
    fallback('--picker-fake-port', environment.E2E_FAKE_PORT);
  } else {
    defaults.push('--scenario', 'source-registry-refresh' + (tree === 'baseline' ? ':baseline' : ''));
    fallback('--run-id', runId);
  }
  const translated = [...explicit, ...defaults];
  parseArguments(translated);
  return translated;
}

async function compatibilityMain(entry, args, ports = {}) {
  const context = ports.process ?? process;
  try {
    const translated = translateArguments(entry, args, context.env ?? {}, ports.defaultSourceRoot);
    return await (ports.qualificationMain ?? qualificationMain)(translated, ports);
  } catch (error) {
    (ports.error ?? console.error)(error.message ?? String(error));
    context.exitCode = 1;
  }
}

if (require.main === module) compatibilityMain(process.argv[2], process.argv.slice(3));
module.exports = { runPorts, translateArguments, compatibilityMain };
