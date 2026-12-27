# Browser qualification

`node tests/e2e/qualify.cjs` is the canonical entry. `bash tests/e2e/run.sh`
forwards to it. The registry owns file roles, callers, profiles and modes;
individual scenarios own their assertions. Groups select work, not release
requirements. This documents the prepared contract, not a runtime result.

## Commands and results

Run these examples **inside your test environment**, from its source root.
The `/workspace` paths are synthetic caller-supplied disk-backed paths.

```sh
node tests/e2e/qualify.cjs --check-inventory
node tests/e2e/qualify.cjs --group all --list
node tests/e2e/qualify.cjs --group automated --run-root /workspace/runs/automated-01
node tests/e2e/qualify.cjs --scenario parameter-removal --scenario variations.e2e \
  --run-root /workspace/runs/removal-01
node tests/e2e/qualify.cjs --group all --inputs /workspace/inputs/qualification.json \
  --run-root /workspace/runs/all-01
```

`--list` and `--check-inventory` can be combined. They validate inventory and
selectors without allocating runs, inspecting external inputs, hashing source,
spawning commands or contacting services. `--group all --list` is the full
generated selection and requirements list. Unknown options/selectors, missing
values and duplicate scalars fail. Repeatable `--scenario` selects exactly those
IDs in registry order instead of expanding the group. Default: `automated`.

| # | Group/result | Meaning |
|---|---|---|
| 1 | `automated` | Current fake-backed behavioral cases, including explicit partial branches |
| 2 | `capture` | Additional capture branches; early returns do not replace default behavior |
| 3 | `historical` | Explicit baseline/comparison and measure-only branches |
| 4 | `external` | Actual-model and private-media cases with validated inputs |
| 5 | `all` | Every declared mode; missing prerequisites remain visible as `BLOCKED` |
| 6 | `PASS` | Selected work completed without failures or partial outcomes; not a publication decision |
| 7 | `PARTIAL` | Focused selection, or a selected mode marked partial, even when assertions pass; exit 0 if otherwise clean |
| 8 | `BLOCKED` | Scenario prerequisite unavailable; overall result is `FAIL`, exit 1 |
| 9 | `FAIL` | Assertion/process/cleanup failure, source drift, interruption or receipt failure; nonzero exit |

Summaries enumerate selected and unselected IDs. Even `all` can be `PARTIAL`
because it includes intentionally partial modes. Fully cleaned failures permit
independent cases to continue. Unresolved lifetimes block later acquisition.
SIGINT/SIGTERM preserve observed results, abort new work, allow owned cleanup and
give unstarted selections interruption receipts.

## Prerequisites and options

### CI and publication qualification

Both workflows call `bash dev/qualify-image.sh <candidate-ref> <revision>
<evidence-root> <guest-address>`. Use a fresh evidence directory outside the
checkout and the execution guest's actual nonloopback IPv4 address. This entry
builds one loaded linux/amd64 image; the Docker builder runs the complete frozen,
cached-only unit suite after the client build. It then pulls the existing explicit
Deno/browser tooling references and runs every automated registry mode against
the inspected immutable runtime image ID.

The receipt validator requires the full selection, all scenario/preparation
receipts, matching source/image/revision identities, and no failures or blocked
cases. Only registry-declared partial variants may report PARTIAL. Successful
validation writes `qualification.json`; failed checks cannot produce that receipt.
Build logs, image inspection, source measurement and complete browser receipts
are uploaded even on failure. Publication logs in only after qualification,
re-inspects and tags the same ID, and retains push digest output without rebuilding.
Release creation depends on successful image publication. The shared entry
itself never publishes. Injected shell/receipt tests do not attest a real image,
browser run or publication rehearsal.

### Runtime artifact engine

Supply `--engine-image <reference> --engine-revision <revision>` together to test
an existing runtime image. Docker inspection must find the exact configured
`KOZMOZOO_REVISION`; the inspected immutable image ID, repository digests and
revision appear in scenario and summary receipts. Creates use that ID and
restarts keep the same owned container. Without these options, source mode is
unchanged.

Only the engine uses the artifact. Source discovery, fixture preparation, fake
services, browser drivers and their build/capability checks still use the current
source and tooling images. The engine runs its installed entry in `/app`, using
`/deno-dir` and the image's SQLite configuration. No source or built-client mount
covers installed application, dependency or plugin paths. State/cache volumes
bind owned scenario directories; fixture folder addresses remain compatible.
Repo-plugin profiles use `/opt/kosmozoo/plugins`; empty-plugin profiles stay empty,
and other profiles inherit the image default. Historical baseline-tree modes are
blocked in artifact mode; ordinary modes, including no-engine cleanup, still run.

