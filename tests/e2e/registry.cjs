// Explicit qualification data. Loading the registry never reads files or starts work.
// File roles describe wiring; scenario coverage describes selected assertion paths.
const fs = require('node:fs');
const path = require('node:path');

const groups = ['automated', 'capture', 'historical', 'external', 'all'];
const profiles = {
  shared: { primaryBulk: 3000, secondaryBulk: 40, folders: ['fixture-dir', 'mut'], mutable: true, plugins: 'repo', revalidate: 1500, drainDimensions: true, receipts: true },
  isolated: { primaryBulk: 0, secondaryBulk: 40, folders: [], plugins: 'repo', drainDimensions: true, receipts: true },
  'viewer-sides': { extends: 'isolated', primaryBulk: 3000 },
  folders: { extends: 'isolated', folders: ['fixture-dir', 'mut'], mutable: true },
  typed: { extends: 'isolated', producer: 'typed', typedDeclarations: true },
  'typed-unknown': { extends: 'typed', typedDeclarations: false },
  'full-text': { extends: 'isolated', producer: 'full-text' },
  'clear-errors': { extends: 'isolated', producer: 'clear-errors', runtimeFiles: ['clear-errors-cases.json'] },
  face: { extends: 'folders', detector: 'fake', detectorPort: 18271, seedFaces: true, revalidate: 1500 },
  'face-real': { extends: 'folders', detector: 'external', seedFaces: true },
  pexels: { extends: 'isolated', pexels: [{ port: 19915, imagePort: 19916, key: 'secret' }] },
  'pexels-three': { extends: 'pexels', pexels: [{ port: 19915, imagePort: 19916, key: 'secret' }, { port: 19918, imagePort: 19919, noCurated: true }, { port: 19921, imagePort: 19922, frames: true }] },
  'pexels-toolbar': { extends: 'isolated', pexels: [{ port: 19915, imagePort: 19916, key: 'test-key' }] },
  'pexels-keyless': { extends: 'isolated', pexels: [{ port: 19915, imagePort: 19916 }] },
  restart: { extends: 'folders', restart: 'request-done' },
  capabilities: { extends: 'folders', enginePort: 18660, primaryPort: 18661, restart: 'cap-request-handled' },
  unseen: { extends: 'folders', primaryBulk: 80, secondaryBulk: 80, plugins: 'empty' },
  fresh: { enginePort: 18263, primaryBulk: null, secondaryBulk: null, seedSources: false, plugins: 'repo' },
  'load-window': { extends: 'fresh', enginePort: 18264, primaryPort: 18265, primaryBulk: 5000, bulkUnique: true, freeBytes: 4_000_000_000 },
  scale: { seed: 'metadata-scale-sources.mjs', enginePort: 18266, plugins: 'repo', sources: [
    { name: 'comfyui', port: 18267, count: 4572, churn: 4000 },
    { name: 'anton', port: 18268, count: 5944, churn: 4000 },
    { name: 'acropolis', port: 18269, count: 199, churn: 0 },
    { name: 'ark', port: 18270, count: 10944, churn: 200, failing: true },
  ] },
  picker: { extends: 'isolated', enginePort: 20140, primaryPort: 20141, primaryBulk: 3000, secondaryBulk: null, pausePrefetch: true },
  registry: { primaryBulk: 0, secondaryBulk: null, enginePort: 19671, primaryPort: 19672, upstreamPort: 19676, receipts: false,
    gates: [19673, 19674], sources: { Stalled: 19673, Healthy: 19672 }, plugins: 'empty' },
  insecure: { extends: 'isolated', bindGuestAddress: true },
  copysave: { extends: 'isolated', aliases: { copysave: 'primary' } },
  'archive-zip': { extends: 'isolated', primaryBulk: 40, primaryPort: 19912, upstreamPort: 19914,
    secondaryBulk: null, mutable: true, receipts: false, archiveZip: true },
  r04: { extends: 'isolated', primaryBulk: 40, secondaryBulk: null, receipts: false, nodeMajor: 22 },
  r11: { extends: 'isolated', primaryBulk: 0, secondaryBulk: null, receipts: false, enginePort: 18310, primaryPort: 18311, browserPids: 512 },
  none: { engine: false, primaryBulk: null, secondaryBulk: null },
};

const defaults = { enginePort: 18260, primaryPort: 18261, upstreamPort: 18272, secondaryPort: 18262,
  freshState: true, freshHistory: true, freshCaptures: true, evidence: true, browserPids: 256, nodeMajor: 22 };

