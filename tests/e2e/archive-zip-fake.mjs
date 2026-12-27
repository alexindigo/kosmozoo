// Add a synthetic, comment-free ZIP to the standard fake ComfyUI server.
import { archiveGraph, archiveMembers, archiveName, archiveSchema, testZip } from "../helpers/zip.mjs";

const zip = testZip(archiveMembers);
const mtime = new Date("2031-01-01T00:00:00Z");
const graph = {
  ...archiveGraph,
  "10:63": { ...archiveGraph["10:63"], inputs: { ...archiveGraph["10:63"].inputs, image: ["14", 0] } },
  14: { class_type: "LoadImage", inputs: { image: "canny.png" } },
};
const history = {
  prompt: [900, "archive-fixture", graph],
  outputs: { 13: { zip_download: [{ filename: archiveName, subfolder: "", type: "output" }] } },
};

async function handle(request) {
  const url = new URL(request.url);
  const { pathname, search, searchParams } = url;
  if (pathname === "/api/view" && searchParams.get("filename") === archiveName) {
    return new Response(request.method === "HEAD" ? null : zip, {
      headers: {
        "Content-Type": "application/zip", "Content-Length": String(zip.length),
        "Last-Modified": mtime.toUTCString(),
        ETag: `"${(BigInt(mtime.getTime()) * 1_000_000n).toString(16)}-${zip.length.toString(16)}"`,
      },
    });
  }
  // Root inventory is the case supported without AssetsPlus.
  if (pathname === "/api/assets_plus/config" || pathname === "/api/assets_plus/output/list") {
    return new Response("not installed", { status: 404 });
  }
  const upstream = await fetch(new Request(`http://127.0.0.1:19914${pathname}${search}`, request));
  if (!upstream.ok) return upstream;
  switch (pathname) {
    case "/internal/files/input":
    case "/internal/files/output":
      return Response.json([`${archiveName} [${zip.length}]`, ...await upstream.json()]);
    case "/api/history":
      return Response.json({ ...await upstream.json(), "archive-fixture": history });
    case "/api/object_info": {
      const schema = await upstream.json();
      return Response.json({
        ...schema, ...archiveSchema,
        KosmozooOpticalIconSet: {
          ...archiveSchema.KosmozooOpticalIconSet,
          input: { required: { ...archiveSchema.KosmozooOpticalIconSet.input.required, image: ["IMAGE"] } },
        },
      });
    }
    default:
      return upstream;
  }
}

Deno.serve({ hostname: "127.0.0.1", port: 19912 }, handle);
