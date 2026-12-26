import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { observeUndoExpiry } = createRequire(import.meta.url)("./e2e/down-vote-undo.cjs");

function observerClock() {
  let now = 0, next = 0;
  const timers = new Map(), observers = new Set();
  const ports = {
    performance: { now: () => now },
    setTimeout(fn, delay) { const id = ++next; timers.set(id, { at: now + delay, fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  };
  return { ports, timers, observers,
    tick(at) {
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= at).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at; timers.delete(due[0]); due[1].fn();
      }
      now = at;
    },
    mutate() { for (const observer of [...observers]) observer.fn(); },
  };
}

for (const mode of ["expires", "already-gone", "gone-before-observer", "never-expires"]) {
  Deno.test(`Undo expiry observation: ${mode} settles and releases observation`, async () => {
    const clock = observerClock(), button = { isConnected: mode !== "already-gone" };
    let outcome = "pending", value;
    const work = observeUndoExpiry(button, {}, clock.ports).then(result => { outcome = "resolved"; value = result; },
      error => { outcome = "rejected"; value = error; });
    if (mode === "gone-before-observer") { clock.tick(4499); button.isConnected = false; }
    clock.tick(4500);
    if (mode === "expires") { clock.tick(5000); button.isConnected = false; clock.mutate(); }
    clock.tick(10000);
    await Promise.resolve();
    assertEquals(outcome, mode === "never-expires" ? "rejected" : "resolved");
    await work;
    if (mode !== "never-expires") assertEquals(value.retained, mode === "expires");
    assertEquals(clock.observers.size, 0);
    assertEquals(clock.timers.size, 0);
  });
}