// Every row is an explicit standalone entry, including HTTP and node:test programs.
// Assertions inside each original scenario/matrix remain the authority.
const entries = [
  ['available-actions', 'isolated', 'availability, held rejection, restored controls'],
  ['archive-zip-feed', 'archive-zip', 'ZIP rail, unseen arrivals, star/bookmark, download and Variations at two viewports'],
  ['batch-targets', 'isolated', 'membership, one enqueue, saved recall'],
  ['boot-splash', 'shared', 'script/css holds, two viewports, reduced motion'],
  ['cache.e2e', 'shared', 'folder mtime and Comfy ETag revalidation'],
  ['card-selection', 'isolated', 'selection/reload/source switching and completion arrivals'],
  ['clear-errors', 'clear-errors', 'catalogue/naming failures and every structured problem case'],
  ['clipboard-insecure', 'insecure', 'insecure click/key copy and secure Clipboard API'],
  ['cohort-planner', 'isolated', 'partial cohorts, ordered captured targets, newer edit retention'],
  ['deepscan-security-cleanup', 'none', 'launch/close/readonly acquisition failure ownership'],
  ['deepscan-security', 'folders', 'three SVG byte surfaces and foreign-origin rejection'],
  ['delete-down-voted', 'isolated', 'preview/cancel/delete/protection race/failure/single entry'],
  ['diff.e2e', 'shared', 'all comparator modes, crops, lock, pixels and navigation'],
  ['down-vote-undo', 'isolated', 'button/key/bulk, expiry, write failure and picker projection'],
  ['downvote-advance', 'isolated', 'newer/older/auto navigation and grid landing'],
  ['entry-actions', 'shared', 'card/selected toggles, native downloads and focus geometry'],
  ['exposure-native', 'folders', 'paused native audio exposure'],
  ['face-alignment', 'face', 'all identity, retirement, mutable and media alignment cases'],
  ['face-detection-toggle', 'face', 'OFF, reload, delayed health/inference and retry'],
  ['face-real-model', 'face-real', 'approved image through actual anime-face-detector model'],
  ['face-review-transitions', 'face', 'button/unusable choice, retirement and reference replacement'],
  ['feed-birds-eye', 'shared', '1440x900 and 600x800 feed cases'],
  ['feed.e2e', 'shared', 'full feed matrix including all imported cases'],
  ['feedback-save-status', 'folders', 'persistence races/failure/retry/unmount/narrow layouts'],
  ['filter-menu', 'shared', 'combined filters and native control/focus/hover'],
  ['fixture-cleanup', 'isolated', 'lost replies after publication/start/finish and terminal history'],
  ['folder-face', 'shared', 'root/nested/missing folder and keyboard return'],
  ['fresh-install.e2e', 'fresh', 'source-free first use plus unreachable-source retry'],
  ['full-text-metadata', 'full-text', 'all 10000 prompt characters at Details consumer'],
  ['generation-time', 'folders', 'timed/unknown/late history and folder unknown'],
  ['icon-slots', 'isolated', 'header/viewer/variation/picker/control geometry'],
  ['image-set-square', 'isolated', 'picker and selected tiles at 1440/800/500 widths'],
  ['image-set-toolbar', 'pexels-toolbar', 'Comfy/Pexels/folder anchors and native scrolling/Tab'],
  ['info-parameter-filter', 'shared', 'and/or, four layouts, keyboard/touch and anchor negative'],
  ['input-picker-preload', 'isolated', '450 inputs, scroll/momentum/retirement/transport'],
  ['judgment-colors', 'folders', 'ten current/noncurrent vote/bookmark/favorite states'],
  ['key-hints', 'isolated', 'image/video shortcuts, remapping and restoration'],
  ['listing-any-name', 'isolated', 'hostile names through download/view/Run/delete'],
  ['load-window.e2e', 'load-window', '5000 unique outputs, source Add and acquisition observations'],
  ['media-align', 'isolated', 'two widths, split/reverse and anchors/details return'],
  ['media-shortcut', 'shared', 'focused Space action and targetless feed scrolling'],
  ['metadata-scale', 'scale', 'eight observations, rendered own tokens and failing ark'],
  ['mode-switch', 'isolated', 'viewer and numeric Range/Value comparison restoration'],
  ['native-magnification', 'shared', 'page scale/pan, chips, workbench and image zoom distinction'],
  ['opacity-scope', 'isolated', 'image/video/audio comparison modes and unpaired reopen'],
  ['ordered-submission', 'isolated', 'six exact jobs, saved journal and overlapping replies'],
  ['output-freshness', 'isolated', 'hidden downvote replacement and decoded same-URL pixels'],
  ['pexels-images', 'pexels-three', 'service lifecycle, curated/search/bare/frames and actual Run'],
  ['picked-image-rotate', 'isolated', 'CW/CCW/composed rotation, archive pixels and recall'],
  ['picker-grid-fill', 'isolated', 'five viewports and three popup allocations'],
  ['picker-judgment-dots', 'isolated', 'eight judgments, rollback and root/source isolation'],
  ['picker-judgment-filters', 'isolated', 'seven AND masks, search/keyboard, rollback and retention'],
  ['picker-responsiveness', 'isolated', 'rapid references, cancellation/focus and native-preview failure'],
  ['picker-size-badges', 'isolated', 'size/suffix/demand/retry/rotation and Current/birds-eye negatives'],
  ['picker-text-layout', 'pexels', 'deep Comfy and Pexels consumers'],
  ['picker-thumbed-down', 'isolated', 'feed/picker projection, rollback and foreign-root isolation'],
  ['picker-thumbnail-performance', 'picker', 'normal scroll/acquisition/predictive/reference assertions'],
  ['pinch-zoom', 'shared', 'all twelve gesture trials'],
  ['popup-layering', 'shared', 'popup plus standalone sticky foot/mixed feed at both widths'],
  ['rail-preview', 'shared', 'image/video/audio hover, retirement and metadata-only branches'],
  ['rail-scroll', 'shared', 'wheel compensation, click reveal and follow restoration'],
  ['rail-stripes', 'shared', 'absolute stripe bands before/after wheel browsing'],
  ['recall-dropdown', 'isolated', 'real saved single/bulk/rejected runs and lease cleanup retry'],
  ['resource-roots', 'isolated', 'same-name input/output/temp, Run and root-local deletion'],
  ['restart-identity', 'restart', 'real same-tab restart then incarnation fence'],
  ['run-on', 'isolated', 'original destination, read failure/retry and model/node conflicts'],
  ['settings-identity', 'isolated', 'held/failed/known/dev identity with retained draft'],
  ['source-capabilities', 'capabilities', 'capability readers, reincarnation and real engine restart'],
  ['source-glimmer', 'shared', 'initial/switch/reduced-motion/refresh inventory holds'],
  ['source-prefix', 'copysave', 'prefix preference persistence across clipboard and downloads'],
  ['source-registry-refresh', 'registry', 'Healthy/Stalled/Cold statuses including candidate evidence assertions'],
  ['space-peek', 'pexels-keyless', 'all acquisition types, repeated keys/blur/swap/dialog close'],
  ['stable-run-area', 'isolated', 'three viewports and all admission/result states'],
  ['stylesheet-failure', 'shared', 'abort, 404 and timeout branches'],
  ['text-fields', 'isolated', 'ten surfaces plus capture-enabled focus/hit testing'],
  ['thumbnail-failures', 'isolated', 'hostile names, retry, selection and local-file proof'],
  ['unseen-eligible', 'unseen', 'selected/unselected downvote eligibility and arrival'],
  ['unseen-final', 'unseen', 'source attention, ten judgments and treated/current segments'],
  ['unseen-items', 'unseen', 'offscreen attention, exact exposure and favicon clearing'],
  ['unseen-matrix', 'unseen', 'full source-edge/navigation/sticky/failed/single/reload matrix'],
  ['unseen-native', 'unseen', 'paused video and zoom exposure in Chromium'],
  ['variation-time', 'isolated', 'single/bulk/unknown timing and narrow layout without Run'],
  ['variations-all-parameters', 'typed', '17 catalogue rows and exact typed/connection graph submission'],
  ['variations-burn-warning', 'isolated', 'Current/File/foreign/bulk risk, models and two layouts'],
  ['variations-controls', 'isolated', 'four node:test subtests at each of two sizes'],
  ['variations-feed-switch', 'isolated', 'root/source/bytes identity and stale listing transitions'],
  ['variations-field-problem-text', 'isolated', 'single/bulk text conflicts at two sizes'],
  ['variations-history', 'isolated', 'saved default record/recall and exact enqueue counts'],
  ['variations-input-scaling', 'isolated', 'behavior at two viewports, toggle persistence and submitting'],
  ['variations-model-counterparts', 'isolated', 'auto/manual model choice and Turbo advisory at two sizes'],
  ['variations-numeric-focus', 'isolated', 'trusted Step/From/To/Value keys across bounds'],
  ['variations-overflow', 'isolated', 'hostile scalar/image/text names at three widths'],
  ['variations-presentation', 'typed', 'default typed presentation'],
  ['variations-recorded-run-status', 'isolated', 'unavailable device and real sibling rejection'],
  ['variations-source-tabs', 'isolated', 'foreign listing failure/pending, no-byte references and actual Run'],
  ['variations-streamed-run', 'isolated', '230 targets, cancel/drain, partial detail and recall'],
  ['variations-ui-rules', 'isolated', 'focus, class-owned styles and foreground roles'],
  ['variations-ui', 'isolated', 'compact/slider/sidebar states, actual Run, oversized plan and comparison'],
  ['variations.e2e', 'shared', 'full internal matrix, all imported scenarios and four direct-v2 API cases'],
  ['viewer-feedback', 'isolated', 'feedback/download/delete/settings/feed travel'],
  ['viewer-open.e2e', 'shared', 'five openers x five views, pixels and deep-link cold boot'],
  ['viewer-sides.e2e', 'viewer-sides', 'three openers x all views x two subjects and wipe directions'],
  ['workbench.e2e', 'shared', 'full internal matrix and imported media/workflow/zoom cases'],
  ['zero-silent', 'pexels-keyless', 'seven acquisitions and all job/non-count-error states'],
  ['settings-mutation-failures', 'r04', 'real failed/held controls, retries and reload persistence'],
  ['history-detail-freshness', 'r11', 'two independent pages, actual completion and controlled stale-detail recovery'],
];

