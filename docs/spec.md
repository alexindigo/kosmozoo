# Kosmozoo spec

Engine + client contracts for the Deno + Solid tree. The product rationale
lives in `~/Documents/kosmozoo/NORTH_STAR.md`; this file is the binding
contract for what exists here. The client architecture (store shape, feed
invariant, key dispatcher, feature modules, persisted-key registry) lives in
`~/Documents/kosmozoo/ARCHITECTURE.md`.

## 1. The three axes (design contract and shipped viewer)

Comparison behaviour is designed as three independent axes, not a matrix of
toggles. Availability and reason derive from each mode's declared `needs`.

| Axis | Exclusive | Values | Shipped today |
|---|---|---|---|
| **Alignment** | yes | `independent` / `shared` / `face-anchored` | Exclusive viewer selector; the client uses `face` for Face-anchored and consumes detector geometry |
| **Composition** | yes | `blend` / `split` / `difference` / `flicker` | `difference` plugin declares the mode in the engine; dormant for the same reason |
| **Attention (ROI)** | no | guides, region focus | not implemented |

What IS shipped: the feed (virtualized grid), the workbench (the two-sided
comparator — feed current × right-pane current, per-kind views
with shared pan/zoom; pair URL live), notes/vote/favorite/bookmark, anchor pane, and
the variations feature (server route + modal). Face detection and registered
comparison are opt-in for the current still-image pair. Composition-as-plugins
and ROI stay dormant; Difference-the-view is the canvas mask, not the
`difference` plugin.

Keys are the primary input; the keys panel (`?`) lists the live bindings.

## 2. Engine API (public)

Resource-shaped, documented, treated as public. Collections + entries are
the resources; a collection's `capabilities` answer what its backing can do.

| Route | Methods | Notes |
|---|---|---|
| `/api/runtime` | GET | version1 cached engine identity: `protocol`, `version`, instance nonce, source-input version, mode, startup/ready/stopping status, actual binding and configured bind; plus `app: {version, revision}` from the startup-read `VERSION` and optional build revision (separate from the lease protocol); no SQL/source/plugin work, no absolute state path; identity plumbing, not authentication |
| `/api/collections` | GET | cached collections with `incarnation`, `sourceVersion`, flags, `kind`, nullable `online` and `capabilities`, and `stale`; schedules background revalidation without awaiting upstream |
| `/api/collections/refresh` | POST | request an immediate refresh of all configured addresses, joining any in-flight probes; returns 202 without awaiting upstream |
| `/api/collections` | POST | add a source-backed collection `{name, address, pinned?, autoRefresh?}`; flags default false; repeating the same name/address preserves existing flags; different address is 409 |
| `/api/collections/<id>` | PATCH | partial `{pinned?: boolean, autoRefresh?: boolean}`; validates the complete object before writing; invalid fields/types/null/arrays/malformed JSON are 400, unknown source is 404, empty object is a no-op; returns saved booleans and their committed `sourceVersion` without host/folder probing |
| `/api/collections/<id>` | DELETE | remove; refuses the last collection |
| `/api/events` | GET | one native SSE delivery connection per app tab; complete version1 authoritative cached source maps, no upstream probe/list/monitor creation |
| `/api/collections/<id>/entries` | GET | the feed listing: size, hash, state, meta, judgment, and dims - content dimensions once hashed, provisional entry dimensions only before hashing. Gone entries are excluded. `?inventory=1` returns the coherent output envelope described below; default remains an array. `?kind=input` lists the input dir instead; any other `kind` is 400 (temp has no listing and never falls back to the output inventory). Add `catalogue=images-v1` with an expected origin for `{files, origin, root}`: image-only input or visible output inventory, fenced before/after IO; legacy shapes are unchanged. |
| `/api/collections/<id>/entries/<name>` | GET | one entry |
| `/api/collections/<id>/entries/<name>/meta` | GET | one shown entry's record `{name, hash, extracted, meta, width, height, generationTimeMs}`, independent of the delta stream; missing or stale metadata first joins the single-flight high lane for at most 8 s, re-extracting exact cached bytes without a source read when available; `extracted:false` means not available yet (unreadable source or the wait elapsed); nullable generation timing is described below |
| `/api/collections/<id>/entries` | POST | multipart upload into the input dir; **409 with the conflicting name, never an overwrite** |
| `/api/collections/<id>/entries/<name>` | DELETE | per capability: folder → unlink; comfy + assets_plus → trash; otherwise → hide + history cleanup. The SPA supplies the reviewed `origin` and `outputRevision`. |
| `/api/collections/<id>/delete-down-voted` | POST | `{preview:true}` returns `{count,names,capability,targets}` for currently listed matching outputs in all folders with vote down, excluding favorite/bookmark/hidden/gone. `{targets:[{name,outputRevision}]}` executes reviewed targets sequentially; legacy `{names:[...]}` can only address revision zero. The shared delete owner rechecks origin, eligibility, revision and known source stamp before each effect. Reply: `{deleted:[name],skipped:[{name,reason}],failed:[{name,error}]}`. |
| `/api/collections/<id>/entries/<name>/bytes` | GET | cache-first bytes of one resource root: absent `kind` or `output` (the feed entry), `?kind=input` or `?kind=temp` (referenced files); an unknown `kind` is 400, never another root. ETag is the content hash, `Cache-Control: no-cache`; single-byte ranges (§Serve path). HEAD uses the same root and reports the content length |
| `/api/collections/<id>/entries/<name>/bytes` | HEAD | 404 when the entry's bytes are unknown, else `content-length` |
| `/api/collections/<id>/entries/<name>/judgment` | PATCH | whitelisted fields (`vote`/`favorite`/`bookmark`/`notes`/`plugins.<ns>.*`), defaults deep-pruned. The SPA supplies the captured `origin` and `outputRevision` as query parameters. A changed origin is 412; a changed revision is 409. Omitted revision addresses revision zero only. |
| `/api/collections/<id>/feedback.json` | GET | the collection's judgments as a portable v2 document, generated on demand |
| `/api/collections/<id>/meta` | GET | versioned identity delta `?since=<v>` → `{v, changed, items?, dims?, pending}`; no cursor gives a full snapshot; pending includes dimension work |
| `/api/collections/<id>/want` | POST | `{files, interest?:"full"\|"dimensions", priority?:"foreground"\|"background"}`; legacy defaults full/foreground; all names/options validate before queue mutation; reply `{pending, items, dims}` carries the named entries' already-known metadata (full interest only) and dimensions |
| `/api/content/<hash>` | GET | the content record + `instances: [{collection, name}]` |
| `/api/content/<hash>/bytes` | GET | cache bytes by hash (plugins, workbench, confirmed output replacements); same single-byte-range semantics |
| `/api/prefetch` | GET, POST | the two-pass background ingestion: `enabled`/`paused` toggles, per-collection ingest `pending`, the pass totals `dimsPending`/`ingestPending`, and each collection's `lastError` |
| `/api/settings/<ns>` | GET, PATCH | namespaced settings (`core.*`, `plugins.<name>.*`) |
| `/api/plugins` | GET | discovered plugins + their declared capabilities |
| `/api/nodes` | GET | `class_type` registry discovered from extracted graphs |
| `/api/features` | GET | the registered feature modules (`variations`) |

Only a known output hash changing increments `outputRevision`; first ingest
and a stamp-only touch leave it alone. An accepted output inventory reconciles
changed stamps through bounded, gated Ingest verification before joining source
time to the hash, dimensions and judgment. Failed byte verification preserves
the current feedback and withholds unmatched source time/size. The schema v12
Store transaction archives all feedback fields by collection incarnation,
exact output name and hash, and restores that hash's own document on return.
The remap writes hash, revision and restored feedback in one SQL statement.
A v12 SQLite trigger rejects updates that change a known output hash without
advancing its revision in that same statement, including writes from older
engines. It does not gate first ingest, same-hash writes or note edits. An old
engine can serve stale cached bytes or fail to ingest a replacement; this guard
does not make old clients or unrelated effects safe during rollback.
Input/temp, explicit hide/gone and name-based arrivals keep their prior meaning.
The SPA consumes inventory as the owner of remaps; its metadata channels opt
into `outputVersions=1` and reject facts about any other revision. These
delta/snapshot and want replies also carry `extracted: {name: boolean}` for
each supplied graph, using the same extractor freshness decision as direct
entry records. Stored graphs in these maps can be stale. Both client writers
allow stale or unknown-freshness graphs to fill empty metadata only; an
explicitly fresh graph may replace existing fields. Empty replies, including
reset-triggered direct refreshes, never erase populated metadata. Generation
timing is adopted independently within the existing identity fences. After a
presented replacement the native display reads exact cache bytes by hash rather
than reusing the mutable output URL.

The plain Store-owned runtime-identity owner acquires `/api/runtime` independently
of inventory/settings boot. It owns one cancellable read, a ten-second deadline
and 1-30 second capped failure backoff. Pagehide suspends; pageshow resumes with
a fresh observation. Page replacement/disposal cancel timers and fence late
replies, including transports ignoring abort. Accepted `appVersion` uses shared
`formatVersion`; failures retain its last good value. The settings menu's last
child is a read-only identity footer, after all settings/feature rows and outside
their search filter: `Kosmozoo <formatted version>` or `Kosmozoo` while unknown.
It remains visible when no rows match. The header image and wordmark have no
native title. No loaded-client identity, asset update or reload protocol is implied.

Settings offers `Delete down-voted images from <current source> source`, following
the header's selection. Its engine-owned preview opens the shared confirmation
dialog with the real count and trash/unlink/hide explanation. Starred and
bookmarked entries are always kept; zero matches offers Cancel only. Cancel has
no delete effect. Confirm captures exactly the previewed names/source, replaces
actions with status while pending, updates the feed through the existing deletion
projection and reports deleted/skipped/failed counts once. Transport uncertainty
requires a new explicit preview, never automatic destructive replay. No preference
or browser storage is added, and feed folder/filter/selection do not narrow it.

Entry identity on the wire is the plain name under a collection; the
`collection:name` string survives only inside the client as a derived
accessor. Underneath it, identity is the content hash (§6).

### Browser mutation admission

Every state-changing request, including feature and plugin routes, passes one
router check before its handler runs. A present `Origin` must exactly match the
request URL's origin; `null` and foreign origins reject with 403. A present
`Sec-Fetch-Site` must be `same-origin` or `none`; `same-site` is insufficient.
Origin-less non-browser API clients remain supported. This does not authenticate
network clients or grant cross-origin browser access.

JSON request bodies require `Content-Type: application/json` (optional charset).
Browser-simple JSON in `text/plain` or form-encoded bodies rejects before effects.
Multipart uploads retain `multipart/form-data`; binary plugin inputs retain
`application/octet-stream`. Those exceptions do not let JSON handlers accept
non-JSON media types. Bodyless operations such as DELETE require no content type.
The same-origin SPA and desktop app use these formats without a token or extra
browser-origin configuration. For example, API clients can send
`curl -X PATCH -H 'Content-Type: application/json' --data '{"paused":true}'
http://localhost:2084/api/settings/core.prefetch`.

For Comfy, `name` is the complete canonical output-root-relative POSIX path:
`image.png`, `a/image.png` and `b/image.png` are distinct addresses with independent
judgments, even when bytes share one content hash. Root names/schema v9 are
unchanged. Encode the entire name as **one** URL segment, for example
`/api/collections/fake/entries/a%2Fimage.png/bytes`. Router captures decode once;
literal `%2F` text is not recursively decoded into another path. Canonical Comfy
paths reject absolute/drive-absolute paths, backslashes, empty/repeated/trailing
segments, exact `.`/`..` segments and NUL. Other control characters, including
line breaks, carriage returns and tabs, are ordinary exact filename data, as are
percent, colon, hash, spaces and Unicode. Listing suffix parsing handles those
names without treating a line break as the end of a record. Local folder names keep their
existing flat basename grammar. Named-entry and direct Ingest validation precedes
cache/store/backing access. Comfy reads, HEAD/range/stat, input references and
deletion split path into transport `subfolder` and leaf `filename` only at the
backing boundary. Hide-history matching also includes output type and directory.

Canonical Comfy names are bounded to 4096 JavaScript string code units and 128
slash-separated components, including the leaf filename. Over-limit names are
invalid records: they are excluded and counted without rejecting valid siblings.
These per-name bounds are separate from the aggregate budget
of 16,777,216 JavaScript string code units for unique ancestor folder strings.

### Output inventory and folder scope

`?inventory=1` returns `{revision, generation, coverage, subfolders, folders, entries, unavailable, skipped, chronology, arrivals, metaVersion}`.
`metaVersion` is the metadata version the entries' rows reflect (read with them, in one turn).
`revision` is an ephemeral address-owner epoch plus scan revision; `coverage` is
`recursive` or `root-only`; `subfolders` is `{supported, reason}`. `folders`
contains root `""` and every discovered image-directory ancestor. It is derived
from validated raw inventory before Kosmozoo hidden/gone/judgment overlay, and
published atomically with `entries`. Empty physical directories and AssetsPlus's
own hidden assets cannot be independently enumerated.

Complete discovery combines stock `/internal/files/output` roots with the
filesystem-backed AssetsPlus descendant list using `recursive=1`, `scan_depth=-1`,
`limit=0`, existing renderable extensions and `query=/`, without cursor/since/history.
The slash query matches all descendants and excludes every canonical root before
AssetsPlus's metadata inspection, so oversized root images cannot fail that scan.
Discovery retains stock root visibility but never provider ordering. Roots and
descendants use the same metadata-only HEAD Last-Modified authority, represented
as `modified:{atMs,precisionMs:1000,source:"http-last-modified"}`. Flat folders retain
filesystem `mtimeMs`, with `precisionMs:null` and source `filesystem-stat`.
One common finalizer sorts the whole union newest-first, then exact canonical name
using deterministic string comparison. Zero/pre-epoch times are valid; HTTP seconds
are not exact subsecond generation order, and timestamps never come from ETag,
history, observation time or cache maxima. AssetsPlus-only hidden root files
remain visible, as explicitly approved; Kosmozoo's own hidden/gone overlay and
AssetsPlus descendant hiding remain honored. The complete envelope validates before
publication; a malformed envelope or truncated scan is an error. Individual malformed
records are excluded, never normalized into another name. Conflicting duplicate
identities are excluded altogether, counting every conflicting occurrence; identical
duplicates still deduplicate. `skipped:{count,reasons:[{reason,count}]}` retains the
omitted-record total and counted reason categories in the immutable snapshot. A
nonzero selected-source count renders a persistent warning:
`N files could not be listed: <reason> (<count>) (<source>)`. Refresh replaces it,
successful recovery clears it, and source navigation cannot carry it to another
source. Non-media stock files are not inventory candidates and are not omissions.
Feed, Details, anchors and shared single-line labels replace line breaks and tabs
with spaces for display only; native titles retain exact text. Resource URLs,
filtering, SQL, metadata, judgment, deletion and Variations references keep the raw
identity. Downloads request exact bytes but retain the existing portable suggested
filename projection, never raw control characters in HTTP headers. Definitive
extension absence permits explicit stock-root coverage without a folder
control. Unknown capability also omits that control until resolved. A known
recursive host's outage/incompatible response cannot downgrade
to root-only. Discovery is independent of the delete preference. Existing 10s
request timeouts apply; complete discovery/metadata waves have a 60s deadline.
Collection capability probes discover config separately
from inventory scans.

Context-owned address bindings for both drivers share immutable complete snapshots
and the common generation owner. Comfy metadata uses four concurrent HEADs per
owner, separate from the byte-read gate. Missing/invalid dates and HTTP/transport
failures reject incomplete chronology and retain prior data. Listing-to-HEAD 404
reconciles once and retries still-listed paths once; confirmed absences appear in
`unavailable`, preserving raw addresses for folder options. The public feed and
catalogue sort dated entries newest-first. If a known output fails byte verification,
its current row has no proven date and sorts after dated entries (exact name ties);
the inventory reports `chronology.complete:false` until chronology is coherent.
Only a fresh, current worker-owned availability check may mark an entry gone,
bypassing cached dimensions/bytes. GET inventory schedules no such writes.

Explicit listing/refresh is fresh; background reads may reuse accepted snapshots
within the configured relist cadence, with zero new HEADs. Initial invalidation
coalesces a frozen follow-up target; further invalidations remain pending without
starving that reader. Reader completion is logically bounded to 120s, including
ignored-abort transports. Last-address removal/shutdown fences late results;
re-add gets a new inventory epoch. Collection-incarnation tokens additionally protect async
overlay, worker queues and Ingest dimension/full-read/stat/remap/stamp commits,
including same-ID/address reuse while another alias survives. Byte single-flight/
revalidation throttle keys include incarnation; content cache keys do not change.
Prefetch relist counters acknowledge only the captured successful request; failed
or concurrently newer requests remain pending with bounded retry.
Listing schedules no ingestion writes; the existing worker/want paths acquire
dimensions and bytes.

Each collection row stores a UUID `incarnation`, assigned once on upgrade and on
every new registration (including address-less placeholders). Attribute changes,
duplicate adds and engine restarts retain it; remove/re-add rotates it, even with
the same ID and address. Context inventory, Prefetch and Ingest use that same
stored value, read from memory, and only while the live address equals the row's
address; a member created before its row exists keeps its lifetime identity until
its address changes. Token currency remains object-owned within one engine lifetime;
matching durable identity never makes another lifetime's token current.

Complete inventory acceptance observes names in memory, independently of timestamps
and ingestion. Each name gets one per-source incarnation sequence; ordinary relists,
attribute updates and same-name content changes do not manufacture arrivals.
Retirement discards that namespace and rejects late snapshots. Inventory entries
and their arrival sequences remain engine-epoch scoped even when the collection's
stored incarnation survives a restart. Inventory entries
restored to visibility between observations receive any missing sequence before
the next publication. Snapshot acceptance commits only after publication succeeds.
Inventory entries
carry `arrivalSeq`. Default inventories and source events retain the exact legacy
`{sequence,latestVisibleSeq}` projection, or null before the first accepted inventory.

`arrivals=items-v1` opts the existing inventory request and single EventSource into
`{sequence,latestVisibleSeq,revision,visibleRanges,downVotedRanges,upVotedRanges}`.
Vote ranges are disjoint subsets of visible membership and update on committed
judgment changes without assigning new sequences. Legacy item frames without vote
ranges remain valid and imply empty vote ranges. Ranges are canonical inclusive
positive integer pairs: dense, ascending, disjoint, nonadjacent and within sequence.
`latestVisibleSeq` is their maximum, or zero when empty. Missing/hidden/gone outputs
are excluded. Lower-member removal changes revision even when the maximum stays
unchanged. Contradictory equal revisions, older revisions and malformed ranges reject
atomically. Opted-in inventory includes shared `origin` (source/address/kind/
incarnation). Its entries, visibility overlay and arrival projection synchronously
use the token's latest accepted snapshot after the awaited inventory read.

Inventory/removal and committed hide/gone/judgment boundaries refresh immutable membership
and its cached JSON fragment using name-only exclusions and narrow output vote facts. Jobs progress never walks
names, metadata or interval arrays. Demand-only event encoding keeps chunks at most
16384 bytes and one active plus latest pending immutable frame. Fragmented membership
has O(intervals) payload, not constant size. Legacy and opted-in delivery share the
same connection, retry and backpressure owner. Production clients require negotiated
telemetry; absent-telemetry injected test fixtures never create acknowledgment state.

Each browser baselines quietly at its first non-null projection. One session-only
ledger retains exact exposed intervals above that baseline; unseen is live membership
above the baseline minus those intervals. Opening/selecting a source, assigning current,
accepting a listing, mounting, decoding or prefetching alone never acknowledges it.
Actual matching loaded feed media must intersect positive uncovered feed/visual-viewport
area in a genuinely visible tab, without dwell. Paused video and painted audio faces use
that same display contract; placeholders, failed decode and Details/workbench previews
do not qualify. App-owned modal/workbench, popup, status, preview and sticky-foot bounds
subtract only their painted coverage. Native surface/clip/root/occluder observers and
coalesced frames sample geometry and visibility changes without requiring feed scroll;
pagehide disconnects native observation, pageshow rebinds, and replacement/disposal fence
retired callbacks. Store tickets also fence source/session/name/sequence/known-content
and native resource retirement. First-hash enrichment preserves the same content.

