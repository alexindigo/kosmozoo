// Owned lifetime for qualification. Importing this module performs no IO.
// Concrete process/filesystem ports belong to the guest runner, not scenarios.
// create(spec) must return the acquired container ID before start(id) is called.
// A create failure must reconcile its own cidfile before rejecting: a timed-out
// Docker client is not evidence that the daemon did not acquire a container.
// Every async port is bounded and honors its signal. Cleanup uses an independent
// deadline, never the already-aborted scenario signal. IDs, never names/ports,
// are the authority for collect/remove/restart.
// collect(id) stops/waits an active container and saves logs plus final inspect
// state before remove(id) deletes it. A collection failure still attempts removal.

function failure(stage, error) {
  return { stage, message: error instanceof Error ? error.message : String(error) };
}

function checkSignal(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('Qualification interrupted');
}

function requireExit(result, role) {
  if (!result || !Number.isInteger(result.code) || result.code !== 0 || result.signal) {
    throw new Error(`${role} did not exit successfully: ${JSON.stringify(result)}`);
  }
  return result;
}

function requireReleased(resource) {
  if (!resource.removed || !resource.collected) throw new Error(`Incomplete cleanup for ${resource.role}:${resource.id}`);
}

function resolveTokens(value, tokens) {
  if (typeof value !== 'string') throw new Error('Environment values must be strings');
  return value.replace(/@([A-Za-z][A-Za-z0-9_.-]*)/g, (match, name) => {
    if (!Object.hasOwn(tokens, name) || typeof tokens[name] !== 'string' || !tokens[name]) {
      throw new Error(`Unresolved qualification token: ${match}`);
    }
    return tokens[name];
  });
}

function scenarioEnvironment(scenario, tokens, leg = {}) {
  // Deliberately no process.env spread: another scenario's selectors/capture flags
  // must not leak into this mode. Runtime HOME/TMPDIR are set by container specs.
  return Object.fromEntries(Object.entries({ ...scenario.env, ...leg.env })
    .map(([name, value]) => [name, resolveTokens(value, tokens)]));
}

function restartFiles(protocol) {
  if (protocol === 'request-done') return { request: 'request', acknowledgment: 'done' };
  if (protocol === 'cap-request-handled') return { request: 'cap-request', acknowledgment: 'cap-request.handled' };
  throw new Error(`Unknown restart protocol: ${protocol}`);
}

function validateOwnedPlan(plan) {
  if (!plan.id || !plan.mode || !Array.isArray(plan.legs) || !plan.legs.some(leg => leg.spec)) {
    throw new Error('Qualification plan needs an ID, mode and browser leg');
  }
  for (const leg of plan.legs) {
    if (leg.action) {
      if (leg.action !== 'restart-engine' || leg.spec) throw new Error(`Invalid qualification action: ${leg.action}`);
    } else if (!leg.spec?.role) throw new Error('Browser leg needs a container role');
    if (leg.restartProtocol) restartFiles(leg.restartProtocol);
  }
  for (const spec of [...(plan.preparations ?? []), ...(plan.services ?? [])]) {
    if (!spec.role) throw new Error('Qualification container needs a role');
  }
}

class OwnedStack {
  constructor(ports) {
    this.ports = ports;
    this.resources = [];
    this.events = [];
    this.failures = [];
    this.engine = null;
    this.closed = false;
    this.closing = null;
    this.restartTail = Promise.resolve();
  }

  async acquire(spec, signal) {
    if (this.closed) throw new Error('Stack is closed');
    checkSignal(signal);
    const id = await this.ports.create(spec, { signal });
    if (typeof id !== 'string' || !id) throw new Error(`No acquired ID for ${spec.role}`);
    if (this.resources.some(resource => resource.id === id)) throw new Error(`Duplicate acquired ID: ${id}`);
    const resource = { id, role: spec.role, spec, removed: false, collected: false, releaseAttempted: false };
    // Record ownership before start, including when cancellation races acquisition.
    this.resources.push(resource);
    this.events.push({ action: 'acquired', id, role: spec.role });
    if (spec.role === 'engine') {
      if (this.engine) throw new Error('Stack already owns an engine');
      this.engine = resource;
    }
    checkSignal(signal);
    await this.ports.start(id, { signal });
    this.events.push({ action: 'started', id, role: spec.role });
    return resource;
  }