// Actual literal callers, not filename-based guesses. Dual entries keep both roles.
const imported = {
  'auto-refresh.cjs': ['feed.e2e.cjs'],
  'command-origins.cjs': ['workbench.e2e.cjs'],
  'history-disposal.cjs': ['variations-history.cjs'],
  'history-empty-recall.cjs': ['variation-history-cases.cjs'],
  'history-template-labels.cjs': ['variation-history-cases.cjs'],
  'image-picker-idle.cjs': ['variations.e2e.cjs'],
  'image-set-square.cjs': ['variations.e2e.cjs'],
  'judgment-colors.cjs': ['unseen-final.cjs', 'qualification-cases.cjs'],
  'media-audio.cjs': ['workbench.e2e.cjs'],
  'media-failures.cjs': ['workbench.e2e.cjs'],
  'media-geometry.cjs': ['workbench.e2e.cjs'],
  'media-video.cjs': ['workbench.e2e.cjs'],
  'merge-window.cjs': ['feed.e2e.cjs'],
  'metadata-negative.cjs': ['feed.e2e.cjs'],
  'metadata-position.cjs': ['feed.e2e.cjs'],
  'picker-acquisition-performance.cjs': ['picker-thumbnail-performance.cjs'],
  'popup-layering.cjs': ['feed.e2e.cjs'],
  'size-failures.cjs': ['feed.e2e.cjs'],
  'source-new-content.cjs': ['workbench.e2e.cjs', 'unseen-final.cjs'],
  'source-traffic.cjs': ['feed.e2e.cjs', 'source-capabilities.cjs', 'source-registry-refresh.cjs'],
  'sticky-foot.cjs': ['feed.e2e.cjs', 'popup-layering.cjs'],
  'sticky-mixed-feed.cjs': ['feed.e2e.cjs', 'popup-layering.cjs'],
  'unseen-items.cjs': ['qualification-cases.cjs'],
  'variation-history-bulk.cjs': ['variations-history.cjs'],
  'variation-history-cases.cjs': ['variations-history.cjs'],
  'variation-history-images.cjs': ['variations-history.cjs'],
  'variations-current-reference.cjs': ['variations-presentation.cjs'],
  'variations-raw-protections.cjs': ['variations-all-parameters.cjs'],
  'variations-value-preview.cjs': ['variations-presentation.cjs'],
  'variations-remove.cjs': ['variations.e2e.cjs', 'variations-checkbox.cjs'],
  'variations-checkbox.cjs': ['variations.e2e.cjs', 'qualification-cases.cjs'],
  'variations-image-set.cjs': ['variations.e2e.cjs', 'input-picker-preload.cjs'],
  'variations-input-scaling.cjs': ['variations.e2e.cjs'],
  'viewer-buttons.cjs': ['workbench.e2e.cjs'],
  'workflow-progress.cjs': ['workbench.e2e.cjs'],
  'zoom-views.cjs': ['workbench.e2e.cjs'],
};
const variationImports = [
  'acknowledgement', 'commands', 'current-image', 'dynamic', 'enum-text', 'field-filter',
  'gesture-settlement', 'identity', 'image-drop', 'image-order', 'lifecycle', 'multiline',
  'numeric-text', 'output-names', 'overflow', 'picker-settlement', 'range-handles',
  'row-click', 'row-frame', 'run-contract', 'selections', 'session', 'source-tabs',
  'status-layout', 'value',
];
for (const name of variationImports) imported[`variations-${name}.cjs`] = ['variations.e2e.cjs'];

