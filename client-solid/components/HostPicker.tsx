// client-solid/components/HostPicker.tsx — the host picker, declarative.
//
// Collapsed = status dot + current host name + ▾. Open = one row per host +
// an add row. Data/actions come from the global store; this declares the DOM
// and forwards intents.

import { createSignal, createEffect, onCleanup, For, Show } from "solid-js";
import { iconSvg } from "/js/icons.mjs";
import { useAppStore } from "../store/app-store.js";
import { useClickOutside } from "../lib/click-outside.js";
import { IconButton } from "./IconButton.js";
import { TextField } from "./TextField.js";
import { FeedbackLink } from "./FeedbackLink.js";
import { sourceNewContent } from "../lib/source-new-content.js";

/** @param {{ online?: boolean | null, stale?: boolean } | undefined} host */
function hostStatus(host) {
  const offline = host?.online === false;
  const unknown = host != null && host.online == null;
  const stale = host?.stale === true;
  const state = offline ? "Offline" : unknown ? "Unknown" : "";
  return { classes: { off: offline, unknown, stale }, label: [state, stale && "Stale"].filter(Boolean).join(" / ") };
}

export function HostPicker() {
  const store = useAppStore();
  const selectedStatus = () => hostStatus(store.state.hosts[store.state.host()]);
  let rootRef;
  const [name, setName] = createSignal("");
  const [addr, setAddr] = createSignal("");
  createEffect(() => { store.state.hostMenuOpen(); store.actions.feed.invalidateExposure(); });

  // click outside closes the dropdown — the shared primitive; the root
  // contains the button, so it needs no stopPropagation shield
  useClickOutside(() => rootRef, () => {
    if (store.state.hostMenuOpen()) store.handles.invoke("source.menu.close");
  });

  const submitAdd = async () => {
    const r = await store.handles.invoke("source.add", { name: name(), address: addr() });
    if (r.ok && !r.stale) {
      setName("");
      setAddr("");
    }
  };

  return (
    <div id="hostPicker" ref={rootRef}>
      <button
        id="hostBtn"
        title={selectedStatus().label ? `Choose host (${selectedStatus().label})` : "Choose host"}
        aria-expanded={store.state.hostMenuOpen()} aria-controls="hostDrop"
        onClick={() => store.handles.invoke("source.menu.toggle")}
      >
        <Show when={store.state.host()}><span class="hdot" classList={selectedStatus().classes} /></Show>
        <span>{store.state.host() ?? "no hosts"}</span>
        <span class="chev" aria-hidden="true" innerHTML={iconSvg("chevron-down", 14)} />
      </button>
      <div id="hostDrop" hidden={!store.state.hostMenuOpen()} ref={element => onCleanup(store.actions.feed.occluder(element))}>
        <div id="hostList">
          <For each={Object.keys(store.state.hosts)}>
            {(n) => {
              const h = () => store.state.hosts[n];
              const status = () => hostStatus(h());
              const label = () => `Select ${n}. ${sourceNewContent(store.state.sourceHasNew(n))}${h().address}${status().label ? ` (${status().label})` : ""}`;
              return (
                <div
                  class="hostpick"
                  classList={{ current: n === store.state.host(), ...status().classes, "has-new": store.state.sourceHasNew(n) }}
                  data-source={n}
                  title={label()} aria-label={label()}
                  onClick={() => store.handles.invoke("source.select", { id: n })}
                >
                  <span class="hdot" classList={status().classes} />
                  <span class="hname">{n}</span>
                  <span class="haddr">{h().address}</span>
                  <Show when={status().label}><span class="hstatus">{status().label}</span></Show>
                  <IconButton chrome variant="pin" active={h().pinned} disabled={!!store.state.sourceSaving[n]}
                    title={`${h().pinned ? "Unpin" : "Pin"} source ${n}`} icon={iconSvg("pin", 14)}
                    onAction={() => store.handles.invoke("source.attributes", { id: n, toggle: "pinned" })} />
                  <IconButton chrome variant="auto-refresh" active={h().autoRefresh}
                    disabled={h().kind === "folder" || !!store.state.sourceSaving[n]}
                    title={h().kind === "folder" ? "No generation jobs for folder sources" : `Auto-refresh ${n} when a job finishes`}
                    icon={iconSvg("refresh", 14)} onAction={() => store.handles.invoke("source.attributes", { id: n, toggle: "autoRefresh" })} />
                  <FeedbackLink source={n}
                    class="dl"
                    title={`download ${n}'s judgments (feedback.json, generated on demand)`}
                    icon={iconSvg("download", 12)}
                  />
                  <button
                    class="rm"
                    title={`remove ${n}`}
                    onClick={(e) => { e.stopPropagation(); store.handles.invoke("source.remove", { id: n }); }}
                    innerHTML={iconSvg("trash", 12)}
                  />
                </div>
              );
            }}
          </For>
        </div>
        <div class="haddrow">
          <TextField size="sm"
            type="text" id="hostName" placeholder="name" spellcheck={false}
            value={name()} onInput={(e) => setName(e.target.value)}
          />
          <TextField size="sm"
            type="text" id="hostAddr" placeholder="host[:port] or folder:/path" spellcheck={false}
            value={addr()} onInput={(e) => setAddr(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submitAdd(); }}
          />
          <button id="hostAdd" onClick={submitAdd}>add</button>
        </div>
      </div>
    </div>
  );
}