  async ready(resource, signal) {
    checkSignal(signal);
    await this.ports.ready(resource.id, resource.spec, { signal });
    this.events.push({ action: 'ready', id: resource.id, role: resource.role });
  }

  async job(spec, signal) {
    const resource = await this.acquire(spec, signal);
    let result;
    try {
      result = await this.ports.wait(resource.id, { signal });
      this.events.push({ action: 'exit', id: resource.id, role: resource.role, result });
      checkSignal(signal);
      requireExit(result, spec.role);
    } finally {
      await this.release(resource);
    }
    requireReleased(resource);
    return result;
  }

  restart(signal) {
    // Watcher requests and explicit history legs share one serialized owner.
    // A failed restart poisons the queue; there is no blind retry.
    this.restartTail = this.restartTail.then(() => this.restartEngine(signal));
    return this.restartTail;
  }

  async restartEngine(signal) {
    checkSignal(signal);
    if (this.closed || !this.engine || this.engine.removed) throw new Error('No live owned engine to restart');
    const { id, spec } = this.engine;
    const before = await this.ports.epoch(id, spec, { signal });
    if (typeof before !== 'string' || !before) throw new Error('Engine runtime epoch is missing before restart');
    checkSignal(signal);
    await this.ports.restart(id, { signal });
    await this.ready(this.engine, signal);
    const after = await this.ports.epoch(id, spec, { signal });
    if (typeof after !== 'string' || !after || after === before) throw new Error('Engine restart did not change runtime epoch');
    checkSignal(signal);
    this.events.push({ action: 'restarted', id, before, after });
  }

  async watchRestarts(protocol, signal) {
    const files = restartFiles(protocol);
    // readRestart returns null while no unacknowledged request exists. Its token
    // identifies that exact request. acknowledgeRestart must compare the token
    // before writing done (request-done) or renaming cap-request to its .handled
    // path (cap-request-handled); a replacement is never acknowledged accidentally.
    // waitTick is cancellable; there is no detached interval or shell watcher.
    while (!signal.aborted) {
      const request = await this.ports.readRestart(files, { signal });
      if (request) {
        checkSignal(signal);
        await this.restart(signal);
        checkSignal(signal);
        await this.ports.acknowledgeRestart(files, request, { signal });
        this.events.push({ action: 'restart-acknowledged', protocol, request });
      }
      await this.ports.waitTick({ signal });
    }
  }

  async browser(spec, { signal, restartProtocol } = {}) {
    const controller = new AbortController();
    function cancelBrowser() { controller.abort(signal.reason ?? new Error('Qualification interrupted')); }
    signal?.addEventListener('abort', cancelBrowser, { once: true });
    if (signal?.aborted) cancelBrowser();
    let watcher = null, watcherError = null, browserError = null, resource;
    try {
      resource = await this.acquire(spec, controller.signal);
      if (restartProtocol) {
        // Attach the rejection handler immediately. A watcher failure cancels the
        // browser wait; teardown still joins the watcher before removing engine.
        watcher = this.watchRestarts(restartProtocol, controller.signal).catch(error => {
          if (!controller.signal.aborted) {
            watcherError = error;
            controller.abort(error);
          }
        });
      }
      try {
        const result = await this.ports.wait(resource.id, { signal: controller.signal });
        this.events.push({ action: 'exit', id: resource.id, role: spec.role, result });
        checkSignal(controller.signal);
        requireExit(result, spec.role);
      } catch (error) {
        browserError = error;
      }
    } finally {
      controller.abort(new Error('Browser job ended'));
      if (watcher) await watcher;
      // Ensure an in-flight restart is joined even if its watcher was cancelled.
      await this.restartTail.catch(() => {});
      if (resource) await this.release(resource);
      signal?.removeEventListener('abort', cancelBrowser);
    }
    if (watcherError) throw watcherError;
    if (browserError) throw browserError;
    requireReleased(resource);
    checkSignal(signal);
  }