Artifact identity in an injected unit-test receipt is not real image/browser
qualification evidence. Publication requires the full unit and automated-browser
checks against the candidate, with the exact inspected artifact identity retained.

The runner needs Node >=22 and Docker access. The browser image needs Node >=22,
native WebSocket and executable Chromium discoverable by `cdp.cjs`. Images must
already be installed: defaults are `denoland/deno:latest` and
`mcr.microsoft.com/playwright:v1.49.1-noble`. The runner inspects immutable image
IDs/repository digests and uses those IDs, never pulling or installing substitutes.
A default reference does not prove its installed image meets capabilities. These
are tooling identities, not published Kosmozoo artifact identities.

| # | Option | Contract |
|---|---|---|
| 1 | `--source-root` | Absolute root; default repository containing the runner |
| 2 | `--source-manifest` | Version-1 delivery manifest; otherwise discovery requires git |
| 3 | `--inputs` | Explicit JSON object keyed by input ID; unrelated inputs are not inspected |
| 4 | `--run-root` | Exact fresh absolute disk directory, created exclusively; existing roots preserved |
| 5 | `--run-id` | Starts with an ASCII letter/digit, followed by letters/digits/underscore/dot/hyphen; default UUID-based identity |
| 6 | `--deno-image`, `--browser-image` | Explicit preinstalled image references |
| 7 | `--deno-cache` | Absolute reusable caller-owned candidate cache; otherwise preparation owns it |
| 8 | `--guest-address` | Assigned nonloopback execution-environment IPv4, required by `clipboard-insecure` |
| 9 | `--guest-uuid` | Caller-supplied evidence, not runner-verified identity; absence recorded as unverified |

Ports are decimal integers 1..65535. One resolved profile feeds services, browser
origins, source mappings, readiness and prerequisites. Existing listeners are
never evicted. Fixed CDP and registry-gate claims remain; cases run serially.

| # | Options | Scope/defaults |
|---|---|---|
| 1 | `--engine-port`, `--fake-port`, `--fake-backend-port`, `--fake2-port` | Shared inherited defaults 18260, 18261, 18272, 18262; explicitly specialized ports remain dedicated |
| 2 | `--face-detector-port` | Fake detector 18271 |
| 3 | `--fresh-engine-port` | Fresh install 18263 |
| 4 | `--perf-engine-port`, `--perf-fake-port` | Load-window 18264, 18265 |
| 5 | `--scale-engine-port` | Metadata scale 18266; four source ports remain fixed |
| 6 | `--picker-engine-port`, `--picker-fake-port` | Picker 20140, 20141 |

Frozen dependencies and candidate assets are prepared once per measured tree.
Scenarios use the prepared cache readonly and cached-only. Distinct explicit
baseline trees get separate builds/caches; an identical source root reuses the
candidate after descriptor equality. Capability preparation has its own cache.
Caller caches may be populated during preparation, never removed or chmodded.
Symlinks, RAM-backed paths and overlaps with source bindings or owned run roots
are rejected; excluded `.tmp-deno` subtrees can be used. Existing contents remain.

## External input schema

Every input needs nonempty `provenance`. Paths are absolute, symlink-free and
measured for bytes/SHA-256. Only allowlisted metadata enters receipts, not private
bytes, arbitrary fields or raw environment. Optional `referenceCommit` must be
nonempty and match any declared reference. Inputs are not inferred from old runs.

| # | JSON key | Fields and validation |
|---|---|---|
| 1 | `baseline-tree` | `path`, `provenance`; buildable tree with `client-solid`, `client/vendor`, `deno.json`, `deno.lock`, `build.mjs`, `src/main.mjs`, CSS/logo assets. Optional `sourceManifest` names its delivery manifest; otherwise git discovery |
| 2 | `momentum-baseline` | `path`, `provenance`; JSON with finite `atStop.fraction` in [0,1] |
| 3 | `scaling-baseline` | Directory `path`, `provenance`; all `off.json`, `notice-fixture-off.json`, `submitting.json`, shaped as below |
| 4 | `face-service` | `url`, `provenance`, `model: "anime-face-detector"`, `version: "0.1.0"`; HTTP(S) base without credentials/query/fragment. `/health` must report ready matching actual model (`model_ready: true`). Version is supplied provenance, not an observed health version |
| 5 | `face-fixtures` | Directory `path`, `provenance`, `approved: true`, unique `approvedFiles` basenames including `real-b.png`. Provide approved image/source/crop provenance. Optional `referenceCommit` must equal `98a9fb480fa04bdd96acbe4d98da191a898267f3` |
| 6 | `private-video` | `path`, `provenance`; exactly 1107010 bytes, SHA-256 `48777fe78abf89ea3c1ba0d6056ee6eed9f80499a5b65e518d6246127ca6e76f`. Recorded fixture: 640x640, SaveVideo node 92; prerequisite validates bytes/hash |

