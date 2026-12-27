// tests/e2e/cdp.cjs — minimal Chrome DevTools Protocol driver.
//
// Zero npm dependencies: launches the Playwright image's Chromium headless,
// talks CDP over Node 22's built-in WebSocket. Just enough for this suite:
// navigate, evaluate (awaitPromise + returnByValue), key dispatch, bounded
// polling.

const { spawn } = require("node:child_process");
const http = require("node:http");
const fs = require("node:fs");
const nodePath = require("node:path");
const { temporaryPath } = require("./paths.cjs");

function readProcessorCounters(read = () => fs.readFileSync("/proc/stat", "utf8")) {
  try {
    const line = read().split("\n").find(line => /^cpu\s/.test(line));
    const values = line?.trim().split(/\s+/).slice(1).map(Number);
    if (!values || values.length < 8 || values.some(value => !Number.isFinite(value) || value < 0)) return null;
    return [values[0], values[1], values[2], values[5], values[6], values[7]];
  } catch { return null; } // Other systems have no /proc/stat: ordinary wall time.
}

function processorShare(previous, current) {
  if (!previous || !current) return 1;
  const delta = current.map((value, index) => value - previous[index]);
  if (delta.some(value => value < 0)) return 1; // Reset: establish a fresh baseline.
  const busy = delta.slice(0, 5).reduce((sum, value) => sum + value, 0);
  const steal = delta[5];
  return steal ? Math.max(1 / 6, busy / (busy + steal)) : 1;
}

// Time denied by the hypervisor is not waiting time. Sample requested CPU
// (user + nice + system + irq + softirq + steal), excluding idle/iowait.
// Reuse the last measured share between samples, at most one read per second.
// Each observation advances monotonically by wall delta * share; the 1/6
// floor bounds hangs to six times their limit. Missing/reset counters use 1.
function processorClock(now = Date.now, read = () => fs.readFileSync("/proc/stat", "utf8")) {
  let last = now(), sampled = last, elapsed = 0, share = 1;
  let counters = readProcessorCounters(read);
  return {
    now() {
      const time = now();
      if (time - sampled >= 1000) {
        const next = readProcessorCounters(read);
        share = processorShare(counters, next);
        counters = next;
        sampled = time;
      }
      elapsed += Math.max(0, time - last) * share;
      last = time;
      return elapsed;
    },
    diagnostic() { return share < 0.9 ? ` (processor share ${share.toFixed(3)})` : ""; },
  };
}

// Test-driver state only. Each document owns its probe and settled latch.
function firstLoadProbe(doc = document, timing = performance,
  loadStore = async () => {
    const [, store, solid] = await Promise.all([
      import("/main.js"), import("/store/instance.js"), import("/vendor/solid/solid.mjs"),
    ]);
    return { ...store, createRoot: solid.createRoot, createEffect: solid.createEffect };
  }) {
  const key = "__kosmozooTestFirstLoad";
  const documentId = timing.timeOrigin;
  if (!doc.querySelector('#app') ||
      !doc.querySelector('script[type="module"][src="/main.js"]')) return { pending: false, documentId };
  let probe = doc[key];
  function settled(state) {
    const inventory = state.inventory;
    return state.noSources() || (state.host() && !inventory.loading) ||
      inventory.coverage !== null ||
      state.chips.some(chip => chip.kind === "error" && /^load failed:/.test(chip.msg));
  }
  if (!probe) {
    probe = doc[key] = { stage: "modules", store: null, settled: false, failed: false };
    // Do not await modules inside an observation: the progress guard owns them.
    loadStore().then(
      module => {
        probe.store = module.appStore;
        // Latch acceptance even between polls (or during an intentional hold
        // observed with firstLoad: "counts"). Retire the observer once settled.
        if (module.createRoot) module.createRoot(dispose => module.createEffect(() => {
          if (settled(probe.store.state)) { probe.settled = true; dispose(); }
        }));
      },
      () => { probe.failed = true; },
    );
  }
  if (probe.failed || probe.settled) return { pending: false, documentId };
  const state = probe.store?.state;
  if (state) {
    const inventory = state.inventory;
    if (settled(state)) {
      probe.settled = true;
      return { pending: false, documentId };
    }
    probe.stage = inventory.loading ? "list pending" :
      doc.querySelector("#chrome") ? "first request" : "rendering";
  }
  const resources = timing.getEntriesByType("resource").filter(entry =>
    /\/(?:store\/|main\.js|api\/(?:collections$|settings|nodes|prefetch)|entries\?inventory=1)/.test(entry.name));
  return { pending: true, documentId, stage: probe.stage, progress: `${probe.stage}:${resources.length}` };
}

