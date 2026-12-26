import { assertEquals } from "jsr:@std/assert";
import { createRequire } from "node:module";
const { observePresentedFrames } = createRequire(import.meta.url)("./e2e/presented-frame.cjs");

function frameFixture() {
  const callbacks = new Map(), events = new Map();
  let sequence = 0, scan, disconnected = false;
  const video = {
    isConnected: true, readyState: 2, seeking: false, currentSrc: "first.webm", currentTime: 0,
    requestVideoFrameCallback(callback) { callbacks.set(++sequence, callback); return sequence; },
    cancelVideoFrameCallback(id) { callbacks.delete(id); },
    addEventListener(name, callback) { events.set(name, callback); },
    removeEventListener(name) { events.delete(name); },
  };
  class Observer {
    constructor(callback) { scan = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  const owner = observePresentedFrames({ querySelectorAll: () => video.isConnected ? [video] : [] }, Observer);
  function present() {
    const [id, callback] = callbacks.entries().next().value;
    callbacks.delete(id);
    callback();
  }
  return { video, owner, present, event: name => events.get(name)(), scan: () => scan(),
    callbacks, events, disconnected: () => disconnected };
}

Deno.test("decoded video data is not proof of a presented frame", () => {
  const f = frameFixture();
  assertEquals(f.owner.has(f.video), false);
  f.present();
  assertEquals(f.owner.has(f.video), true);
  f.video.seeking = true; f.video.currentTime = 0.001; f.video.readyState = 1; f.event("seeking");
  assertEquals(f.owner.has(f.video), false);
  f.present();
  assertEquals(f.owner.has(f.video), false, "presentation alone does not finish a pending seek");
  f.video.seeking = false;
  assertEquals(f.owner.has(f.video), false, "presentation alone does not supply ready data");
  f.video.readyState = 4;
  assertEquals(f.owner.has(f.video), true, "presented first frame survives later native readiness");
  f.video.currentTime = 1;
  assertEquals(f.owner.has(f.video), false, "presentation belongs to the observed position");
  f.present();
  assertEquals(f.owner.has(f.video), true);
  f.video.currentSrc = "second.webm";
  assertEquals(f.owner.has(f.video), false);
  f.event("emptied");
  f.present();
  assertEquals(f.owner.has(f.video), true);
  f.owner.dispose();
  assertEquals(f.callbacks.size, 0);
  assertEquals(f.events.size, 0);
  assertEquals(f.disconnected(), true);
});

Deno.test("retired preview callbacks are cancelled and repeated scans do not duplicate them", () => {
  const f = frameFixture();
  f.scan();
  assertEquals(f.callbacks.size, 1);
  f.video.isConnected = false;
  f.scan();
  assertEquals(f.owner.has(f.video), false);
  assertEquals(f.callbacks.size, 0);
  f.owner.dispose();
});
