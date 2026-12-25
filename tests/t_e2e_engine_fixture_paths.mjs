import { assertEquals, assertThrows } from "jsr:@std/assert";
import { createRequire } from "node:module";
import process from "node:process";
const require = createRequire(import.meta.url);
const { engineFixturePath } = require("./e2e/paths.cjs");
const { artifactMounts, resolveContainerPath } = require("./e2e/qualification-materialize.cjs");

Deno.test("engine fixture paths resolve to the same storage in source and installed-image modes", () => {
  const previous = process.env.E2E_WORKSPACE;
  process.env.E2E_WORKSPACE = "/work";
  try {
    const mounts = [
      { source: "/scenario/runtime", target: "/work/runtime", type: "directory", readOnly: false },
      { source: "/scenario/evidence", target: "/work/evidence", type: "directory", readOnly: false },
      { source: "/scenario/artifacts", target: "/work/artifacts", type: "directory", readOnly: false },
    ];
    const installed = artifactMounts({ directories: { runtime: "/scenario/runtime", roles: "/scenario/roles" } }, mounts);
    for (const name of ["zero-silent", "image-set"]) {
      const file = engineFixturePath(name, "nested", "image.png");
      for (const mode of [mounts, installed]) {
        assertEquals(resolveContainerPath(mode, file), `/scenario/runtime/engine-fixtures/${name}/nested/image.png`);
      }
    }
    for (const oldRoot of ["evidence", "artifacts"]) {
      assertThrows(() => resolveContainerPath(installed, `/work/${oldRoot}/folder/image.png`), Error, "Unmapped container path");
    }
  } finally {
    if (previous === undefined) delete process.env.E2E_WORKSPACE;
    else process.env.E2E_WORKSPACE = previous;
  }
});
