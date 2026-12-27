import * as BabelNS from "@babel/core";

const Babel = BabelNS.parseSync ? BabelNS : BabelNS.default;
// Node runners also serialize these browser-side functions with toString().
const globals = new Set((
  "global globalThis process console Buffer module exports require __dirname __filename " +
  "setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate queueMicrotask " +
  "fetch URL URLSearchParams Request Response Headers AbortController AbortSignal WebSocket " +
  "TextEncoder TextDecoder performance crypto structuredClone atob btoa " +
  "document window navigator location history screen localStorage sessionStorage " +
  "getComputedStyle matchMedia requestAnimationFrame cancelAnimationFrame " +
  "MutationObserver ResizeObserver IntersectionObserver Event CustomEvent MouseEvent PointerEvent " +
  "KeyboardEvent InputEvent WheelEvent DOMMatrix DOMParser Image ImageData HTMLMediaElement " +
  "HTMLElement HTMLInputElement HTMLVideoElement File Blob FileReader FormData " +
  "innerWidth innerHeight devicePixelRatio visualViewport Node NodeFilter CSS CSSStyleSheet " +
  "alert confirm prompt indexedDB Deno createImageBitmap OffscreenCanvas ReadableStream MediaRecorder"
).split(/\s+/));

export function unboundNames(source, filename = "scenario.cjs") {
  const ast = Babel.parseSync(source, { filename, babelrc: false, configFile: false,
    sourceType: "unambiguous" });
  const missing = [];
  Babel.traverse(ast, {
    ReferencedIdentifier(path) {
      const name = path.node.name;
      if (!globals.has(name) && !path.scope.hasBinding(name)) {
        missing.push({ name, line: path.node.loc.start.line });
      }
    },
  });
  return missing;
}
