export const GRID_TILE_MIN = 64, GRID_TILE_MAX = 256, GRID_TILE_DEFAULT = 96;
const KEY = "kosmozoo.candidatesView.v1";
export const normalizeTileSize = (size) => Number.isFinite(size)
  ? Math.max(GRID_TILE_MIN, Math.min(GRID_TILE_MAX, Math.round(size))) : GRID_TILE_DEFAULT;

export function candidatesViewPreference(storage) {
  const target = () => typeof storage === "function" ? storage() : storage;
  return {
    read() {
      let value;
      try { value = JSON.parse(target()?.getItem(KEY) ?? "null"); } catch { /* session defaults */ }
      return { mode: value?.mode === "grid" ? "grid" : "feed", tileSize: normalizeTileSize(value?.tileSize) };
    },
    write(value) {
      try { target()?.setItem(KEY, JSON.stringify(value)); } catch { /* session-only */ }
    },
  };
}
