// client-solid/components/Header.tsx — the top chrome, declarative.
//
// Logo/title, host picker, filter box, options button, the menu with its
// settings rows, and the layout switcher.

import { createMemo, onCleanup, For, Show } from "solid-js";
import { iconSvg } from "/js/icons.mjs";
import { useAppStore } from "../store/app-store.js";
import { requestConfirmedSetting } from "../store/settings-persistence.js";
import { useClickOutside } from "../lib/click-outside.js";
import { HostPicker } from "./HostPicker.js";
import { IconButton } from "./IconButton.js";
import { Select } from "./Select.js";
import { FeedFilter } from "./FeedFilter.js";
import { TextField } from "./TextField.js";
import { SourceProgress } from "./SourceProgress.js";
import { FolderPicker } from "./FolderPicker.js";
import { FeedbackLink } from "./FeedbackLink.js";
import { SingleLineText } from "./SingleLineText.js";
import { sourceProgress } from "../lib/source-progress.js";
import { sourceNewContent } from "../lib/source-new-content.js";
import { downVotedDeleteLabel } from "../store/down-voted-delete.js";
import { FeatureContributions } from "../features/index.js";

// layout-switcher icons (icons.mjs): a square with one divider — vertical
// right of center (wide images / narrow text), horizontal (stacked),
// vertical left of center (narrow text / wide images)
const LAYOUT_MODES = [
  ["split", "layout-split", "images left / metadata right"],
  ["stacked", "layout-stacked", "images above / metadata below"],
  ["rev", "layout-rev", "metadata left / images right"],
  ["stacked-rev", "layout-stacked-rev", "metadata above / images below"],
];

// the layout switcher applies to the details pane's current image: shown
// only when the details space is on and that image's graph references
// discovered input images
function InfoLayoutSwitcher() {
  const store = useAppStore();
  const applicable = () => {
    if (store.state.workspace() !== "details") return false;
    const c = store.state.current();
    if (!c || c.remote === "anchor") return false;
    return store.state.currentNodeImages().length > 0;
  };
  return (
    <Show when={applicable()}>
      <span id="infoLayout">
        <For each={LAYOUT_MODES}>
          {([mode, icon, title]) => (
            <button
              class={store.state.infoLayout() === mode ? "on" : ""}
              title={"info layout: " + title}
              onClick={() => store.handles.invoke("metadata.layout", { layout: mode })}
              innerHTML={iconSvg(icon, 16)}
            />
          )}
        </For>
      </span>
    </Show>
  );
}

// The options menu, declarative: scraper toggle + pause, the fields picker,
// the judgment coupling, the delete mode. The filter input narrows the rows
// (label/search text).
function Menu() {
  const store = useAppStore();
  const open = () => store.state.menuOpen();
  const identity = () => store.state.appVersion() ? `Kosmozoo ${store.state.appVersion()}` : "Kosmozoo";
  const q = () => (store.state.menuFilter() ?? "").toLowerCase();
  const matches = (hay) => !q() || hay.toLowerCase().includes(q());
  const scraperPending = () => {
    const p = store.state.scraper?.pending ?? {};
    const total = Object.values(p).reduce((a, b) => a + b, 0);
    return total > 0 ? `${total} left` : "";
  };
  return (
    <Show when={open()}>
      <div id="menu" ref={element => onCleanup(store.actions.feed.occluder(element))}>
        <TextField size="sm"
          id="menuSearch" type="search" placeholder="filter settings…" spellcheck={false}
          value={store.state.menuFilter()}
          onInput={(e) => store.actions.menu.setFilter(e.target.value)}
        />
        <div id="menuRows">
          <Show when={matches("metadata scan")}>
            <div class="menurow">
              <label class="switchwrap" title="walk the host's image list and extract PNG-embedded metadata in the background">
                <input
                  type="checkbox" checked={!!store.state.scraper?.enabled}
                  onChange={(e) => store.handles.invoke("prefetch.enabled", { value: e.target.checked })}
                />
                <span class="track" />
                metadata scan
              </label>
              <button
                id="scraperPause" title="pause/resume the background scan (laptop mode)"
                onClick={() => store.handles.invoke("prefetch.pause")}
                innerHTML={iconSvg(store.state.scraper?.paused ? "player-play" : "player-pause", 12)}
              />
              <span id="scraperPending" class="menuextra">{scraperPending()}</span>
            </div>
          </Show>
          <Show when={matches("down-vote hides")}>
            <div class="menurow">
              <label class="switchwrap" title="thumbs-down removes an image from view when this preference is enabled; votes are kept">
                <input
                  type="checkbox" checked={store.state.judgmentPrefs.downvoteHides}
                  onChange={(e) => store.handles.invoke("preference.downvoteHides", { value: e.target.checked })}
                />
                <span class="track" />
                down-vote hides
              </label>
            </div>
          </Show>
          <Show when={matches("Filename includes source")}>
            <div class="menurow">
              <label class="switchwrap">
                <input
                  id="sourcePrefix" type="checkbox" checked={store.state.filePrefs.sourcePrefix}
                  onChange={(e) => store.handles.invoke("preference.sourcePrefix", { value: e.target.checked })}
                />
                <span class="track" />
                <SingleLineText value="Filename includes source" />
              </label>
            </div>
          </Show>
          <Show when={matches("Next image Older Newer Auto")}>
            <div class="menurow menurow-select">
              <label for="nextImage">Next image</label>
              <div class="menurow-control">
                <Select id="nextImage" size="sm" value={store.state.nextImage}
                  onChange={e => store.handles.invoke("preference.nextImage", { value: e.currentTarget.value })}>
                  <option value="older">Older</option>
                  <option value="newer">Newer</option>
                  <option value="auto">Auto</option>
                </Select>
              </div>
            </div>
          </Show>
          <Show when={matches("trash-delete via assets_plus")}>
            <div class="menurow">
              <label class="switchwrap" title="delete from Comfy hosts through the assets_plus extension (recoverable trash); off falls back to hiding the image">
                <input
                  type="checkbox" checked={store.state.deletePrefs.useAssetsPlus}
                  onChange={(e) => requestConfirmedSetting(e.currentTarget.checked,
                    () => { e.currentTarget.checked = store.state.deletePrefs.useAssetsPlus; },
                    value => store.handles.invoke("preference.deleteAssetsPlus", { value }))}
                />
                <span class="track" />
                trash-delete via assets_plus
              </label>
            </div>
          </Show>
          <Show when={matches("download feedback")}>
            <div class="menurow">
              <div class="menulabel">judgments</div>
              <FeedbackLink source={store.state.host()}
                class="btn"
                title="download this collection's judgments (generated on demand)"
              >download feedback.json</FeedbackLink>
            </div>
          </Show>
          <Show when={store.state.host() && matches(downVotedDeleteLabel(store.state.host()))}>
            <div class="menurow">
              <button id="deleteDownVoted" class="btn delete-down-voted" onClick={() => store.handles.invoke("image.deleteDownVoted.request")}>
                <SingleLineText value={downVotedDeleteLabel(store.state.host())} />
              </button>
            </div>
          </Show>
          <FeatureContributions store={store} slot="settingsRow" matches={matches} />
        </div>
        <div id="menuIdentity">{identity()}</div>
      </div>
    </Show>
  );
}

