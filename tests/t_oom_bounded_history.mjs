import { assertEquals } from "jsr:@std/assert";
import { makeGenerationTimes } from "../src/backings/comfy-generation.mjs";
import { Jobs } from "../src/jobs.mjs";

const address = "fixture:8188";
const terminal = (id) => ({ id, terminal: true, outcome: "success" });

function historyRig(options = {}) {
  const history = [], calls = [], running = [], pending = [];
  const jobs = new Jobs({
    hosts: { source: address },
    client: () => ({
      queue: () => ({ running, pending }),
      history({ maxItems, promptId }) {
        calls.push({ maxItems, promptId });
        if (promptId) return history.filter(({ id }) => id === promptId);
        return maxItems === undefined ? history : history.slice(-maxItems);
      },
    }),
    ...options,
  });
  return { jobs, history, calls, running, pending };
}

Deno.test("OOM history: startup baselines only the latest 64 items", async () => {
  const { jobs, history, calls } = historyRig();
  history.push(...Array.from({ length: 65 }, (_, index) => terminal(`old-${index}`)));

  await jobs.tick();

  assertEquals(calls.map(({ maxItems }) => maxItems), [64, 64]);
  assertEquals(jobs.snapshot("source").terminalRevision, 0);
  assertEquals(jobs.monitors.get(address).seen.has("old-0"), false);
});

Deno.test("OOM history: a missed boundary reports a gap at the 256-item ceiling", async () => {
  const { jobs, history, calls } = historyRig({ maxHistoryWindow: 256 });
  history.push(terminal("boundary"));
  await jobs.tick();
  calls.length = 0;
  history.push(...Array.from({ length: 300 }, (_, index) => terminal(`new-${index}`)));

  await jobs.tick();

  assertEquals(calls.map(({ maxItems }) => maxItems), [64, 128, 256]);
  const snapshot = jobs.snapshot("source");
  assertEquals(snapshot.historyGap, true);
  assertEquals(snapshot.resyncRevision, 1);
  assertEquals(snapshot.terminalRevision, 256);
  await jobs.tick();
  assertEquals(jobs.snapshot("source").resyncRevision, 1);
});

Deno.test("OOM history: terminal ID retention is FIFO and leaves unresolved IDs tracked", async () => {
  const { jobs, history, calls, running, pending } = historyRig({ maxSeenIds: 2000 });
  running.push("unresolved-running");
  pending.push("unresolved-pending");
  await jobs.tick();
  running.length = 0;
  pending.length = 0;

  for (let offset = 0; offset < 5000; offset += 200) {
    history.push(...Array.from({ length: 200 }, (_, index) => terminal(`job-${offset + index}`)));
    await jobs.tick();
  }

  const { seen, tracked } = jobs.monitors.get(address);
  assertEquals(seen.size, 2000);
  assertEquals(seen.values().next().value, "job-3000");
  assertEquals(seen.has("job-4999"), true);
  assertEquals([...tracked], ["unresolved-running", "unresolved-pending"]);
  assertEquals(calls.slice(-2).map(({ promptId }) => promptId), [...tracked]);
  assertEquals(jobs.snapshot("source").terminalRevision, 5000);
});

function generation(id, ...filenames) {
  return {
    outputs: { "9": { images: filenames.map((filename) => ({ filename, subfolder: "", type: "output" })) } },
    status: {
      completed: true, status_str: "success", messages: [
        ["execution_start", { prompt_id: id, timestamp: 100 }],
        ["execution_success", { prompt_id: id, timestamp: 150 }],
      ],
    },
  };
}

Deno.test("OOM generation time: FIFO eviction removes old timing but keeps surviving reuse ambiguous", () => {
  const times = makeGenerationTimes();
  times.observe({ first: generation("first", "reused.png", "old.png") });
  assertEquals(times.read("old.png"), 50);
  times.observe({ second: generation("second", "reused.png", "surviving.png") });
  assertEquals(times.read("reused.png"), null);

  const later = Object.fromEntries(Array.from({ length: 1999 }, (_, index) => {
    const id = `later-${index}`;
    return [id, generation(id, `${id}.png`)];
  }));
  times.observe(later);

  assertEquals(times.read("old.png"), null);
  assertEquals(times.read("surviving.png"), 50);
  assertEquals(times.read("later-1998.png"), 50);
  assertEquals(times.read("reused.png"), null);
});