// A separate guard owns startup. The caller's original limit is unchanged.
function firstLoadClock(now) {
  let started = now, progressed = now, progress, pending = false, deadlineStart = now, documentId;
  return {
    observe(snapshot, time) {
      if (snapshot.documentId !== documentId) {
        const changed = documentId !== undefined;
        documentId = snapshot.documentId;
        if (changed) {
          started = progressed = deadlineStart = time;
          pending = false;
          progress = undefined;
        }
      }
      if (snapshot.pending) {
        if (!pending) started = progressed = time;
        if (snapshot.progress !== progress) progressed = time;
        pending = true;
        progress = snapshot.progress;
        // An in-flight inventory has no intermediate browser-visible progress.
        // Its owner supplies the request deadline; retain only our outer guard.
        if (time - started >= 300000 || (snapshot.stage !== "list pending" && time - progressed >= 60000)) {
          return `first load ${time - started >= 300000 ? "exceeded 5 minutes" : "stalled for 60s"} (${snapshot.stage})`;
        }
      } else {
        if (pending) deadlineStart = time;
        pending = false;
      }
      return null;
    },
    expired(time, limit) { return !pending && time - deadlineStart > limit; },
  };
}

// the browser comes from the Playwright image — its build dir is DISCOVERED
// from the image's own /ms-playwright content, never hand-synced with the
// image tag in run.sh (I5)
function chromiumBin() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  const root = "/ms-playwright";
  const dirs = fs.readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const bin = nodePath.join(root, d, "chrome-linux", "chrome");
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(`no chromium build found under ${root}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function disconnected(message) {
  return Object.assign(new Error(message), { code: "CDP_DISCONNECTED" });
}

function transientEvaluationError(error) {
  return /Promise was collected|Execution context was destroyed|Cannot find context|Inspected target navigated or closed/.test(
    (error.cause ?? error).message,
  );
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (c) => body += c);
      res.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on("error", reject);
  });
}

class CDP {
  static async launch(port = 9333, { windowSize } = {}) {
    const proc = spawn(chromiumBin(), [
      "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
      "--disable-gpu", "--hide-scrollbars", "--mute-audio",
      // suites that emulate a viewport wider than the 800×600 default window
      // must size the physical window to fit — Input events beyond it are
      // silently dropped (the diff suite passes 1600,1000 for its 1400×900)
      ...(windowSize ? [`--window-size=${windowSize}`] : []),
      `--remote-debugging-port=${port}`, `--user-data-dir=${temporaryPath(`cdp-profile-${port}`)}`,
      "about:blank",
    ], { stdio: "ignore" });
    for (let i = 0; i < 150; i++) {
      try {
        const list = await getJson(`http://127.0.0.1:${port}/json/list`);
        const page = list.find((t) => t.type === "page");
        if (page) {
          const cdp = new CDP(proc, page.webSocketDebuggerUrl);
          await cdp.connect();
          return cdp;
        }
      } catch { /* not up yet */ }
      await sleep(100);
    }
    proc.kill();
    throw new Error("chromium devtools endpoint did not come up");
  }

  constructor(proc, wsUrl, { closeTimeoutMs = 3000, killTimeoutMs = 3000 } = {}) {
    this.proc = proc;
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.closeTimeoutMs = closeTimeoutMs;
    this.killTimeoutMs = killTimeoutMs;
    this.terminal = null;
    this.closing = false;
    this.closeTask = null;
    this.exit = null;
    this.processError = null;
    this.connectReject = null;
    this.exitTask = new Promise((resolve) => {
      const exited = (code, signal) => {
        this.exit = { code, signal };
        this.disconnect(disconnected(`browser exited (${code ?? signal})`));
        resolve(this.exit);
      };
      proc.once("exit", exited);
      proc.on("error", (error) => {
        this.processError = error;
        this.disconnect(error);
      });
      if (proc.exitCode !== null || proc.signalCode !== null) {
        exited(proc.exitCode, proc.signalCode);
      }
    });
  }

  disconnect(error) {
    this.terminal ??= error;
    this.connectReject?.(error);
    this.connectReject = null;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
  }

  connect() {
    if (this.terminal) return Promise.reject(this.terminal);
    return new Promise((resolve, reject) => {
      this.connectReject = reject;
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => {
        this.connectReject = null;
        if (this.terminal) reject(this.terminal);
        else resolve();
      };
      const ended = (error) => { this.disconnect(error); reject(error); };
      this.ws.onerror = () => ended(disconnected("CDP socket error"));
      this.ws.onclose = () => ended(disconnected("CDP socket closed"));
      this.ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message));
          else resolve(msg.result);
        }
      };
    });
  }

  async send(method, params = {}) {
    if (method === "Runtime.evaluate" && params.awaitPromise) return this.evaluateHeld(params);
    return this.sendRaw(method, params);
  }

  async evaluateHeld(params) {
    // Runtime.evaluate's awaited result is weakly held by Chromium. Acquire a
    // remote handle first, so every command (not just imports) has an owner.
    const initial = await this.sendRaw("Runtime.evaluate", { ...params, awaitPromise: false, returnByValue: false });
    const objectId = initial.result?.objectId;
    if (!objectId) return initial;
    const promise = initial.result.subtype === "promise";
    if (!promise && !params.returnByValue) return initial;
    let failure;
    try {
      if (initial.exceptionDetails) return initial;
      if (promise) return await this.sendRaw("Runtime.awaitPromise", {
        promiseObjectId: objectId, returnByValue: params.returnByValue, generatePreview: params.generatePreview,
      }, { timeoutMs: 300000, description: `CDP.evaluate ${params.expression.replace(/\s+/g, " ").slice(0, 180)}` });
      // Serialize a synchronous object without re-executing its expression.
      return await this.sendRaw("Runtime.callFunctionOn", {
        objectId, functionDeclaration: "function() { return this; }",
        returnByValue: true, generatePreview: params.generatePreview,
      });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      try { await this.sendRaw("Runtime.releaseObject", { objectId }); }
      catch (error) {
        // A navigated/disconnected context already released its handles. Keep
        // the original command failure, rather than replacing it with cleanup.
        if (!failure && !transientEvaluationError(error) && error.code !== "CDP_DISCONNECTED" &&
            !/Could not find object|Invalid remote object id/.test(error.message)) throw error;
      }
    }
  }

  sendRaw(method, params, { timeoutMs, description = method } = {}) {
    if (this.terminal) return Promise.reject(this.terminal);
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(disconnected("CDP socket is not open"));
    if (this.closing && method !== "Browser.close") return Promise.reject(disconnected("browser is closing"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      let timer;
      const settle = callback => value => { clearTimeout(timer); callback(value); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      if (timeoutMs !== undefined) timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${description}: timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }

  // Evaluate an expression; awaits if it returns a promise, returns by value.
  async evaluate(expression) {
    try {
      return await this.evaluateRaw(expression);
    } catch (cause) {
      // An evaluation may have performed an effect: identify it, never replay it.
      const preview = expression.replace(/\s+/g, " ").slice(0, 180);
      throw Object.assign(new Error(`CDP.evaluate ${preview}: ${cause.message}`, { cause }), { code: cause.code });
    }
  }

  async evaluateRaw(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (r.exceptionDetails) {
      throw new Error("page exception: " + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    }
    return r.result.value;
  }

  async goto(url) {
    await this.send("Page.enable");
    const navigation = await this.send("Page.navigate", { url });
    if (navigation.errorText) throw new Error(`navigation failed: ${navigation.errorText}`);
    // A previous document can already be complete while the requested loader
    // has not committed. Same-document navigation intentionally has no loaderId.
    await this.waitForDocument(
      navigation.loaderId ? (frame) => frame.id === navigation.frameId && frame.loaderId === navigation.loaderId : null,
      `navigation did not become ready: ${url}`,
    );
  }

  async reload() {
    await this.send("Page.enable");
    const previous = (await this.send("Page.getFrameTree")).frameTree.frame;
    await this.send("Page.reload");
    await this.waitForDocument(
      (frame) => frame.id === previous.id && frame.loaderId !== previous.loaderId,
      "reload did not commit a fresh ready document",
    );
  }

  async waitForDocument(matchesFrame, timeoutMessage) {
    const clock = processorClock(this.pollNow, this.pollReadStat);
    const pause = this.pollSleep ?? sleep;
    for (;;) {
      const frame = matchesFrame ? (await this.send("Page.getFrameTree")).frameTree.frame : null;
      if (!matchesFrame || matchesFrame(frame)) {
        try { if (await this.evaluate("document.readyState !== 'loading'")) return; }
        catch (error) {
          if (!transientEvaluationError(error)) throw error;
        }
      }
      if (clock.now() >= 20000) throw new Error(timeoutMessage + clock.diagnostic());
      await pause(50);
    }
  }

  async readySource(name) {
    await this.poll(`(async()=>(await import('/store/instance.js')).appStore.state.host()===${JSON.stringify(name)})()`);
    await this.evaluate(`(async()=>(await import('/store/instance.js')).appStore.actions.hosts.select(${JSON.stringify(name)}))()`);
  }

  // Fronting acknowledgement is not a focus guarantee: another native tab can
  // take focus and leave this document unfocused. Observe it, or fail boundedly.
  async focus(timeoutMs = 10000) {
    await this.send("Page.bringToFront");
    try {
      await this.poll("document.hasFocus()", timeoutMs, 50, { firstLoad: "counts" });
    } catch (cause) {
      throw new Error("Document focus was not established after Page.bringToFront", { cause });
    }
  }

  // Bounded polling — a condition that can't become true fails with a
  // timeout instead of freezing the page with an infinite rAF loop.
  async poll(expression, timeoutMs = 10000, intervalMs = 50, { firstLoad = "waits" } = {}) {
    const processor = processorClock(this.pollNow, this.pollReadStat);
    const now = () => processor.now();
    const pause = this.pollSleep ?? sleep;
    const clock = firstLoadClock(now());
    let lastError, snapshot = { pending: false };
    for (;;) {
      try {
        snapshot = firstLoad === "counts" ? { pending: false } :
          await this.evaluate(`(${firstLoadProbe.toString()})()`);
        const failure = clock.observe(snapshot, now());
        if (failure) throw new Error(`${failure}${processor.diagnostic()}: ${expression}`);
        // Imports in predicates must not hide stalled module loading behind
        // Runtime.awaitPromise. Once modules exist, keep checking the original
        // predicate even while the list is pending; only its clock is paused.
        if (snapshot.pending && snapshot.stage === "modules") {
          await pause(intervalMs);
          continue;
        }
        const v = await this.evaluate(expression);
        if (v) return v;
      } catch (error) {
        // Poll callers supply repeatable observations. A retired promise or
        // document can be observed again, but cannot reset the outer deadline.
        if (!transientEvaluationError(error)) throw error;
        lastError = error;
        const failure = clock.observe(snapshot, now());
        if (failure) throw new Error(`${failure}${processor.diagnostic()}: ${expression}`, { cause: lastError });
      }
      if (clock.expired(now(), timeoutMs)) {
        throw new Error(`poll timeout (${timeoutMs}ms)${processor.diagnostic()}: ${expression.slice(0, 90)}`, { cause: lastError });
      }
      await pause(intervalMs);
    }
  }

  // App listens on document keydown; synthetic events reach it.
  // mods: { shift, alt, ctrl, meta }.
  async key(key, mods = {}) {
    await this.evaluate(
      `document.dispatchEvent(new KeyboardEvent("keydown", {
        key: ${JSON.stringify(key)}, bubbles: true,
        shiftKey: ${!!mods.shift}, altKey: ${!!mods.alt},
        ctrlKey: ${!!mods.ctrl}, metaKey: ${!!mods.meta},
      })), true`,
    );
  }

  // Mouse via Input domain (synthesizes pointer events too).
  // modBits: alt=1 ctrl=2 meta=4 shift=8.
  async mouse(type, x, y, opts = {}) {
    await this.send("Input.dispatchMouseEvent", {
      type, x, y,
      button: opts.button ?? "left",
      clickCount: opts.clickCount ?? 0,
      modifiers: opts.modifiers ?? 0,
      // widgets that track the pressed-button state (noUiSlider ends a
      // drag on a move with buttons === 0) need the real button mask
      ...(opts.buttons !== undefined ? { buttons: opts.buttons } : {}),
      ...(type === "mouseWheel" ? { deltaX: opts.deltaX ?? 0, deltaY: opts.deltaY ?? 0 } : {}),
    });
  }

  // trusted click on an element's center (I7: real input events, not
  // synthetic dispatchEvent — controls see exactly what a user produces)
  async clickAt(selector) {
    const box = await this.evaluate(`(async () => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      // a trusted click lands at viewport coordinates — scroll the target
      // into view first (rows below a scroll container's fold have rects
      // outside the clickable area)
      el.scrollIntoView({ block: "center", inline: "nearest" });
      // Scrolling can schedule popup placement on the next rendering frame.
      // Read the settled box, not coordinates invalidated by that very scroll.
      // Two consecutive rendering frames must agree before we press.
      const deadline = performance.now() + 10000;
      let previous = null;
      for (;;) {
        await new Promise(requestAnimationFrame);
        if (!el.isConnected) throw new Error("clickAt: target retired before placement");
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (r.width > 0 && r.height > 0 && previous &&
            ["left", "top", "width", "height"].every(key => r[key] === previous[key])) return { x, y };
        if (performance.now() > deadline) throw new Error("clickAt: target geometry did not settle " + JSON.stringify({selector:${JSON.stringify(selector)},box:r.toJSON()}));
        previous = r;
      }
    })()`);
    if (!box) throw new Error("clickAt: no element for " + selector);
    await this.mouse("mousePressed", box.x, box.y, { clickCount: 1, buttons: 1 });
    await this.mouse("mouseReleased", box.x, box.y, { clickCount: 1, buttons: 0 });
  }

  // trusted key via the Input domain — for widgets whose handlers ignore
  // synthetic KeyboardEvents (noUiSlider's keyboard support)
  async keyTrusted(key, { code = key, vk = 0 } = {}) {
    for (const type of ["rawKeyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", {
        type, key, code,
        windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      });
    }
  }

  async drag(x0, y0, x1, y1, { steps = 6, modifiers = 0 } = {}) {
    await this.mouse("mousePressed", x0, y0, { clickCount: 1, modifiers, buttons: 1 });
    for (let i = 1; i <= steps; i++) {
      await this.mouse("mouseMoved", x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps, { modifiers, buttons: 1 });
      await sleep(16);
    }
    await this.mouse("mouseReleased", x1, y1, { clickCount: 1, modifiers, buttons: 0 });
  }

  waitForExit(timeoutMs) {
    if (this.exit) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.exitTask.then(() => { clearTimeout(timer); resolve(true); });
    });
  }

  close() {
    if (!this.closeTask) {
      const previousError = this.terminal;
      this.closing = true;
      this.closeTask = this.shutdown(previousError);
    }
    return this.closeTask;
  }

  async shutdown(previousError) {
    let closeError, forced = false;
    // Observe the request immediately, but await the owned process, not a reply
    // that Chromium may never deliver before closing its DevTools transport.
    const request = this.send("Browser.close").catch((error) => { closeError = error; });
    try {
      if (!await this.waitForExit(this.closeTimeoutMs)) {
        forced = true;
        this.proc.kill("SIGKILL");
        if (!await this.waitForExit(this.killTimeoutMs)) throw new Error("browser did not exit after shutdown fallback");
      }
      this.disconnect(disconnected("browser closed"));
      await request;
      if (previousError) throw previousError;
      if (this.processError) throw this.processError;
      if (closeError && closeError.code !== "CDP_DISCONNECTED") throw closeError;
      if (this.exit.code !== 0 && !(forced && this.exit.signal === "SIGKILL")) {
        throw new Error(`browser shutdown failed (${this.exit.code ?? this.exit.signal})`);
      }
    } finally {
      this.disconnect(disconnected("browser closed"));
      this.ws?.close();
    }
  }
}

// install the Runtime.exceptionThrown collector on a connected page: the
// returned array fills with uncaught page errors — assert it empty at the
// end of the suite (declared-but-never-populated arrays cannot fail)
async function collectPageErrors(page) {
  const pageErrors = [];
  await page.send("Runtime.enable");
  const orig = page.ws.onmessage;
  page.ws.onmessage = (ev) => {
    orig(ev);
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.method === "Runtime.exceptionThrown") {
      const d = msg.params.exceptionDetails;
      pageErrors.push(String(d.exception?.description ?? d.text).split("\n")[0]);
    }
  };
  return pageErrors;
}

module.exports = { CDP, sleep, collectPageErrors, chromiumBin, firstLoadProbe, firstLoadClock,
  readProcessorCounters, processorShare, processorClock };