export function Header() {
  const store = useAppStore();
  const pins = () => Object.keys(store.state.hosts).filter((id) => store.state.hosts[id].pinned);
  let menuWrapRef;

  // click outside the menu closes it — the shared primitive; the wrapper
  // contains the button, so no stopPropagation shield is needed
  useClickOutside(() => menuWrapRef, () => {
    if (store.state.menuOpen()) store.handles.invoke("menu.close");
  });

  return (
    <header id="chrome" class="chrome-split">
      <div class="chrome-feed">
        <div class="chrome-feed-inner">
          <img class="logo" src="/logo-64.png" alt="kosmozoo" width={24} height={24} />
          <h1>Kosmozoo</h1>
          <IconButton id="refreshBtn" chrome variant="refresh" title="Refresh sources and image list"
            icon={iconSvg("refresh", 16)} onAction={() => store.handles.invoke("source.refresh")} />
          <HostPicker />
          <FolderPicker options={store.state.folderOptions()} value={store.state.selectedFolder()}
            supported={store.state.inventory.subfolders.supported} reason={store.state.inventory.subfolders.reason}
            loading={store.state.inventory.loading} unavailable={!store.state.inventory.folders.includes(store.state.selectedFolder())}
            onSelect={(folder) => store.handles.invoke("source.folder", { folder })} />
          <FeedFilter model={store.state.feedFilter()} conditions={store.state.filterSummary()} parameters={store.state.filterParameters()}
            count={store.state.entriesWithKnownSize().length} total={store.state.filterTotal()} loading={store.state.filterLoading()}
            onEdit={(field, value) => store.handles.invoke("feed.filter.edit", { field, value })}
            onClear={() => store.handles.invoke("feed.filter.clear")}
             handles={store.handles} pushLayer={store.actions.keys.pushLayer}
             registerOccluder={store.actions.feed.occluder} onExposureChange={store.actions.feed.invalidateExposure}
            canEscape={() => !store.state.keysPanelOpen() && !store.state.diff.open} />
          <div class="pinned-source-group" classList={{ "has-pins": pins().length > 0 }}>
            <Show when={pins().length > 0}><span class="pinned-separator" role="separator" aria-orientation="vertical" /></Show>
            <div class="pinned-sources" aria-label="Pinned sources">
            <For each={pins()}>
              {(id) => {
                const presentation = createMemo(() => sourceProgress(id, store.state.sourceActivity[id], store.state.sourceDelivery()));
                const label = () => `Select ${id}. ${sourceNewContent(store.state.sourceHasNew(id))}${presentation().label}`;
                return (
                  <button type="button" class="pinned-source"
                    classList={{ on: store.state.host() === id, "has-new": store.state.sourceHasNew(id) }}
                    data-source={id} aria-pressed={store.state.host() === id}
                    title={label()} aria-label={label()} onClick={() => store.handles.invoke("source.select", { id })}>
                    <SourceProgress presentation={presentation()} />
                    <span class="source-name">{id}</span>
                  </button>
                );
              }}
            </For>
            </div>
          </div>
        </div>
      </div>
      <div class="chrome-workspace">
        <InfoLayoutSwitcher />
        <div id="menuWrap" ref={menuWrapRef}>
          <button
            id="menuBtn"
            title="options"
            onClick={() => store.handles.invoke("menu.toggle")}
          >
            <span innerHTML={iconSvg("menu", 16)} />
          </button>
          <Menu />
        </div>
      </div>
    </header>
  );
}
