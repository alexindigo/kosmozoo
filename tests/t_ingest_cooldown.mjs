import { assertEquals } from "jsr:@std/assert";
import { Ingest } from "../src/ingest.mjs";
import { EngineLifetime } from "../src/lifetime.mjs";

function fakeClock() {
  let now = 0, next = 0;
  const timers = new Map();
  return {
    now: () => now,
    set(fn, delay) { const id = next++; timers.set(id, { fn, at: now + delay }); return id; },
    clear(id) { timers.delete(id); },
    get pending() { return timers.size; },
    advance(ms) {
      now += ms;
      for (const [id, timer] of timers) if (timer.at <= now) {
        timers.delete(id);
        timer.fn();
      }
    },
  };
}

function nextTurn() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

Deno.test("Ingest cooldown retains only names inside the live cooldown window", async () => {
  const clock = fakeClock();
  const ingest = new Ingest({}, { c: "example:1" }, {
    maxRevalidateQueuePerHost: 200, revalidateMs: 100, revalidationClock: clock,
  });
  let checks = 0;
  ingest.revalidateNow = async () => { checks++; };

  for (let wave = 0; wave < 5; wave++) {
    for (let i = 0; i < 200; i++) ingest.scheduleRevalidate("c", `${wave}-${i}.png`);
    ingest.scheduleRevalidate("c", `${wave}-0.png`);
    await nextTurn();
    assertEquals(checks, 200 * (wave + 1), "repeat requests are still suppressed");
    assertEquals(ingest.revalidationCooldownSize, 200);
    clock.advance(99);
    assertEquals(ingest.revalidationCooldownSize, 200, "unexpired entries remain");
    clock.advance(1);
    assertEquals(ingest.revalidationCooldownSize, 0, "the map drains at expiry even with no new requests");
    assertEquals(clock.pending, 0);
  }

  ingest.scheduleRevalidate("c", "roots.png");
  clock.advance(50);
  ingest.scheduleRevalidate("c", "roots.png", { kind: "input" });
  ingest.scheduleRevalidate("c", "roots.png", { kind: "temp" });
  await nextTurn();
  assertEquals(checks, 1003, "cooldowns are root-specific");
  assertEquals(clock.pending, 1, "one timer owns all names");
  clock.advance(50);
  assertEquals(ingest.revalidationCooldownSize, 2, "expiry does not clear newer entries");
  ingest.scheduleRevalidate("c", "roots.png");
  await nextTurn();
  assertEquals(checks, 1004, "the expired name can revalidate again");
  clock.advance(100);
});

Deno.test("Ingest cooldown evicts a retired source, not its alias, and stops on engine retirement", async () => {
  const clock = fakeClock();
  const lifetime = new EngineLifetime();
  const hosts = { c: "example:1", alias: "example:1" };
  let incarnation = "old";
  const ingest = new Ingest({ collectionIncarnation: id => id === "c" ? incarnation : "alias" }, hosts,
    { revalidateMs: 100, revalidationClock: clock, lifetime });
  let checks = 0;
  ingest.revalidateNow = async () => { checks++; };
  ingest.scheduleRevalidate("c", "other.png");
  ingest.scheduleRevalidate("c", "same.png");
  ingest.scheduleRevalidate("alias", "same.png");
  await nextTurn();
  incarnation = "new";
  ingest.scheduleRevalidate("c", "same.png");
  ingest.scheduleRevalidate("alias", "same.png");
  await nextTurn();
  assertEquals(checks, 4);
  assertEquals(ingest.revalidationCooldownSize, 2, "only this incarnation and the alias remain");
  lifetime.stop();
  ingest.scheduleRevalidate("c", "after-stop.png");
  assertEquals(checks, 4);
  assertEquals(ingest.revalidationCooldownSize, 0);
  assertEquals(clock.pending, 0);
});