Source pills, picker rows, persistent rail segments and favicon consume one eligible
attention projection from that ledger: raw unseen intersected with the shared judgment
visibility policy and live session preferences, including unselected sources. Markers
count only images the feed would show under that judgment policy; feed search/folder
scope does not suppress source attention. Hiding never acknowledges an item: reveal,
disabling down-vote hiding or changing its vote restores still-unseen attention.
All surfaces share that projection,
including selected and unpinned sources. Reload starts quiet; no read state is persisted
or written to the engine. Source attention uses `--attention` and shared "New images."
wording, without pulsing/layout change. For a current source, only its name turns
orange; the pill border and picker inset edge retain their normal selected colors.
Off-current unseen sources retain orange names and edges, including the pill's
existing whole-button attention color. Exposure restores the normal name and edge.
Rail ticks preserve judgment/current bodies and
one-third `--warning` unseen segments, independently of the one-shot arrival animation.
The favicon caches the original 64px swan with a stationary 20px `--negative` upper-right
dot and 4px `--foreground-bright` separator. Last unseen removal/exposure and adapter
retirement restore original href/type/sizes exactly; late decode cannot revive it.
Title, installed icon, splash and header logo stay unchanged. No additional transport,
background fetch or inventory poll is introduced.
Runtime source membership reconciles the existing headless workers as boot does,
so a new unselected source does not await browser demand to join observation.

The API overlay and browser folder/filter/judgment/known-size projections preserve
the finalized sequence as subsequences. The store retains `modified` in both load
and refresh without same-content enrichment restoring old dates. Single-entry GET
may expose a date from the accepted snapshot or null, without initiating a scan;
bytes HEAD remains cache/content metadata, not source chronology.

Root browsing includes every discoverable output; selected folder includes its
descendants by segment boundary, so `a` excludes `ab`. The SPA keeps complete
inventory and derives local folder/filename/judgment views without refetching on
folder selection. Selected IDs, drafts, zoom, anchors, source/metadata sessions
and edited feature state survive view exclusion. Missing image-derived folders
remain selected with an empty/unavailable option, empty feed and fileless URL.

The browser stores `kosmozoo.sourceBrowse.v1` as
`{version:1, hosts:{id:{address,folder,current}}}`: one address-checked pair per
host, independent per browser/origin. `current:null` is deliberate, distinct from
no record. Corrupt/future bytes are preserved; denied/quota storage falls back to
session memory with one reported error. Different-host tab writes merge without
storage-event navigation. Successful listing resolves a missing remembered image
within retained scope; offline/loading states never erase the pair. Source pin/
refresh flags and judgments remain SQLite-owned.

Unsaved feedback is backed synchronously by Store's `note-draft-storage` owner.
Each `kosmozoo.noteDraft.v1:<JSON tuple>` key contains source ID/address/kind/
incarnation, filename, output revision and pos/neg; its versioned value retains
exact text (including empty text) and an edit token. The runtime stream epoch is
not durable identity. Accepted inventories restore matching text into the existing
feedback fields, without replacing active drafts, writing to the backend or
starting autosave. Ordinary typing/debounce/blur resumes saving. Successful saves
or explicit draft clears remove only their matching token; source/output retirement
and Store disposal preserve backups. Absent original identities keep their bytes;
replacement content never receives them. Unknown identity or unavailable storage
keeps session text and reports that reload recovery is unavailable. Corrupt/future
bytes remain untouched; failed removal is visible and retains the active draft.

