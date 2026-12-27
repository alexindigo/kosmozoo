import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { createTimerGate } = createRequire(import.meta.url)("./e2e/timer-gate.cjs");

function clock() {
  let next = 0;
  const tasks = new Map();
  return {
    setTimeout(fn, _ms, ...args) { const id = ++next; tasks.set(id, () => fn(...args)); return id; },
    clearTimeout(id) { tasks.delete(id); },
    tick() { const batch = [...tasks.values()]; tasks.clear(); for (const fn of batch) fn(); },
  };
}

Deno.test("timer gate retains only the selected callback until explicit observation completes", () => {
  const scope = clock(), gate = createTimerGate(scope, 120), seen = [];
  scope.setTimeout(value => seen.push(value), 120, "held");
  scope.setTimeout(() => seen.push("ordinary"), 30);
  scope.tick();
  assertEquals(seen, ["ordinary"]);
  assertEquals(gate.scheduled, 1);
  gate.flush();
  gate.flush();
  assertEquals(seen, ["ordinary", "held"]);
  assertEquals(gate.pending, 0);
});

Deno.test("timer gate respects cancellation, including cancellation by another callback", () => {
  const scope = clock(), gate = createTimerGate(scope, 120), seen = [];
  let second;
  scope.setTimeout(() => { seen.push("first"); scope.clearTimeout(second); }, 120);
  second = scope.setTimeout(() => seen.push("cancelled"), 120);
  const retired = scope.setTimeout(() => seen.push("retired"), 120);
  scope.clearTimeout(retired);
  gate.flush();
  assertEquals(seen, ["first"]);
});

Deno.test("timer gate restoration releases held work and restores native scheduling", () => {
  const scope = clock(), schedule = scope.setTimeout, cancel = scope.clearTimeout;
  const gate = createTimerGate(scope, 120), seen = [];
  scope.setTimeout(() => seen.push("held"), 120);
  gate.restore();
  assertEquals(scope.setTimeout, schedule);
  assertEquals(scope.clearTimeout, cancel);
  scope.setTimeout(() => seen.push("native"), 120);
  scope.tick();
  assertEquals(seen, ["held", "native"]);
});
