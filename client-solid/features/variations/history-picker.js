// Mount-private picker presentation. Recall admission/recipe/leases remain with
// the modal's existing recall owner; this owner only tracks focus and feedback.
import { historyKey } from "./history-presentation.js";
export function makeHistoryPicker({ entries, selected, recall, close, reveal, changed = () => {} }) {
  let active = 0, recalling = null, error = "", alive = true;
  const notify = () => { if (alive) changed(); };
  const choose = async id => {
    if (!alive) return;
    if (!recalling) recalling = id;
    error = ""; notify();
    try {
      const result = await recall(id);
      if (alive && (result?.status === "applied" || result?.status === "unchanged")) close();
    } catch (cause) { if (alive) { error = cause.message ?? String(cause); notify(); } }
    finally { if (alive && recalling === id) { recalling = null; notify(); } }
  };
  return {
    state: () => ({ active: Math.min(active, Math.max(0, entries().length - 1)), recalling, error }),
    open() { active = Math.max(0, entries().findIndex(entry => entry.id === selected()?.id)); error = ""; notify(); },
    choose,
    focusWithin(within) { if (alive && within === false) close(false); },
    key(key) {
      const action = historyKey(key, Math.min(active, Math.max(0, entries().length - 1)), entries().length);
      if (!action) return null;
      if (action.close) close();
      else if (action.recall !== undefined) choose(entries()[action.recall].id);
      else { active = action.active; notify(); reveal(active); }
      return action;
    },
    dispose() { alive = false; },
  };
}
