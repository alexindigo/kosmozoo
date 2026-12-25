import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
const { recordTallVideo } = createRequire(import.meta.url)("./e2e/video-fixture.cjs");

function recording(mode) {
  const events = [], timers = new Map();
  let recorder;
  const video = {
    readyState: mode === "no-frame" ? 1 : 2, videoWidth: 1080, videoHeight: 1920,
    load() { if (this.src) { events.push("decode"); queueMicrotask(() => this.onloadeddata()); } },
    removeAttribute() { this.src = ""; },
  };
  const track = {
    requestFrame() {
      events.push("frame");
      recorder.ondataavailable({ data: new Blob(mode === "empty" ? [] : ["frame bytes"]) });
    },
    stop() { events.push("track stopped"); },
  };
  const globals = {
    Blob, Uint8Array, btoa,
    document: { createElement(tag) { return tag === "video" ? video : {
      getContext: () => ({ fillRect() {} }),
      captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }),
    }; } },
    MediaRecorder: class {
      constructor() { recorder = this; this.state = "inactive"; }
      start() { this.state = "recording"; events.push("start"); }
      stop() { this.state = "inactive"; events.push("stop"); this.onstop(); }
    },
    URL: { createObjectURL() { return "blob:fixture"; }, revokeObjectURL() { events.push("revoke"); } },
    setTimeout(fn) { timers.set("deadline", fn); return "deadline"; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn) { timers.set("frames", fn); return "frames"; },
    clearInterval(id) { timers.delete(id); },
  };
  return { task: runInNewContext(`(${recordTallVideo.toString()})()`, globals), events, timers };
}

Deno.test("video fixture requests a frame after starting and validates decoding before returning bytes", async () => {
  const h = recording("valid");
  assertEquals(atob(await h.task), "frame bytes");
  assertEquals(h.events, ["start", "frame", "stop", "decode", "track stopped", "revoke"]);
  assertEquals(h.timers.size, 0);
});

Deno.test("video fixture rejects empty recordings and files without a decoded frame", async () => {
  for (const mode of ["empty", "no-frame"]) {
    const h = recording(mode);
    const rejected = assertRejects(() => h.task, undefined, mode === "empty" ? "no decodable frame" : "no decoded");
    if (mode === "empty") h.timers.get("deadline")();
    await rejected;
    assert(h.events.includes("track stopped"));
    assertEquals(h.timers.size, 0);
  }
});