Each scaling JSON has `1440x900` and `600x800` entries with finite `columnGap`,
a `text` array and `anchors`. Required keys: `.vz-right`, `.vz-count-group`,
`.vz-time-value`, `.vz-count-sub`, `.vz-naming-group`, `.vz-prefix`, `.vz-suffix`,
`.vz-output-example`, `.vz-seed-mode`, `.vz-naming-feedback`, `.vz-run`,
`.vz-cancel-run`, `.vz-status-group`, `.vz-messages`, `.vz-job-warnings`,
`.vz-submitting`. Every anchor is null or has finite `x`, `y`, `width`, `height`,
`top`, `right`, `bottom`, `left`. Original text/geometry comparisons remain.

Synthetic-path example for historical inputs, not a complete `all` input:

```json
{
  "baseline-tree": {
    "path": "/workspace/baseline",
    "provenance": "Caller-selected comparison revision and acquisition record",
    "sourceManifest": "/workspace/inputs/baseline-source.json"
  },
  "momentum-baseline": {
    "path": "/workspace/inputs/momentum.json",
    "provenance": "Caller-retained measurement and source identity"
  }
}
```

Actual-model approval and private-media identity cannot be discharged by the fake
detector or synthetic `workflow.mp4`. Approved face bytes are copied to owned
fixtures; stock source fixtures remain readonly. Inputs are rechecked before use.

## Conditional proof families

Unsuffixed IDs select default modes. In compact rows, append each named suffix to
its base with `:`; these are exact IDs, not wildcard CLI syntax. For full generated
selection use `--group all --list`, not a second executable registry.

| # | Family | Exact selectors and scope |
|---|---|---|
| 1 | History | `variations-history`; suffixes `images`, `bulk`, `mismatch`, `guards`, `recovery`, `deletion`, `layout`, `disposal`, `disposal-permanent`; `default-restart`, `images-restart`: record -> actual engine-only restart -> recall, retaining state/fakes/proxy/record.json |
| 2 | Typed | `variations-presentation`; suffixes `unknown`, `reference-current`, `value-preview`, `catalogue-roots`, `real` (stock flux presentation, not model execution); `variations-all-parameters`, `variations-all-parameters:protections` |
| 3 | Session/fresh | `variations.e2e` retains full a-g; suffixes `session-a` through `session-g` are partial, including all rejected/partial/uncertain e branches. `fresh-install.e2e` retains unreachable-source leg; `fresh-install.e2e:initial-only` explicitly omits it |
| 4 | Preload/thumbnail | `input-picker-preload`; suffixes `image-set`, `baseline`, `momentum-comparison`; `thumbnail-failures`, `thumbnail-failures:baseline` (early return excludes recovery/local files) |
| 5 | Scaling | `variations-input-scaling`, `variations-input-scaling:capture`, `variations-input-scaling:comparison`; comparison needs all three baseline JSON files |
| 6 | Feedback/viewer | `feedback-save-status`, `feedback-save-status:red`; `viewer-feedback`, suffixes `capture-bar-baseline`, `capture-bar`, `capture-comparison` (three early returns); `viewer-open.e2e`, `viewer-sides.e2e` retain opener/view/subject matrices |
| 7 | Unseen | `unseen-matrix`; suffixes `source-edge`, `sticky`, `failed`, `single` (partial); `unseen-items:native-capture` adapter supplies native viewport/full capture callback |
| 8 | Membership | `parameter-removal` invokes checkbox's `parameterId` compatibility path to the shared Remove owner: pointer/Space, name/geometry, catalogue and re-add. `variations.e2e` retains direct removal and separate 14px enum assertions |
| 9 | Assertion-bearing evidence | `text-fields` enables `TF_CAPTURE`; `source-registry-refresh` enables evidence; `source-registry-refresh:baseline` needs an explicit tree |
| 10 | Performance/scale | `picker-thumbnail-performance`, `picker-thumbnail-performance:measure-only` (filter/reference Run assertions remain); `load-window.e2e` keeps 5000 unique outputs; `metadata-scale` keeps exact four-source seed including failing source |
| 11 | External | `face-real-model`; `workbench.e2e:private-video` retains full workbench plus private MiniMax branch |
| 12 | Regressions | `settings-mutation-failures`, `history-detail-freshness`, each with fresh owned setup |
| 13 | Capture | `:capture` on `variations.e2e`, `workbench.e2e`, `feed-birds-eye`, `variations-controls`, `variations-field-problem-text`, `viewer-open.e2e`, `viewer-sides.e2e`, `fresh-install.e2e`, `input-picker-preload`, `thumbnail-failures`, `variations-ui`; also `judgment-colors:native-capture` adapter |
| 14 | Handshakes | `restart-identity`, `source-capabilities` retain request/done and cap-request/handled engine restarts during their owning browser job |