Ticked feed cards belong to the Store's single `makeSourceSelection()` owner.
Browser storage key `kosmozoo.sourceSelection.v1` holds
`{version:1,hosts:{id:{address,names:[string]}}}`. Sets survive source switches,
feed/page reloads and engine restarts. A different address ignores the stored set.
Untick, source-local Clear and successful deletes remove names. Accepted complete
inventories prune absent names; partial ComfyUI root-only coverage never prunes
(a flat folder's root-only inventory is complete). Count and action targets use
the same intersection with the current inventory. Folder/filter/judgment exclusion
and virtualization never change membership, nor does a successful Variations Run.
Read-merge-write preserves other sources; the last write for one source wins,
without storage-event synchronization. Corrupt/future documents stay untouched;
storage failure retains session memory and reports once: `Card selection memory
unavailable: <reason>; using session memory`. Variations drafts remain private to
their open dialog, not this persisted card selection.

Feed URLs retain `#host[#encoded-full-name]`, with optional `folder` and `filter`
query parameters (empty values omitted), preserving unrelated query values.
Explicit feed/diff URLs and Back/Forward win over memory, including fileless
intent. Bare boot/source selection restores that host's pair. Folder changes keep
current if visible, otherwise choose first visible or null. Explicit image links
widen scope when needed and omit the outgoing filename filter; Back restores
previous folder/filter/image. Typing and current movement replace; source/folder/
link navigation can push. Refresh adopts live browsing intent, not an older URL.
Diff sources and filenames encode separately; both sides and folder/filter context
survive left stepping/mirroring/close. Clipboard references retain full paths;
individual downloads suggest `host#leaf` while requesting exact full-path bytes.

Nested variations match the exact producing node directory, retain that directory
and full-path lineage, and apply the shared UTF-8 output-name budget only to the
leaf. Expanded prefix and suffix stay whole; only the source stem folds in the
middle with `~`. Ambiguous nested producers and directory-bearing nested
prefix/suffix substitutions reject rather than guessing. Browsing scope is not a
generation destination.

Feature routes mount under `/api/features/<name><path>`: `variations`
serves `GET /probe/<id>` + `POST /run` (a core feature module, not a plugin).

### Image generation time

Details renders a separate bordered `Generation time: <duration>` box directly
below the filename/dimensions/size header. Unknown timing renders exactly
`Generation time: --`, including local/folder images. Duration uses compact
hours/minutes/seconds, preserving subsecond and genuine zero values. In narrow
columns the value can flow below the intact single-line label.

The existing address-owned Comfy binding learns optional timing from ordinary
history reads. Matching `execution_start` and `execution_success` timestamps for
one successfully completed prompt supply execution wall time, excluding queue
wait. Its output descriptors bind full subfolder/filename plus output root;
input/temp entries, missing or invalid/foreign/reversed timestamps and ambiguous
multiple producers never supply a duration. Ordinary telemetry's public shape,
completion semantics and polling cadence are unchanged. The shown-entry record
can coalesce a first retained-history read when that binding has no full baseline.
Optional timing failure does not remove graph metadata.

The metadata record adds `generationTimeMs: number | null` and accepts the same
optional expected-origin header/query as resource-byte reads, fencing source
replacement before and after acquisition. Store's existing
shown-record owner acquires it even for populated graphs and refreshes it when
the existing source stream advances completion/recovery evidence, not on progress
ticks or a new poller. Source incarnation and content hash fence asynchronous
application. Other images never inherit the selected image's timing.

Learned observations stay with the engine's address binding until retirement.
No image bytes, settings, content-extractor facts or SQLite schema change. If
timing is lost from both that engine lifetime and upstream history, the box is --;
there is no guessed backfill or second durable job-history database.

The Variations summary places a smaller two-line `Estimated time:` block next to
its dominant count. Multiply each known captured original-image duration by the
preview's per-image job count and sum. Complete timing coverage displays e.g.
`12m`; partial coverage displays `above 12m`; no usable time/count displays `--`.
Each admitted target contributes its own engine-planned count; leftovers contribute
no time. This is a workload estimate, not a queue ETA or backend scheduler.
Edited parameters can change speed; independent backends may execute concurrently.

The private editor owns captured timing facts and one abortable acquisition of
missing facts through injected metadata services. Byte hashes when known, expected
origin and editor lifetime fence publication. A history opening uses archived
target-resource hashes, never its graph hashes or an unverified replacement name.
Timing settlement is readonly: it cannot edit the recipe, dirty a draft, adopt a
Run, reset its close timer or change selection. Count changes derive the estimate
again without new timing fetches. Labels remain single-line, with value below;
the count/time share grid rows and the breakdown spans both columns.

Multi-target Variations also shows a bottom batch-target strip: each target's
thumbnail, filename, original generation duration (or `--`) and remove action.
This is the target cohort, not a Load Image candidate set. Removing affects only
this editor; the main gallery selection, image files and saved runs are untouched.
Count/time and the next Run capture use exactly the remaining targets, in order.
The strip disappears at one remaining image unless it has a problem to highlight.
Removal keeps raw edits and the
opening workflow/range basis, participates in dirty/revision/close protection,
and is unavailable while Run or a blocking decision owns the editor. Issued Run
tickets stay immutable. Lazy thumbnails use the existing display owner; timing
uses the existing readonly source/hash-fenced facts. Archived targets retain
their original archive resource indexes for display after removal.

History's `cohortMode` denotes absolute (`single`) or relative (`bulk`) recipe
basis, independently of cardinality: `single` requires exactly one target;
`bulk` allows one or more. Shrinking a batch never reinterprets existing ranges.
Original saved-run openings restore that explicit basis. No schema migration or
modification of existing saved runs is required.

#### Stable Variations summary

The Variations summary reserves a three-line status slot and a separate fixed
Run row, shared by Run and submission progress. Count/time, breakdown and Example
allocations do not resize with edits or status changes. Long status text clamps
visually but remains complete in the DOM, native title and polite live region;
catalogue Retry remains available. The summary body scrolls independently in
short viewports. These presentation slots do not change preview or Run admission.

The feature's shared `problems.mjs` contract retains a stable code, severity,
phase, target/parameter identity, numeric and effect facts, message and recovery
action. HTTP errors and partial successful envelopes preserve that structure
alongside legacy strings. One editor-owned projection supplies summary, field
and target feedback; current blockers precede prior Run results and warnings.
Problem updates invalidate editor derivations before publishing, and changing
the surviving cohort retires its count plan before any synchronous publication.
History projects confirmed, partial, unknown, unsent and body-written counts
from the current permutation journal, not an optimistic or saved summary count.
Body-written progress alone never confirms queue acceptance or permits replay.
Count-only pending-upload identities never become output filenames. The naming
example projects those identities to a display placeholder, while actual graph
writes and final output validation retain receipt-backed resource names.

#### Run destination ("Run on")

The dialog header is one row: title, the recall dropdown (flexible width), the
**Run on** ComfyUI selector and close. Run on lists every ComfyUI source and
defaults to the ComfyUI selected in the app header (else the image's own source).
It is dialog-private: choosing it never changes the app's selected source. The
same rule covers card openings and saved-run recalls.

`GET /probe/<id>?destination=<origin>` and
`GET /history/<id>/catalogue?lease&target&destination` return the target's
workflow as that destination declares it, plus `destination: { origin, missing,
conflicts, unchecked }`. The catalogue `context` stays the target's own. Conflicts exist
only when the destination differs from the image's own source; the same-host
behaviour is unchanged. A conflict is evidence-based: a node class absent from
the destination's object_info (`kind: "node"`), or a current value outside a
closed list the destination declares (`kind: "value"`, with its `choices` and up
to three closest `suggestions` by name). Recorded inputs without known declarations
are listed separately by canonical ID in `unchecked`, excluding known conflicts.
They are not incompatibilities and never block Run. The existing message area
reports their count separately from conflict errors, with backend-validation
guidance; it does not claim that matching declarations establish host equivalence
or arbitrary custom-validator compatibility. Parameters of missing classes keep
their original descriptors. Same-host review keeps both lists empty.

Conflicting cards appear first in the catalogue in red ink; clicking one adds it
to the editors. Value conflicts offer one-click closest replacements; a picked
value the destination lacks stays listed in red so it can be unpicked. Until the
destination catalogue and cohort plan arrive, Run sends nothing and says why.
Conflicts exclude only affected targets; Run is available when any target has work.
History capture accepts an optional `destination`
(a ComfyUI origin) stored in the saved document; uploads, planning and enqueue
bind to it (older captures default to the target's own source). The target image
and Load Image inputs are archived first, so the original backend need not be
reachable at upload time. Materialization rejects a destination missing any node
class before its first upload; each final graph is validated against the
destination before its own submission. The saved snapshot records the destination's view
of the workflow. The time estimate still uses original generation times.

The host is one of the compared parameters. The tuple whose values all equal
the image's current values reproduces the original only on the image's own
host, so it is excluded there; on any other destination it is a new image and
counts, runs and takes part in automatic naming. With every graph parameter off,
a different destination contributes exactly one unchanged graph per applicable
target. This is the empty identity tuple `{}`, with no invented parameter
assignment or automatic naming token. On the original destination it remains
zero work. Enabled-empty or invalid axes are not the identity tuple and still
reject. Existing output naming/narrowing, archived input materialization and final
graph validation remain in force.

`cohort-plan.mjs` is the engine's one effect-free workload planner. Each target's
own graph and destination-aware catalogue pass through the shared raw compiler,
applicability, relative-range resolution and tuple kernel. The result is ordered
`[{index,count,problem:null|{code,message}}]`: no work, more than the shared `MAX_JOBS_PER_IMAGE` jobs per
target, traversal budgets, missing carriers/classes or incompatible values exclude
only that target. An over-limit target retains its exact workload `count` with a
`too-many` problem; it is not admitted. Other failures without a count use zero
and always supply a nonempty reason. Unmaterialized image resources are identities, not predicted
receipt names or graph assignments. Preview is debounced, latest-only and aborted
on close; it cannot change recipe edits or dirty state. The displayed exact total
is the sum of known workload counts, including over-limit work. Over-limit counts
are marked, never replaced by zero. One presentation projection supplies each
batch tile's problem and every target's reason in the fixed summary status slot,
including single targets without a strip and new problems beside prior Run results.
Over-limit reasons include the actual count and `MAX_JOBS_PER_IMAGE` from
`src/features/variations/limits.mjs` (also exported by `shared.mjs`).
Only admitted counts contribute submission work and time estimates; Run is disabled
when no target is admitted.

After the archive is sealed the same planner records durable `admission` evidence
in the existing effects table. Materialization, target preparation and dispatch
require that target's admission (409 otherwise). Actual receipt-backed preparation
must equal its admitted count. Naming, final graphs and independent write proofs
remain downstream checks; any late failure is reported as a leftover, never an
automatic retry. Source/destination fences, archive-before-effects and durable
claims remain unchanged. Confirmed queued targets leave the editor's batch strip;
leftovers stay highlighted with their problem and keep the dialog open. Recipe
edits and native fields remain intact so an explicit adjusted Run creates a new
history entry for the rest. If the recipe changed during Run, no captured target
is removed: the whole cohort remains available for newer unsent edits, and each
tile reports its captured-setup outcome (queued or issue). Only an unchanged
revision removes queued targets. Admitted targets all queued means `submitted`, even
with known leftovers; all leftovers means `rejected`, with their problems recorded.
The successful close countdown remains editable: a newer recipe revision during
that countdown restores the last submitted cohort with its queued outcomes, so
new unsent edits still have subjects. It never restores targets for an unchanged
draft or re-adds queued siblings to a nonempty leftover cohort.

#### Durable Variations runs

The engine records one raw recipe per run, ordered target facts, archive
membership, admission and durable effect evidence. Original graphs and image
inputs are recovered from the run's archive, not from mutable source names or
ordinary cache. New history execution binds each request to the sealed manifest
digest, target index and captured destination. The independent v2 `/run` proof
contract remains available for non-history callers; it is not the history
execution transport.

| # | Variations route | Method | Contract |
|---|---|---|---|
| 1 | `/history` | GET | Newest-first summary pages, `limit`1-100 (default50), opaque `before` cursor; format, independent revision, items and nextCursor. Lists never load full graphs/image sets. |
| 2 | `/history` | POST | Begin `{runId,format:1,cohortMode,targets,recipe,resources}` before resource acquisition/effects. Same validated capture is idempotent; conflicting reuse is409. Raw incomplete editor strings remain data. |
| 3 | `/history/<id>/resources/<resourceId>` | PUT | Octet-stream bytes for a reserved browser image occurrence. The engine hashes them; repeated changed bytes conflict. |
| 4 | `/history/<id>/prepare` | POST | Archive ordered targets and declared image inputs, including selected and dormant items; seal the manifest and return its digest and ordered admission. Invalid edits reject the affected targets; missing archive bytes fail the barrier before execution. |
| 5 | `/history/<id>` | GET | Project saved recipe, target/resource facts, archive state and durable outcome/effect facts. Lists are separate and do not load this detail. |
| 6 | `/history/<id>/open` | POST | Acquire an editor lease and return the raw recipe, ordered target and archive facts, and target zero's catalogue or a restore-only view with an unavailable reason. Missing/offline sources do not retarget the run. |
| 7 | `/history/<id>/leases/<leaseId>` | DELETE | Release a draft pin without deleting another run's resources. |
| 8 | `/history/<id>/resources/<resourceId>/bytes?lease=<id>` | GET | Hash-verified member bytes; the shared ETag/range/sandbox/nosniff response owner. A valid retained lease can read a deleted row's resources. |
| 9 | `/history/<id>/catalogue` | GET | With `lease`, `target` and `destination`, inspect saved target data for the selected destination without dispatching. For target zero, return 409 if current declarations do not describe the captured editor rows. |
| 10 | `/history/<id>/targets/<index>/run` | POST | `{manifestDigest,destination}`. The engine acquires resources, compiles and sends this target from archived facts; it returns correlated outcome and a proof handle, not prompts. |
| 11 | `/history/<id>/targets/<index>/proof` | GET | With `manifestDigest`, `handle`, optional `job` and `offset`, read bounded binary evidence. `X-Kosmozoo-Next-Offset` continues the read; no header means end. |
| 12 | `/history/<id>/progress` | GET | Read `{sent,total}` without loading run detail. |
| 13 | `/history/<id>/finish` | POST | Record a client error/end observation; outcome and counts derive from durable engine effects. |
| 14 | `/history/<id>` | DELETE | Idempotent tombstone, retaining open-draft/admitted-work pins. Never deletes source images, jobs or judgments. |
| 15 | `/plan` | POST | Capture-shaped `{cohortMode,targets,recipe,resources,destination?}` without browser bytes; read-only per-target workload plan. One engine-wide pool bounds inspection and counting across requests. The reply keeps ordered counts, problems, notices and optional burn evidence, not graphs or catalogues. No archive, history row, upload or enqueue. |

Recall uses the original source's current node definitions when they describe
the captured editor rows. If that source is missing, its address changed, it is
unreachable, or a required declaration is missing or incompatible, target zero's
archived graph and raw recipe supply a restore-only view of the saved values.
This view supplies no executable declarations. Run stays blocked until a usable
destination catalogue is available; an incompatible destination cannot replace
the restored view. Normal log recall does not read legacy snapshots.
An unchanged, disabled row that was already undeclared when saved does not require a current declaration; enabled rows, lost declarations and older rows without a saved declaration status still do.

List items add `summary.destinationSources`: the captured explicit Run destination's
name, or distinct captured target-origin names in cohort order for legacy Runs.
The array is empty when no destination can be recovered. No snapshot read, live
source lookup or saved-data migration is needed.

Every upload/permutation has a durable admission claim before its external call.
Duplicate requests return stored evidence or pending/uncertain, never redispatch.
An interrupted started effect becomes uncertain at restart; unfinished captures
become interrupted. Neither automatically resumes. Submitted means queue acceptance,
not generation completion. Sealed capture data is immutable; outcome evidence
changes independently. New Runs have new IDs. Archive failure prohibits effects.

The browser sends the shared capture once and streams admitted target commands
in order, with bounded overlap for replies and proof. Stop submitting or editor
disposal fences unsent commands; it does not undo work already sent. The engine
loads only the target being processed, preflights its exact operation coverage,
and generates prompts incrementally rather than retaining a cohort of graphs or
prompts. Each
destination's existing address binding owns one prompt submission lane; within
each target, generated permutations enter it in order. The lane durably claims
each job before its HTTP call and advances only on `ClientRequest`'s `finish`
(connection established and request body written), without waiting for the reply.
Responses may overlap; acceptance, partial and uncertain evidence remain separate
from sending. This is not a ComfyUI queue-number guarantee: rare upstream
reordering after body receipt is accepted. Destination retirement aborts transport
and refuses queued, unsent work; interrupted effects never replay automatically.

Run progress projects `{sent,total}` from permutation journal evidence and saved
cohort admission. `sent` records actual request-body completion,
not queue acceptance; pending responses may already count as sent. The dialog
reads that live record every 500 ms during its owned Run, aborting and fencing
reads/timers on completion or disposal. Run's existing sidebar slot shows a spinner
and one-line `Submitting <sent> / <total>` without shifting the layout; unavailable
read facts display `--`, never invented progress. Terminal results and leftovers
keep their existing acceptance/adoption behavior.

Named-resource proof uses opt-in `Ingest.ensure(...,{fresh:true})`: fresh flights
cannot join cache-hit flights but share the same source fences, four-read address
gate and ingestion pipeline. Ordinary callers stay cache-first. Saved target graphs
come only from engine archive membership, never arbitrary client graphs or today's
replacement filename. Fresh authority cannot silently retarget an old opening.

Plugin routes mount under `/api/plugins/<name><path>`:

| Plugin | Routes |
|---|---|
| `detector` | `POST /detect`, `GET /status` |
| `critic` | `GET /status`, `POST /describe`, `POST /diff-describe`, `POST /caption` |
| `hello` | `GET /hello` |

### Detector foundation

`POST /api/plugins/detector/detect` accepts JSON
`{collection, name, kind?:"input"|"output", expectedHash?:string}`. Omitted kind
means output. The typed plugin content port reads cached or read-through bytes
through the existing high-priority, single-flight Ingest owner; input and output
with the same name never share an address. Existing bytes-only plugin APIs retain
their behavior. Names use the backing's canonical grammar. Invalid JSON, address,
kind or non-lowercase-SHA256 expectedHash returns 400 before inference. Unavailable
content returns 404 or 502; source retirement during acquisition returns 409.
An expectedHash mismatch returns 409 before inference, never detects a replacement.
Raw octet-stream uploads remain supported for local anchor bytes.

Success preserves `{w,h,faces:[{bbox,score,kps}],id?}` and adds:

```json
{
  "image": {"collection":"source-id","name":"image.png","kind":"input","hash":"<actual lowercase SHA256>"},
  "detector": {"serviceUrl":"<captured configured URL>","model":"<health model name or null>"}
}
```

Raw uploads return `image:{hash}` instead. The hash identifies the exact submitted
bytes, not the latest value of a mutable name. The model field is only the available
health label, not a weights fingerprint or proof of model-version cache validity.
The installed client feature fences accepted display/source sessions and detector
configuration. One cancellable single-flight owner uses a session-local 24-entry
LRU shared by results and failures, pinning current requests and displayed records.
Failures never become empty detections; explicit retry refreshes readiness and
clears failure entries. No database or browser-storage detection mirror is added.

`src/detection-result.mjs` owns framework-free validation. Dimensions must be
positive finite numbers. Every face has four finite bbox coordinates with strictly
increasing x/y corners, a finite or null score, and an array of finite `[x,y,score]`
landmark triples (empty is valid for box-only detections). Optional id is a safe
integer. All faces and landmarks retain their order and coordinates: no selection,
truncation, clamping or score range restriction. A genuine `faces:[]` is no-face;
an error document, malformed JSON or invalid geometry is 502, never no-face.
The plugin receives this decoder as `kz.results.detection(value)`, the shared
byte hasher as `kz.content.hash(bytes)` (async lowercase SHA256), and the canonical
hash predicate as `kz.content.isHash(value)`. These are plain injected functions;
the standalone plugin has no import relative to engine sources. Source checkouts,
installed plugin directories and drop-ins use the same public boundary.

Each operation captures one service configuration. Health, cached deadline and
inference belong to that destination only. Health must provide a finite positive
`deadline_ms` representable with its 5000ms margin by the timeout API; no deadline
means 503 with the existing unconfigured reason. Status retains unconfigured,
unreachable, loading and ready states; invalid health is unreachable. URL changes
fence pending status/detection with 409; stale probes cannot install a deadline for
the replacement destination. The HTTP service returns 422 for correlated worker
error documents, retaining error/id and keeping the worker alive. Transport failures
remain 503 at the engine, and upstream HTTP/protocol failures become 502 with reasons.

Collections answer one capabilities shape (the ONE derivation —
`src/collections.mjs` — read by the listing, the delete route, and the
client's delete affordance alike):

| kind | list | read | add | delete | rename |
|---|---|---|---|---|---|
| `folder` | ✓ | ✓ | — | `unlink` (permanent) | — |
| `comfy` + assets_plus | ✓ | ✓ | ✓ (input-dir upload) | `trash` (recoverable) | — |
| `comfy` otherwise | ✓ | ✓ | ✓ | `hide` (kosmozoo-side flag + history cleanup) | — |
| `virtual` | schema slot only (future) | | | | |

A folder collection's address is `folder:/abs/path`; it lists renderable
extensions (png, jpg, jpeg, webp, gif, svg, avif, bmp, mp4, webm, mov, flac, mp3, opus, wav), newest-first by
mtime, basename-only (no subdirectories, no traversal); its bytes come
straight from disk; the shared media extraction pipeline applies unchanged. A
non-directory `folder:` address is rejected at add time (400 with reason).

Comfy source addresses accept `host[:port]` over HTTP only, without a URL scheme
or IPv6 literal. Omitting the port means 80; explicit ports must be decimal whole
numbers from 1 through 65535. One normalization owner in `src/collections.mjs`
serves API admission and environment seeds. Only `host:port` is stored and shown
in the picker: `comfy.home` becomes `comfy.home:80`. Repeating either spelling
under the same name is the same source; a different port remains a 409 conflict.
Existing stored addresses and source origins are unchanged.

### Source activity and chrome

`Jobs` is context-owned; one single-flight read loop per distinct Comfy address
observes all sources, including unselected/unpinned ones. Aliases share runtime
activity and upstream reads, but their SQLite pin/refresh flags are independent.
Runtime registration reconciles address references; removal of the last alias
aborts its reads. Re-add has a fresh epoch. `start:false` starts no timers;
shutdown stops/aborts monitoring. Cadence is 2s active/queued, 5s idle, failure
backoff capped at 30s. Folder sources invoke no generation telemetry.

The same address monitor owns one receive-only ComfyUI `/ws` connection with
an independent random clientId, a 10s connection deadline and 1–30s reconnect
backoff. It never sends messages or submits work. Binary previews and oversized
or malformed text frames are ignored. Last-alias removal and engine stop close
the socket and retire callbacks/retries. Queue/history remain authoritative:
socket loss clears optional live enrichment without changing running/idle or
delaying completion. No socket starts under `start:false`.

The authoritative lane uses GET `/api/queue` and retained/targeted `/api/history`.
It installs completion snapshots and notifies relisting without awaiting optional
progress. A separate prompt-owned flight reads best-effort `/internal/logs/raw`
and brackets it with queue identity; it cannot delay the next authoritative tick.
Both lanes use the existing 10s backing timeout and owner abort signals. Progress
retires on prompt change, disconnect, last-address removal or stop, and late
results cannot decorate a replacement. Even an ignored abort cannot create a
second physical auxiliary flight in that monitor. Stock `{size:{cols,rows},entries}`
and legacy numeric-size log envelopes normalize at the backing boundary.
Queue/history failures are not empty results. No graph, submitting client ID,
arbitrary raw log or direct browser-to-Comfy connection crosses the activity API.

Supported snapshots contain `epoch`, `state` (`unknown`, `idle`, `running`,
`disconnected`), `sampledAt`, `runningCount`, `queuedCount`, `runningPromptId`,
`progress` (null or `{value,max,fraction}`), `terminalRevision`, `resyncRevision`,
`historyGap` and `error`. Before successful observation the state is unknown.
The additive enrichment group is `progressBasis` (`exact`, `log` or null),
`workflow` and `workflowReason` (`other-client` or `unavailable`). The client
validates this group atomically; the original version1 shape remains readable.
One operation field prefers an exact websocket `progress` counter over the
bracketed log counter; log flight settlement cannot overwrite live exact data.
`workflow` is null or `{promptId,done,total,fraction,basis:"graph+events"}`.
Its static denominator is the dependency closure of the running queue item's
output targets, using the same engine graph traversal as Variations. Finished
nodes and non-lazy ancestors of observed running/finished nodes count done;
lazy flags come from the backing's existing cached object_info. A running
node contributes its bounded operation fraction unless already counted done.
Runtime-expanded IDs outside the static closure are ignored. The result is
monotone within the prompt and capped below 1 while still queued/running;
only the authoritative poll ends activity. The UI calls this **about** N of M
steps, not an exact prediction of future execution. A missing graph, targets,
catalogue or observable matching node state leaves workflow unavailable. Other
tabs' client-addressed events cannot be observed; no identity is impersonated.
Raw queue graphs, node catalogues and submitting client IDs stay engine-private.
Counters are best-effort **current-operation** progress, not workflow percentage
or proof that outputs finished saving. Log snapshots are associated only with
bracketed stable prompt identity and content continuity; stale/ambiguous counters
are indeterminate, and disconnect/idle/prompt replacement clears fill. A slow
unchanged operation count remains valid. Transfer-byte counters are excluded.

Pinned sources render one 24px concentric SVG: the existing current-step sector
inside a thin workflow arc, clockwise from 12 o'clock. Known workflow progress
uses the shared secondary token; unavailable workflow data uses a muted half arc
turning linearly every 2.5s (static with reduced motion). The faint outer track
and arc exist only while running. Idle, unknown and disconnected states have no
outer arc; disconnected activity delivery withholds both measures. Tooltip and
accessible label share plain wording: "workflow about N of M steps" (N is the
whole completed-step portion of done), "current step V/M (live)" or "(from log)".
Only the engine's other-client reason adds "queued from another ComfyUI tab";
other missing data has a generic unavailable explanation.

Immediately left of the ring, the same flex-centred chip displays the source's
outstanding queue size (`runningCount + queuedCount`). Tabular 12px numerals use
the shared muted foreground token and reserve at least two digit columns, so
1→12 does not resize the chip. Values through 999 display literally, larger
values display `999+`. Zero, unsupported, unknown, upstream-disconnected and
delivery-disconnected states show no number or retained allocation. Pending-only
queues still show their positive count even though no prompt is running. The
chip and instrument share one snapshot-derived label, adding e.g. "3 in queue
(1 running, 2 waiting)" with the uncapped total. No separate count state or fetch
is introduced.

Startup establishes full retained-history baseline without replaying old finishes.
Regular history reads start at 64 and expand until the previous completion
boundary is found or retained history is exhausted. Distinct terminal IDs advance
the revision, including jobs entirely between polls, error/interruption and jobs
without outputs. Vanished queue identities remain unresolved until targeted
history proves terminal execution. Terminal evidence wins over stale queue data.
Recovery/coverage gaps request freshness catch-up, without inventing successful
jobs whose history was erased before observation. Stock APIs cannot supply a
lossless audit of erased history or pending jobs submitted/deleted between samples.

Saved `autoRefresh` requests a prefetch relist on terminal/catch-up notifications;
the existing worker discovers outputs and runs dimension/ingestion passes,
honoring its pause/politeness behavior. Entry GETs remain side-effect-free.
The context's `SourceActivity` subscribes once to committed Store mutations and
semantic Jobs snapshot installations, including independent auxiliary progress.
Store emits only real committed insert/remove/flag changes, with a process-local
attribute revision; transaction-bound boot import is covered by initial projection.
Address-less placeholders never become configured sources or retire explicit fake
backings. One synchronous registry boundary owns live hosts, inventory incarnation,
Jobs membership and publication; same-ID/address remove/re-add cannot coalesce away
retirement. Compatibility collection helpers persist only; they do not write the map.

Source versions are `{epoch, incarnation, attributesRevision}`, distinct from Jobs
and inventory versions. Only incarnation is stored in SQLite; epoch and attribute
revision belong to the running source stream. Bootstrap and stream share the same
source identity. The registry owns one refresh per address. Collections GETs return
the snapshot and request revalidation of unknown, stale, offline, or at least
15-second-old observations. Offline or failed probes retry without a read, using
1-second exponential backoff capped at 30 seconds. Reads do not bypass pending
backoff; explicit refresh does. Removing the last member or closing the engine
cancels the address's retry and pending probe. SSE connects and source publication
only consume the snapshot. SSE `sources` events carry `id: <epoch>:<revision>` and JSON
`{version:1,epoch,revision,sources:{id:{address,kind,incarnation,pinned,autoRefresh,
sourceVersion,online,capabilities,stale,activity,arrivals}}}`. The entire source map is authoritative; absence removes
a source, and revision jumps are legal latest snapshots. Whole-frame validation
precedes any application. Unknown/incomplete/malformed frames retain accepted state
and require controlled resynchronization. Exact own source keys are preserved.

Every connect captures a current full cached projection synchronously with
registration; no replay log or probing collections call. Publication excludes
timestamp-only `sampledAt` churn; cached explicit reads retain current sample times.
Each subscriber retains at most one active encoded frame and one latest pending
snapshot. Demand-only high-water0 delivery chunks at16384 bytes, keeping the JS
queue empty (at most one delivered chunk), stricter than the64KiB queue ceiling.
Large maps are complete, never truncated. Slow readers do not block producers.
Fifteen-second comment heartbeats are transport liveness, never source changes.
Cancel, request abort, enqueue failure and stop share idempotent retirement. Stream
admission/listeners/subscribers retire at shutdown entry. One engine lifetime
aborts all backing transport and wakes worker/metadata waits; Jobs, inventory
and prefetch begin retirement together before any child is awaited. HTTP admission
closes immediately; terminal frames have a bounded 100ms delivery turn before
the serve signal interrupts all remaining responses and slow readers. Tracked
handlers/ingestion drain before settings flush, Store close and lease release.
A four-second process deadline logs remaining owners and exits even if an owner
ignores cancellation. No route chooses its own shutdown policy.

The Store owns one injectable subscription, independent of sources, pins, folders,
selection and component mounts. Source activity is delivered exclusively through
the event stream; there is no per-source activity GET route. Native
EventSource failure closes its retry machinery before one API-owned exponential,
jittered retry capped30s. Only an accepted full snapshot establishes ready. No
polling fallback. Pagehide suspends delivery; pageshow reestablishes it for bfcache.
Whole-Store disposal retires adapter retries, page listeners and acquisition owners.
Delivery disconnection is separate from upstream Jobs state: cached inventory/editors
remain, while stale running fill is withheld with an honest disconnected label.

Source-map acceptance preserves unchanged records/sessions, atomically reconciles
membership, confirmed flags and activity, then reconciles selected work once.
The private registry owns exact-ID membership in a Map and fixed-field reactive
records. Source IDs never become Solid mutation paths; derived public host,
activity and saving maps retain exact own keys, including prototype-named IDs.
Incarnation/epoch changes retire old owners even with identical ID/address and a
surviving Jobs alias. Probing discovery only enriches still-matching identities,
never resurrects membership or rolls flags back. The serialized confirmed-only
flag writer buffers the newest authoritative version during writes; events and
HTTP acknowledgements reconcile causally after success/failure/drain. Queued
toggles use latest confirmed values. Progress delivery continues during saves.
Membership replies additionally capture `sourceCursor:{epoch,revision}`; removal
acknowledges its retired sourceVersion as well. One private membership floor fences
older complete maps against confirmed removal/replacement, so a queued active frame
cannot resurrect retired ownership. This cursor orders delivery only, never inventory
acceptance. Source writes refuse after shutdown admission retires, while cached
compatibility projection remains readable through lifecycle drainage.

One plain Store-owned discovery lifetime retains capability obligations for current
source records. Boot, accepted stream/membership changes, explicit refresh and
delete-preference invalidation converge on its single collection read. Each attempt
has an AbortSignal and 120-second deadline; failure or partial/unknown capabilities
retain cancellable 1-30 second capped backoff. Duplicate source/progress frames
cannot reset it. Valid false and known trash/unlink/hide settle without polling.
Tickets bind captured record/source identity and policy invalidation generation;
omitted, replaced and late pre-preference observations cannot satisfy new demand.
Same-source failure retains last-good fields. New identities never inherit them.
Retirement, pagehide and disposal cancel/fence owned work; pageshow resumes retained
unresolved obligations. Source transport and capability discovery remain separate.

Accepted stream membership lets boot proceed while enrichment retries. Without it,
bootstrap waits for successful collection discovery, including an authoritative
empty map. A committed source add stays successful if only enrichment fails; no
mutation is automatically repeated. For an already selected source, discovery-only
capability enrichment does not reload/select sources or replace browsing,
selection, drafts, cards or feature editors/Files. After boot with no selected
source, discovery may select the first available source through the normal
initial-selection lane and load its inventory.
Before first accepted inventory, Store derives pending subfolder presentation from
live matching-source discovery. Accepted inventory remains authoritative thereafter.

HTTP1 has a small per-browser/origin connection pool. The Chromium fixture checks
six live streams and queued ordinary HTTP until one is released, plus responsive
API/bytes with two app tabs. One stream per tab is not unlimited-tab support;
there is no implicit WebSocket/HTTP2/SharedWorker transport substitution.

Enabled-source completion and manual
refresh use one selected-session incremental merge lane; completions during a
read leave a follow-up pending, and failures retain the target for retry.
Each source's private freshness owner separates observed from accepted targets.
Only an issued ticket captured for a successful owned inventory read acknowledges
its captured epoch/terminal/resync tuple; unknown, forged, foreign, retired and
older tickets cannot acknowledge newer accepted work. Initial/manual requested
reads are separately retained, including an initial failure without any known
activity. Failures retry at 1–30s; unchanged activity does not bypass backoff.
The same private owner captures a delivery-gap generation in each issued ticket.
Recovery marks one gap per genuine lost-delivery episode, not per frame/heartbeat
or retry. A read acknowledges only its captured gap, even when the Jobs tuple is
unchanged. A target-null ticket may acknowledge its captured gap without consuming
Jobs first observed afterward. Disabled automatic work retains both obligations;
reconnect never increments manual counts or fabricates Jobs resync revisions.
Disabling auto-refresh pauses derived completion work without forgetting it;
confirmed enablement reconciles already-observed pending work. Explicit refresh
may request an immediate attempt.

Initial inventory never waits for held/unavailable activity. Unknown startup
telemetry is not consumed as a baseline: first-known activity after read capture
leaves freshness catch-up pending without replaying history as terminal jobs.
Initial and retry/refresh reads share one acceptance routine. The first successful
acceptance owns navigation resolution and restoration even after initial failure;
later acceptance owns keyed merge/viewport compensation and live browsing intent.
Inactive sources never steal focus or write the selected feed.
Load/metadata/want/size results are source-session/source-record-owned, including A→B→A
navigation. Judgment read protection, newer same-content enrichment, keyed editing
nodes, viewport anchors, bulk selection, URL/current/trail, notes, zoom, anchors
and workbench state survive incremental arrivals. Unknown-size arrivals are
wanted and acquire real dimensions. Grid rendering uses entry-ID strings, with
current measurement sizes resolved separately; replacing measurement objects
does not remount retained cards.

Grid's registered, owner-disposed seam publishes reactive measured readiness,
positive viewport dimensions and identity-keyed virtual items. One Store
reconciliation projects actual viewport identities (without overscan) and current into
one approximately twenty-entry foreground window. The Store-owned acquisition policy
admits sizes, feed src, inline images, metadata wants/reads/publication, shown-entry
record reads, node refresh and scraper status. The policy alone defines bounded resource classes: native images
retain six foreground/two background slots; control (wants, polls, required node
registry refresh, byte-size HEAD and scraper status) has three foreground/one
background slots that native transfers cannot consume. Beyond-window work uses idle
quanta of at most eight ms. Background images wait while foreground work is pending;
background control follows its own class so an unfinished native image cannot strand
the metadata channel. The app-origin HTTP/1 transport budget is six connections:
one source-delivery stream, one reserved control connection and the derived four
native transfers, shared across both image lanes. Native measurement/display owners
declare their actual URL; other origins and non-HTTP resources retain the global
image ceilings. Native completion/abort releases both budgets together, without
preempting active images. Required registry refresh follows the graph identities it
serves and acknowledges only the changes captured by its accepted read. Wants are retained, acknowledged and
single-flight; outstanding lane heads are identity-indexed, so scheduler queries never
scan the acknowledged library. Projection changes reindex only affected foreground
identities. Metadata dimensions publish atomically in batches of at most 200
entries/eight ms. Empty, zero or stale-key geometry stays pending. Range/size/readiness
changes can acquire images without scrolling or another current change. Current-first
ripple remains; idle coverage extends by union. A settle keeps in-flight srcs and
loaded srcs still inside its new range ± pad; its ripple re-admits the rest of the
range and other members are released. Acquisition permission is separate from
permission to commit scroll-derived current/trail/URL: loading-time motion can settle
acquisition without later gaining browsing permission. Active gestures freeze
new src admission; the existing 150ms settle, compensation suppression and
one navigation restore remain.

The private size factory composes one retained native resource owner shared by feed
dimensions/src and owner-disposed inline registrations, admitted by that policy. Views
only register inputs and render its read-only results. Mounted feed and inline image
displays register their own load/error lifetimes with that same owner and policy: a
ready measurement does not exempt later DOM cache validation from capacity.
Retirement aborts the native consumer before releasing its slot. Resources and
ephemeral dimensions carry source context/content identity; context retirement
disposes resources and cached dimensions, and content replacement retires stale
resources and releases aborted capacity before replacement admission. Late callbacks
require matching context/resource/content. Completion is context/resource/content
owned, independent of whether its starting interest survives a re-window. Background
Images request low browser priority and explicit background engine intent; decoding is
async. Measurement and src-error owners share one eight-second retry timer with
retained callbacks and owner-specific cancellation, so one owner's work or retirement
cannot erase another's. Each measurement attempt has a 30-second deadline and exactly
one delayed retry; waiting blocks every early staging trigger. Retained measurement
interest drains through the policy even when no card can mount. A terminal measurement
failure is a known 1024×1024 box, not an omitted entry. Only pending entries stay
out of the feed. The size owner supplies the same dimensions to feed membership,
pending counts and CardSlot geometry; a terminal box cannot change height when
late metadata arrives. Learning an entry's first hash is same-content enrichment
and preserves active measurements and terminal boxes; changing a known hash
retires them. If authoritative dimensions arrive during an attempt, a subsequent
measurement error settles with those dimensions rather than resizing the already
ready card into a fallback. The box displays the filename and “Can't display this file.”,
with normal judgment, notes, download and hide/delete controls available. The
footer counts the same filtered, size-ready entries as the virtualizer (including
failures), and separately reports pending measurements.
A settled measurement notifies the shared size readers only when it can change a
derivation (a failure, or a size the listing does not already fix); a probe of an
entry with authoritative dimensions notifies only that identity's own size readers,
so per-image settlement recomputes no feed-wide derivation.
Store disposal releases measurement resources, deadlines, queued interest, the
resize listener and retry work.

Images measure off-DOM with `Image`; videos use a retained
`<video preload="metadata">` and `videoWidth`/`videoHeight`, inside that same
owner and policy, with the same context/content guards, deadline and retry.
Listing/extractor dimensions still take precedence. Retirement pauses video,
removes its source and resets the native consumer before releasing capacity.
Audio is immediately size-ready with the fixed 1024×160 face, without measurement
or a size read; audio and known-size video srcs start without a native probe. Late dimensions and decode errors cannot resize audio cards.
One pure media-geometry model retains natural dimensions across feed, details
and anchors. Images/video scale down to available width, never enlarge; the box
height is max(displayed media height, available width × 9/16). Media is centred;
above the minimum the box hugs it vertically. Terminal failures keep their square
box and audio keeps its fixed face aspect. Playable controls occupy a separate
adjacent row below that box; its stable measured height is included in cardHeight,
virtualizer estimates and landing compensation, even while src is absent or failed.
Feed cards mount that row first inside their single feedback foot, above the title
and notes. The foot is always sticky by layout: playback and feedback stay together
at the viewport bottom while their natural bottom is below it, including fitting
cards entering from below. Native containment clamps the foot to its card's content
edge when less than a foot-height is visible. No tall-card flag gates this behavior;
the in-flow allocation, cardHeight and virtual stride remain unchanged.

`MediaBox` owns native display/load/zoom and player state; `Zoomable` is its
store adapter for feed/details/anchors. The comparator also renders MediaBox,
with its existing stage-owned entangled zoom. One shared controls component
provides play/pause, seek, elapsed/duration, mute, per-player loop (off by
default, never persisted) and open-in-viewer. Video and audio never autoplay; paused
card video players show a play affordance centred on the displayed first decoded frame. Surface
click toggles playback, while pan drags suppress their trailing click. Images
retain click-to-open and animated-image behavior. A per-store capability owner
pauses every other registered player on a native play event, and disposal or
src-window retirement pauses/unloads the consumer. The controls row always stays;
until duration is known, only the seek slider is omitted. Its layout slot and the
time readout allocation remain reserved, so adjacent controls do not move.
Native load lifetime follows source value and element identity, not unrelated
reactive window invalidations; zoom bindings follow element/key identity.
Audio uses the same controls, focus/Space semantics and arbitration, without a
picture: its primary play/pause button and duration share a centered row inside
the fixed box, without repeating the filename already in the card title.
No waveform or runtime transcode is involved. Tooltips call it an “audio file”.
Every playback button uses the shared IconButton contract, with primary play
and quiet mute/loop toggles using the shared active state. Surfaces and seek
use semantic palette tokens. Card open uses a four-corner full-screen icon,
titled “open full screen”; viewer media controls have no open button.
Native decode/unsupported-format errors say “Your browser can't play this
video format.” or “…audio format.”; image decode errors say “This image can't
be decoded.” Unknown causes keep the generic reason. Every failure adds
“Download it to open elsewhere.”, with ordinary card download still available.
Audio's viewer has one view and no switcher or B side.
The per-kind workbench view catalogue owns opening defaults, command admission
and the toolbar. Video opens in Full, and offers Split (two-up),
Overlay (one-up/blink) and Slider (wipe); Difference is absent. Audio has only
Full. Images offer Full/Two-Up/One-Up/Split/Difference. Without a comparison image,
only Full is available and the single-option mode switch is omitted, as are side,
alignment and opacity actions. Empty toolbar slots retain their allocation so controls
do not shift as the pair changes.
Opacity controls and rendered effects share one viewer presentation projection.
Full, unpaired and audio surfaces render opaque without discarding the chosen
comparison opacity; returning to an eligible comparison restores that choice.
Difference uses that opacity for its base and its separate highlight control
for the highlight mix, independently of whether either slider popup is expanded.
Every kind opens in Full on the clicked image, on every open. The open intent names its subject and pair;
the viewer owns that subject, derives its active column from it, and Full shows
only that side. Comparison modes retain the pair with the subject active.
The diff module's immutable placement map owns A/feed on the left and B/compare
on the right. Two-Up order, complementary Slider clips, gesture targets,
control labels/dock order and directional keys derive from that same map.
Changing the subject never swaps positions: One-Up still overlays the active
subject and Difference still composites its base; Full shows only the subject.
Feed opens target A; metadata images and anchors target B. Explicit pairs and
`/diff` links default to A and can target B with `subject=b` (the URL query).
A plain image click inside the viewer never reopens or resets its session.
Video comparison choices require the existing anchor/node-image B pair.
The persisted, rebindable `wb.full` binding defaults to `f`; keys1–4keep
their existing mode meanings. Full is available for every asset kind.
The viewer is a structural column: media area flexes above an ordered A/B
controls row, followed immediately by the existing bottom toolbar. One
playable side spans the dock; two playable sides get equal side-by-side bars
labelled A/B. MediaBox retains player state and receives its controls mount
as a presentation input; controls never participate in image pan/wipe layout.
Every native layer and the Difference canvas derive contain-fit geometry from
the same pure media-geometry model, using the actual media-area allocation;
constrained grid tracks cannot grow to a native element's intrinsic aspect.
Viewer crops are resource-keyed session state, separate from the persisted
feed/details/anchor views. Every open resets viewer crops to centred/fitted;
mode switches preserve viewer crops, alignment request and valid face choices.
Allocation changes rederive transforms and the Difference draw. Viewer gestures
never alter persisted card crops. There is no centred viewer play button for
any kind; its docked play button is the visible playback affordance.

### Face detection and registered comparison

One exclusive alignment selector offers Independent, Shared and Face-anchored.
`diff.alignment` is authoritative; legacy `diff.locked` reads its Shared projection.
`workbench.lock` and rebindable `l` retain independent/shared semantics and exit
face mode. The feature's rebindable `wb.alignment`/`a` cycles available choices
through the existing dispatcher. Video offers Independent/Shared only. Full,
unpaired and audio apply no face effect while retaining the request.

Face detection has a separate shared viewer on/off button and validated
`faces.detection.toggle` command, with no default shortcut. It starts OFF once
per app/store, remembers the choice across navigation and viewer close/reopen
in the current page, and is not persisted. A fresh reload starts OFF. Selecting
Face-anchored alone never enables detection; enabling detection never changes
alignment. Detection is active only when enabled in an eligible paired-still
comparison. Independent/Shared retain ordinary geometry while showing selected
faces and detection/choice status; only Face-anchored also applies registration
and common-camera gestures. Full, unpaired, video, audio and feed do not gain
detection effects. Browsing and closed viewers run no inference.

OFF hides feedback, face actions and operational status, returns ordinary
geometry, aborts browser status/inference and retires queued transport admission.
It retains requested alignment, valid immutable records/choices, raw crops and
the common camera. ON revalidates readiness before new inference without
discarding the known model identity during the handshake or an unavailable
reply without a model observation. Real model/configuration/session changes
still retire their state. Separate activation tickets fence old status, retry
and gesture continuations across rapid OFF/ON without changing cache lifetime.
Current accepted cached-face choices use enabled/eligible/confirmed-configuration
admission, independently of backend readiness: choosing a valid cached face
while readiness is pending or unavailable requests Face alignment without new
inference. OFF/suspend synchronously retires both work and choice admission.
Retry while OFF, including after an await, cannot probe or infer. A request
already accepted by the shared external service may finish; retirement prevents
client publication, not forced model-worker cancellation.

The existing settings menu gains
a Face detector service URL field for `plugins.detector.serviceUrl`, with save
confirmation after read-back. Configuration reads/saves remain available OFF
without detector status, outbound health or inference calls. While enabled,
plugin discovery and detector status distinguish
configuration, model loading and service failure. No-face, unusable eyes, pending
detection/decode, waiting for choice, decode failure and ready are distinct states.

All detected faces initially remain selected and visible. Multiple faces require
an explicit anchor; score and order never choose one. Trusted double-click chooses
a selected usable face for that accepted image only and explicitly requests
Face-anchored alignment, retaining every other face.
Native face buttons invoke the same identity-checked `faces.use` command for
keyboard activation. A single-face result with usable eyes can anchor directly.
Choosing a current selected face without usable eyes reports the reason without
changing a prior anchor or hiding boxes. Stale/foreign choices publish no reason
into another image. Face actions share the viewer button base; Save/Retry share
the existing normal button base, retaining native focus and anchor indication.
Choices bind immutable result/content, source lifetime, viewer session, configured
service and observed model label, never a reusable numeric index.

The detection owner separates resource address (including input/output kind and
source incarnation) from returned content hash. Same-content first-hash metadata
enrichment preserves the record, anchor and in-flight inference; a changed hash
acquires a fresh record. Equal bytes at different addresses do not share choices.
Accepted feedback and cache pins use exact record identity/content, not a mutable
name's newest lookup. Successes, failures and retained records share one budget.
Current resource knowledge survives temporary metadata gaps and composition
suspension separately from inference admission. Unknown lookups never guess a
newest cached version, and retry cannot reveal an older pinned version as current.
An unbound acquisition retains its explicit failure rather than silently retrying;
successful content identification retires that failure and can reuse an exact record.

Engine-owned results use the correct input/output address without a browser byte
round-trip. Their exact `/api/content/<hash>/bytes` image must decode with matching
dimensions before feedback or registration can use it. Local anchors use raw bytes.
While detection is active, canonical resource hashes select that immutable image
path before an ML record exists. A pending record never downgrades a known
version to a mutable named URL. Initial unknown engine content stays honestly
unverified until content is known; local anchor data keeps its byte-owned path.
The existing decode guard and accepted old-record pins retain the previous
version and feedback through slow or failed replacement. OFF uses ordinary
presentation without claiming named pixels are hash-verified.
Accepted descriptors retain resource/source, session, generation, dimensions and
verified hash; mutable named URLs do not claim a verified displayed hash. Failed
swaps retain the coherent old descriptor and its own feedback. Source/configuration/
result retirement fences requests, commands and gestures. A new opening resets
the camera lifetime; composition changes and blinking retain valid choices.

Anime28 eye groups 11-16 and 17-22 become centroids. Translation/uniform scale match
A's eye midpoint and inter-eye distance to B in comparison-frame coordinates.
There is no rotation or identity recognition. B's ordinary view is a read-only
seed for one writable common camera.
The seed lifetime is the actual accepted B resource/content plus viewer session,
not requested B, candidate replacement or face choice. A different accepted B
starts from its own current ordinary crop. Captured gesture tickets also bind
composition and current allocations, so mode/resize retires old mappings while
fresh gestures use the new frame. Derived scales can be below fit and never
pass through the ordinary crop's 1-12 clamp or write back to raw/persisted crops.
One final rectangle and forward/inverse mapping serve native transforms,
Difference sampling, feedback and hit tests, including equivalent per-cell
registration in Two-Up. Feedback shares image clipping and opacity.

The shared gesture owner validates native click outcomes and accepted generations:
a dragged sequence cannot activate, a fresh sequence needs no cooldown, and clicks
on different accepted frames cannot combine. Feedback is pointer-transparent.
Core renders generic installed settings/workbench/comparison contributions;
transport, choices and camera logic stay outside views.

Every crop uses the shared version2 model `{version:2,s,cx,cy,fh,fv,rot}`:
`cx`/`cy` are normalized image coordinates under the allocation centre; `s` is
relative to the existing natural-size-capped fit. Centres remain unbounded for
pan. Native transforms and Difference destinations derive from that same model
on every fit/allocation change, independently of element binding time. A missing
or zero fit is pending and cannot authorize a gesture or compatible-read write.
Persisted and viewer-session view ports convert legacy `{s,txf,tyf,…}` records
once, in the first valid fitted frame supplied to the owner. Old records did not
store their historical reference box; that first frame defines their compatible
interpretation. The persisted owner saves the version2 conversion through its
normal debounce; subsequent restore/resize reads never write derived views back.
Binding lifetime remains element/key-owned, with active drag listeners retired
on disposal. Wheel/pan deltas, scale limits and the viewer open-centred rule remain.

Workbench guards accept video/audio only after `loadeddata` and images after decode;
accepted source, kind and filename stay together through a failed swap, retaining
the last good side. Without a last-good side, a failed guard carries its native
media error code or image decode cause to the same MediaBox failure formatter;
unknown guard timeouts stay generic. Closing retires pending guards and native sources. Two-up,
one-up and split allow video/audio without synchronization. Non-image pairs omit
Difference; the semantic mode
command enforces the same restriction. Hidden one-up players pause.

The shared browser JSON transport throws `ApiError` on non-success, retaining
method/path/status and at most 1024 characters of recognized engine JSON
`error`/`reason` detail. Empty, malformed and foreign bodies remain HTTP failures;
successful payloads keep their existing shape. Failure detail is text, never HTML.

With no configured sources, the feed shows an inline centered message and a
link-style action opening the existing source-picker add form. Initial inventory
and refresh failures with HTTP 502 `collection unreachable` share a source-record
reachability owner: one error per outage, quiet retries at the existing cadence,
and offline presentation in the picker. Successful inventory clears the error
and restores online presentation. Discovery and navigation cannot reset an outage;
source retirement clears it. Other errors retain their normal reporting.
A later registry transition from not online to online restores presentation until
the next listing result; repeated online observations do not clear a listing outage.

Feed-side topbar order: logo/wordmark, refresh icon, host dropdown, controlled
native Output folder selector, filename filter, separated pinned sources,
flexible space. Pinned buttons forward the dropdown's selection
action; circles are grey idle, filled SVG sectors for available counters, distinct
active outlines when indeterminate, and warning/unknown treatments without stale
fill. Source-row pin and auto-refresh toggles save independently without selecting
or closing the dropdown. Folder refresh controls are disabled with an explicit
reason; pinned folders have a grey circle labelled with their no-generation reason.
The filter opens/focuses immediately left of its icon; click/Escape collapses
without clearing its query. The header's feed and workspace sections size from
their own content: the feed section takes the remaining width and the workspace
section its content width; neither follows the main pane divider. Main
composition and its layout styles are unchanged; expanding the filter pushes the scrollable pins right. Unhide/Hide up-voted
chrome buttons are removed; their session visibility actions and judgment
preferences remain available to existing non-chrome consumers.

The pinned group has a non-scrolling vertical separator only when pins exist,
with smaller gaps inside its scrollable button strip. Empty pins retain flexible
allocation. Folder labels truncate within compact allocations with full path in
the accessible title; unsupported folder controls are omitted. Native
select typing retains precedence in the existing key dispatcher.

Header popups paint and receive input above ordinary feed, selection and
workspace chrome. Main content owns an isolated stacking scope; sticky feedback
and workspace split controls elevate only within it. The header's existing
popup-containing scope and portaled filter use the page dropdown tier, above the
separate selection bar and below viewer/modal surfaces. Opening popups changes
neither feed geometry nor their existing focus, key and outside-dismissal owners.

The existing feed rail current marker follows live viewport midpoint-crossing
geometry during valid scrolling, then committed current after settle. One shared
pure selector maps known-size virtual positions to IDs and rejects stale item-key
geometry. The marker is read-only presentation, never another stored pointer:
current/trail/URL/browser pair/metadata/comparison remain on the existing 150ms
settle policy. Debounce callbacks belong to their source session, browse intent
and registered seams; explicit context/current/diff navigation retires old work.
Settle batches current and marker reconnection. Compensation and an open workbench
retain committed marker/current; snap-quiet restore/scrub/top track actual motion.
The feed reads each compensation's anchor from the actual scroll position in the layout
it showed, never a remembered one; the Store applies the compensation and moves the
settle's gesture origin by the same applied displacement, so compensation is never
gesture travel and cannot invite the settle tidy, however late the settle timer runs.
A landing/merge compensation re-bases the virtualizer's offset while the changed list is
derived, before its window is computed, and the scroll container follows after the render;
a merge that removes or inserts many rows above the viewport keeps the mounted cards under it.
Ordinary rail ticks use the existing subdued `--foreground-dim` neutral through
shared card-state presentation; card neutrals, judgment colors/priorities, wave
length/glow, geometry, tape windowing and scrub handlers retain their contracts.

New inventory identities in the current source, or entries above its separate
last-observed inventory ceiling when opening another source, light their tick bodies once for
1400ms. Store inventory acceptance owns event publication and its accepted sequence
independently of source-stream exposure membership. The rail takes the entire event
once when candidates become size-ready, including identities outside its filter/tape window;
scrolling, rerendering and remounting cannot replay it. Source navigation/disposal
retires pending events. The rail owns its native animations and cancels on tick
identity replacement/unmount. Only brightness/light fades; reduced motion uses
color alone. No tick dimensions, wave/scrub geometry or browsing state changes.
Size-pending candidates wait for the existing size owner's feed admission; removed
entries and retired sessions discard them. A ready off-tape tick never waits.

Static surfaces: `/shared/<name>` serves the allow-listed `src/` modules
(`extractor.mjs`, `backings/mime.mjs`, `features/variations/shared.mjs`, `features/variations/compile.mjs`, `parameters.mjs`, `graph.mjs`, `entry-path.mjs`, `source-origin.mjs`, `version.mjs`, `detection-result.mjs`, `content-hash.mjs`) to the browser;
`/` and `/diff` serve the Solid app from `client-solid-dist/`, with shared
assets (`/css`, `/vendor`, `/js`, logos) from `client/`.

### Client commands and modal ownership

While deletion runs, the confirmation's two action buttons are replaced by a
same-row “Deleting N images…” status (singular for one). Success closes the
confirmation; failure restores the buttons and displays an error message.

Application inputs follow **input → shared handle → private operation**. The plain
per-store registry returns stable source-independent ports via
`store.handles.get(id)`; `store.handles.invoke(id,args)` resolves that same port.
Definitions validate data (not events/DOM/functions), preserving action results/
Promises. Covered compatibility actions delegate to handles; mechanical/read/
editor/lifecycle ports are explicitly classified. Ordered bindings reference
commands with constant arguments/context/routing through one injected adapter.
The twelve existing IDs/defaults/order retain their behavior. `media.toggle`
adds a persisted, rebindable Space binding through the same dispatcher. It routes
to the player containing keyboard focus, or the workbench's active player;
typing and modal layers retain priority. Accepted playback keys prevent native
scrolling. KeysPanel displays Space by name and edits mappings.
`wb.full` adds the persisted/rebindable full-view shortcut `f`, via that same
dispatcher; typing and modal priority are unchanged.
The feature registers `wb.alignment` (`a`) through that catalogue; tooltips and
the keys panel consume live bindings, including user overrides.
The public binding catalogue retains its existing fields and adds command names
and fresh deep-cloned argument data. Hint consumers resolve installed and core
bindings from that live catalogue, with no static fallback. Snapshot mutation
cannot change private definitions, dispatch or a later snapshot.

Payload/binding records use own enumerable data properties and dense arrays;
accessors, symbol properties, hidden callbacks and cycles reject before execution
or getter activation. Description metadata is a string, never an executor alias.
Present selectors/optional fields must carry valid values; undefined is not an ID.
Explicitly allowed native File resources retain their exact object identity.

Input eligibility is separate from semantic execution. Capture/bubble routing
retains native select/typing/capture precedence and intentional decline. Accepted
false/no-op/Promise requests consume input. Token-specific layer cleanup cannot
erase a replacement owner. Popup capture Escape priority is retained except below
an owned blocking decision. An injected result adapter observes async errors
without replacing returned Promises. Programmatic mode/column/lock configuration
remains callable independently of keyboard/UI pair/workbench gates.

All card/bulk/button/menu/programmatic commands converge through judgment,
navigation/selection/reference, download/delete, source/folder/filter, workspace/
layout/preferences and anchor handles. Implicit IDs resolve before await/visibility
mutation; source toggle interpretation remains in the serialized writer. Both
native feedback links retain href/download and modified/auxiliary/context resource
behavior; primary activation uses `collection.feedback.download` with the explicit
originating source and actual v2 JSON download, without duplicate activation or
synthetic outside-click propagation. Features contribute command definitions,
data bindings and affordances through the registry, without feature-name dispatch.

Variations owns one private recipe/editor per dialog mount and captured target
set. Closing or replacing it releases its raw buffers and exact File references.
Ordinary openings start from fresh defaults; explicit history recall creates a new
editable owner from a saved immutable Run, never an old draft or accepted timer.
Every application Run begins durable history before resource preparation and uses
engine-journaled uploads/plans/effects. Opening, recalling and editing create no
entry; each explicit rerun creates a distinct entry. A source change retains the captured-origin fence and cannot
retarget an open draft. Mounted components own decision, focus/caret, widgets,
timers and Run leases. Its bridge contains opening metadata, a fresh scalar
session and owner-safe request capabilities only. Dirty close/replacement shows
**“Discard your changes?”**, **“Keep editing”** and **“Discard changes”** inside
the still-mounted panel, outside its inert editor. Escape cancels only the decision;
Cancel preserves exact form/widget/file identity and URL. Identical requests share
one terminal Promise/continuation/permit; conflicts return busy, and stale/disposal/
error paths settle safely. Raw incomplete increment text survives blur unchanged.
SliderRow retires active widget listeners with the matching original-target
terminal adaptation and quarantines that physical gesture through release/cancel.

The installed history client owns coalesced summary/detail reads, pagination,
errors, deletion fencing and readonly leased records. Mutable execution detail is
shared only while its read is in flight; sequential inspection reads current
evidence again. Every accepted first-page refresh invalidates pending detail, even
when summary rows are equal, as do own finish, removal and disposal. Obsolete
successes and errors redirect their waiters to a current read while available;
retired owners and removed entries reject. Pagination preserves unrelated flights.
Interest, focus/pageshow and owned mutations refresh it without polling. Each compact recall option shows its
saved destination as a non-interactive name pill beside the filename. The full
label (or `Host unknown`) is available on hover and in the option's accessible name.
The compact dialog dropdown and the
right-panel history share entry/value/image presentation. Only the latter deletes;
image-set inspection has its own action and virtualized ordered contact sheet.
Both reuse native Thumbnail admission and exact-value previews. Archive handles
stay lazy rather than becoming downloaded browser Files.

Disposal synchronously fences open admission and retires listeners/UI roots, then
returns a plain cleanup promise draining known leases and every already-admitted
open. Each lease joins one serial DELETE transaction, with at most one retry in
that retirement pass. Concurrent disposal shares the drain; acknowledged leases
cannot be re-enrolled. Terminal failures remain retained with rejected cleanup
outcomes; a later explicit pass may retry them. In the active page, failed,
unacknowledged releases share one warning: `Cleanup couldn't be confirmed.
Kosmozoo will retry automatically. Your jobs are unaffected.` Each admitted Run
starts one coalesced cleanup retry pass at capture entry without waiting for it.
It cannot delay, fail or repeat capture or submission, and does not release an
active lease. Focus/pageshow and both History surfaces' optional `Retry cleanup`
still use the same owner. Acknowledgment of the last failed release clears only
the cleanup notice. There is no timer or recovery across a full reload. This does
not imply resource retention or change an original recall result. Open POSTs,
uploads and Runs never retry through cleanup. Store teardown is not awaited.

Dialog recall overlays compatible active contributors onto its current targets.
Unrelated and dormant buffers remain intact; overlapping unsent changes use the
existing leave guard. Text overlays merge only labels used by the saved text and
detect overlap per label. A surviving guard owner resumes its suspended children
after an applied in-place transition, not just after cancellation.
Missing/type/choice/resource/naming mismatches warn and skip;
single-absolute and bulk-relative Ranges never convert implicitly. Values remain
absolute. Recall and compilation share complete active numeric validation, including
exact ordered endpoints and the destination increment floor, before any row patch.
Invalid saved attempts and dormant Value-mode range text remain archived unchanged.
Pending foreign-image reads and folder listings share editor-owned membership
tickets. Successful recall retires only choices for image rows whose membership
it replaces; numeric-only recall, typing, browsing and unrelated pending rows keep
their intent. Blocking decision entry retires all old membership tickets. Readonly
byte/catalogue facts retain their own lifetimes, and a new explicit choice can use
an older pending read's validated File without inheriting its retired intent.
An empty compatible overlay reports `No compatible changes were applied.` and
closes the dropdown without entering the leave guard. It preserves raw state,
revision, accepted close eligibility, prior caption and prior leases; only the
newly opened lease is released. Non-empty compatible overlays keep their existing
edit semantics even when their values equal the current values. Right-panel
recall restores original ordered targets, archived catalogue and every raw leaf,
without probing today's same-named graph. Offline or replaced sources permit
inspection/editing but offer no Run; they cannot retarget that editor.

Workspace descriptors are registered generically before rendering. Assembly
supplies Details/Anchors components; installed features supply their own component
and ports. Membership validates workspace commands, and the saved choice resolves
once after registration. Unknown choices fall back to Details. Only the selected
component mounts; other spaces inherit no Details/Anchors navigation, metadata
interest or comparator side. Width/divider ownership remains unchanged.

The feature-private `makeVariationRecipe` owns registered raw editable fields,
clean baselines, codecs and the global recipe revision. The mounted
`makeVariationEditor` owns compilation, issued immutable Run tickets, results and
close eligibility. Enum search belongs to the mounted row, like input search;
presentation never participates in recipe dirtiness or revisions. Catalogue
metadata is readonly and separate from editable work. Unknown edits reject before mutation. Dirty compares only declared
editable leaves; initialization seeds untouched clean defaults without overwriting
early typed naming or manufacturing a user-edit revision. SliderRow's raw increment
is controlled by this owner and parsed once; view/child File/caret/gesture identity
and stable row-ID mounting remain private. No whole row-object comparison or
independently maintained acknowledgement path whitelist owns this flow.

The shared typed tuple kernel owns destination-only identity in both preview and
execution. An empty graph tuple on another destination requires no graph-axis
write, but still requires normal naming, complete off-selection coverage and the
same source/graph/history-bound v2 acknowledgement. A nonempty tuple cannot use
that exception to hide missing or pruned writes. Destination review facts remain
readonly and destination-fenced; unchecked input guidance is separate from known
conflicts in the existing summary message region, without another layout or gate.

Generated/output candidates in the Variations image picker follow the feed's
judgment visibility: downvotes hide when down-vote hides is enabled unless the
session reveal is on, and hide-up excludes upvotes. This does not inherit the
feed's filename/parameter filter or selected folder. Input-root resources never
inherit an output's judgment by name or bytes. Hiding candidates never removes
chosen image-set items, captured targets or saved-run resources, or changes their
counts; cached catalogues reproject without refetching or editing the recipe.
Visible generated candidates show decorative up-voted, starred and bookmarked
dots in that order with no gaps, using the feed colors and exact same-source optimistic
judgments; other sources use their own catalogue facts. Their accessible names
include the markers. Input-root candidates never inherit output markers.
The open picker owns one reactive catalogue projection shared by membership,
markers and status. Tile rendering and scrolling read that projection; they do
not enumerate the source inventory again. Source/root/search/filter changes and
live judgments still invalidate it through the same injected editor port.
Catalogue invalidation is independent of recipe/progress publication. One memo
per editor row domain supplies all property readers; pure row validation is cached
by its actual metadata/values. Reference membership publishes synchronously, while
count compilation and whole-editor presentation coalesce into an owner-cancelled
background task. Stale count admission retires synchronously with the edit.
`tests/e2e/run-picker-thumbnail-performance.sh` selects the permanent 3,000-image
generated-tab scroll check through the canonical qualification runner in a project
test environment, with release-measured paint/frame budgets, native cancellation
and live-filter/root/reopen assertions. Set `E2E_PERF_RUN` to a fresh disk-backed
run directory and `E2E_DENO_DIR` to a reusable caller-owned cache. The focused run
is labeled PARTIAL; the separate measure-only mode does not replace normal
assertions. See [browser qualification](../tests/e2e/README.md) for commands,
prerequisites and receipts. The script never uses a live ComfyUI source.

Each Load Image row owns one ordered image set, seeded with its exact recorded
current resource while the parameter stays off. Existing ComfyUI root-qualified
references, native browser Files and engine-host image paths can be added over multiple turns and mixed;
explicit source references retain `{kind:"reference",value,source,origin,root}`.
The captured origin includes source/address/kind/incarnation. Selection is immediate:
membership requires no acquisition spinner, browser byte GET, File conversion or
image PUT. Separately, the advisory burn warning reads each chosen image once per
retained item identity through the source-fenced byte service to extract its
generation facts; those reads do not gate membership or convert it into a File.
Native thumbnail and explicit peek displays remain independent shared-policy work.
History preparation reads source references cache-first through Ingest, checks their
origins before/after reads and before sealing, and archives exact bytes. Existing
receipt-backed materialization uploads them to the chosen destination. Legacy raw
references bind to the first captured target; format-1 File archives still recall.
Foreign-reference counts are estimates until archive byte deduplication; no unknown
reference name can become a destination graph assignment without a receipt.
Identity deduplication uses captured source/root/name, exact File identity or absolute engine path, never filename-only
deduplication of Files. Removal changes that same set. Each chosen tile reserves
one comparison-status line, so pending/current/ready/error settlement cannot move
the acquisition controls. Single-line statuses retain full native tooltips. The chosen thumbnail grid
is above persistent acquisition controls inside the explicitly added card. Turning
the axis off hides its card without discarding the ordered set. "ComfyUI
inputs" opens a searchable, virtualized, multi-select list; arrows/Enter select
and Escape closes its owned popup before the modal. The input grid mounts 45
lookahead tiles on each side, rounded up to whole rows. Smoothed travel velocity
extends only the travel side by half a second of rows, capped at 90 tiles; stopped
motion returns to the base band within 300 ms. Search, close and range changes
retire obsolete demand. Visible thumbnails and the chosen grid register foreground
displays of the Store's one acquisition policy; lookahead uses its existing
two-slot background image lane and low browser priority,
with foreground priority enforced within each resource class. A retained metadata
control read cannot starve background image preload (or vice versa).
retaining their native lifetime as they move into view. Both share its image
and app-origin capacity, preserving the reserved metadata connection, and decode
asynchronously. A source change does not retire them, their owner's
unmount does. Picker names remain tooltip-only with exact accessible names. One
thumbnail component presents pending, decoded and failed previews for both grids,
including browser File and engine-path selections. Native broken-image glyphs are
never shown. A failed preview says “Preview failed” with a separate “Retry preview
for <name>” action; retry reacquires through the same display policy, without
toggling selection or changing byte-comparison evidence. It introduces no retry
timer. All client entry paths (including input listing/upload, thumbnails, Details,
feed and HEAD requests) use the shared entry URL serializer. Raw names are encoded
exactly once; Comfy listing annotations are removed only at ingress. The engine's
Comfy view URL owner separately encodes its filename/subfolder query contract.
Picked tiles offer quarter-turn rotation, clockwise normally and counterclockwise
while Alt/Option is held. Turns compose from the original bytes, replacing the
tile in place with an ordinary `<stem>_r<degrees>.png` File; a full turn restores
the exact original item. Read/encode settlement is editor-membership-fenced.
Target-relative Current image tiles have no rotation action. Upload, archive,
comparison, naming and Run use the same resulting File lane as ordinary picks.

Holding Space over a chosen or picker image peeks at it above the dialog and
popup without changing focus, scroll, selection or recipe. Dispatcher admission
declines text-entry focus and empty hover; the active peek owns Space release
and blur. One pointer-transparent view animates uniformly from the tile to a
margin-fitted viewport box and back, with reduced-motion show/hide. A decoded
thumbnail remains until its full image or replacement decodes, and both use the
shared foreground display owner. Dialog disposal retires the whole peek lifetime.

"Add files..." uses the browser's multi-file picker;
there is no browser-directory input or mutually exclusive image mode.
The persistent “Folder on the engine computer” path field and “Add folder” action recursively acquire engine-host
images, including subfolders. The feature filesystem owner skips symlink traversal,
returns sorted canonical absolute paths and rejects more than 500 images with an
explicit message instead of silently truncating. Directory paths use the same
engine-host trust boundary as `folder:` sources, not the browser's filesystem.
The form explains “Includes subfolders. Maximum 500 images per folder import.”
Its typed path stays available without the chooser. The picker has a selected
count and distinguishes an empty input catalogue from no search matches; image
counts use singular/plural grammar, and the empty chosen set invites adding images.

The shared folder icon immediately to the path field's right asks the **engine**
to open the desktop portal directory chooser; it never uses browser directory
selection. `GET /api/features/variations/folder-chooser` returns `{available,reason}`.
Only app mode with a reachable session bus and FileChooser version 3+ enables it;
serve/container/no-portal cases omit the chooser. The typed path remains available,
and Add folder appears only with a non-empty path. During choosing or listing,
“Reading folder…” replaces both actions in their row. `POST /choose-folder` accepts
`{path:""|absolutePath}` and returns `{path,cancelled:false}` or
`{path:null,cancelled:true}`. Selection fills the path; Add still explicitly acquires
the recursive set. Cancel/errors preserve the draft, and later typing wins over
late chooser results. Editor suspension/unmount aborts the request.
The context-owned desktop service uses an in-project Deno Unix-socket D-Bus client
(SASL EXTERNAL, Hello, Properties.Get, pre-call signal subscription, OpenFile with
`directory:true`, Response). It adds no runtime dependency. Each operation owns a
connection; responses match the portal's unique sender and returned handle, including
early signals/legacy handles. Only one local file URI is accepted and decoded once.
Abort, five-minute timeout and engine shutdown close the request and connection.

`POST /api/features/variations/folder-images` accepts `{path}` and returns
`{path,items:[{kind:"server-path",name,path}],limit:500}`. `GET /folder-image?path=...`
serves an image-only regular file for its thumbnail, with `Cache-Control:no-store`.
`POST /inspect-path/<host>` accepts `{path,current,kind,names?}` plus captured origin
and returns the same readonly hash evidence as `inspect-image`. `POST /upload-path/<host>`
accepts `{path,hash}` plus that origin, rechecks the inspected bytes, and sends them
through the existing backing upload itself; browser bytes are never required.
Changed files reject with 409 and retain work; remove/add refreshes their comparison.
Stale source contexts reject with 412, including completed old-origin upload detail
when retirement occurred during a write. Real returned names, not preview names,
still own Run provenance. Path items join the same compiler/adoption leaf as Files.

Pexels-compatible photo services (pexels.com or a self-hosted service speaking
its API) are another acquisition source. The engine alone stores and contacts
them; keys never reach a browser. Services live in `<state>/pexels-services.json`
(mode 0600, outside `settings.json`, whose namespaces are readable through
`/api/settings`). Routes under `/api/features/variations/pexels`:

| # | Route | Contract |
|---|---|---|
| 1 | `GET /services` | `{services:[{id,name,url,hasKey}]}` |
| 2 | `POST /services` `{name,url,key?}` | 201 with the redacted service; names are unique, case-insensitive; at most 32 services |
| 3 | `PATCH /services/<id>` `{name?,url?,key?}` | omitted `key` keeps it, `null` clears it, a string replaces it |
| 4 | `DELETE /services/<id>` | `{removed:true}` |
| 5 | `GET /services/<id>/photos?query=&page=` | `{mode:"search"|"curated"|"browse",curated,page,more,photos:[{id,alt,photographer,width,height}]}`, 40 per page |
| 6 | `GET /services/<id>/photos/<photo>/thumbnail?service=<url>` | proxied size, preferring medium, small, tiny, then any other |
| 7 | `GET /services/<id>/photos/<photo>/image?service=<url>` | proxied size, preferring large2x, large, original, then any other |
| 8 | `GET /services/<id>/status` | `{ok:true,browse}` or `{ok:false,error}` from the picker's own first query (plus a search when only search works) |

The URL is the API root, with or without a trailing `/v1`; it must be http(s)
without credentials, query or fragment. An empty query lists `/v1/curated`; when
a service answers that with any failure other than 401, 403 or 429, an empty search is tried: a non-empty
first page is browsed (`mode:"browse"`), otherwise the reply is `curated:false`
with no photos and the picker asks for a search instead of reporting an error.
Photo IDs are opaque non-empty strings without control characters (not `.` or
`..`, which URL parsers resolve as path steps). Any single `src` entry, of any
name, serves both roles. `/v1/photos/<id>` replies are keyed by the requested ID. A page whose photos are all
unusable is an error, never an empty result. 401/403 reads "needs an API key"
without a key and "rejected the API key" with one. The key
is sent as `Authorization: <key>` only to URLs on the service URL's origin,
re-evaluated at each manually followed redirect (at most five). Photo bytes are
resolved only from photo records the engine fetched (listing cache, else
`/v1/photos/<id>`), never from a browser-supplied URL. Photo addresses carry the service URL they
were listed from (`service`); a missing value is 400 and a changed service is 409,
so a privately cached response can never stand in after a service changes. Image replies must sniff
as JPEG, PNG, WebP, GIF or AVIF and stay under 50 MB; upstream calls have a
30-second deadline for a response and for each gap while a body streams (a slow
but progressing download never expires), and follow request abort. An unreadable services file is
reported with HTTP 500 and never overwritten.

The Settings menu lists services (name, URL, a lock marker when a key is saved)
with add, edit and remove; the key field is write-only. Opening Settings, adding
and editing check each service: a grey, green or red light, with the failure
reason under its URL. In the image set's add
menu, "Pexels photos" appears only when a service exists. It is the same picker
as "ComfyUI images" with one tab per service and server-side search (typing waits
300 ms; superseded searches abort; pages load as the grid nears its end). Tile
names are the photo description and photographer. A chosen photo retains
`{kind:"pexels",service,url,photo,name}` without browser acquisition. History
preparation resolves its trusted photo record through the existing engine client,
fences the listed service URL before/after IO and archives bytes under
`pexels-<slug of id>.<ext>`. Existing receipt-backed uploads supply final names.
Explicit rotation alone reads referenced bytes into a browser-created PNG File.
The native popup joins the modal's owned suspend/resume seam: a blocking leave
decision hides its top-layer surface without replacing search DOM or losing
query/caret. Both Keep editing and Escape restore it before focus restoration.
The blocking decision consumes its pointer clicks, which cannot dismiss an
underlying popup as outside-click side effects.
The shared outside-click owner considers both the originating pointer press and
the final click target. A press inside a surface cannot dismiss it merely because
placement moved it before release. A subsequent genuine outside click still
closes it; cancelled/foreign pointers and keyboard clicks cannot inherit an old
inside press. All owned document listeners retire with the component.
The chosen-image grid's gesture lifetime follows ordered image identities, not
readonly thumbnail/comparison records. Comparison settlement during a held drag
preserves the gesture; membership/order changes, cancellation and editor suspension
still retire it. Popup focus/caret restoration is observed only after the surface's
placement-ready class is committed and it is no longer inert, not merely after
the native popover opens.
Thumbnail GET/HEAD URLs may carry `origin=<JSON>` so native image elements retain
the captured source boundary too. Header/query origin validation has one owner;
conflicting origins reject, and stale byte requests reject before cache/backing IO.

`POST /api/features/variations/inspect-image/<host>` accepts multipart `image`,
`current`, `kind` (input/output), and optional JSON `names` for the requested
filename's known collision family, with the captured `X-Kosmozoo-Origin`. It returns
`{hash,currentHash,existing:[{name,hash}],origin}` using Ingest's existing cache/read owner. Comparison
never uploads to ComfyUI. The editor retains readonly comparison evidence outside
editable leaves, marks byte-identical Files “Same as current” and compiles them to
the exact current graph value without upload. Image descriptors retain the raw
`currentValue` (including ComfyUI's folder annotation) separately from the display
filename `current`; the shared `parameterCurrent` projection supplies compilation
and current-tuple comparison on both client and engine. Thus a same-name input
and output remain distinct while a byte-identical File/path reuses the output.
The shared axis kernel owns exact current-tuple
exclusion in both displayed count and Run; mixed numeric/text axes still retain
their existing Cartesian semantics. Pending/failed comparison is visible and
cannot authorize an unverified upload. Actual uploads still occur only at Run.
The prepared count also projects stock ComfyUI's name/byte dedupe and collision
sequence (`stem (n).ext`) over the selected set in upload order. Only relevant
known collision-family bytes are read, not the whole input catalogue. Confirmed
upload names remain readonly session evidence across later remove/add turns.
Predictions are used only for counting; graph values and provenance always come
from actual upload receipts, including returned renamed files.
Image compilation is staged: existing inputs, byte-identical currents and the
per-target Current image resolve to literal assignments; Files and engine paths
remain unresolved transfer intents admitted by each target's resource contract
(an upload-capable resource, or unknown metadata) before any read or write. The
literal compiler validates only resolved values. Preview counts and names over a
separate readonly estimate (resolved values plus predicted names); Run's receipt-backed
target preparation uses the same plan, and final axes contain only receipt names.
One compiler-generated image-set consumption binding replaces the old mode/file/
localFiles leaves, so a fully acknowledged set has no dormant acquisition work.

The environment-pure `src/parameters.mjs` owns complete recorded-input discovery,
the node/input identity codec, labels, aliases and exact-current selection.
`src/features/variations/shared.mjs` re-exports those same functions for existing
consumers. `graphParameters(graph, schema?)` needs no live object_info and enumerates
every own recorded input, including custom/unknown classes, missing class metadata,
booleans, null, arrays, objects, connections, output prefixes and image strings
without a recognized extension. Missing optional inputs are absent, never null.

`GET /api/features/variations/probe/<id>` adds `parameters`, an ordered complete
descriptor sequence. Each descriptor contains `id`, `nodeId`, singleton `nodeIds`,
literal `key`, class `type`, nullable display `title`, exact recorded `currentValue`,
presentation `current`, `valueKind`, `encoding`, `schema`, `contract`, `kind` and
`legacyEditable`. The legacy arrays omit `contract`, as they omit `schema`. `valueKind` is `number`, `string`, `boolean`, `null`, `array`,
`object` or `connection`. Image `current` omits its folder annotation while
`currentValue` retains it. Own-property presence selects `currentValue`, including
explicit null, false, zero and empty string. Values are detached JSON snapshots;
duplicate titles/classes/values never merge occurrences.

`encoding` records `kosmozoo-link`, `unresolved-array`, `comfy-array-wrapper`,
`comfy-curve-wrapper` or `json`. `src/graph.mjs` remains the sole edge interpreter:
its existing pair predicate accepts string/safe-integer node IDs and nonnegative
integer slots. This differs from upstream ComfyUI's string-ID/numeric-slot predicate.
Raw arrays not matching the existing predicate remain unresolved, not proven
literals or valid submissions. Dangling recognized links remain connections, not
literal fallbacks. Wrapper tags describe recorded shape only; their objects and
nested arrays stay intact, without unwrapping or traversing them as edges.

`schema.status` is `known` when cached object_info supplies an input declaration
(type, section, typed options and supplied constraints/configuration), `partial`
when only numeric/enum metadata supplies `numericType` or `options`, otherwise
`unavailable`. Known JSON declarations do not describe arbitrary Python validators.
Schema/default potential does not create recorded inputs.
Known declarations retain the backend's resource facts (`image_upload`,
`audio_upload`, `video_upload`, `file_upload`, `image_folder`, `remote`) and
display facts (`display_name`, `tooltip`, `multiline`, `advanced`, `slotType`).
The backing normalizer resolves `COMFY_AUTOGROW_V3` children exactly as upstream
`Autogrow._expand_schema_for_dynamic` does: names take precedence over prefix
(`<prefix>0..max-1`, at most 100), the first declared template input repeats as
`<input>.<name>`, required only below `min` when the template is required, and its
own lazy flag joins the class's lazy inputs. `COMFY_DYNAMICSLOT_V3` children are
parsed recursively as `<slot>.<input>`, as upstream `parse_class_inputs` does, so
nested dynamic combos keep their own branch maps, defaults and declarations; the
same child adoption serves dynamic group rows and Autogrow names. Child defaults
are never merged into a parent, so no absent value is created. Malformed templates
stay unknown and the aggregate/depth budgets are unchanged.

Each descriptor also carries `contract`, the shared semantic projection of that
schema evidence (`inputContract`/`parameterContract` in `src/parameters.mjs`):
`knowledge` (`known`/`partial`/`unknown`), `role` (`resource`, `value`,
`connection` or `unknown`), `type`, `literal`/`link` acceptance where declared
(`null` = backend-owned), `choices` (`{evidence, values, multiselect}` where
evidence is `closed`, `listing`, `unavailable` or `unverified` for partial maps,
plus `provider` `declared`/`remote` and its `route`), `resource`
(`{media, upload, root, provider, route?}`), primitive `constraints`, `section`,
`lazy` and `display`. Only upload or `image_folder` facts make a COMBO a file
resource; its options are listing evidence, not an accepted domain. A `remote`
route alone is a generic option provider (choices may be integers): its choices are
listing evidence for a value input, with no filename check or transfer. Dynamic
combo selectors are value widgets. A known image resource owns the image editor
whatever its recorded spelling; the LoadImage class/extension rule applies only
without declarations. `resourceReference` is the one reading of a reference, exactly
as upstream `folder_paths.annotated_filepath`: only `[output]`, `[input]` and `[temp]`
suffixes are annotations, removed by their fixed upstream lengths; other bracket
text stays in the name. Descriptor `current` and `fromOutput` and resource checks
use it, while `currentValue` keeps the raw bytes. An unannotated reference names
the input root. Image descriptors expose `currentRoot` (`input`, `output` or `temp`);
`fromOutput` remains its compatibility facade.

Resource identity is source + root + raw relative name; the content hash and source
incarnation are separate facts. `RESOURCE_ROOTS`/`isResourceRoot` in
src/parameters.mjs name the stock roots for every layer. Output entries keep the
inventory, extraction and judgment owner; input and temp references are root-keyed
byte-cache rows of the same entry table (`resourceCacheGet/Put`, with the input
facades unchanged), never extracted or listed as outputs. Ingest single-flight,
cache lookup, provisional dimensions head reads (`entryDims`/`entryDimsPut(..., kind)`),
revalidation debounce and stamp checks are keyed by root
(`scheduleRevalidate(..., { kind })`; `{ input: true }` still means input). Every
root derives content dimensions from the exact hashed bytes. Hash binding retires
provisional entry columns; hashed entries never fall back to them or accept head
writes. Genuine same-byte first-hash geometry is preserved by exact-byte derivation,
not inferred from a previously null hash. Same-hash writes without new dimension
evidence retain established content facts. Referenced roots can enrich dimensions
for output aliases (including the same collection/name), publishing through the
ordinary metadata channel without extracting referenced content or listing it as output.
`resourceCachePut(host,name,kind,hash,stamp,size,dims)` adds evidence after the existing
positional arguments; hash-only callers remain legal but cannot certify provisional geometry.
Unknown roots are rejected at the byte routes, ingest, inspection and the plugin content
port. A folder source's files remain its input listing; it has no temp root.
Variations inspection accepts all three roots, so a temp current compares with temp
bytes. The client's single side codec (`resourceSource`/`parseResourceSource` in
client/js/entry-url.mjs) keeps the existing `<host>`/`input:<host>` spellings and
adds `temp:<host>`; the /diff URL protocol is unchanged. Details discovery
(`nodeImages`/`imageReference` in client-solid/store/fields.js) reads references
through `resourceReference`, keeps the LoadImage-class/extension eligibility (metadata
has no backend declarations), and addresses images, focus links, zoom keys
(`<root>:<host>:<file>`, input keys unchanged) and viewer selection by root + file.
`workbench.pickInput` accepts an additive `root`.
The editor, the shared compiler and final graph validation all derive the contract
from the same schema evidence; final validation uses the declaration selected by
the mutated graph's dynamic branches. Closed choices reject undeclared values;
resource values must be root-relative references with an optional
` [input]`/` [output]`/` [temp]` annotation. File existence and custom
`VALIDATE_INPUTS` rules remain the backend's authority.
`kind` retains the legacy editor kind where eligible and
otherwise follows `valueKind`; `legacyEditable` identifies that compatibility
projection, not future all-type support.

The existing `params`, `stringParams`, `enumParams` and `textParams` arrays are
derived from that sequence, retaining their previous shapes, exclusions and order.
`catalogueParams` still flattens only those legacy arrays for compatibility.
The editor and typed Run use the complete sequence. Compatibility aliases retain legacy array
order before newly admitted inputs; canonical IDs address every occurrence.
All rows start off. One catalogue/strategy projection registers every recorded input
in the private recipe. Numeric/image/text/string-enum cards retain their existing
treatment. Typed booleans/options use exact typed choices, retaining JSON string
quotes so `0` and `"0"` stay distinct. Null, arrays, objects,
wrappers and unknown values use ordered whole JSON candidate fields. One candidate
is one assignment, never an implicit element permutation. Connection candidates
choose existing graph nodes and raw nonnegative output slot text, with known
port labels/types where available and honest unknown-compatibility help otherwise.
Zero candidates and incomplete JSON/slots are invalid and cannot enqueue. Raw text,
ordering, typed picks, Files and manual naming survive off/re-add unchanged.
`cloneJsonValue` and `sameJsonValue` supply strict JSON-only snapshot/equality
primitives: scalar types, array/object kinds and array order differ; record key
order does not. Non-data/accessor/sparse/cyclic/native values (including Files)
reject without serialization. Native Files stay in the existing private image
lane. BigInt represents exact unsafe integer tokens; safe integers compare equally
across Number/BigInt. No helper repairs a previously rounded Number.

The opt-in `parseExactJson`/`stringifyExactJson` boundary uses native reviver
`context.source` and temporary `JSON.rawJSON` serialization of BigInt to numeric
tokens. Ordinary safe numbers stay Numbers. Already-unsafe integer Numbers reject
at serialization rather than inventing lost digits. RawJSON objects cannot enter
captured data; ordinary objects with a `rawJSON` property are ordinary data.
The extractor's separate original graph result is exact, including nested comment
envelopes; display/storage metadata keeps its ordinary-number contract. Variations
probe, Run request/result consumers and Comfy enqueue share the codec. Generic API
JSON behavior remains unchanged by default. Browsers missing native reviver source
support fail closed with an instruction to update, never rounded numeric data.

The pure `compile.mjs` owner compiles discrete candidates in existing `imageParams`:
bool/null, exact numeric, whole object/array and connections, alongside old strings.
Candidate elements never multiply. Non-connection raw array candidates use the
stock array wrapper; explicit wrapper objects stay intact. Compile before count so
equivalent raw-array/wrapper candidates share one identity. `compileDiscreteAxes`
deduplicates normalized whole assignments with typed deep equality, preserving
the first occurrence and caller data. The generic `permutationPlan` and
`generatePermutations` preserve their supplied sequence's order and multiplicity;
they exclude only complete current tuples. Typed Run uses the compiler before
that same kernel, as does the all-parameter editor before preview and Run.
No per-kind duplicate exception or second generator exists. Integer
ranges use exact arithmetic; floating ranges retain existing quantization and caps.
Current exclusion follows the generated endpoint, including the existing rounded
last step, so preview count and actual submitted tuples cannot disagree there.

The backing's address cache retains one successfully acquired raw node catalogue
for 60 seconds and its latest normalized schema view. Variations and workflow telemetry pass their graph
to `objectInfo({ graph })`: only its distinct class definitions enter the same
aggregate 100000-entry/depth 32 atomic expansion limits. A failed unrelated or
full-catalogue view cannot poison a subsequent graph view or force another fetch.
Changing graph classes replaces the latest view rather than growing a scope cache;
omitting graph preserves full-catalogue inspection. Requested views retain input
declarations, typed options, output slots/names/list flags and dynamic-combo/group
declarations. Failed acquisition/expansion keeps all maps unavailable with its
reason; Run reports unavailable node information before enqueue instead of
misdiagnosing a missing output. Probe still discovers recorded parameters without
schema. Failed or cancelled acquisitions are not cached and cannot evict another
consumer's concurrent successful acquisition. Workflow observations bind their captured graph/prompt and cannot publish
after that prompt retires. Probe adds graph-local
`nodes` with known outputs or null. Final graphs validate known slot bounds, stock
type/union overlap and primitive/enum/min/max constraints before enqueue. Unknown
custom validators/ports remain unknown, with backend partial/uncertain semantics
authoritative. Lazy closure and producer pruning stay unchanged. Malformed numeric
slot pairs reject without becoming literal fallbacks; other unmodified custom
arrays retain unknown encoding/backend validation, preserving legacy Run behavior.
Stock-source characterization
is not universal execution proof: validation unwraps array/curve wrappers, but a
link-shaped array after unwrapping also matches that stock runtime link predicate.

Expected deep writes are independent clones, checked after final naming/pruning.
Final graph preparation and write-proof checks run per job immediately before its
submission; admission projections do not retain all final prompts. Producer identity is captured
from the original graph before any parameter mutation and never rediscovered from
the changed prefix. An explicitly selected output `filename_prefix` supplies that
output's base name: `chosen` with manual `v_` / `_s` becomes `v_chosen_s`.
Without a selected prefix, the producer retains the source-image-stem behavior;
the fallback still wraps each output's own base. Dependency outputs survive only
through the existing closure, keep their existing affix policy and receive exact
selected assignments. Unrelated output operations still reject if pruning removes
their carriers; selecting one never keeps an extra output job alive.

`composeOutputName` owns directory/base/affix composition for both graph writers;
`variationOutputName` applies shared manual-token and separate automatic projection
for preview and Run. Probe's `outputNaming` and additive `outputNamingTargets`
carry stable node/parameter IDs, original directory and fallback source stem.
Explicit candidates require text and retain the original directory exactly; invalid
paths or candidates requiring truncation reject the affected job before submission,
without sanitizing or dropping path text. Root empty and whitespace candidates remain
exact during preliminary validation. Every final composed output name, after manual
affixes and automatic naming, must pass `isCreatedEntryPath`: the shared relative
address grammar plus rejection of control characters. Listed resource names
still retain their exact control characters. An empty
candidate is allowed only when its final composition is valid. Invalid final names
reject that job before submission, including names from the unselected/fallback paths;
earlier jobs may already have been sent.
Compositional proof binds the actual candidate, parameter ID, stable node ID
and final composed write. It does not pretend the raw candidate equals the final
name, certify a lost candidate or create proof for pruned operations.

`automaticNaming` derives tokens only for distinct surviving values that actually
vary, after current-tuple exclusion and duplicate equivalence. Repeated direct
discrete inputs are checked for distinct surviving values even when their endpoints
match; numeric ranges use monotone endpoints rather than enumeration. It never edits raw
Prefix/Suffix. Additive request `automaticNaming:true` appends the projection using
the shared token formatter/writer; omission keeps legacy behavior. Fixed values
add no automatic token. Every UI request enables the shared projection, never
rewriting manual Prefix/Suffix text or inserted tokens. Final native/staging
all-type proof remains a separate downstream gate.

All recorded variation kinds use those same IDs: `<nodeId>.<input>`
(for example `76.image`, `81.image`, `20.strength_model`, `92:109.text`); segments
are percent-encoded when needed, including literal dots. Class names and custom
titles are display/schema metadata, never identity. One complete graph walk
creates singleton descriptors and rejects duplicate or unresolved locations;
probe and Run derive their editable projections from that catalogue. The editor rejects duplicates before
seeding any rows, and every row controls exactly its own node/input. Numeric
siblings are independent sliders, with independent currents and proof. Slider
tuning still uses the class/input schema key. Readable labels combine title/class
and raw input, adding node identity when repeated; the complete canonical
label, e.g. `Load Image #76 · image`, remains in the tooltip and checkbox description.
One shared parameter-row shell owns checkbox/name/current/context alignment for
numeric, image, enum, text and candidate rows. Unadded inputs occupy compact catalogue
rows with exact current context and an Add action. Added numeric cards reveal
labelled From/To/Step and Range/Value editors. Exact integer text uses the native
codec before any Number conversion. Sliders are omitted for unsafe values, bounds
or increments,
not replaced with rounded approximations. Step actions explicitly
halve/double the increment, while thumb arrow keys retain fine nudging. Numeric
field writes and release snapping are immediate: the slider integration disables
animated placement, whose native tap-transition state would reject the next
physical gesture after an otherwise finished edit. Current
enum options say “Current”, and batch numeric controls describe offsets from each
image's current value. Active cards retain canonical registry/input ordering,
independent of the order they were added.

The Variations dialog root constrains every layout descendant to a shrinkable,
bounded inline allocation, including its modal shell; individual component class
names do not opt into containment. Flexible grid tracks use zero-minimum tracks.
The shared `SingleLineText` component owns single-line display truncation and its
full-value native tooltip, including labels, current values, options, captions and
numeric readouts. Consumers provide presentation and callbacks, not a second
truncation/tooltip implementation. Literal native editors retain their full raw
values; multiline/help text wraps within its allocation.
The dialog owns three bounded tracks: unadded catalogue on the left, enabled cards
in the center, fixed summary on the right. The first two scroll vertically and
independently; the filter only affects unadded catalogue rows. Add/remove transfers
focus through public child ports without querying child DOM. Below usable control
minima a bounded inner horizontal scroller retains all three tracks, with focused
controls revealed rather than hidden or replaced with tabs. Ordinary desktop
widths need no horizontal scroll.
Native programmatic focus and Tab reveal controls through their scroll ancestors;
generic focus handlers capture state only, never scroll on pointer/window refocus.
Sidebar rows are a `minmax(0, 1fr)` body,
an intrinsic bounded message lane and Run in the final row. The body owns vertical
scrolling for the big count, wrapping factor breakdown, naming fields and example;
its children retain intrinsic content height. Results, preflight errors and
recovery notices sit directly above Run, capped at the lesser of 40% of the sidebar
or eight text lines, scrolling internally when long. Content cannot resize the
dialog or push Run outside it. The big count keeps its natural font line box.
Presentation overflow never changes recipe state or Run admission.
The big number has a small breakdown of each contributing axis and the unchanged
tuple exclusion. The fixed sidebar's body makes its complete explanation reachable
even when a short viewport cannot show all of the count/naming content at once.
The editor owns this projection using the same typed
axis kernel as Run, not a second product calculation in the view. Checking images,
multi-target estimates and unsafe integer precision are explicitly provisional;
invalid enabled Step/template/empty selections do not display a default-backed
valid total. Large totals use a bounded readable notation with the full approximate
value available in their tooltip. Existing engine limits and Run admission remain.
Prefix and Suffix have associated labels. A keyboard-native “Insert parameter”
selector inserts exact canonical IDs at the last naming caret (Suffix by default).
Row labels exclusively toggle their associated enable checkbox; insertion does
not share that label's pointer event. A representative first-output example uses
the same shared `variationOutputName` projection and composition writer as Run,
including the folded unselected source stem. Probe supplies stable target identity,
directory and source stem, including
the wrap-all fallback's first output. The example equals its written `filename_prefix`
for the sampled tuple and resolved image names; pending uploads are explicitly
provisional. Upload collision receipts and ComfyUI's appended output counter are
not predicted. Run is replaced by “Queuing…” status in the same final sidebar
slot during preparation and submission. Retained recipes display Prefix/Suffix as
text and omit Run; New recipe remains their explicit recovery action. The halve
step action is omitted at its minimum increment. The polite result reports
“Queued N of N jobs”, with kept-edit reasons
in neutral text and actual failures in the error role's color.
The native input popup uses the shared environment-pure viewport placement owner
(`client-solid/lib/popover-placement.js`), preferring the side with more room and
clamping horizontal position and available height. The picker reads its own
trigger and receives preferred-size/application capabilities from its child;
neither component reads the other's DOM. Passive ancestor-scroll and resize
notifications coalesce into one animation frame and are removed on close or
suspension. Popup/list resizing cannot schedule placement, and placement never
writes scroll position. The preferred size reads only allocated toolbar/footer
bands and the square-grid request. The ComfyUI and Pexels count is exact,
tabular and single-line; count, search and activity/error text keep their slots
across content changes. Full text remains in the status content and its tooltip.
Narrow layouts shorten text without displacing the feed controls. Selection
does not request placement, and neither it nor transient status changes tile
geometry. Suspension retains geometry and widget identity while interaction
waits for the resumed placement frame. The list consumes its bounded viewport. The popup is inert until
its placement-ready class is committed; its own lifetime gates both first focus
and retained focus/caret restoration until then. Popup readiness, thumbnail decode
visibility and unavailable current markers use shared class bindings; measured
geometry stays inline. User template labels and selection summaries use the
foreground token, as do the available Discard recipe and image-add actions.

Naming tokens use those exact IDs (`_{76.image}_{81.image}`), through the same
codec/parser. Unknown/unbalanced placeholder syntax remains editable but rejects
Run before any enqueue with an actionable naming error. Existing `{Class.input}`, custom-title/class label tokens
and `{image}` are compatibility aliases for the first carrier in catalogue
order; `{image}` selects the first image descriptor even if only a later image
varies. Explicit IDs are required to address siblings independently. Variation
drafts and parameter choices are session-private and are not persisted, so
there are no saved legacy parameter keys to migrate.

Text values (including string candidates) use one synchronous, pure `textName`
formatter in automatic naming and manual Prefix/Suffix tokens: `<clean10>~<hash6>`.
For `clean10`, replace each run outside ASCII letters, digits, `.` and `-` with
one `_`, trim leading/trailing `_` and `.`, then take the first 10 characters
(or `text` if empty). `hash6` is the first six lowercase hex digits of SHA-256
over the exact full original UTF-8 text, before cleaning. Preview and Run use
the same formatter. Numeric, boolean and closed-list enum labels keep their
existing formatting; explicit output-prefix candidates are not text tokens and
remain exact. Graph values and lineage retain the original text.

Every resolved naming-token value is bounded to **40 UTF-8 bytes**, for every
parameter kind. Image tokens first remove the filename's last extension:
`dragon.png` becomes `dragon`. Longer values fold deterministically to a head
of at most 19 bytes, `~`, and a tail of at most 20 bytes, without splitting a
Unicode code point. Short non-text values and ordinary numeric formatting stay unchanged.
The bound applies only to naming substitutions: graph values, image upload names,
raw recipe text and lineage metadata remain exact. Keeping the tail retains the
newest counters and distinguishes long names with a shared head and different tails;
folding is not a collision-proof encoding of arbitrary strings.

`outputName({prefix,sourceStem,suffix,budget})` in the shared pure module owns
both server paths and the client example. Both paths use a conservative **200-byte**
assembled prefix budget, below filesystem NAME_MAX (255 bytes) with 15 bytes
reserved for ComfyUI's counter and extension. The directory is separate. Prefix
and suffix are preserved in full after token expansion. Only the source stem is
middle-folded into the remaining bytes, or omitted if the affixes exactly fill the
budget. For an unselected base, naming-length rejection occurs only when expanded
affixes alone exceed
the budget, with actual byte lengths, for example “Prefix and suffix are 210 bytes;
the limit is 200 bytes.” Literal template text is never silently shortened. Recursive
image-token lineage cannot grow through tokens beyond their shared 40-byte bound.

Run/button/handle input enters `variations.run` and the owner's requestRun. A private
ticket captures all editable values/targets/revision/close generation before IO.
It also captures the existing image-inspection cohort before awaits and freezes
that cohort's settled evidence for every compilation of this Run. Later path
removal/readdition or reinspection cannot change the captured graph values;
actual upload receipts remain the authority for uploaded names.
The compiler builds the immutable request and validates exhaustive raw dispositions
with its consumption bindings in the same read/encode operation. Captured target
plans carry the producer operation identities.
Each captured leaf/map entry is active or retained; unknown or overlapping
classification rejects before effects. Source-independent handles/broker retain opening metadata
and owner capabilities only. Running/pending-decision input is busy. Clean metadata
settling during a Run cannot strand captured submitted work. Newer/edit-and-revert
revisions and pending decisions still prevent accepting that revision as sent.
Disabled and dormant values remain unchanged in the open draft, not unsubmitted
graph operations. Each dialog mount owns one draft for its captured targets;
closing disposes it and every new opening starts with fresh defaults. A fully
successful Run closes after its result message. Partial, failed or uncertain Runs
leave the entire draft unchanged with result text and no automatic retry.

Opening/probe/Run retain an `Origin:{source,address,kind,incarnation}`; pin and
refresh attribute revisions are not operation identity. Probe optionally accepts
expected origin in `?origin=<JSON>` and returns `context:{origin,graphHash}`. Each
target is prepared before uploads. A new effect cannot acquire a replacement source
under the same ID; version2 Run compares captured origin and graph hash at entry,
then fences source lifetime throughout unsent enqueues. Shutdown retires operation
admission before backing IO. Already uploaded bytes/accepted jobs are not deleted
or automatically retried.

The engine epoch namespaces source delivery, arrival sequences and activity
revisions only, never operation identity. An open Variations dialog survives an
engine restart on the same state with its raw edits and native Files intact.
Editor catalogue leases are durable SQLite pins; inspection/upload evidence is
origin-bound hashes and receipts, not dead-engine tokens. A new explicit Run
acquires fresh history/execution authority. In-flight effects are never replayed.
Origins saved before this upgrade still contain epoch and are not current; saved
runs continue to open through their stored address/kind without rewriting history.
Detecting a different ComfyUI server at the same address remains unsupported.

All stale-source paths share one single-line message in the existing feedback
area: `<source> was removed or changed since Variations opened. Nothing more was
sent; reopen Variations to continue. Your edits are kept until you close.` A
changed Run destination names that destination through the same message.

Input-list GET and multipart upload optionally carry `X-Kosmozoo-Origin:<JSON>`.
The engine captures the registry token/address before awaits, checks expected
origin before IO and lifetime after IO. Modern input reads return `{files,origin}`;
modern uploads return `{name,origin}` with a validated real returned name. Retired
upload contexts report412, including actual completed old-origin upload detail
when applicable, rather than authorizing follow-ups or inventing a conflict.
Legacy callers retain the input array/`{name}` shapes. Local-file runs across different
physical backends reject before writes; aliases sharing one backend retain separate
target identities and matched upload-resource provenance.

Run requires `acknowledgement:{version:2,runId,requestId}` and captured source/graph
context. Missing or invalid acknowledgement/context and version1 requests reject
before enqueue. The response echoes correlation, matched context, `target:{id,host,filename}`
and complete indexed `accepted:[{index,promptId,applied:{ranges:[],imageParams:[]},
selections:{ranges:[],imageParams:[]},naming:[]}]`. UUIDs use native Web Crypto entropy on the
existing HTTP LAN origin; they are correlation, not retry/idempotency keys.
The request-derived immutable target plan records operation IDs and explicit
apply/off/absent-relative-numeric dispositions. Heterogeneous relative numeric
absence is the documented exclusion; other positive missing carriers reject.
The client captures all target plans before dispatch; the engine returns its
effective `operations` alongside the envelope. The existing v2 correlation and
context bind each target request; exact final write coverage, never a digest or
count alone, proves its acceptance.

Every Comfy backing enqueue builds its outgoing prompt through `freshSubmissionGraph`: clone the graph and remove only each node descriptor's execution-only `is_changed`, preserving inputs (including `inputs.is_changed`), all other fields and envelope lineage without cache-busting.

Variation narrowing keeps the producer's complete transitive input-link closure (including every lazy input), removes only output-class nodes outside it, leaves non-output nodes untouched, and rejects dangling links before enqueue.

Naming proof uses only the exact node IDs returned by the naming writer; no writes means no naming acknowledgement.

Effect-free planning/admission checks the workload before saved-run materialization;
receipt-backed target preparation must match its admitted count. Enabled-empty axes
and missing template values fail compilation/admission. Shared naming-base and
invariant-link checks run before the send loop: unresolved naming tokens, literal
affixes alone over the byte budget and invariant link errors reject the target
before it enqueues anything. These checks are not an all-final-prompts barrier.
The engine then prepares each job with the actual mutation, narrowing and naming
writers immediately before submission, checking final names, links, compatibility
and independent surviving-write proof. The same-origin, untouched recorded-input
exception still applies; arbitrary backend validation remains unknown. Expanded
affix overflow or a pruned/overwritten active assignment rejects that job. Its error
is retained and the saved-run journal records it as skipped/unsent; earlier jobs may
already have been sent, and later jobs can continue. Durable effects distinguish
confirmed, partial and uncertain acceptance, with no automatic replay.
The shared naming writer preserves affixes by construction; no separate
after-the-fact start/end check can turn legitimate source-stem folding into rejection.
Actual surviving carrier assignments and recognized naming writes certify positive
use on confirmed accepted prompts. The same typed axis kernel owns count/generation
and off-selection exclusion proof. Tuple identity is per field, never delimiter
serialization; count does not allocate the Cartesian product. True/inert/missing
choices and ambiguous carriers receive no invented proof. The owner validates every
target/context/correlation, safe positive complete counts, explicit empty errors,
unique indexes/prompt IDs and **exact** requested operation coverage before any
checkpoint. Subset naming, selection or applied receipts reject. After every target
fully accepts the captured plan, the same recipe revision/current origins and no
pending decision permit one atomic checkpoint of the entire captured recipe.
Off never claims its dormant values executed: they remain recoverable settings,
including disabled raw text, enum picks, substitutions and native Files. Dirty
means recipe changes since that checkpoint. Newer/edit-and-revert work remains
protected as a whole, with no partial baseline advancement. Editor text
and File references/order are never normalized/replaced. Enqueue node-error partial
acceptance or malformed success provides no complete proof or automatic resubmit.

Queued counts, validated proof, adoption, remaining work and close eligibility are
separate owner outcomes. The result explains when queued work cannot consume the
draft. Clean acknowledged work can close manually without discard and use the
existing three-second auto-close through the same ordinary leave guard. Private
close generation/owner/revision/decision/ticket checks fence firing and future timer
creation after Keep editing/manual leave/edits/new Run/disposal. Source/folder/filter/
Back/Forward browsing retains the modal and captured targets.

Each Variations text field is one literal template. Line breaks, blank paragraphs,
indentation and surrounding whitespace are retained in every submitted value;
formatting never creates extra variation axes. Only explicit `{{label}}` inputs
expand a whole-template Cartesian product, with the same expansion used for the
displayed count and Run payload. Missing referenced values visibly invalidate the
preview and reject Run before effects;
clearing the field yields one empty string. Unchanged multiline text still matches
the exact current permutation and is excluded normally.
Label dictionaries contain explicit own entries only, through the same shared
lookup in controls, compilation and expansion. Prototype-named labels remain
valid when configured; inherited object properties never supply alternatives or
make an unconfigured axis executable.

## 3. Judgment model

| Concept | Meaning | Persistence |
|---|---|---|
| `vote` up/down | decision signal about project fitness | `entry` column, per (collection, name) |
| `favorite` | interesting in itself, independent of fit | same |
| `bookmark` | return to this image later, independent of favorite | same |
| `hidden` | delete fallback on hosts that can't delete | `entry` column, per (collection, name) |

- Down-vote **hides by default**; the coupling is the
  `core.judgment.downvoteHides` setting.
- "Show thumbed-down" is a temporary reveal, never a data deletion.
- Notes: `pos` / `neg` free text, debounced autosave; defaults are
  deep-pruned (a field set to its default is stored as absent).
- Core judgment record stays small: notes, vote, favorite, bookmark. Plugin fields
  live in the entry's `plugin_fields` JSON, namespaced `plugins.<name>`.
- The card action row uses an icon-only download control and a sky-blue
  bookmark toggle between star and download. Existing favorites never become
  bookmarks automatically. All judgment intents (button, bulk, keyboard, or
  programmatic) share one entry-ID handler. Optimistic state, serialization,
  confirmation, read protection, and rollback are shared, not per control.
  Note edits carry their original entry ID and merge signs in the handler.
- One card-state derivation supplies active control flags and presentation
  tokens. Border treatment is favorite (orange), else bookmark (sky blue),
  else vote; current retains that color or supplies white when untreated.
  Card and rail consume the same color token. The tick has no judgment-specific
  color logic. Border and inset-shadow geometry exist in every state; only
  colors change. Non-current shadow blends into the background; current shadow
  follows the treatment. Decoration never changes card height.

## 4. Knowledge harvest (from the outgoing implementation)

Non-obvious behaviour the rewrite must not rediscover one bug at a time.

| # | Lesson | Outgoing evidence |
|---|---|---|
| 1 | Navigation needs a load-generation guard | `index.html:2302`, `2312` |
| 2 | Outgoing view state must be written back before the incoming view is read | `index.html:2402` |
| 3 | Cover the swap: hold the outgoing frame until the incoming image loads | `index.html:2287–2300`, `2326` |
| 4 | Derived state must never persist over its source | charter invariant 1 |
| 5 | List progress needed three independent mechanisms (sentinel, scroll safety net, programmatic restore) only because sizes were unknown at render; with size-before-render (ARCHITECTURE.md) a deep jump is one `scrollToIndex` and the safety net is gone | charter, list engine |
| 6 | Unload by `removeAttribute('src')` — aborts the fetch and releases decoded bytes | `index.html:1442` |
| 7 | Never cache a `null` detection — a transient failure would poison that image permanently | `index.html:2966–2971` |
| 8 | Scraper politeness set: single-flight, 100 ms gaps, backoff capped 30 s, HTTP 404 ⇒ permanent, two-tier queue with on-screen priority, pause gate — restored in the prefetch (per-collection backoff; `want` promotes in both passes) | `server.py:810–890` |
| 9 | Graph inputs arrive as arrays when they are links — scalar probes must filter | `server.py:493–501` |
| 10 | Prompt-text walk: ≤8 hops, `zeroout` on the path ⇒ empty string | `server.py:466–481` |
| 11 | PNG text chunks: stop at first `IDAT`, cap at 256 KB | `server.py:703–748` |
| 12 | Guides persist globally, not per-image | `kosmozoo.guides.v1` |
| 13 | Judgment entries prune only when fully empty; a field set to its default is stored as absent — restored (`judgmentPatch` deep-prunes) | `server.py:756–778` |
| 14 | Manual image retry must cache-bust, or a partial cached response is reused | `index.html:1427–1438` |
| 15 | ~20 ComfyUI `class_type` probes are empirical field data, not architecture — port them verbatim | `server.py:516–683` |

## 5. Boundaries

- The engine is native ESM on Deno; the only engine dependency is
  `jsr:@db/sqlite@0.13.0`.
- The client is **built**: Solid JSX compiled by
  `deno run --frozen --cached-only --allow-all build.mjs` (Babel +
  `babel-preset-solid` from locked npm packages, no Vite) from `client-solid/` into
  `client-solid-dist/`; framework-free modules stay in `client/js/`.
  Solid, the virtualizer, and noUiSlider (ESM) are vendored dists with
  vendor-time path rewrites and the `process.env.NODE_ENV` substitution
  (no bundler, no `process` in the browser); after `deno task deps`, run
  `deno task vendor` to regenerate files and `client/vendor/CHECKSUMS` from
  the locked npm cache, offline. `dev/vendor-browser.mjs` owns the file/transform
  inventory; `tests/t_vendor_pristine.mjs` checks hashes and the complete file set.
- Source/Docker native SQLite selection remains the explicit system library.
  The Linux executable selects its included, pinned library before importing
  the engine graph; a valid explicit `DENO_SQLITE_PATH` is retained. Invalid/
  empty overrides and `DENO_SQLITE_LOCAL=1` fail without a download fallback.
  Deno's included-native loader materializes the bytes beneath its actual temp
  parent, which must be writable and permit executable mappings.
- `feedback.json` is a portable judgment document, generated on demand per
  collection (`/api/collections/<id>/feedback.json`) — sqlite is canonical.
- Packaged runs are the [Linux executable](executable.md) and
  [production container image](container.md), with complete built UI, native
  SQLite and persistent state/cache; development stays one `deno run` away.
- No ML runtime, model weights, or Python anywhere in core. Specialized
  capabilities live behind a plugin/service boundary.
- Security deliberately deferred: no auth, no sandbox, no capability model.

Run `deno task deps` to acquire the frozen engine, plugin, compiler, browser and unit-test
graph into `DENO_DIR` before offline builds or tests (`--frozen --cached-only`).
Module dependencies come only from npm/jsr registries, with exact direct versions
in `deno.json` and transitive integrity in `deno.lock`; HTTP module imports are
forbidden by `tests/t_dependency_sources.mjs`. Only `deno task deps:update` may
deliberately update the lock, whose diff must be reviewed.

The staged-tree pre-commit hook, browser runner, Docker builder and publication
builder all use that same acquisition task before frozen, cached-only execution.
The canonical browser qualification runner prepares candidate dependencies and
assets once, then mounts the prepared `DENO_DIR` readonly in scenario engines
and fakes. `--deno-cache` (or compatibility `E2E_DENO_DIR`) optionally supplies a
reusable caller-owned disk-backed candidate cache, populated during preparation
and preserved on cleanup. Distinct explicit baseline trees retain separate
builds/caches. See [browser qualification](../tests/e2e/README.md).
`deno task test` prepares the graph before running cached-only tests; `setup`
requires an already prepared cache. Cached-only restricts module acquisition,
not application HTTP traffic or native/toolchain input handling.

## 6. Storage (hash identity + sqlite + JSON documents)

Identity is content hash (SHA-256). `collection:name` is an address, not
an identity.

### Settings publication and write receipts

The client keeps optimistic source memory, preferences, key bindings and view
geometry immediate. A shared per-namespace mutation lane snapshots patches and
tracks desired field revisions separately from confirmed values. Failures return
`{ok:false,error}` with the original transport error and one sticky, named "not
saved" status explaining that the local choice is session-only and repeating the
change retries it. Latest-revision acknowledgements clear only their own failed
status; stale replies never replace newer edits. Failed debounced crops stay dirty
for the next explicit view edit/flush. Key reset reads are generation-fenced and
must succeed before resetting the local keymap; a reset saves one multi-key patch.
Source membership/flags and the server-owned delete policy remain confirmation-first.
Failed source adds retain form inputs, and failed removes retain membership.

Settings reads expose only the last successfully persisted document. `set`,
`patch` and synchronous whole-document `update` mutations queue in batches;
each operation prepares an isolated candidate, so a throwing or unencodable
operation cannot leak partial edits into its siblings. Patch inputs are copied
at admission. A successful physical write publishes the batch and acknowledges
its valid operations; failure rejects them and leaves committed settings intact.
Delete-policy notification follows successful publication.

The per-path serialized writer gives callers coalesced into one pending batch
the same physical-write receipt. In-flight batches are separate from later work.
`flush()` captures the latest requested batch frontier, including serialization
behind earlier batches; Settings also includes queued mutations not yet handed
to the writer. A failed latest batch remains observable until superseded by a
newer batch. A later successful batch permits flush to succeed without changing
earlier rejected receipts. This is not an aggregate of historical failures.

### State location

State dir resolution: `KOZMOZOO_STATE` if set, else
`$XDG_STATE_HOME/kosmozoo` (default `~/.local/state/kosmozoo`) — the repo
working tree is never a state dir. Env overrides: `KOZMOZOO_PORT` (default
2084), `KOZMOZOO_BIND`, `KOZMOZOO_HOSTS` (first-boot seed), `KOZMOZOO_STATE`,
`KOZMOZOO_FEEDBACK` (migration import only), `KOZMOZOO_CACHE`,
`KOZMOZOO_PLUGINS`, `KOZMOZOO_REVALIDATE_MS`.

Fresh state starts with no collections when `KOZMOZOO_HOSTS` is unset or empty.
An explicit comma-separated `name=host[:port]` or `name=folder:/path` list seeds an
empty collection table; existing nonempty collections always take precedence.
There is no separate first-boot marker, so an empty table can be seeded later.
Seeds use the same address normalization and collection validation as API adds;
invalid entries fail startup with a `KOZMOZOO_HOSTS` error before any seed is stored.

One pure bind/port resolver owns startup modes. Desktop app defaults to
`127.0.0.1`; source development, foreground `serve` and Docker to
`0.0.0.0`. Explicit bind/whole-port overrides win; malformed/empty values fail.
Browser destinations normalize loopback/wildcards to localhost and retain an
actually reachable explicitly selected interface (bracketed for IPv6).

New engines acquire an awaited exclusive lock on a stable real-filesystem
`engine.lock` before Store/workers. Private atomic metadata binds readiness to
the held inode and nonce; aliases/host-container path namespaces need not have
the same absolute path. App reuse requires the matching ready endpoint and
refuses copied/unrelated state, legacy/unrelated listeners and explicit override
conflicts without killing, port hopping, reconfiguration or reseeding. The lock
inode is never unlinked. Factories retire resources they acquired on failure;
borrowed test resources stay caller-owned. Normal/failure drainage fences source
admission/streams first, then cancels and drains the shared engine lifetime,
flushes settings, closes Store and releases the lease (bounded shutdown above).

Native browser adapters use stable dedicated provider profiles and safe argv,
outside engine Context/Store/plugins. Firefox native registration is additionally
checked against the requested URI, preventing hostname-only reuse of an old
port. Unavailable/unknown/conflicting native app capability uses the selected-port
ordinary-browser URL with a whitelisted transient Store-owned status notice;
no prefs/registry/profile/lock reset or notice persistence is performed.

### Schema (`metadata.db`, `PRAGMA user_version = 14`, ordered migrations)

Content is what the bytes are; a collection is a namespace of names backed
by a host or folder; an entry is one instance's state in one collection.

Store opens SQLite with `int64: true`. Every prepared read (`get`, `all`,
`value`), including migrations, passes through one numeric-row boundary: safe
INTEGERs are JS Numbers and unsafe INTEGERs throw RangeError before reaching
comparisons, arithmetic, keyset cursors or JSON. SQL TEXT/REAL/NULL values keep
their types; exact graph integers inside JSON TEXT keep their separate codec.
No schema/data migration is needed: stored 64-bit values were already correct.

Integer-column audit (all covered by that boundary when selected):

| # | Table | INTEGER columns |
|---|---|---|
| 1 | `content` | `width`, `height`, `has_workflow`, `ext`, `bytes` |
| 2 | `entry` | `favorite`, `bookmark`, `hidden`, `width`, `height` |
| 3 | `collection` | `pinned`, `auto_refresh` |
| 4 | `variation_run` | `created_at`, `format`, `submitted_count`, `total_count`, `updated_at`, `deleted_at` |
| 5 | `variation_asset` | `bytes`, `complete` (currently write-only) |
| 6 | `variation_effect` | `created_at`, `updated_at` |
| 7 | `variation_lease` | `created_at` |
| 8 | Legacy `metadata`, `images` | `has_workflow`, `nopng`, `ext` |
| 9 | Legacy `files` | `size` |
| 10 | SQL-generated integers | `COUNT(*)`, rowids and PRAGMA numeric fields |

`kv.v` is TEXT, including metadata/history revision counters; SQL increments
cast back to TEXT and the existing Store getters convert to Number. Other
timestamps are REAL. Migration folds copy integers inside SQL, without a JS
round-trip. Direct database fixtures must opt into int64 when asserting large
integer reads; fixture writes do not depend on the read option.

```sql
CREATE TABLE content (
  hash TEXT PRIMARY KEY,          -- sha256 of the bytes
  width INTEGER, height INTEGER,  -- dims, resolved at ingestion
  meta TEXT,                      -- extractor JSON (params, nodes)
  has_workflow INTEGER NOT NULL DEFAULT 0,
  ext INTEGER NOT NULL DEFAULT 0, -- extractor version (staleness lives here)
  bytes INTEGER,
  updated_at REAL NOT NULL
);
CREATE TABLE collection (
  id TEXT PRIMARY KEY,            -- user-facing name ("anton", "fixtures")
  kind TEXT NOT NULL,             -- 'comfy' | 'folder' | 'virtual'
  address TEXT,                   -- host:port | folder:/abs/path | null
  link TEXT,                      -- virtual → backing collection (future)
  created_at REAL NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  auto_refresh INTEGER NOT NULL DEFAULT 0 CHECK (auto_refresh IN (0, 1)),
  incarnation TEXT                -- durable registration UUID
);
CREATE TABLE entry (
  collection TEXT NOT NULL REFERENCES collection(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'output',  -- 'output' | 'input' (comfy dirs)
  hash TEXT REFERENCES content(hash),   -- null until ingested
  stamp TEXT,                           -- opaque source stamp (revalidation)
  state TEXT NOT NULL DEFAULT 'seen',   -- seen | ingested | gone
  vote TEXT, favorite INTEGER, bookmark INTEGER, notes TEXT, hidden INTEGER,
  plugin_fields TEXT,                   -- JSON, namespaced plugins.<name>
  width INTEGER, height INTEGER,        -- dims known before the hash is (dims pass)
  first_seen REAL NOT NULL, last_seen REAL NOT NULL,
  PRIMARY KEY (collection, name, kind)
);
CREATE INDEX entry_by_hash ON entry(hash);
CREATE TABLE node_registry (      -- class_type → {title, inputs}
  class_type TEXT PRIMARY KEY,
  title TEXT, inputs TEXT NOT NULL, updated_at REAL NOT NULL
);
CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);   -- meta_version etc.
```

Migrations are ordered and idempotent. v6→v7 folds `metadata`/`files`/
`images`/`input_cache` into `content`+`entry`, the settings hosts map into
`collection`, the per-host hidden lists onto entries, and drops the old
tables. A separate one-shot import folds `feedback.json` v1 into entry
judgment columns (§Judgments below).
v7→v8 adds the nullable `bookmark` column without changing existing judgments.
v8→v9 transactionally adds the source flag columns, checking existing columns
so a partial/version-write interrupted migration can be retried. Source flags
are canonical SQLite attributes, shared by browsers and retained across restarts;
they are not engine settings or browser convenience storage. Runtime activity
and revision epochs are ephemeral and never persisted.

v9-to-v10 transactionally adds five isolated tables without altering legacy rows:
`variation_run` (immutable raw/sealed snapshots, summary, state and tombstone),
`variation_asset` (verified hash/size/MIME, no byte BLOB), `variation_asset_ref`
(ordered logical resource membership), `variation_effect` (immutable request/digest,
claim and actual receipt) and `variation_lease` (editor/execution pins). The separate
`variations.history.revision` KV key never advances the inventory/metadata cursor.
The migration is retry-safe after its separate version write. Only Store owns SQL.

v10-to-v11 transactionally adds `collection.incarnation TEXT` if absent and
backfills every NULL with a distinct UUID generated in JS. Retrying preserves
already assigned values. Every open (after the legacy fold) assigns a UUID to any
row still without one, e.g. a source added by an older engine on a schema-11
database. New explicit and placeholder inserts supply a UUID;
`INSERT OR IGNORE` preserves an existing registration unchanged.

Schema 13 adds `variation_run_log` and `variation_target`. Store owns the run
header, shared raw recipe and digest, ordered target records, and manifest/effect
correlation. It reuses asset membership, effect claims and editor/execution pins;
new runs do not write legacy snapshot BLOBs. Startup converts eligible sealed
legacy captures one at a time, atomically publishing each run's header and target
records without rewriting its original data or replaying effects. A completed
conversion is idempotent; unconvertible legacy captures use the original BLOB
only for recall, not history execution. The previous engine can still list its
pre-upgrade rows; new-layout runs are not visible to it.

Schema 14 clears only stamps on hashed entry rows, once, across all roots. Older
engines could pair bytes with an unrelated stat; these retained bytes start
unverified and normal revalidation reacquires them. Inventory-only stamps, hashes,
content, feedback, output revisions and archives are preserved. The legacy v7
fold also imports hashed rows with null stamps. Reopening schema 14 preserves
newly read-associated evidence; this is not an application version bump.

Durable bytes live under `<state>/archives/<ab>/<hash>`, distinct from ordinary
cache. The context injects one hash-locked archive capability. Atomic byte writes
precede reference publication; reads verify hashes and reject symlink/nonregular
objects. Failed publication rolls back newly created objects under the same hash
lock only when no reference owns them. Logical candidates/order stay distinct even when bytes deduplicate.
Deleting a run releases only its unpinned references. Last-reference collection
can remove only archive-owned objects. Orphan editor pins are retained rather
than expiring a possibly unsaved draft. Completed tombstones keep replay fencing,
not full deleted configuration bodies.

Store atomically claims a target effect and acquires a fresh request-owned
execution pin. Each completed dispatch releases only its pin, independently of
sibling targets; started/uncertain durable effects continue protecting bytes.
Upload settlement retries the same tombstone collection path. Client release
ownership survives failed DELETEs for coalesced retries on activation/disposal;
transport loss or browser disappearance never authorizes expiry of unsaved drafts.
Startup first marks unfinished effects uncertain, then retires only dead server
execution pins and reuses the same deleted-run retirement predicate. Editor pins,
visible records and started/uncertain effects retain their resources. Context
awaits hash-locked archive collection of durable unreferenced asset rows before
exposing the engine. Collection failure rejects initialization through owned cleanup
and leaves the uncollected rows retryable on later startup; feature registration
remains synchronous and IO-free. Recovery never uploads, enqueues or replays effects.

### Cache (`~/.local/share/kosmozoo/cache/`, override `KOZMOZOO_CACHE`)

Layout `<ab>/<hash>` — extension-less; the mime is sniffed from the bytes
at serve time. Atomic writes only (tmp → rename). Unbounded.

### Ingestion (read → hash → cache → content → entry)

`src/ingest.mjs` is the ONLY module that turns bytes into rows: read from
the backing → SHA-256 → cache (atomic) → content row (+ dims, + extractor
output when the row's `ext` is stale) → entry (`hash`, `stamp`,
`state='ingested'`). The bytes routes are this path running on demand;
revalidation is an `Ingest` method (stale-while-revalidate over every
backing kind).

A full backing read owns the stamp and size evidence for its returned bytes.
Initial acquisition stores that read's stamp or null, never a later stat's stamp.
Revalidation uses stat only to detect a change; a subsequent read supplies its own
stamp. Null means unverified and cannot suppress reacquisition by false equality.
Comfy reads retain response-associated evidence. Folder full reads inspect one
open handle before and after reading it, comparing mtime, ctime, size and byte
length; observed changes return 409 without stamp publication. An expected stamp
must match both observations. A stable read returns its handle's stamp/size even
without inventory. A rename may leave that handle on the old file: its bytes and
stamp remain coherent, and a later named stat detects the replacement. This is
observed filesystem evidence, not a filesystem or remote snapshot guarantee.

Input/temp acquisition captures the named row's hash/stamp (including absence)
before async work. The common Ingest publication boundary checks that version,
the source token and the caller's current predicate immediately before its
synchronous resource-row write. An intervening accepted version cancels obsolete
publication. Direct byte ingestion uses the same fence; output revision/CAS and
expected inventory byte verification retain their existing ownership. Rejected
work may have cached an immutable blob but cannot replace the named resource row.

Cache-hit output acquisition honors the same extractor-version obligation as
new ingestion. Shown-entry metadata reads ask that owner about freshness rather
than treating a known hash as proof. Concurrent callers/content aliases share
parsing and publish once at the current version, fenced by source incarnation
and exact content hash. Prefetch success therefore drains stale cached entries;
later feeds/relists do not requeue them. Dimension-only and input/temp reads
remain non-extracting, and bulk metadata/listing snapshots remain read-only.

`src/backings/mime.mjs` is the shared extension → `{mime, kind}` registry;
`mediaKind(name)` classifies images, videos (mp4/mov/webm) and audio
(flac/mp3/opus/wav). `RENDERABLE` admits the existing image extensions plus
mp4/mov/webm and flac/mp3/opus/wav. The input-folder /
LoadImage list always uses the image-only set derived from this registry.

`metaFromBytes(bytes, name)` owns metadata dispatch for ingestion and cached
graph reads. It returns `[meta, hasWorkflow, graph]`, with the executed API prompt
graph separate from the editor workflow. Hash-only readers select by signature.
PNG text (including APNG `comf` chunks after IDAT), WebP EXIF prefix strings,
QuickTime mdta keys/ilst and iTunes comment envelopes, and Matroska SimpleTags
all produce the same metadata/lineage contract. String values are stored complete,
without display truncation. Version 6 re-extracts previously truncated content
through the existing staleness owner. No ffmpeg/runtime decoder
dependency is introduced.

Audio readers normalize FLAC Vorbis-comment blocks, Ogg Opus `OpusTags` packets
(including continuation across pages), MP3 ID3v2.3/v2.4 `TXXX` frames and WAV
`LIST/INFO/ICMT` JSON comment envelopes through that same dispatcher. ffmpeg/PyAV
preserve named `prompt`, `workflow` and `kz` dictionary keys in FLAC/Opus/MP3.
WAV's ffmpeg INFO writer has a fixed vocabulary and drops those arbitrary keys:
write `comment={"prompt":…, "workflow":…, "kz":…}` to retain them in `ICMT`.
Without embedded metadata a WAV is still listed/playable, with no invented graph.
Current stock ComfyUI SaveAudio writes FLAC/MP3/Opus, not WAV. Readers check record
bounds, skip unsupported ID3 compression/encryption and never search encoded audio
payloads for JSON. Audio uses the same extractor version and complete-string contract.

`Ingest.dims(collection, name, kind="output")` is the pre-ingest half: dims live in a
file's first bytes (PNG IHDR, GIF descriptor, WebP VP8*, JPEG SOF), so a
64 KB ranged head read (`Range: bytes=0-65535`; full-read fallback on a
200-without-206) + `imageDims` stores provisional dimensions on hashless
`entry.width/height` - no hash, cache write or extraction. Known authoritative
dimensions short-circuit. A hash-bound gap reads only that exact hash's cached
bytes; missing or unparseable cached bytes leave dimensions unknown, never read
today's mutable named source to fill an earlier hash. Source lifetime and current
entry hash fence cache completion before publication. If full ingestion wins a
head race, the late head returns current content dimensions or unknown, not its
obsolete measurement. All Store projections enforce the same authority, including
legacy hashed rows with provisional columns. A 404 head read tells
the prefetch the source lost the file, and the prefetch marks the entry
`gone`.

Video dimensions use MP4/MOV video-track `tkhd` display dimensions (including
quarter-turn rotation), or WebM video-track PixelWidth/PixelHeight. A 64KiB head
may miss a trailing moov; full ingestion and browser measurement cover that case.
Metadata writes advance one durable cursor per write. A bounded session-local
change index delivers only changed identities/fields, including content's output
aliases across collections. Absent, invalid, future or older-than-retained cursors
receive the full snapshot (including after restart); equal cursors omit payloads
but still report pending dimension/ingest work. Dimension-only writes never resend
unchanged graph metadata. Delivery history does not change the database schema.
A delta cannot be re-requested by cursor once acknowledged, so a want's reply
carries its names' current state: a reader that had not yet listed an entry when
its change arrived recovers it by demanding that identity. A client session
continues the stream from its first accepted listing's `metaVersion`; the full
snapshot remains only for absent, invalid, future or older-than-retained cursors.
The stream serves the feed; it is never the path of an entry a consumer shows.
Each shown identity (Details' current and its comparison entry) has one direct,
bounded record read (`entries/<name>/meta`), retried with backoff while it is
shown and applied only to the same source session, name and content hash, so
collection size, churn, publication order, delivery fences and the cursor cannot
delay or drop it.
Populated metadata satisfies that consumer immediately; an extracted-but-empty
collection snapshot still requires its own direct read. A negative reply from
that record settles once for the shown content identity, without a polling loop.

The prefetch runs TWO passes over each collection's listing: pass 1 the
dims head reads (10 ms inter-file — size-before-render on a fresh host is
fast), pass 2 the full ingestion above at the existing politeness
(100 ms). Each collection gets its OWN async worker with its own inter-file
delays and backoff — one host's outage never stalls another; a worker's
failure is logged, surfaced as its `lastError` on `/api/prefetch`, and the
worker restarts after the backoff cap. The dims queue drains before
ingestion starts; full foreground `want` promotes in both queues, while dimension
interest only queues dimension reads. Whole-library walking is explicitly low
priority; prio lanes pass high priority to the existing Ingest executor;
per-collection backoff caps at 30 s; 404 ⇒ `entry.state='gone'`
(permanent); the pause gate holds both passes.

### Serve path (cache-first)

`GET /api/collections/<id>/entries/<name>/bytes`: hash → cache hit (serve
+ debounced revalidation) → read-through ingestion → backing proxy as last
resort (with background ingest). A busy ComfyUI host is not a read
outage.

Both entry and hash bytes routes advertise `Accept-Ranges: bytes`. A valid
single `bytes=start-end`, `bytes=start-` or `bytes=-suffix` request returns206
with exact inclusive bytes, Content-Length and Content-Range. Unsatisfiable
ranges return416 with `Content-Range: bytes */<length>`. Malformed, multi-range
or unsupported units are ignored (200). Matching If-None-Match takes precedence
(304); If-Range must match the strong content ETag, otherwise full bytes return.
All original-media responses, including Variations folder previews, carry
`Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`.
SVG still displays as an image, but direct navigation cannot execute contributor
scripts with application-origin authority. Range and validation responses retain
that same policy.
The complete file still goes through hashing/cache before slicing: no streaming
rewrite. Comfy byte reads have a ten-second **idle** deadline, reset by headers
and body progress; a progressing large download has no total ten-second limit.
Bytes requests default to foreground; `?priority=background` keeps off-window
read-through in Ingest's low lane. Invalid priority rejects before acquisition.
All backing read paths (dimensions, bytes and revalidation) share the address gate:
four total reads, at most three background, with a slot retained through complete
body buffering. Foreground takes the next available slot; a queued low single-flight
can be promoted. Cached responses retain the existing validators/revalidation.

### Judgments

Judgments are columns on `entry` (`vote`, `favorite`, `bookmark`, `notes`,
`plugin_fields`) — sqlite is canonical and they are per (collection, name),
so two instances of the same content carry independent judgments. Writes go
through `judgmentPatch` (whitelisted fields, defaults deep-pruned, one
statement). The old hash-keyed `feedback.json` is imported ONCE at first
boot: hash keys fan out to every entry with the hash; a key matching no
entry is recovered via the judgment's `ref` (`<host>:<filename>` — the
entry is created `gone` with the hash set); anything unrecoverable is
counted as dropped and logged. The imported document is copied to
`<path>.v1-backup-<ts>` and never written again. `KOZMOZOO_FEEDBACK` is
honored for that import only.

## 7. Plugin surfaces

Discovery uses the context environment and selects every candidate before calling
registration: `KOZMOZOO_PLUGINS`, then the XDG data plugin directory, then the
module-relative bundled directory. Entries are sorted per tier; the first directory
containing a name owns it. A failed selected plugin does not activate a lower tier.
Repeated tiers and repeated/concurrent loads share one attempt per name per host
lifetime; restart reloads plugins. Module priority remains `.ts`, `.mjs`, `.js`.

The host stages routes, modes and alignments until awaited `register(kz)` succeeds,
then publishes them through the synchronous context construction-time collector
and plugin metadata. Failure discards those contributions and lists an error with
empty capabilities and `hasClient: false`. Client-only plugins remain supported.
Retained registration callbacks throw after settlement. This buffers host-owned
contributions only: trusted plugin settings, file and network effects are not
rolled back, and no sandbox or dynamic router API is implied.

The `kz` object handed to `register(kz)`:

| Call | Kind | Purpose |
|---|---|---|
| `kz.mode(id, def)` | capability | a composition mode (no SPA consumer today) |
| `kz.alignment(id, def)` | capability | an alignment contribution; `needs[].ok` may be a function — evaluated per `/api/plugins` request |
| `kz.route(method, path, handler)` | route | server route under `/api/plugins/<name><path>` |
| `kz.settings.get/set(k, v)` / `.ns()` | persistence | namespaced `plugins.<name>.*` settings |
| `kz.store.getField/setField(collection, name, field, v)` | persistence | plugin fields on the entry's `plugin_fields` |
| `kz.content.bytes(hash)` / `.graph(hash)` / `.bytesForEntry(collection, name)` | data | engine-mediated cache/graph reads |
| `kz.content.imageForEntry(collection, name, kind="output")` | data | typed high-priority Ingest read-through: `{status:200,bytes,hash}` or failure status (including cancelled source retirement); input/output/temp resource roots |
| `kz.content.hash(bytes)` / `.isHash(value)` | data | async lowercase SHA256 of submitted bytes / canonical lowercase SHA256 predicate |
| `kz.results.detection(value)` | codec | validated copy of `{w,h,faces,id?}`; throws TypeError on error/malformed result; preserves geometry/order |
| `kz.judgments.get/set(...)` | data | the core judgment record, per entry (entry columns) |
| `kz.reason(status, error, reason)` | response | the shared `{error, reason}` failure shape |

Underscore accessors are gone: no plugin reaches engine internals. The
variations feature moved to `src/features/variations/` (core feature, not a
plugin); the export plugin was deleted (a generic export returns later on
the entries API). Plugin capabilities have no SPA consumer today (§1).
