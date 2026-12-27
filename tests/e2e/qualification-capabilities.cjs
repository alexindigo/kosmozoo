// Exact-image observation only: importing does not probe or launch Chromium.
const fs = require('node:fs');
const path = require('node:path');
const { chromiumBin } = require('./cdp.cjs');

function observeCapabilities(ports = {}) {
  const io = ports.fs ?? fs;
  const version = Object.hasOwn(ports, 'version') ? ports.version : process.versions.node;
  const socket = Object.hasOwn(ports, 'WebSocket') ? ports.WebSocket : globalThis.WebSocket;
  const nodeMajor = typeof version === 'string' && /^\d+\./.test(version) ? Number(version.split('.')[0]) : null;
  const result = { status: 'FAIL', nodeMajor, webSocket: typeof socket === 'function',
    chromium: { path: null, executable: false }, failures: [] };
  if (!Number.isInteger(nodeMajor) || nodeMajor < 22) result.failures.push({ stage: 'node', message: 'Node 22 or newer required' });
  if (!result.webSocket) result.failures.push({ stage: 'websocket', message: 'Native WebSocket unavailable' });
  try {
    const executable = (ports.chromiumBin ?? chromiumBin)();
    if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new Error('Absolute Chromium path required');
    result.chromium.path = executable;
    if (!io.statSync(executable).isFile()) throw new Error('Chromium is not a regular file');
    io.accessSync(executable, fs.constants.X_OK);
    result.chromium.executable = true;
  } catch (error) { result.failures.push({ stage: 'chromium', message: error.message }); }
  if (!result.failures.length) result.status = 'PASS';
  return result;
}

function capabilityMain(args, ports = {}) {
  if (args.length !== 1 || !path.isAbsolute(args[0]) || /[\0\r\n]/.test(args[0])) throw new Error('One absolute output path required');
  const result = observeCapabilities(ports);
  (ports.fs ?? fs).writeFileSync(args[0], JSON.stringify(result) + '\n', { flag: 'wx', mode: 0o600 });
  return result.status === 'PASS' ? 0 : 1;
}

if (require.main === module) {
  try { process.exitCode = capabilityMain(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { observeCapabilities, capabilityMain };