const helpers = [
  'capability-frame-gate.cjs', 'clear-errors-expectations.cjs', 'name-paint.cjs', 'ordered-fixture.cjs',
  'cdp.cjs', 'paths.cjs', 'owned-fixtures.cjs', 'history-fixtures.cjs', 'image-picker-helpers.cjs', 'resource-readiness.cjs', 'feed-readiness.cjs', 'timer-gate.cjs', 'disabled-controls.cjs', 'entry-read-helpers.cjs', 'video-fixture.cjs', 'background-entry.cjs',
  'loading-harness.cjs', 'recipe-helpers.cjs', 'variation-add-helpers.cjs', 'variation-capture-helpers.cjs', 'run-result.cjs',
  'failure-report.cjs', 'scale-navigation.cjs', 'presented-frame.cjs', 'pointer-trace.cjs', 'paused-request-gate.cjs', 'rail-motion.cjs',
  'variations-polish-fixture.cjs', 'run-transport.cjs', 'registry.cjs', 'qualification-stack.cjs', 'qualification-profile.cjs', 'qualification-process.cjs', 'qualification-materialize.cjs', 'qualification-prerequisites.cjs',
  'qualification-build.cjs', 'qualification-capabilities.cjs', 'qualification-source.cjs',
];
const launchers = ['run.sh', 'run-picker-thumbnail-performance.sh', 'run-source-registry-browser.sh', 'qualify.cjs', 'qualification-compat.cjs'];
const services = ['source-registry-gates.mjs', 'metadata-scale-sources.mjs', 'archive-zip-fake.mjs'];
const sharedHelpers = {
  '../helpers/zip.mjs': ['archive-zip-fake.mjs', 'archive-zip-feed.cjs'],
};

function fileRoles() {
  const roles = new Map();
  function add(file, role, callers = []) {
    const item = roles.get(file) ?? { file, roles: [], callers: [] };
    if (!item.roles.includes(role)) item.roles.push(role);
    item.callers.push(...callers); roles.set(file, item);
  }
  for (const [name] of entries) add(name + '.cjs', 'entry');
  add('qualification-cases.cjs', 'entry');
  for (const [file, callers] of Object.entries(imported)) add(file, 'imported', callers);
  for (const file of helpers) add(file, 'helper');
  for (const [file, callers] of Object.entries(sharedHelpers)) add(file, 'helper', callers);
  for (const file of ['source-traffic.cjs', 'picker-acquisition-performance.cjs']) add(file, 'helper');
  for (const file of launchers) add(file, 'launcher');
  for (const file of services) add(file, 'service');
  add('metadata-scale-sources.mjs', 'helper');
  add('workbench.e2e.cjs', 'helper');
  for (const file of ['variations-lifecycle.cjs', 'unseen-final.cjs', 'variations-input-scaling.cjs', 'qualification-cases.cjs']) add(file, 'helper');
  return [...roles.values()].sort((a, b) => a.file.localeCompare(b.file));
}

const commonEnv = { E2E_ENGINE: '@engine', E2E_FAKE: '@primary', E2E_FAKE2: '@secondary', E2E_PRIMARY_FAKE: '@primary',
  E2E_WORKSPACE: '/work', E2E_EVIDENCE: '@evidence', KZ_TIME_EVIDENCE: '@evidence',
  KZ_GENERATION_EVIDENCE: '@evidence', OVF_ARTIFACTS: '@evidence', FACE_EVIDENCE: '@evidence',
  SQUARE_EVIDENCE: 'image-set-square', ALIGN_EVIDENCE: 'media-align', PINCH_EVIDENCE: 'pinch-zoom', E2E_LAYER_OUTPUT: '@evidence/popup-layering' };
const entryEnv = {
  'text-fields': { TF_CAPTURE: '@evidence' },
  'source-registry-refresh': { KZ_BROWSER_TREE: 'candidate' },
  'fresh-install.e2e': { E2E_FRESH_WAIT_MS: '60000', E2E_UNREACHABLE: '1' },
  'deepscan-security': { E2E_SECURITY_DIR: '@mutable' },
  'restart-identity': { E2E_RESTART_DIR: '@restart', E2E_FOLDER_IMAGES: '/work/tests/fixtures' },
  'source-capabilities': { CAP_RESTART_REQUEST: '@restartRelative/cap-request' },
  'unseen-eligible': { E2E_FAKE: '@secondary' },
  'unseen-final': { E2E_FAKE: '@secondary' },
  'unseen-matrix': { E2E_FAKE: '@secondary' },
  'unseen-native': { E2E_FAKE: '@secondary' },
  'clipboard-insecure': { E2E_INSECURE_ENGINE: '@insecureEngine' },
  'face-alignment': { E2E_DETECTOR: '@detector', FACE_FIXTURES: '@faces', FACE_MUTABLE: '@mutable' },
  'face-detection-toggle': { E2E_DETECTOR: '@detector', FACE_FIXTURES: '@faces' },
  'face-review-transitions': { E2E_DETECTOR: '@detector', FACE_FIXTURES: '@faces', FACE_MUTABLE: '@mutable' },
  'face-real-model': { FACE_REAL_SERVICE: '@input.face-service', FACE_FIXTURES: '@faces' },
  'pexels-images': { E2E_PEXELS: '@pexels', E2E_PEXELS_BARE: '@pexelsBare', E2E_PEXELS_FRAMES: '@pexelsFrames' },
  'image-set-toolbar': { E2E_PEXELS: '@pexels' },
  'picker-text-layout': { E2E_PEXELS: '@pexels' },
  'space-peek': { E2E_PEXELS: '@pexels' },
  'zero-silent': { E2E_PEXELS: '@pexels' },
  'metadata-scale': { E2E_SCALE_SOURCES: '@scaleSources' },
};

