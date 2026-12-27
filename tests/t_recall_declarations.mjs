import { assert, assertEquals } from "jsr:@std/assert";
import process from "node:process";
import { missingRecallDeclaration, parameterCatalogue } from "../src/features/variations/inspection.mjs";
import { buildContext } from "../src/context.mjs";
import { makeVariationEditor } from "../client-solid/features/variations/editor.js";
import { encodeHistoryRecipe } from "../src/features/variations/history-codec.mjs";

Deno.test("recall declarations: only dormant rows known to be undeclared can omit a declaration", () => {
  const catalogue = parameterCatalogue({ node: { class_type: "Example", inputs: { field: "kept" } } });
  const parameter = catalogue.parameters[0], id = parameter.id;
  for (const fixture of [
    { label: "absent parameter", parameters: [], saved: "unknown", enabled: false, blocks: true },
    { label: "changed domain", domain: "numeric", saved: "unknown", enabled: false, blocks: true },
    { label: "lost declaration", saved: "known", enabled: false, blocks: true },
    { label: "enabled undeclared row", saved: "unknown", enabled: true, blocks: true },
    { label: "legacy declaration unknown", enabled: false, blocks: true },
    { label: "dormant undeclared row", saved: "unknown", enabled: false, blocks: false },
    { label: "current declaration available", current: "known", enabled: true, blocks: false },
  ]) {
    const entry = { metadata: fixture.saved ? { schema: { status: fixture.saved } } : {}, values: { enabled: fixture.enabled } };
    const current = { parameters: fixture.parameters ?? [{ ...parameter, schema: { ...parameter.schema, status: fixture.current ?? "unknown" } }] };
    assertEquals(missingRecallDeclaration(current, { [fixture.domain ?? "texts"]: { [id]: entry } }),
      fixture.blocks ? id : null, fixture.label);
  }
});

Deno.test("recall HTTP: full saved editor preserves dormant upload metadata across restart and executes unchanged upload", async () => {
  const previous = process.argv.slice(2);
  process.argv.splice(2, process.argv.length - 2, "--port", "0");
  const dir = await Deno.makeTempDir({ prefix: "kz-recall-undeclared-" });
  let engine, servers = [];
  async function reopen() {
    await engine?.close();
    engine = await buildContext({ start: false, env: { HOME: dir, KOZMOZOO_STATE: dir,
      KOZMOZOO_CACHE: `${dir}/cache`, KOZMOZOO_HOSTS: `fake=127.0.0.1:${servers[0].addr.port}`,
      KOZMOZOO_PLUGINS: `${dir}/no-plugins` } });
  }
  async function call(method, path, body) {
    const response = await engine.router.handle(new Request(`http://localhost/api/features/variations${path}`, {
      method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    }));
    const data = await response.json();
    assertEquals(response.status, 200, JSON.stringify(data));
    return data;
  }
  try {
    ({ servers } = await import("./fake-comfy.mjs"));
    const configured = await fetch(`http://127.0.0.1:${servers[0].addr.port}/__test/activity`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ captureEnqueue: true }),
    });
    assertEquals(configured.status, 200);
    await configured.json();
    await reopen();
    const filename = "flux-controlnet.png";
    await engine.ctx.ingest.ensure("fake", filename);
    const probe = await call("GET", `/probe/fake%3A${filename}`);
    const target = { id: `fake:${filename}`, host: "fake", filename, origin: probe.context.origin, context: probe.context };
    let captured;
    const editor = makeVariationEditor({ targets: [target], currentOrigin: () => target.origin,
      services: { history: { capture(ticket) { captured = ticket; throw new Error("capture boundary"); }, finish() {} } } });
    try {
      editor.installCatalogue(probe);
      editor.installInputs({ origin: target.origin, files: ["canny.png", "ref.png"] });
      editor.setEnabled("9.denoise", true);
      editor.edit("numeric", "9.denoise", "mode", "value");
      editor.edit("numeric", "9.denoise", "value", "0.9");
      await editor.run();
    } finally { editor.dispose(); }
    assert(captured);
    const runId = captured.runId, encoded = encodeHistoryRecipe(captured.snapshot, runId);
    const upload = encoded.recipe.texts["43.upload"];
    assert(upload && upload.metadata.schema.status !== "known");
    assertEquals(upload.values.enabled, false);
    await call("POST", "/history", { runId, format: 1, cohortMode: "single",
      targets: [target], recipe: encoded.recipe, resources: encoded.resources });
    await call("POST", `/history/${runId}/prepare`, {});
    for (const restart of [false, true]) {
      if (restart) await reopen();
      const opened = await call("POST", `/history/${runId}/open`);
      assertEquals(opened.recipe.texts["43.upload"].metadata.schema.status, upload.metadata.schema.status,
        `declaration status survives open (restart=${restart})`);
      const current = await call("GET", `/probe/fake%3A${filename}`);
      const catalogue = await call("GET", `/history/${runId}/catalogue?${new URLSearchParams({
        lease: opened.leaseId, target: "0", destination: JSON.stringify(current.context.origin),
      })}`);
      assertEquals(catalogue.recallUnavailable, undefined, JSON.stringify(catalogue.recallUnavailable));
      if (!restart) continue;
      // Recall starts a new Run; the interrupted original must never be resumed.
      const nextId = crypto.randomUUID(), next = encodeHistoryRecipe(opened.recipe, nextId);
      await call("POST", "/history", { runId: nextId, format: 1, cohortMode: "single",
        targets: opened.targets, recipe: next.recipe, resources: next.resources });
      const prepared = await call("POST", `/history/${nextId}/prepare`, {});
      const result = await call("POST", `/history/${nextId}/targets/0/run`, {
        destination: current.context.origin, manifestDigest: prepared.manifestDigest,
      });
      assertEquals(result.effectCounts.confirmed, 1, JSON.stringify(result));
      const response = await fetch(`http://127.0.0.1:${servers[0].addr.port}/__test/enqueues`);
      assertEquals(response.status, 200);
      const jobs = await response.json();
      assertEquals(jobs.length, 1);
      assertEquals(jobs[0].prompt["43"].inputs.upload, "image");
      assertEquals(jobs[0].prompt["9"].inputs.denoise, 0.9);
    }
  } finally {
    await engine?.close();
    await Promise.all(servers.map(server => server.shutdown()));
    process.argv.splice(2, process.argv.length - 2, ...previous);
    await Deno.remove(dir, { recursive: true });
  }
});
