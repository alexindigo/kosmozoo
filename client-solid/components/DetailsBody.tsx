// client-solid/components/DetailsBody.tsx — the current image's metadata
// details, declarative.
//
// Reads the store's current pointer (hidden images included). Field values
// that differ from the previous current image (stack top) render .pdiff.
// Discovered node images get their own column beside the text fields — the
// layout follows store.state.infoLayout. Filename links in the text column
// re-focus the images column on that image.

import { createSignal, createEffect, createMemo, For, Show } from "solid-js";
import { useAppStore, clampSplit } from "../store/app-store.js";
import { archiveSummary, fmtBytes, fmtGenerationTime } from "../store/fields.js";
import { entryKind } from "../store/media-geometry.js";
import { useDrag } from "../lib/drag.js";
import { flash } from "../lib/flash.js";
import { singleLineText } from "../lib/single-line-text.js";
import { useMeasuredSrc } from "../lib/img-measure.js";
import { MetaBody } from "./MetaBody.js";
import { Zoomable } from "./Zoomable.js";

export function DetailsBody() {
  const store = useAppStore();
  // the store owns the pointer→entry derivation : currentEntry for the
  // live pointer, entryFor for the history one
  const im = () => store.state.currentEntry()?.entry ?? null;
  const compareMeta = createMemo(() => store.state.entryFor(store.state.currentStack().at(-1) ?? null)?.entry?.meta ?? null);
  const images = () => store.state.currentNodeImages();
  const hasImages = () => images().length > 0;
  const filterParameter = intent => store.handles.invoke("feed.filter.parameter", intent);
  const colsClass = () => {
    const l = store.state.infoLayout();
    return "info " + (l === "rev" ? "rev" : l === "stacked" ? "stacked" : l === "stacked-rev" ? "stacked-rev" : "split");
  };

  createEffect(() => {
    const resolved = im();
    if (resolved?.host && resolved.size == null) store.actions.images.fillSize(resolved.id);
  });

  // filename links in the text column focus the images column on that image —
  // MetaBody reports the clicked reference's root-qualified key via onImageRef;
  // the images column is ours, addressed by that key, never the first same name.
  // The flash is a signal through the shared helper 
  let infoEl;
  const [flashKey, setFlashKey] = createSignal(null);
  const [flashOn, setFlashOn] = createSignal(false);
  const fireFlash = flash(setFlashOn);
  const focusImage = (key) => {
    infoEl?.querySelector(`.infoimg[data-resource="${CSS.escape(key)}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setFlashKey(key);
    fireFlash();
  };

  const split = () => store.ui.info.split;
  // the divider drag is the shared primitive; the anchor edge comes from
  // the layout model (stacked: images on top; stacked-rev: on the bottom;
  // rev: on the right; split: on the left) — the fraction measures from
  // THAT edge
  const { dragging, ref: sepRef } = useDrag({
    axis: () => {
      const l = store.state.infoLayout();
      return l === "stacked" ? "y" : l === "stacked-rev" ? "y-" : l === "rev" ? "x-" : "x";
    },
    onDrag: (ev, ctx) => store.actions.ui.info.split.set(clampSplit(ctx.frac)),
  });
  createEffect(() => store.actions.ui.setResizing(dragging()));

  return (
    <div class="info-body metabody">
      <Show when={im()} fallback={<div class="info-none">No image selected.</div>}>
        <Show
          when={im()?.meta || (!im()?.hasMeta && im()?.extracted !== false)}
          fallback={<div class="info-none">loading metadata…</div>}
        >
          <Show
            when={hasImages()}
            fallback={
              <>
                <Head im={im()} />
                <MetaBody meta={im()?.meta ?? null} host={im()?.host} entryId={im()?.id} identity={im()?.hash ?? im()?.meta} compareMeta={compareMeta()} onFilter={filterParameter} />
              </>
            }
          >
            <div class={colsClass()} ref={(el) => { infoEl = el; }}>
              <div class="info-source-images" style={{ "flex-basis": `${split() * 100}%` }}>
                <For each={images()}>
                  {(image) => {
                    const measured = useMeasuredSrc(store.actions.images.inline, () => ({ src: image.src, identity: im()?.hash ?? im()?.meta, foregroundId: im()?.id }));
                    const s = () => measured().size;
                    return (
                      <div class="infoimg" data-file={image.file} data-resource={image.key}
        classList={{ flash: flashOn() && flashKey() === image.key }}>
                        {/* mount only at the measured aspect — the box never
                            morphs height (a failed measure still renders, so
                            the broken-bytes path stays reachable) */}
                        <Show when={s() !== "pending"}>
                          <Zoomable
                            src={measured().src}
                            resourceId={measured().id}
                            foregroundId={measured().foregroundId}
                            alt={image.file}
                            size={s() !== "failed" ? s() : { w: 1024, h: 1024, failed: true }}
                            zoomKey={`${image.root}:${im()?.host}:${image.file}`}
                            onOpen={() => store.handles.invoke("workbench.pickInput", { source: im()?.host, file: image.file, fromOutput: !!image.fromOutput, root: image.root })}
                          />
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
              <div class="separator" ref={sepRef} />
              <div class="info-source-nodes">
                <Head im={im()} />
                <MetaBody meta={im()?.meta ?? null} host={im()?.host} compareMeta={compareMeta()} skipImages onImageRef={focusImage} onFilter={filterParameter} />
              </div>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

// name/host header + dimensions/size sub-line + variation lineage row.
// Lives in the text half of the split.
function Head(props) {
  const store = useAppStore();
  const name = () => props.im.filename ?? props.im.name ?? "";
  const subText = () => {
    const im = props.im;
    if (entryKind(im) === "archive") return archiveSummary(im.size, im.meta?.archive);
    const bits = [];
    // dimensions: the entry's own dims (listing / dims pass) first, the
    // extractor meta's as the fallback — the filesize needs no dims
    const w = im.width ?? im.meta?.width;
    const h = im.height ?? im.meta?.height;
    if (w && h) bits.push(`${w}×${h}px`);
    const sz = im.size != null ? fmtBytes(im.size) : null;
    if (sz) bits.push(sz);
    return bits.length ? bits.join(" · ") : (im.host ? "" : "local anchor");
  };

  // variation lineage (the kz chunk): which image this one came from.
  // Click jumps to the source when it's in the loaded feed.
  const lineageSrc = () => {
    const source = props.im.meta?.lineage?.source;
    if (!source) return null;
    const [srcHost, srcFile] = source.split(/:(.*)/).slice(0, 2);
    return { srcHost, srcFile };
  };
  const srcIdx = () => {
    const s = lineageSrc();
    if (!s) return -1;
    // the store's (host, filename) map owns the lookup — never a scan
    return store.state.entryFor({ remote: s.srcHost, image: s.srcFile })?.index ?? -1;
  };

  return (
    <>
    <div class="ws-head">
      <div class="ws-name" title={name()}>{singleLineText(name())}</div>
      <div class="ws-sub">{subText()}</div>
      <Show when={lineageSrc()}>
        {(s) => (
          <div class="ws-lineage">
            <Show
              when={!!store.state.hosts[s().srcHost] || srcIdx() >= 0}
              fallback={<span class="ws-lineage-src">{`variation of ${s().srcFile}`}</span>}
            >
              <a
                class="ws-lineage-src"
                href={store.actions.current.linkUrl(s().srcHost, s().srcFile)}
                onClick={(e) => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  store.handles.invoke("entry.navigate", { source: s().srcHost, file: s().srcFile });
                }}
              >{`variation of ${s().srcFile}`}</a>
            </Show>
          </div>
        )}
      </Show>
    </div>
    <div class="ws-generation">
      <span class="ws-generation-label">Generation time:</span>{" "}
      <span class="ws-generation-value">{fmtGenerationTime(props.im.generationTimeMs)}</span>
    </div>
    </>
  );
}