function defaultCoverage(file) {
  // Conditional dispatch parents are declared per mode below, never inferred here.
  if (['variations-history.cjs', 'variations-presentation.cjs', 'variations-all-parameters.cjs', 'input-picker-preload.cjs'].includes(file)) return [];
  return Object.entries(imported).filter(([, callers]) => callers.includes(file)).map(([name]) => name);
}

const externalFace = [
  { id: 'face-service', kind: 'service', model: 'anime-face-detector', version: '0.1.0', provenance: true },
  { id: 'face-fixtures', kind: 'directory', files: ['real-b.png'], provenance: true, approved: true, ownedCopy: true,
    referenceCommit: '98a9fb480fa04bdd96acbe4d98da191a898267f3' },
];

// Includes independently launched imported browsers and fixed auxiliary servers.
// The future stack checks these before acquisition; it never evicts their owner.
const entryPorts = {
  'archive-zip-feed': [9364, 9365],
  'available-actions': [9362], 'batch-targets': [19491], 'boot-splash': [9350], 'cache.e2e': [],
  'card-selection': [19496], 'clear-errors': [19917], 'clipboard-insecure': [9398], 'cohort-planner': [19693],
  'deepscan-security-cleanup': [19163], 'deepscan-security': [19163, 19164], 'delete-down-voted': [9458],
  'diff.e2e': [9333], 'down-vote-undo': [9420], 'downvote-advance': [9475], 'entry-actions': [9401],
  'exposure-native': [9354], 'face-alignment': [9390], 'face-detection-toggle': [9396], 'face-real-model': [9392],
  'face-review-transitions': [9395], 'feed-birds-eye': [9363, 9364], 'feed.e2e': [9335, 9343, 9348],
  'feedback-save-status': [9357], 'filter-menu': [9406], 'fixture-cleanup': [], 'folder-face': [9367],
  'fresh-install.e2e': [9336], 'full-text-metadata': [19681], 'generation-time': [19481], 'icon-slots': [9361],
  'image-set-square': [9357], 'image-set-toolbar': [9475], 'info-parameter-filter': [9416],
  'input-picker-preload': [9336], 'judgment-colors': [9351], 'key-hints': [9383], 'listing-any-name': [19561],
  'load-window.e2e': [9337], 'media-align': [9352], 'media-shortcut': [19433], 'metadata-scale': [9347],
  'mode-switch': [9362], 'native-magnification': [9357], 'opacity-scope': [9333], 'ordered-submission': [19793],
  'output-freshness': [9421], 'pexels-images': [19495, 20499], 'picked-image-rotate': [9441],
  'picker-grid-fill': [9481], 'picker-judgment-dots': [9417], 'picker-judgment-filters': [9418],
  'picker-responsiveness': [9471], 'picker-size-badges': [9419], 'picker-text-layout': [9481],
  'picker-thumbed-down': [9416], 'picker-thumbnail-performance': [9478], 'pinch-zoom': [9347],
  'popup-layering': [9434], 'rail-preview': [9345], 'rail-scroll': [9341], 'rail-stripes': [9343],
  'recall-dropdown': [19474], 'resource-roots': [9393], 'restart-identity': [19497], 'run-on': [19491],
  'settings-identity': [9351], 'source-capabilities': [9421], 'source-glimmer': [9350], 'source-prefix': [9397],
  'source-registry-refresh': [19675], 'space-peek': [9461], 'stable-run-area': [19893], 'stylesheet-failure': [9350],
  'text-fields': [9365], 'thumbnail-failures': [9337], 'unseen-eligible': [9355], 'unseen-final': [9357],
  'unseen-items': [9353], 'unseen-matrix': [9355], 'unseen-native': [9356], 'variation-time': [19491],
  'variations-all-parameters': [19454], 'variations-burn-warning': [9374], 'variations-controls': [9379],
  'variations-feed-switch': [9396], 'variations-field-problem-text': [9374], 'variations-history': [19454],
  'variations-input-scaling': [19455], 'variations-model-counterparts': [9374], 'variations-numeric-focus': [19454],
  'variations-overflow': [9347], 'variations-presentation': [19454], 'variations-recorded-run-status': [19454],
  'variations-source-tabs': [9349], 'variations-streamed-run': [19454], 'variations-ui-rules': [9363],
  'variations-ui': [9353], 'variations.e2e': [9334, 19455], 'viewer-feedback': [9466],
  'viewer-open.e2e': [9391], 'viewer-sides.e2e': [9392],
  'workbench.e2e': [9333, 9342, 9366, 9349, 9376, 9377, 9378], 'zero-silent': [19897],
  'settings-mutation-failures': [9398], 'history-detail-freshness': [19811, 19812],
};

