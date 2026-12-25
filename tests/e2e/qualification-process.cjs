// Node 22 process ports only. No IO at import; this is not a complete runner.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { checkSignal } = require('./qualification-stack.cjs');

// Jobs allow steady output for 45 minutes, but fail after 10 minutes idle.
// Launchers use 30s acquisition, 5s HTTP and the documented 30s stop;
// restart-identity permits 90s recovery. CDP uses 3s shutdown escalation.
const defaults = Object.freeze({ commandMs: 30000, probeMs: 5000, readyMs: 90000,
  jobMs: 2700000, idleMs: 600000, stopSeconds: 30, termMs: 3000, killMs: 3000, tickMs: 100 });
const clock = { setTimeout, clearTimeout };
const labelKey = 'org.kosmozoo.qualification.acquisition';

function positive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${name}`);
  return value;
}

function deadline(signal, ms, timers = clock) {
  positive(ms, 'deadline');
  const controller = new AbortController();
  function abort() { controller.abort(signal.reason); }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const timer = timers.setTimeout(() => controller.abort(new Error('Operation deadline exceeded')), ms);
  return { signal: controller.signal, abort: reason => controller.abort(reason),
    close() { timers.clearTimeout(timer); signal?.removeEventListener('abort', abort); } };
}

function progressDeadline(signal, { idleMs, outerMs, readProgress, tickMs = 1000 }, timers = clock) {
  positive(idleMs, 'idle deadline'); positive(tickMs, 'progress tick');
  const scope = deadline(signal, outerMs, timers);
  let previous = readProgress(), idle, tick;
  function stalled() { scope.abort(new Error('Job produced no new output before idle deadline')); }
  function observe() {
    if (scope.signal.aborted) return;
    try {
      const current = readProgress();
      if (current !== previous) {
        previous = current;
        timers.clearTimeout(idle);
        idle = timers.setTimeout(stalled, idleMs);
      }
      tick = timers.setTimeout(observe, tickMs);
    } catch (error) { scope.abort(error); }
  }
  idle = timers.setTimeout(stalled, idleMs);
  tick = timers.setTimeout(observe, tickMs);
  return { ...scope, close() { timers.clearTimeout(idle); timers.clearTimeout(tick); scope.close(); } };
}

function waitTick({ signal, ms = defaults.tickMs } = {}, timers = clock) {
  checkSignal(signal);
  positive(ms, 'tick');
  return new Promise((resolve, reject) => {
    function finish(error) {
      timers.clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve();
    }
    function abort() { finish(signal.reason ?? new Error('Interrupted')); }
    const timer = timers.setTimeout(() => finish(), ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function commandFailure(message, result) { return Object.assign(new Error(message), { result }); }

function requireCommand(result) {
  if (!result.closed || result.code !== 0 || result.signal || result.error) {
    throw commandFailure(`Docker command failed: ${result.error ?? result.signal ?? result.code}`, result);
  }
  return result;
}

// File descriptors avoid pipe buffering and retain all output on disk. The
// caller supplies exclusive log paths and an explicit CLI environment.
async function runCommand(spec, { signal, timeoutMs = defaults.commandMs, idleMs } = {}, ports = {}) {
  const io = ports.fs ?? fs, launch = ports.spawn ?? spawn, timers = ports.timers ?? clock;
  checkSignal(signal);
  positive(timeoutMs, 'command timeout');
  const termMs = positive(spec.termMs ?? defaults.termMs, 'TERM grace');
  const killMs = positive(spec.killMs ?? defaults.killMs, 'KILL join');
  const out = io.openSync(spec.stdout, 'wx', 0o600);
  let err, progress;
  try {
    err = io.openSync(spec.stderr, 'wx', 0o600);
    if (idleMs !== undefined) {
      progress = progressDeadline(signal, { idleMs, outerMs: timeoutMs,
        readProgress: () => `${io.fstatSync(out).size}:${io.fstatSync(err).size}` }, timers);
      signal = progress.signal;
    }
    return await new Promise((resolve, reject) => {
      const result = { command: spec.command, args: [...spec.args], stdout: spec.stdout, stderr: spec.stderr,
        code: null, signal: null, closed: false };
      let child, timer, escalation, join, cancelled = false, settled = false;
      function clear() {
        for (const handle of [timer, escalation, join]) if (handle !== undefined) timers.clearTimeout(handle);
        signal?.removeEventListener('abort', abort);
      }
      function finish(error) {
        if (settled) return;
        settled = true; clear();
        // An unjoined child retains its error handler until close. Its PID is
        // reported unresolved, never disguised as completed cleanup.
        if (result.closed && child) { child.removeListener('error', onError); child.removeListener('close', onClose); }
        if (error) reject(commandFailure(error, result)); else resolve(result);
      }
      function onError(error) { result.error = error.message; }
      function onClose(code, childSignal) {
        Object.assign(result, { code, signal: childSignal, closed: true });
        child.removeListener('error', onError); child.removeListener('close', onClose);
        finish(cancelled ? result.error : undefined);
      }
      function kill(kind) {
        try { child.kill(kind); } catch (error) { result.killError = error.message; }
      }
      function cancel(reason) {
        if (cancelled || settled) return;
        cancelled = true; result.error = String(reason?.message ?? reason);
        kill('SIGTERM');
        escalation = timers.setTimeout(() => {
          kill('SIGKILL');
          join = timers.setTimeout(() => finish('CLI close was not observed after KILL'), killMs);
        }, termMs);
      }
      function abort() { cancel(signal.reason ?? new Error('Interrupted')); }
      try {
        child = launch(spec.command, spec.args, { cwd: spec.cwd, env: { ...spec.env },
          shell: false, detached: false, stdio: ['ignore', out, err] });
        result.pid = child.pid;
        child.on('error', onError); child.once('close', onClose);
        timer = timers.setTimeout(() => cancel(new Error('CLI deadline exceeded')), timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      } catch (error) { result.error = error.message; result.closed = true; finish(error.message); }
    });
  } finally { progress?.close(); io.closeSync(out); if (err !== undefined) io.closeSync(err); }
}

function text(value, name) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new Error(`Missing/invalid ${name}`);
  return value;
}

function createArguments(spec) {
  for (const key of ['name', 'ownership', 'cidfile', 'image', 'user', 'cwd', 'logDir']) text(spec[key], key);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(spec.name) || spec.image.startsWith('-')) throw new Error('Invalid container name/image');
  if (!['service', 'job'].includes(spec.kind)) throw new Error('Container kind must be service or job');
  if (!Array.isArray(spec.args) || spec.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('Invalid container args');
  const caps = spec.caps;
  text(caps?.memory, 'memory'); text(caps?.memorySwap, 'memorySwap');
  positive(caps?.pids, 'pids'); positive(caps?.cpus, 'cpus');
  for (const key of ['HOME', 'TMPDIR']) text(spec.env?.[key], key);
  const args = ['create', '--pull', 'never', '--name', spec.name, '--cidfile', spec.cidfile,
    '--label', `${labelKey}=${spec.ownership}`, '--network', spec.network ?? 'host',
    '--user', spec.user, '--workdir', spec.cwd, '--memory', caps.memory, '--memory-swap', caps.memorySwap,
    '--pids-limit', String(caps.pids), '--cpus', String(caps.cpus)];
  // Reap finished browser children in jobs. Services retain the image's own
  // process lifecycle so qualification does not hide faults in the engine.
  if (spec.kind === 'job') args.push('--init');
  for (const mount of spec.mounts ?? []) {
    for (const key of ['source', 'target']) {
      text(mount[key], `mount ${key}`);
      if (!path.isAbsolute(mount[key]) || /[,\n\r]/.test(mount[key])) throw new Error('Invalid bind mount path');
    }
    args.push('--mount', `type=bind,src=${mount.source},dst=${mount.target}${mount.readOnly ? ',readonly' : ''}`);
  }
  for (const [key, value] of Object.entries(spec.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid explicit environment');
    args.push('--env', `${key}=${value}`);
  }
  if (spec.entrypoint) args.push('--entrypoint', text(spec.entrypoint, 'entrypoint'));
  return [...args, spec.image, ...spec.args];
}

function exists(io, file) {
  try { io.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function missingContainer(result, reference, stderr) {
  // Exact daemon diagnostic only; transport errors and generic exit 1 are NOT absence.
  return result.closed && result.code === 1 && !result.signal && !result.error &&
    stderr.trim() === `Error response from daemon: No such container: ${reference}`;
}

function containerIdentity(value, spec, id) {
  if (!value || !/^[a-f0-9]{64}$/.test(value.Id) || (id && value.Id !== id) ||
      value.Name !== '/' + spec.name || value.Config?.Labels?.[labelKey] !== spec.ownership) {
    throw new Error(`Container ownership mismatch: ${id ?? spec.name}`);
  }
  return value;
}

function waitResult(result, stdout) {
  requireCommand(result);
  if (!/^\d+\s*$/.test(stdout) || !Number.isSafeInteger(Number(stdout))) throw commandFailure('Invalid docker wait exit code', result);
  return { code: Number(stdout), signal: null, cli: result };
}

async function httpObservation(probe, { signal, timeoutMs = defaults.probeMs } = {}, ports = {}) {
  const scope = deadline(signal, timeoutMs, ports.timers);
  let response;
  try {
    checkSignal(scope.signal);
    response = await (ports.fetch ?? fetch)(probe.url, { signal: scope.signal, method: probe.method ?? 'GET',
      headers: probe.headers, body: probe.body });
    checkSignal(scope.signal);
    if (response.status !== (probe.status ?? 200)) return { ready: false, status: response.status };
    if (probe.json || probe.field) {
      const body = await response.json();
      checkSignal(scope.signal);
      return { ready: probe.field ? body[probe.field] === probe.value : true, body, status: response.status };
    }
    return { ready: true, status: response.status };
  } finally {
    try { if (response?.body && !response.bodyUsed) await response.body.cancel(); }
    finally { scope.close(); }
  }
}

function readyInstance(observation) {
  const body = observation.body;
  if (!observation.ready || body?.status !== 'ready' || typeof body.instance !== 'string' || !body.instance.trim()) {
    throw new Error('Engine ready instance missing');
  }
  return body.instance;
}

function requestIdentity(io, file) {
  // Open the actual regular file, never follow a replacement symlink. Compare
  // descriptor/path metadata around the byte read; the hash binds the content.
  const fd = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW | io.constants.O_NONBLOCK);
  try {
    const before = io.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new Error('Restart request is not a regular file');
    const bytes = io.readFileSync(fd);
    const after = io.fstatSync(fd, { bigint: true }), current = io.lstatSync(file, { bigint: true });
    function metadata(stat) { return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(':'); }
    if (!current.isFile() || metadata(before) !== metadata(after) || metadata(after) !== metadata(current)) throw new Error('Restart request replaced while reading');
    return { file, identity: metadata(after), digest: createHash('sha256').update(bytes).digest('hex') };
  } finally { io.closeSync(fd); }
}

function sameRequest(a, b) { return a.file === b.file && a.identity === b.identity && a.digest === b.digest; }

function restartPorts(directory, ports = {}) {
  const io = ports.fs ?? fs;
  function locations(files) {
    if (!((files.request === 'request' && files.acknowledgment === 'done') ||
        (files.request === 'cap-request' && files.acknowledgment === 'cap-request.handled'))) throw new Error('Unknown restart files');
    return { request: path.join(text(directory, 'restart directory'), files.request), acknowledgment: path.join(directory, files.acknowledgment) };
  }
  async function readRestart(files, { signal } = {}) {
    checkSignal(signal);
    const names = locations(files);
    if (exists(io, names.acknowledgment) || !exists(io, names.request)) return null;
    return requestIdentity(io, names.request);
  }
  async function acknowledgeRestart(files, token, { signal } = {}) {
    checkSignal(signal);
    const names = locations(files), current = requestIdentity(io, names.request);
    if (!sameRequest(current, token)) throw new Error('Restart request replaced before acknowledgment');
    if (files.request === 'request') {
      io.writeFileSync(names.acknowledgment, token.digest + '\n', { flag: 'wx', mode: 0o600 });
    } else {
      // link is exclusive (rename would overwrite old .handled evidence).
      // The browser has one outstanding request; link+unlink retains its bytes.
      io.linkSync(names.request, names.acknowledgment);
      const linked = requestIdentity(io, names.acknowledgment), source = requestIdentity(io, names.request);
      // Adding a hard link changes ctime: compare inode/bytes to the token, and
      // compare full metadata between the two current paths before unlinking.
      if (linked.identity.split(':').slice(0, 4).join(':') !== token.identity.split(':').slice(0, 4).join(':') ||
          linked.digest !== token.digest || linked.identity !== source.identity || linked.digest !== source.digest) {
        throw new Error('Restart request replaced during acknowledgment; evidence preserved');
      }
      io.unlinkSync(names.request);
    }
  }
  return { readRestart, acknowledgeRestart, waitTick: options => waitTick(options, ports.timers) };
}

function createProcessAdapter(options, ports = {}) {
  const io = ports.fs ?? fs, command = ports.command ?? runCommand, timers = ports.timers ?? clock;
  const budgets = { ...defaults, ...options.budgets };
  for (const [key, value] of Object.entries(budgets)) positive(value, key);
  const admitted = new Map(), acquisitions = [], commands = [];
  let serial = 0;
  async function cli(spec, args, { signal, timeoutMs = budgets.commandMs, idleMs } = {}) {
    const prefix = path.join(spec.logDir, String(++serial).padStart(5, '0') + '-' + args[0]);
    const input = { command: options.docker ?? 'docker', args, cwd: options.cwd, env: options.env,
      stdout: prefix + '.stdout', stderr: prefix + '.stderr', termMs: budgets.termMs, killMs: budgets.killMs };
    try { const result = await command(input, { signal, timeoutMs, idleMs }, { fs: io, timers }); commands.push(result); return result; }
    catch (error) { if (error.result) commands.push(error.result); throw error; }
  }
  function output(result, stream = 'stdout') { return io.readFileSync(result[stream], 'utf8'); }
  async function inspect(spec, reference, signal, allowMissing = false) {
    const result = await cli(spec, ['inspect', '--type', 'container', reference], { signal });
    if (allowMissing && missingContainer(result, reference, output(result, 'stderr'))) return null;
    requireCommand(result);
    const values = JSON.parse(output(result));
    if (!Array.isArray(values) || values.length !== 1) throw new Error('Expected one container inspect result');
    return values[0];
  }
  function owned(id) {
    const record = admitted.get(id);
    if (!record) throw new Error(`Unadmitted container ID: ${id}`);
    return record;
  }
  async function checked(id, signal) {
    const record = owned(id);
    const state = containerIdentity(await inspect(record.spec, id, signal), record.spec, id);
    return { ...record, state };
  }
  async function create(spec, { signal } = {}) {
    const args = createArguments(spec);
    checkSignal(signal);
    if (acquisitions.some(item => item.name === spec.name || item.ownership === spec.ownership)) throw new Error('Acquisition name/label cannot be reused');
    if (exists(io, spec.cidfile)) throw new Error(`Existing cidfile preserved: ${spec.cidfile}`);
    if (await inspect(spec, spec.name, signal, true)) throw new Error(`Existing container preserved: ${spec.name}`);
    checkSignal(signal);
    const acquisition = { name: spec.name, cidfile: spec.cidfile, ownership: spec.ownership, status: 'unresolved' };
    acquisitions.push(acquisition);
    let result, original;
    try { result = requireCommand(await cli(spec, args, { signal })); }
    catch (error) { original = error; result = error.result; }
    if (result && !result.closed) {
      acquisition.error = original?.message ?? 'Create CLI not joined';
      throw Object.assign(original ?? new Error(acquisition.error), { acquisition });
    }
    // Cancellation cannot strand a daemon acquisition before owner registration.
    const scope = deadline(undefined, budgets.commandMs, timers);
    try {
      let cid = '';
      if (exists(io, spec.cidfile)) cid = io.readFileSync(spec.cidfile, 'utf8').trim();
      const stdout = result?.closed ? output(result).trim() : '';
      const state = containerIdentity(await inspect(spec, spec.name, scope.signal), spec);
      if ((cid && cid !== state.Id) || (stdout && stdout !== state.Id)) throw new Error('Create ID/cidfile/inspect disagree');
      if (!original && !cid) throw new Error('Successful create did not write cidfile');
      if (admitted.has(state.Id)) throw new Error('Duplicate container acquisition');
      acquisition.status = 'owned'; acquisition.id = state.Id;
      if (original) acquisition.error = original.message;
      admitted.set(state.Id, { spec, original });
      return state.Id;
    } catch (error) {
      acquisition.error = original?.message ?? error.message; acquisition.reconciliation = error.message;
      throw Object.assign(new Error(`Unresolved acquisition ${spec.name}: ${acquisition.error}; ${error.message}`), { acquisition, cause: original ?? error });
    } finally { scope.close(); }
  }
  async function start(id, { signal } = {}) {
    const record = await checked(id, signal);
    if (record.original) throw record.original;
    requireCommand(await cli(record.spec, ['start', id], { signal }));
  }
  async function wait(id, { signal, timeoutMs } = {}) {
    const { spec } = await checked(id, signal);
    if (timeoutMs !== undefined || spec.kind !== 'job') {
      const result = await cli(spec, ['wait', id], { signal, timeoutMs: timeoutMs ?? budgets.jobMs });
      return waitResult(result, output(result));
    }
    const scope = deadline(signal, budgets.jobMs, timers);
    let watcherFailure;
    const watcher = cli(spec, ['logs', '--follow', '--timestamps', id],
      { signal: scope.signal, timeoutMs: budgets.jobMs, idleMs: budgets.idleMs })
      .then(requireCommand).catch(error => {
        if (!scope.signal.aborted || (error.result && !error.result.closed)) {
          watcherFailure = error; scope.abort(error);
        }
      });
    try {
      const result = await cli(spec, ['wait', id], { signal: scope.signal, timeoutMs: budgets.jobMs });
      return waitResult(result, output(result));
    } finally {
      scope.abort(new Error('Job wait ended'));
      await watcher;
      scope.close();
      if (watcherFailure) throw watcherFailure;
    }
  }
  async function restart(id, { signal } = {}) {
    const { spec, original } = await checked(id, signal);
    if (original) throw original;
    requireCommand(await cli(spec, ['restart', '--time', String(budgets.stopSeconds), id],
      { signal, timeoutMs: budgets.commandMs + budgets.stopSeconds * 1000 }));
  }
  async function ready(id, spec, { signal } = {}) {
    const scope = deadline(signal, spec.readyMs ?? budgets.readyMs, timers);
    let watcherFailure;
    // Own and join a docker wait client so service exit interrupts an in-flight
    // HTTP response too, not just the next polling iteration.
    const watcher = wait(id, { signal: scope.signal, timeoutMs: spec.readyMs ?? budgets.readyMs })
      .then(result => scope.abort(new Error(`Service exited during readiness: ${id} (${result.code})`)))
      .catch(error => {
        if (error.result && !error.result.closed) watcherFailure = error;
        if (!scope.signal.aborted) scope.abort(error);
      });
    try {
      const initial = await checked(id, scope.signal);
      if (!initial.state.State?.Running) throw new Error(`Service exited before readiness: ${id}`);
      for (const probe of spec.ready ?? []) {
        for (;;) {
          checkSignal(scope.signal);
          const { state } = await checked(id, scope.signal);
          if (!state.State?.Running) throw new Error(`Service exited before readiness: ${id} (${state.State?.ExitCode})`);
          let observation;
          try { observation = await httpObservation(probe, { signal: scope.signal, timeoutMs: budgets.probeMs }, { ...ports, timers }); }
          catch (error) { checkSignal(scope.signal); observation = { ready: false, error: error.message }; }
          const after = await checked(id, scope.signal);
          if (!after.state.State?.Running) throw new Error(`Service exited during readiness: ${id}`);
          if (observation.ready) break;
          await waitTick({ signal: scope.signal, ms: budgets.tickMs }, timers);
        }
      }
      checkSignal(scope.signal);
    } finally {
      scope.abort(new Error('Readiness observation ended'));
      await watcher;
      scope.close();
      if (watcherFailure) throw watcherFailure;
    }
  }
  async function epoch(id, spec, { signal } = {}) {
    const { state } = await checked(id, signal);
    if (!state.State?.Running) throw new Error('Engine exited before instance observation');
    return readyInstance(await httpObservation({ url: text(spec.epochUrl, 'epochUrl'), json: true },
      { signal, timeoutMs: budgets.probeMs }, { ...ports, timers }));
  }
  async function collect(id) {
    const record = owned(id), failures = [], evidence = { id };
    async function attempt(stage, action) {
      try { return await action(); } catch (error) { failures.push({ stage, message: error.message }); return null; }
    }
    // Each cleanup step has its own bounded CLI; diagnostics still run after
    // stop/wait failure, independently of the cancelled scenario signal.
    const initial = await attempt('inspect', () => checked(id));
    if (initial) {
      if (initial.state.State?.Running) {
        await attempt('stop', async () => requireCommand(await cli(record.spec, ['stop', '--time', String(budgets.stopSeconds), id],
          { timeoutMs: budgets.commandMs + budgets.stopSeconds * 1000 })));
        await attempt('wait', () => wait(id, { timeoutMs: budgets.commandMs }));
      } else if (record.spec.kind === 'service' && !record.original && initial.state.State?.Status !== 'created') {
        failures.push({ stage: 'service', message: `Unexpected service exit: ${initial.state.State?.ExitCode}` });
      }
    }
    await attempt('logs', async () => {
      await checked(id);
      const result = await cli(record.spec, ['logs', '--timestamps', id]);
      evidence.logs = result; requireCommand(result);
    });
    await attempt('final-inspect', async () => {
      const final = await checked(id);
      evidence.state = final.state;
      if (final.state.State?.Running) throw new Error('Container still running after collection');
    });
    if (failures.length) throw Object.assign(new Error(`Collection failed: ${JSON.stringify(failures)}`), { failures, evidence });
    return evidence;
  }
  async function remove(id) {
    const { spec } = await checked(id);
    requireCommand(await cli(spec, ['rm', '--force', id]));
    if (await inspect(spec, id, undefined, true)) throw new Error(`Container still exists after removal: ${id}`);
    admitted.delete(id);
  }
  function diagnostics() { return { acquisitions: acquisitions.map(value => ({ ...value })), commands: [...commands], remaining: [...admitted.keys()] }; }
  return { create, start, wait, ready, epoch, restart, collect, remove, diagnostics,
    ...restartPorts(options.restartDirectory, { fs: io, timers }) };
}

module.exports = { defaults, labelKey, positive, deadline, progressDeadline, waitTick, commandFailure, requireCommand, runCommand,
  createArguments, exists, missingContainer, containerIdentity, waitResult, httpObservation, readyInstance,
  requestIdentity, sameRequest, restartPorts, createProcessAdapter };