Capture filenames choose destinations, not extra behavior. Codec/capability
branches report observations; unsupported codecs are not playback success.
Imported cases remain with their actual suite callers.

## Ownership, identity and receipts

Default root: `<sourceRoot>/runtime/browser-qualification/<run-id>`. Runs own fresh
preparation/scenario directories, never clear existing roots. Use disk storage,
not tmpfs/ramfs or `Documents`. Generated runtime, artifacts, mutable fixtures,
captures, HOME/state/cache and explicit `TMPDIR` use owned disk workspaces.
Source partitions bind readonly at `/work` (baseline `/engine`); generated paths
are separate mounts, not source copies. Browser/engine/driver share actual bytes
at matching generated paths.

Delivery manifest shape: `{ "version": 1, "sourceIdentity": "...",
"sourceManifest": [{ "path": "...", "bytes": 123, "sha256": "..." }] }`.
Records are sorted relative paths; `sourceIdentity` is SHA-256 of their canonical
compact JSON array. Supply measured values, not placeholders. The caller supplies
the root; the manifest cannot redirect it. Git discovery includes tracked and
nonignored paths, excluding deleted tracked files and generated/credential names
before reads. Visible source coverage must match: unidentified files/unsupported
links block preparation. `.envrc` is not read. Build/run before-and-after checks
compare coverage and bytes; drift fails without silently rebuilding.

Only exact acquired container IDs are cleaned. Unique names, resource caps,
readiness, logs, exits and restart ownership stay with each scenario. Restart
acknowledges a new ready `/api/runtime.instance` and touches only its recorded engine ID. Cleanup
also runs on partial launch, failure and interruption. Remaining IDs, unresolved
acquisitions, unjoined commands or unclosed port probes block later acquisition.
No blind retries or kill-by-name/port cleanup.

| # | Output under run root | Contents |
|---|---|---|
| 1 | `receipts/preparation-NNNN.json` | Source discovery, image inspection, candidate/baseline builds, capability observations; commands/exits, identities, outputs and cleanup as applicable |
| 2 | `receipts/scenario-NNNN.json` | Every selected mode including blocked-before-compilation; assertions, source/input/image identity, evidence, command results, process AND prerequisite diagnostics |
| 3 | `summary.json` | Selected/unselected IDs, outcomes, preparations, manifests, ports, guest metadata, failures/interruption |
| 4 | `summary.md` | Result table, receipt links and local human-readable time |
| 5 | `logs/`, `preparations/`, `scenarios/` | Command/service logs, generated assets/cache/state and scratch captures/evidence referenced by receipts |

Receipts use exclusive filenames and are written as work completes. Finalization
attempts both summaries when a root exists; write failure is a run failure.
Evidence stays in the run; final user screenshots are a separate selection.
Only named CLI environment fields reach commands, never raw environment or
arbitrary scenario flags.

## Compatibility entries

All three forms invoke the same in-process runner and signal/finalization owner.
Explicit canonical scalars win over legacy defaults. Relative legacy paths resolve
against selected source root; canonical path options retain absolute contracts.

| # | Entry form | Translation |
|---|---|---|
| 1 | `bash tests/e2e/run.sh [options]` | Selectors unchanged; `PW_IMAGE` -> `--browser-image`, `E2E_DENO_DIR` -> `--deno-cache`; matching eleven `E2E_*_PORT` names map to the port options above |
| 2 | `bash tests/e2e/run-picker-thumbnail-performance.sh [options]` | Adds `picker-thumbnail-performance`, or `:measure-only` only for `E2E_PERF_MEASURE_ONLY=1`; `E2E_PERF_RUN` -> `--run-root`, default `tests/.tmp-picker-thumbnail-performance`; `E2E_ENGINE_PORT`/`E2E_FAKE_PORT` -> picker ports; image/cache aliases as above |
| 3 | `bash tests/e2e/run-source-registry-browser.sh candidate RUN_ID [options]` or `baseline RUN_ID` | Adds `source-registry-refresh` or `:baseline`, positional run ID unless explicitly overridden; baseline from `--inputs`; image/cache aliases as above, no inferred legacy ports |

Specialized selectors add to extra `--scenario` arguments, giving focused PARTIAL
runs. Reused picker default roots are rejected: choose a fresh `E2E_PERF_RUN` or
explicit `--run-root`. No entry guesses historical workspaces or input fixtures.