function scenarioModes() {
  const cases = entries.map(([name, profile, assertions]) => ({ id: name, entry: name + '.cjs', program: 'node', args: [],
    mode: 'default', group: name === 'face-real-model' ? 'external' : 'automated', profile,
    env: { ...commonEnv, ...entryEnv[name] }, coverage: defaultCoverage(name + '.cjs'), assertions: [assertions],
    inputs: name === 'face-real-model' ? externalFace : [], setup: name === 'variations-feed-switch' ? { uploadReceipts: true } : {}, ports: entryPorts[name], partial: false }));
  function mode(base, name, options = {}) {
    const original = cases.find(item => item.id === base);
    if (!original) throw new Error(`Unknown mode parent: ${base}`);
    const item = { ...original, ...options, id: base + ':' + name, mode: name,
      env: { ...original.env, ...options.env }, setup: { ...original.setup, ...options.setup } };
    cases.push(item); return item;
  }
  const historyCoverage = {
    images: ['variation-history-images.cjs'], bulk: ['variation-history-bulk.cjs'],
    mismatch: ['variation-history-cases.cjs', 'history-empty-recall.cjs'],
    guards: ['variation-history-cases.cjs', 'history-template-labels.cjs'],
    recovery: ['variation-history-cases.cjs'], deletion: ['variation-history-cases.cjs'], layout: ['variation-history-cases.cjs'],
    disposal: ['history-disposal.cjs'], 'disposal-permanent': ['history-disposal.cjs'],
  };
  for (const [name, coverage] of Object.entries(historyCoverage)) mode('variations-history', name, {
    env: { E2E_SCENARIO: name }, coverage, assertions: ['history ' + name + ' complete branch'],
  });
  for (const name of ['default', 'images']) mode('variations-history', name + '-restart', {
    profile: 'restart', env: { E2E_SCENARIO: name }, coverage: historyCoverage[name] ?? [],
    legs: [{ phase: 'record', env: { E2E_PHASE: 'record' } }, { action: 'restart-engine', preserve: ['engine-state', 'fakes', 'proxy', 'record.json'] }, { phase: 'recall', env: { E2E_PHASE: 'recall' } }],
    assertions: ['record -> actual same-state engine restart -> recall; retained record.json and enqueue counts'],
  });
  for (const name of ['unknown', 'reference-current', 'value-preview', 'catalogue-roots', 'real']) mode('variations-presentation', name, {
    ...(name === 'unknown' ? { profile: 'typed-unknown' } : {}),
    env: { E2E_VARIATIONS_CASE: name }, coverage: name === 'reference-current' ? ['variations-current-reference.cjs'] : name === 'value-preview' ? ['variations-value-preview.cjs'] : [],
    assertions: [name === 'real' ? 'stock flux graph presentation (not model execution)' : 'typed presentation ' + name],
  });
  mode('variations-all-parameters', 'protections', { env: { E2E_VARIATIONS_CASE: 'protections' }, coverage: ['variations-raw-protections.cjs'],
    assertions: ['raw JSON, File, exact integers, 18 focus probes at six sizes and rejected/partial/uncertain retention'] });
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) mode('variations.e2e', 'session-' + name, {
    env: { VS_CASE: name }, partial: true, assertions: ['full suite with session selector ' + name + (name === 'e' ? ': rejected, partial and uncertain branches' : '')],
  });
  mode('fresh-install.e2e', 'initial-only', { env: { E2E_UNREACHABLE: '0', E2E_FRESH_WAIT_MS: '0' }, partial: true,
    assertions: ['source-free initial install without optional unreachable-source leg'] });
  mode('input-picker-preload', 'image-set', { args: ['--image-set'], coverage: ['variations-image-set.cjs'], assertions: ['full 553-input image-set scenario including shared engine folder'] });
  mode('input-picker-preload', 'baseline', { group: 'historical', env: { E2E_PRELOAD_BASELINE: '1' },
    inputs: [{ id: 'baseline-tree', kind: 'tree', provenance: true }], assertions: ['baseline preload branch; selected current assertions suppressed, remaining assertions retained'] });
  mode('input-picker-preload', 'momentum-comparison', { group: 'historical', env: { E2E_MOMENTUM_BASE: '@input.momentum-baseline' },
    inputs: [{ id: 'momentum-baseline', kind: 'json', fields: ['atStop.fraction'], provenance: true }], assertions: ['current preload assertions and explicit momentum comparison'] });
  mode('thumbnail-failures', 'baseline', { group: 'historical', env: { E2E_THUMB_BASELINE: '1' },
    inputs: [{ id: 'baseline-tree', kind: 'tree', provenance: true }], assertions: ['first native failure only; early return excludes recovery/local-file assertions'] });
  mode('variations-input-scaling', 'capture', { group: 'capture', env: { E2E_INPUT_SCALING_OUTPUT: '@evidence/input-scaling' }, setup: { inputScalingCapture: true }, assertions: ['behavior plus capture directory branch'] });
  mode('variations-input-scaling', 'comparison', { group: 'historical', env: { E2E_INPUT_SCALING_OUTPUT: '@evidence/input-scaling', E2E_INPUT_SCALING_BASELINE: '@input.scaling-baseline' }, setup: { inputScalingCapture: true, inputScalingBaseline: '@input.scaling-baseline' },
    inputs: [{ id: 'scaling-baseline', kind: 'directory', files: ['off.json', 'notice-fixture-off.json', 'submitting.json'], provenance: true }],
    assertions: ['behavior and every original anchor/text baseline comparison at both viewports'] });
  mode('feedback-save-status', 'red', { group: 'historical', args: ['red'], inputs: [{ id: 'baseline-tree', kind: 'tree', provenance: true }], assertions: ['old-title-flash baseline assertions and captures'] });
  for (const name of ['capture-bar-baseline', 'capture-bar', 'capture-comparison']) mode('viewer-feedback', name, {
    group: name.endsWith('baseline') ? 'historical' : 'capture', args: ['--' + name],
    inputs: name.endsWith('baseline') ? [{ id: 'baseline-tree', kind: 'tree', provenance: true }] : [],
    assertions: ['early-return ' + name + '; not default feedback behavioral coverage'],
  });
  for (const name of ['source-edge', 'sticky', 'failed', 'single']) mode('unseen-matrix', name, { env: { E2E_MATRIX_FROM: name }, partial: true,
    assertions: [name === 'source-edge' ? 'source-edge only, early return' : name + ' suffix plus one-row/delete/favicon/reload tail'] });
  mode('picker-thumbnail-performance', 'measure-only', { group: 'historical', env: { E2E_PERF_MEASURE_ONLY: '1' },
    assertions: ['measure-only acquisition/predictive; filter and reference Run assertions still execute'] });
  mode('source-registry-refresh', 'baseline', { group: 'historical', env: { KZ_BROWSER_TREE: 'baseline' },
    inputs: [{ id: 'baseline-tree', kind: 'tree', provenance: true }], assertions: ['explicit baseline tree legacy status and evidence branch'] });
  mode('workbench.e2e', 'private-video', { group: 'external', env: { E2E_REAL_VIDEO_FIXTURE: 'e2e-media-real.mp4' },
    inputs: [{ id: 'private-video', kind: 'file', fixtureName: 'e2e-media-real.mp4', sha256: '48777fe78abf89ea3c1ba0d6056ee6eed9f80499a5b65e518d6246127ca6e76f', bytes: 1107010, width: 640, height: 640, saveNode: '92', provenance: true }],
    assertions: ['full workbench plus original private MiniMax metadata/range branch; synthetic media is not a substitute'] });
  const captures = {
    'variations.e2e': { E2E_CHECKBOX_SHOT: '@evidence/checkbox.png', E2E_DYNAMIC_SHOT: '@evidence/dynamic.png', E2E_ENUM_TEXT_SHOT: '@evidence/enum-text.png',
      VF_SCREENSHOT: '@evidence/field-filter.png', E2E_DROP_SHOT: '@evidence/drop.png', E2E_IMAGE_SHOT: '@evidence/image-order.png',
      E2E_BLANK_NUMBER_SHOT: '@evidence/numeric-text.png', E2E_NAMING_SHOT: '@evidence/names.png', E2E_ROW_FRAME_SHOT: '@evidence/row-frame.png',
      E2E_VALUE_SHOT: '@evidence/value.png', VS_CAPTURE: '@evidence' },
    'workbench.e2e': { E2E_SOUND_SHOT: '@evidence/sound.png' },
    'feed-birds-eye': { E2E_BIRDS_CAPTURE: '1' },
    'variations-controls': { E2E_CAPTURE: '1' },
    'variations-field-problem-text': { KZ_CAPTURE_REPEAT: '1' },
    'viewer-open.e2e': { E2E_OPEN_SHOT: '@evidence/open.png' },
    'viewer-sides.e2e': { E2E_SIDES_SHOT: '@evidence/sides.png' },
    'fresh-install.e2e': { E2E_SCREENSHOT: '@evidence/fresh.png' },
    'input-picker-preload': { E2E_PICKER_SCREENSHOT: '@evidence/preload.png', E2E_MOMENTUM_RESULT: '@evidence/momentum.json' },
    'thumbnail-failures': { E2E_SHOTS: '@evidence/thumbnail' },
    'variations-ui': { E2E_SHOTS: '@evidence/variations-ui' },
  };
  for (const [base, env] of Object.entries(captures)) mode(base, 'capture', { group: 'capture', env });
  cases.push({ id: 'parameter-removal', entry: 'qualification-cases.cjs', program: 'node', args: ['parameter-removal'], mode: 'parameterId', group: 'automated', profile: 'isolated',
    env: { ...commonEnv }, coverage: ['variations-checkbox.cjs', 'variations-remove.cjs'], inputs: [], setup: {}, ports: [19456], partial: false,
    assertions: ['real numeric 9.denoise native Remove pointer/Space, geometry, name and catalogue re-add through compatibility branch'] });
  cases.push({ id: 'unseen-items:native-capture', entry: 'qualification-cases.cjs', program: 'node', args: ['unseen-native-capture'], mode: 'nativeViewport-captureFull', group: 'capture', profile: 'unseen',
    env: { ...commonEnv }, coverage: ['unseen-items.cjs'], inputs: [], setup: {}, ports: [19456], partial: false,
    assertions: ['nativeViewport=true and captureFull callback with original unseen assertions'] });
  cases.push({ id: 'judgment-colors:native-capture', entry: 'qualification-cases.cjs', program: 'node', args: ['judgment-native-capture'], mode: 'nativeViewport-captureFull', group: 'capture', profile: 'folders',
    env: { ...commonEnv }, coverage: ['judgment-colors.cjs'], inputs: [], setup: {}, ports: [19456], partial: false,
    assertions: ['nativeViewport=true and captureFull callback with all ten judgment cases'] });
  return cases;
}

