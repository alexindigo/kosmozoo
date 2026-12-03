// client-solid/components/App.tsx — the Solid root component.
//
// Every surface is a component — header + bulk bar, the main split (feed
// rail, candidates column with the virtualized feed, divider, workspace
// pane + bar), status stack, scroll-top button, workbench stage, feature
// modals, delete confirmation, and the overlays (anchor info, keys panel).

import { createEffect, onCleanup, Show } from "solid-js";
import { useAppStore } from "../store/app-store.js";
import { Header } from "./Header.js";
import { BulkBar } from "./BulkBar.js";
import { FeedRail } from "./FeedRail.js";
import { FeedGlimmer } from "./FeedGlimmer.js";
import { Grid } from "./Grid.js";
import { FeedGrid } from "./FeedGrid.js";
import { WorkspacePane } from "./WorkspacePane.js";
import { WorkspaceBar } from "./WorkspaceBar.js";
import { StatusStack } from "./StatusStack.js";
import { ScrollTopButton } from "./ScrollTopButton.js";
import { DiffStage } from "./DiffStage.js";
import { ConfirmDelete } from "./ConfirmDelete.js";
import { InfoOverlay } from "./InfoOverlay.js";
import { KeysPanel } from "./KeysPanel.js";
import { FeatureModals } from "../features/index.js";

export function App() {
  const store = useAppStore();
  // the shared resizing cursor: ONE body-class writer, driven by the store
  // signal the drag primitive's consumers set 
  createEffect(() => document.body.classList.toggle("resizing", store.state.resizing()));
  // the only document-level drop listener anywhere: preventing the default
  // dragover keeps the browser from navigating on a missed drop — the
  // anchor dropzone is the only drop TARGET
  const noNav = (e) => e.preventDefault();
  document.addEventListener("dragover", noNav);
  onCleanup(() => document.removeEventListener("dragover", noNav));
  const statusBounds = () => {
    const { magnified, rect } = store.state.nativeViewport();
    return magnified && rect ? { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` } : undefined;
  };
  return (
    <>
      <Header />
      <BulkBar />
      <main>
        <FeedRail />
        <div class="feed-viewport">
          <Show when={store.state.candidatesView() === "grid"} fallback={<Grid />}>
            <FeedGrid />
          </Show>
          <Show when={store.state.host() && store.state.inventory.loading && store.state.inventory.revision === null}>
            <FeedGlimmer />
          </Show>
        </div>
        <WorkspacePane />
        <WorkspaceBar />
      </main>
      <div id="statusViewport" style={statusBounds()}>
        <div id="statusCol">
          <ScrollTopButton />
          <StatusStack />
        </div>
      </div>
      <DiffStage />
      <FeatureModals />
      <ConfirmDelete />
      <InfoOverlay />
      <KeysPanel />
    </>
  );
}