  async release(resource) {
    if (resource.releaseAttempted) return;
    resource.releaseAttempted = true;
    if (!resource.collected) {
      try {
        const evidence = await this.ports.collect(resource.id, resource.spec);
        this.events.push({ action: 'collected', id: resource.id, evidence });
        resource.collected = true;
      } catch (error) {
        this.failures.push(failure(`collect:${resource.role}:${resource.id}`, error));
      }
    }
    try {
      await this.ports.remove(resource.id);
      resource.removed = true;
      this.events.push({ action: 'removed', id: resource.id, role: resource.role });
    } catch (error) {
      this.failures.push(failure(`remove:${resource.role}:${resource.id}`, error));
    }
  }

  close() {
    if (!this.closing) {
      this.closed = true;
      this.closing = this.closeResources();
    }
    return this.closing;
  }

  async closeResources() {
    await this.restartTail.catch(() => {});
    for (const resource of [...this.resources].reverse()) await this.release(resource);
    return this.failures;
  }
}

async function runOwnedScenario(plan, ports, { signal } = {}) {
  const owner = new OwnedStack(ports);
  const receipt = { id: plan.id, mode: plan.mode, status: 'FAIL', failures: [], events: owner.events };
  try {
    // preflight verifies prerequisites and every fixed/service port before any
    // acquisition. It returns reasons, never installs packages or evicts owners.
    validateOwnedPlan(plan);
    checkSignal(signal);
    const blocked = await ports.preflight(plan, { signal });
    checkSignal(signal);
    if (blocked.length) {
      receipt.status = 'BLOCKED';
      receipt.blocked = blocked;
      return receipt;
    }
    // Exclusive mkdir lives in prepare; never delete an existing run directory.
    await ports.prepare(plan, { signal });
    for (const spec of plan.preparations ?? []) await owner.job(spec, signal);
    for (const spec of plan.services ?? []) {
      const resource = await owner.acquire(spec, signal);
      await owner.ready(resource, signal);
    }
    await ports.afterReady(plan, { signal });
    for (const leg of plan.legs) {
      if (leg.action === 'restart-engine') await owner.restart(signal);
      else await owner.browser(leg.spec, { signal, restartProtocol: leg.restartProtocol });
    }
    receipt.status = plan.partial ? 'PARTIAL' : 'PASS';
  } catch (error) {
    receipt.failures.push(failure('scenario', error));
  } finally {
    await owner.close();
    receipt.failures.push(...owner.failures);
    receipt.remaining = owner.resources.filter(resource => !resource.removed).map(resource => resource.id);
    // Concrete adapters retain ambiguous acquisitions even when no ID could be
    // admitted. An empty remaining-ID list alone never proves zero leftovers.
    if (ports.diagnostics) {
      receipt.process = ports.diagnostics();
      receipt.unresolvedAcquisitions = receipt.process.acquisitions.filter(item => item.status === 'unresolved');
      if (receipt.unresolvedAcquisitions.length) receipt.status = 'FAIL';
    }
    if (receipt.failures.length || receipt.remaining.length) receipt.status = 'FAIL';
  }
  return receipt;
}

function qualificationResult(selection, receipts) {
  const expected = selection.selected.map(scenario => scenario.id);
  const received = receipts.map(receipt => receipt.id);
  const complete = expected.length === received.length && expected.every((id, index) => id === received[index]);
  const failed = !complete || receipts.some(receipt => !['PASS', 'PARTIAL'].includes(receipt.status));
  return { group: selection.group, status: failed ? 'FAIL' : selection.partial || receipts.some(receipt => receipt.status === 'PARTIAL') ? 'PARTIAL' : 'PASS',
    exitCode: failed ? 1 : 0, complete, selected: expected, unselected: selection.unselected, receipts };
}

module.exports = { failure, checkSignal, requireExit, requireReleased, resolveTokens, scenarioEnvironment, restartFiles, validateOwnedPlan,
  OwnedStack, runOwnedScenario, qualificationResult };