function resolveProfile(name, table = profiles, seen = [], base = defaults) {
  if (!Object.hasOwn(table, name)) throw new Error(`Unknown profile: ${name}`);
  if (seen.includes(name)) throw new Error(`Profile cycle: ${[...seen, name].join(', ')}`);
  const { extends: parent, ...own } = table[name];
  return { ...(parent ? resolveProfile(parent, table, [...seen, name], base) : base), ...own };
}

const portOptions = { '--engine-port': 'enginePort', '--fake-port': 'primaryPort', '--fake-backend-port': 'upstreamPort',
  '--fake2-port': 'secondaryPort', '--face-detector-port': 'detectorPort', '--fresh-engine-port': 'freshEnginePort',
  '--perf-engine-port': 'perfEnginePort', '--perf-fake-port': 'perfFakePort', '--scale-engine-port': 'scaleEnginePort',
  '--picker-engine-port': 'pickerEnginePort', '--picker-fake-port': 'pickerFakePort' };

function parsePort(value) {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error(`Invalid port: ${value}`);
  return Number(value);
}

function resolveConfiguredProfile(name, portSettings = {}) {
  const base = { ...defaults }, table = { ...profiles };
  for (const [key, value] of Object.entries(portSettings)) {
    if (!Object.values(portOptions).includes(key) || !Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid port setting: ${key}`);
  }
  for (const key of ['enginePort', 'primaryPort', 'upstreamPort', 'secondaryPort']) {
    if (portSettings[key] !== undefined) base[key] = portSettings[key];
  }
  for (const [profile, fields] of Object.entries({ face: { detectorPort: 'detectorPort' }, fresh: { enginePort: 'freshEnginePort' },
    'load-window': { enginePort: 'perfEnginePort', primaryPort: 'perfFakePort' }, scale: { enginePort: 'scaleEnginePort' },
    picker: { enginePort: 'pickerEnginePort', primaryPort: 'pickerFakePort' } })) {
    table[profile] = { ...profiles[profile] };
    for (const [field, key] of Object.entries(fields)) if (portSettings[key] !== undefined) table[profile][field] = portSettings[key];
  }
  return resolveProfile(name, table, [], base);
}

function selectScenarios({ group = 'automated', scenarios = [] } = {}, cases = scenarioModes()) {
  if (!groups.includes(group)) throw new Error(`Unknown group: ${group}`);
  for (const id of scenarios) if (!cases.some(item => item.id === id)) throw new Error(`Unknown scenario: ${id}`);
  const selected = cases.filter(item => scenarios.length ? scenarios.includes(item.id) : group === 'all' || item.group === group);
  return { group, partial: scenarios.length > 0, selected,
    unselected: cases.filter(item => !selected.includes(item)).map(item => item.id) };
}

function parseSelectors(args) {
  const result = { group: 'automated', scenarios: [], list: false, checkInventory: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--list') result.list = true;
    else if (arg === '--check-inventory') result.checkInventory = true;
    else if (arg === '--group' || arg === '--scenario') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      if (arg === '--group') result.group = value; else result.scenarios.push(value);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  selectScenarios(result); return result;
}

function missingInputs(scenario, supplied = {}) {
  return scenario.inputs.filter(input => {
    const value = supplied[input.id];
    return !value || !value.path && !value.url || input.provenance && !value.provenance;
  }).map(input => input.id);
}

// Called explicitly by the runner/tests, never at import time. No ignored source
// extensions: a new file must be classified. Only documentation and generated
// output directories are outside this source census.
function readInventory(root) {
  const source = {};
  function visit(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name === '.shots') continue;
      const file = prefix + entry.name;
      if (entry.isDirectory()) visit(path.join(dir, entry.name), file + '/');
      else if (!entry.name.endsWith('.md')) source[file] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
    }
  }
  visit(root);
  for (const [file, callers] of Object.entries(sharedHelpers)) {
    if (!callers.some(caller => Object.hasOwn(source, caller))) continue;
    const filename = path.resolve(root, file);
    if (!fs.lstatSync(path.dirname(filename), { throwIfNoEntry: false })?.isDirectory() ||
        !fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) continue;
    source[file] = fs.readFileSync(filename, 'utf8');
  }
  return source;
}

function literalReferences(text, caller) {
  const refs = [];
  const pattern = /(?:require\s*\(\s*|import\s*\(\s*|from\s+)["'](\.[^"']+)["']/g;
  for (const match of text.matchAll(pattern)) refs.push(path.posix.normalize(path.posix.join(path.posix.dirname(caller), match[1])));
  return refs;
}

function reachableImports(entry, roles) {
  const reached = new Set([entry]);
  let changed;
  do {
    changed = false;
    for (const item of roles) {
      if (!reached.has(item.file) && item.callers.some(caller => reached.has(caller))) {
        reached.add(item.file); changed = true;
      }
    }
  } while (changed);
  reached.delete(entry); return reached;
}

function validateRegistry(source, { roles = fileRoles(), cases = scenarioModes(), profileTable = profiles } = {}) {
  const errors = [], files = new Map(), ids = new Set();
  for (const item of roles) {
    if (files.has(item.file)) errors.push(`Duplicate file role: ${item.file}`);
    files.set(item.file, item);
    if (!Object.hasOwn(source, item.file)) errors.push(`Missing source: ${item.file}`);
    if (!item.roles.length || item.roles.some(role => !['entry', 'imported', 'helper', 'service', 'launcher'].includes(role))) errors.push(`Invalid roles: ${item.file}`);
    if (item.roles.includes('imported') && !item.callers.length) errors.push(`Missing callers: ${item.file}`);
    for (const caller of item.callers) {
      if (!Object.hasOwn(source, caller)) errors.push(`Missing caller ${caller} for ${item.file}`);
      else if (!literalReferences(source[caller], caller).includes(item.file)) errors.push(`Missing literal reference ${caller} -> ${item.file}`);
    }
  }
  for (const file of Object.keys(source)) if (!files.has(file)) errors.push(`Unregistered source: ${file}`);
  for (const [caller, text] of Object.entries(source)) {
    for (const file of literalReferences(text, caller)) {
      const target = files.get(file);
      if (target?.roles.includes('imported') && !target.callers.includes(caller)) errors.push(`Unregistered caller ${caller} -> ${file}`);
    }
  }
  for (const item of cases) {
    if (ids.has(item.id)) errors.push(`Duplicate scenario: ${item.id}`);
    ids.add(item.id);
    if (!files.get(item.entry)?.roles.includes('entry')) errors.push(`Invalid entry: ${item.id}`);
    if (!groups.includes(item.group) || item.group === 'all' || !item.mode) errors.push(`Invalid mode/group: ${item.id}`);
    if (item.program !== 'node' || !Array.isArray(item.args) || item.args.some(arg => typeof arg !== 'string') || 'shell' in item || 'command' in item) errors.push(`Invalid program: ${item.id}`);
    try { resolveProfile(item.profile, profileTable); } catch (error) { errors.push(`${item.id}: ${error.message}`); }
    if (!item.assertions?.length) errors.push(`Missing assertions: ${item.id}`);
    if (!Array.isArray(item.ports) || item.ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) errors.push(`Invalid ports: ${item.id}`);
    const reachable = reachableImports(item.entry, roles);
    for (const file of item.coverage) {
      if (!files.get(file)?.roles.includes('imported')) errors.push(`Invalid imported coverage ${item.id}: ${file}`);
      else if (!reachable.has(file)) errors.push(`Unreachable imported coverage ${item.id}: ${file}`);
    }
  }
  for (const item of roles) {
    if (item.roles.includes('entry') && !cases.some(scenario => scenario.entry === item.file)) errors.push(`Unscheduled entry: ${item.file}`);
    if (item.roles.includes('imported') && !cases.some(scenario => scenario.coverage.includes(item.file))) errors.push(`Uncovered import: ${item.file}`);
  }
  return errors;
}

module.exports = { groups, profiles, defaults, fileRoles, scenarioModes, resolveProfile, resolveConfiguredProfile, portOptions, parsePort, selectScenarios,
  parseSelectors, missingInputs, readInventory, literalReferences, reachableImports, validateRegistry };
