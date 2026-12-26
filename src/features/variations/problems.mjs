// Environment-pure failure/evidence contract. Formatting is centralized here;
// transports and catches retain the problem rather than rebuilding its message.
import { MAX_JOBS_PER_IMAGE } from "./limits.mjs";
import { IMAGE_EXTENSIONS } from "../../backings/mime.mjs";
const name = p => p.target?.name ?? "This image";
const label = p => p.parameter?.label ?? p.parameter?.id ?? "This parameter";
const facts = p => p.numbers ?? {};
const cause = p => p.detail || "the operation did not return usable data";
const value = v => typeof v === "bigint" ? String(v) : typeof v === "string" ? JSON.stringify(v) : String(v);
const size = n => n >= 1048576 && n % 1048576 === 0 ? `${n / 1048576} MiB` : `${n}-byte`;
const field = p => `${name(p)}, ${label(p)}${p.field ? `, ${p.field}` : ""}`;
const fieldStatement = (statement, qualifier = "") => ({ subject: field, qualifier, statement });
const imageStatement = statement => ({ subject: name, statement });
const parameterStatement = statement => ({ subject: label, statement });
const candidateQualifier = p => facts(p).candidate ? `candidate ${facts(p).candidate}` : "";
const formats = {
  "pexels-config": p => `Pexels configuration cannot be read${p.path ? ` at ${p.path}` : ""}: ${cause(p)}. Existing settings were not overwritten.`,
  "pexels-name": p => `Name must contain 1 to 60 characters without line breaks or control characters; current length ${facts(p).length} (${cause(p)}).`,
  "pexels-key": p => `API key must be nonempty when replacing it and contain no line breaks or control characters; ${cause(p)}.`,
  "pexels-limit": p => `${facts(p).used} of ${facts(p).limit} Pexels service slots are used.`,
  "pexels-request": p => `Cannot ${p.operation} ${p.source ?? "the Pexels service"}: invalid ${p.field}${p.value !== undefined ? ` ${value(p.value)}` : ""} (${cause(p)}). Current settings and images are kept.`,
  "pexels-removed": p => `${p.source ?? "This Pexels service"} was removed; ${p.what ?? "its photos"} cannot be loaded from it. Images already added to your set are kept.`,
  "pexels-storage": p => `Could not ${p.operation} Pexels service ${p.source ?? ""}: ${cause(p)}. Your draft remains; the saved list was not changed by this attempt.`,
  "pexels-reload": p => `${p.source} was ${p.operation}, but the current service list could not be reloaded: ${cause(p)}.`,
  "pexels-list": p => `Could not read Pexels services: ${cause(p)}.`,
  "pexels-status": p => `Could not check ${p.source}: ${cause(p)}.`,
  "pexels-auth": p => `${p.source} ${p.hasKey ? "rejected the API key" : "needs an API key"} (HTTP ${facts(p).status}); cannot load ${p.what}.`,
  "pexels-rate": p => `${p.source} rate limit reached (HTTP 429) while loading ${p.what}${facts(p).retryAfter !== undefined ? `; it asks to wait ${facts(p).retryAfter} seconds` : ""}.`,
  "pexels-missing": p => `${p.source} no longer has photo ${p.photo} (HTTP 404), or its ID is invalid. It was not added.`,
  "pexels-http": p => `${p.source} failed while loading ${p.what} (HTTP ${facts(p).status}).`,
  "pexels-unreachable": p => p.timeout ? `${p.source} did not answer within ${facts(p).seconds} seconds while loading ${p.what}.` : `${p.source} could not be reached while loading ${p.what}: ${cause(p)}.`,
  "pexels-stalled": p => `${p.source} stopped sending ${p.what} after ${facts(p).received} bytes (${p.timeout ? `no data for ${facts(p).seconds} seconds` : "connection lost"}). Incomplete bytes were not added as an image.`,
  "pexels-size": p => `${p.source}, ${p.what}: reply size ${p.declared ? "" : "at least "}${facts(p).bytes} bytes exceeds the ${size(facts(p).limit)} limit.`,
  "pexels-redirect": p => `${p.source} cannot load ${p.what}: ${cause(p)}.`,
  "pexels-reply": p => `${p.source} returned an unreadable reply for ${p.what}: ${cause(p)}.`,
  "pexels-records": p => `${p.source}, ${p.what}: 0 of ${facts(p).received} photos have usable IDs or image links.`,
  "pexels-browse": p => `Could not browse ${p.source}: ${cause(p)}.`,
  "pexels-photo": p => `${p.source}, photo ${p.photo}: the record has no usable ${p.field}. It was not added.`,
  "pexels-mime": p => `Photo ${p.photo} from ${p.source} is not a supported image (${p.detected}); supported: JPEG, PNG, WebP, GIF, AVIF.`,
  "pexels-binding": p => `Photo ${p.photo} belongs to an older or missing ${p.source} configuration: ${cause(p)}.`,
  "pexels-page": p => `${p.source}: could not load page ${facts(p).page} for ${p.what}: ${cause(p)}. Showing ${facts(p).loaded} photos already loaded; more results are unavailable until Retry succeeds.`,
  "pexels-search": p => `Could not ${p.query ? `search ${p.source} for ${value(p.query)}` : `browse ${p.source}`}: ${cause(p)}. No photos are shown for this ${p.query ? "query" : "listing"}; your image set is unchanged.`,
  "folder-not-directory": p => `${value(p.path)} is not a folder on the engine computer.`,
  "folder-read": p => `Could not import ${value(p.path)}: cannot read ${value(p.failed ?? p.path)} (${cause(p)}). Nothing from this import was added.`,
  "folder-empty": p => `${value(p.path)}: 0 supported images found, including subfolders; ${facts(p).other ?? 0} unsupported files and ${facts(p).links ?? 0} symbolic links were not imported.`,
  "folder-image": p => `${value(p.resource)}${p.parameter ? ` for ${label(p)}` : ""} is not a usable image file: ${cause(p)}.`,
  "folder-not-added": p => `${value(p.path)} was not added: ${cause(p)}. Your current image set is unchanged.`,
  "chooser-failed": p => `Could not open the engine folder chooser: ${cause(p)}.`,
  "chooser-stale": p => `The chosen path ${value(p.path)} was not applied because you edited the field while the chooser was open.`,
  "history-io": p => `Could not ${p.operation ?? "complete the history operation"}${p.resource ? ` ${p.resource}` : ""} in saved Run ${p.runId ?? "(new capture)"}: ${cause(p)}.${p.effects ? ` ${effectMessage(p.effects)}` : " Submission effects are not established by this storage operation."}`,
  "history-id": p => `Cannot ${p.operation ?? "read"} saved Run ${p.runId}: Invalid history Run ID.`,
  "history-record": p => `Saved Run ${p.runId} is unavailable: ${cause(p)}. Current edits are unchanged.`,
  "history-incomplete": p => `Saved Run ${p.runId}: The saved archive is incomplete; ${facts(p).missing} of ${facts(p).total} resources are missing (${p.names.join(", ") || "none listed"}). It cannot be recalled or run yet.`,
  "history-resource": p => `Saved Run ${p.runId}, ${p.resource ?? "requested image"}${p.parameter ? ` for ${label(p)}` : ""}: ${cause(p)}. This resource cannot be used as-is.`,
  "history-conflict": p => `Saved Run ${p.runId ?? "(pending)"}, ${p.operation}: History operation conflict; another operation is active with a different source or snapshot. No duplicate request was admitted.`,
  "history-admission": p => `${name(p)}, saved Run ${p.runId}: ${cause(p)}. This attempt cannot continue automatically.`,
  "history-request": p => `Cannot ${p.operation ?? "save"} ${p.runId ? `Run ${p.runId}` : "this selection"}: invalid ${p.field} (${cause(p)}). No new generation jobs were admitted by this request. Your setup is kept.`,
  "history-read": p => `${name(p)}${p.parameter ? `, ${label(p)}` : ""}: cannot read ${p.resource ?? name(p)} from ${p.source ?? p.target?.source}/${p.root ?? "output"} (HTTP ${facts(p).status ?? "unavailable"}): ${cause(p)}. No generation jobs were submitted by this read.`,
  "history-binding": p => `${name(p)}${p.resource ? `, ${p.resource}` : ""}: saved Run ${p.runId} ${p.operation ?? "request"} binding mismatch (${cause(p)}); expected ${p.expected ?? "the captured snapshot/source"}, received ${p.actual ?? "a different or missing binding"}. No new jobs were admitted by this request.`,
  "history-capture-state": p => `Saved Run ${p.runId}: ${cause(p)}; capture state is ${p.state}. ${facts(p).saved} of ${facts(p).total} resources saved. Its snapshot cannot be changed or resumed automatically.`,
  "history-target-changed": p => `${name(p)}: Captured target changed since workflow inspection. The archive was not sealed; no jobs were submitted by this capture.`,
  "history-integrity": p => `Saved Run ${p.runId}: Saved snapshot integrity check failed. This snapshot will not be used.`,
  "history-target": p => `Saved Run ${p.runId} contains ${facts(p).total} targets; requested target ${facts(p).index} is unavailable.`,
  "history-inactive": p => `${name(p)}: ${p.resource} is not an active target requirement in saved Run ${p.runId}. It was not uploaded by this request.`,
  "history-effect": p => `${name(p)}, saved Run ${p.runId}${p.resource ? `, ${p.resource}` : ""}${facts(p).index !== undefined ? `, job ${facts(p).index}/${facts(p).total}` : ""}: ${p.operation} is ${p.state}. This duplicate attempt was not admitted.`,
  "history-receipt": p => fieldStatement(`no confirmed materialization receipt for ${p.resource} on ${p.destination}. Acceptance may be unknown; your image and edits remain.`, `saved Run ${p.runId}`),
  "history-count": p => `${name(p)}: Receipt-backed count changed from the saved admission: confirmed uploaded values produce ${facts(p).actual} jobs, but saved Run ${p.runId} admitted ${facts(p).expected}. No jobs for this target were dispatched.`,
  "history-page": p => `Cannot load this history page: ${p.field === "limit" ? `limit ${value(p.value)} is outside whole numbers 1 to 100` : "invalid history cursor"}. Saved Runs are unchanged.`,
  "history-list": p => `Could not load ${p.more ? "more" : "first-page"} saved Runs: ${cause(p)}. Previously loaded entries remain.`,
  "history-open": p => `Could not ${p.operation} saved Run ${p.runId}: ${cause(p)}. Current edits are unchanged.`,
  "history-delete": p => `Could not delete saved Run ${p.runId}: ${cause(p)}. Generation jobs are unaffected; refresh to check whether deletion took effect.`,
  "history-capture": p => `Could not create saved Run ${p.runId} for ${facts(p).images} images: ${cause(p)}. No generation jobs were submitted by this capture. Your setup remains.`,
  "history-upload": p => `Could not archive ${p.resource} for ${label(p)} in saved Run ${p.runId} (${facts(p).saved}/${facts(p).total} browser files saved): ${cause(p)}. No generation jobs were submitted by this capture.`,
  "history-admission-reply": p => `Cannot prepare saved Run ${p.runId}: admission for ${facts(p).received}/${facts(p).expected} targets does not match the saved selection (${cause(p)}). No generation dispatch has begun here; uploads may already exist.`,
  "history-codec": p => `Saved Run ${p.runId ?? "(capture)"}: ${p.path} has incompatible ${p.expected ?? "data"} (${cause(p)}). Saved values were not applied; current edits remain.`,
  "recall-skip": p => `Skipped ${label(p)}${p.target ? ` on ${name(p)}` : ""} from saved Run ${p.runId}: ${cause(p)}. Existing values kept.`,
  "recall-summary": p => `From saved Run ${p.runId}, applied ${facts(p).applied}/${facts(p).saved} parameters; skipped ${facts(p).skipped}. All unrelated or incompatible current values were kept.`,
  "recall-busy": p => `Still reading saved Run ${p.current}; selected Run ${p.runId} was not applied.`,
  "transition-failed": p => `Could not ${p.operation ?? "change Variations"}: ${cause(p)}. Your current setup is kept.`,
  "comparison-current": p => `Cannot compare ${p.resource} for ${label(p)}: current image ${p.current} on ${p.source}/${p.root} is unavailable (HTTP ${facts(p).status}).`,
  "comparison-existing": p => `Cannot verify ${p.resource}: existing input ${p.current} on ${p.source} could not be read (HTTP ${facts(p).status}). No upload was authorized by this check.`,
  "comparison-request": p => `Cannot compare ${p.resource ?? name(p)} for ${label(p)}: invalid ${p.field}${p.detail ? `: ${p.detail}` : ""}. No file was uploaded by comparison.`,
  "comparison-reply": p => ({ subject: q => `${q.resource}, ${label(q)}`, scopedContext: p.resource,
    statement: `comparison reply has no valid ${p.field}. Run cannot use unverified bytes.` }),
  "image-changed": p => `${p.resource} for ${label(p)} changed after comparison or lacks a verified comparison. It was not uploaded.`,
  "source-list": p => `Cannot list ${p.source}'s ${p.root === "output" ? "generated" : "imported"} images: ${cause(p)}. Previously loaded images remain.`,
  "source-list-shape": p => `Cannot use ${p.source}'s ${p.root === "output" ? "generated" : "imported"} catalogue: ${cause(p)}. Your chosen image set is unchanged.`,
  "acquisition-read": p => `Cannot add ${p.resource} from ${p.source ?? "the selected source"}/${p.root ?? "image"}: ${cause(p)}. It was not added to ${label(p)}.`,
  "preview-failed": p => `Preview for ${p.resource ?? name(p)} could not load from ${p.source ?? "its image address"}. This alone does not prove the Run failed.`,
  "picker-selection": p => `${facts(p).visible} selected in listing; ${facts(p).total} in image set.`,
  "history-finish": p => `Could not save the final history status for Run ${p.runId}: ${cause(p)}. The Run result and backend effects are unchanged.`,
  "source-retired": p => `${name(p)}: ${p.source} changed. Your edits remain here; previously issued jobs/uploads are not reversed.${p.effects ? ` ${effectMessage(p.effects)}` : " Effect counts are unavailable for this action."}`,
  "enqueue-rejected": p => `${name(p)}, job ${facts(p).index}/${facts(p).total}: ${p.destination} rejected submission (HTTP ${facts(p).status}): ${cause(p)}.`,
  "enqueue-unknown": p => `${name(p)}, job ${facts(p).index}/${facts(p).total}: response from ${p.destination} was lost or incomplete (${cause(p)}). Acceptance is unknown.`,
  "enqueue-partial": p => `${name(p)}, job ${facts(p).index}/${facts(p).total}: ${p.destination} reported partial acceptance: ${cause(p)}.`,
  "dispatch-retired": p => `${name(p)}: ${p.destination} changed ${p.stage} submission. ${p.effects ? effectMessage(p.effects) : "Previously issued effects need checking."}`,
  "dispatch-tracking": p => `${name(p)}: submission tracking failed after dispatch began: ${cause(p)}. ${p.effects ? effectMessage(p.effects) : "Acceptance is unknown for issued requests."}`,
  "run-response-lost": p => `${name(p)}: lost the Run response from ${p.destination}: ${cause(p)}. Receipts for ${facts(p).expected} expected jobs could not be verified.`,
  "run-receipt": p => `${name(p)}: could not verify receipts for the expected ${facts(p).expected} jobs (${cause(p)}). Your edits are kept.`,
  "run-request": p => `Cannot submit ${name(p)}: the Run request is incomplete or unreadable (${cause(p)}). No jobs were admitted by this request.`,
  "run-unbound": p => `${name(p)}: the client could not bind Run to a saved history capture. No jobs were sent by this request.`,
  "legacy-backends": p => `${facts(p).images} target images use ${facts(p).backends} backends, but this legacy Run cannot distribute ${facts(p).files} local files. No jobs were sent.`,
  "run-no-work": p => `${name(p)}: 0 jobs remain after applying this target's parameters and excluding unchanged combinations (${p.names?.join(", ") || "no enabled generation parameters"}).`,
  "cohort-result": p => `Captured Run result: ${facts(p).confirmed} jobs confirmed; ${facts(p).successful} of ${facts(p).images} images fully acknowledged; ${facts(p).remaining ?? facts(p).failed} images remain, ${facts(p).unknown} jobs need verification (${facts(p).planned} jobs planned).${p.newer ? ` Your newer edits were not submitted and remain with all ${facts(p).images} images.` : ""}${facts(p).remaining === 0 ? " No images remain to run." : ""}`,
  "upload-name": p => `${p.resource} for ${label(p)} cannot be uploaded to ${p.destination}: invalid filename (use a supported leaf filename without controls or path separators). No jobs for this target were submitted.`,
  "upload-rejected": p => `${p.resource} for ${name(p)}/${label(p)}: ${p.destination} rejected the upload (HTTP ${facts(p).status}): ${cause(p)}.`,
  "upload-unknown": p => `Upload response for ${p.resource} to ${p.destination} was lost or invalid (${cause(p)}); the file may already exist there. No generation jobs for this target were dispatched.`,
  "upload-retired": p => `${p.resource}: ${p.destination} changed ${p.stage} upload. ${p.uploaded?.name ? `Confirmed uploaded as ${p.uploaded.name} on the old destination.` : p.stage === "before" ? "Not uploaded." : "Acceptance is unknown."} No follow-up was authorized.`,
  "upload-conflict": p => `${p.resource} conflicts with existing ${p.actual} on ${p.destination}. Nothing was overwritten.`,
  "output-type": p => fieldStatement(`filename_prefix requires text; received ${value(p.value)}.`),
  "output-path": p => fieldStatement(`invalid ${p.composed ? "composed " : ""}filename_prefix path ${value(p.value)} (${cause(p)}); output directory is ${value(p.directory)}.`),
  "output-directory": p => fieldStatement(`filename_prefix must retain the original output directory ${value(p.directory)}; requested ${value(p.actual)}.`),
  "output-budget": p => fieldStatement(`composed filename_prefix exceeds ${facts(p).limit} bytes: selected name plus Prefix/Suffix uses ${facts(p).bytes} UTF-8 bytes. The selected name was not shortened.`),
  "output-separator": p => `${name(p)}, ${p.field}: Prefix/suffix must stay within the producing directory's filename leaf ${value(p.directory)}; ${value(p.value)} contains directory separator ${value(p.separator)}.`,
  "naming-token": p => `${name(p)}, ${p.field}: Unresolved naming token ${value(p.token)} (${cause(p)}).`,
  "producer-ambiguous": p => `${name(p)}: Cannot identify an unambiguous producing output directory ${value(p.directory)}; ${facts(p).outputs} recorded output nodes match that directory. Nothing was queued for this plan.`,
  "producer-missing": p => `${name(p)}: Producing output node ${p.node} is missing from the final workflow. No jobs for this plan were submitted.`,
  "output-missing": p => `${name(p)}: No output node in graph; 0 recognized output nodes remain on ${p.destination}. No jobs for this plan were submitted.`,
  "dynamic-option": p => fieldStatement(`Unknown dynamic option ${value(p.value)} on ${p.destination ?? "the destination"}. No jobs for this plan were queued.`, `node ${p.node}`),
  "dynamic-default": p => fieldStatement(`No object_info default for ${p.child} in selected branch ${value(p.value)} on ${p.destination ?? "the destination"}. No jobs for this plan were queued.`),
  "mutation-empty": p => `${name(p)}: No applicable nodes found for ${p.names.join(", ")}; 0 of ${facts(p).planned} jobs were sent.`,
  "mutation-lost": p => `${name(p)}: Operation ${p.names.join(", ")} was pruned or overwritten in the final graph by the selected branch/output; 0 of ${facts(p).planned} jobs were sent.`,
  "workflow-pending": p => `Reading the workflow for ${name(p)} on ${p.source ?? p.target?.source}. Run is unavailable until inspection finishes.`,
  "destination-pending": p => `Checking whether ${p.destination} can run ${facts(p).images} selected images. Run is unavailable until this check finishes.`,
  "catalogue-read": p => `Could not read ${name(p)}'s workflow for ${p.destination ?? p.target?.source}: ${cause(p)}. Your edits are kept.`,
  "catalogue-stale": p => `${name(p)}'s catalogue no longer matches ${p.source ?? p.target?.source}. Nothing was queued by this check; your current edits remain.`,
  "catalogue-empty": p => `${name(p)}: no editable generation parameters were found in the recorded workflow.`,
  "destination-conflicts": p => `${name(p)}: ${facts(p).conflicts} destination conflicts block Run on ${p.destination}: ${p.names.join(", ")}.`,
  "destination-missing": p => imageStatement(`${p.destination} is missing ${p.names.length} required node classes: ${p.names.join(", ")}. This image cannot run yet.`),
  "destination-value": p => fieldStatement(`value ${value(p.value)} is not available on ${p.destination}; ${facts(p).options} available values are declared there.`),
  "destination-unchecked": p => imageStatement(`${p.names.length} recorded inputs (${p.names.join(", ")}) are unchecked on ${p.destination}; they have no usable declarations. ComfyUI will validate them at submission.`),
  "destination-recorded": p => `${facts(p).count} ${facts(p).count === 1 ? "setting kept from the original workflow isn't" : "settings kept from the original workflow aren't"} in ${p.destination}'s current declarations (${p.names.join(", ")}). ComfyUI will validate ${facts(p).count === 1 ? "it" : "them"} at submission.`,
  "compatibility-exclusions": p => `Excluding ${facts(p).count} combination${facts(p).count === 1 ? "" : "s"}: ${p.detail}`,
  "saved-unavailable": p => `Run is unavailable for ${facts(p).unavailable} of ${facts(p).total} saved images: ${p.names.join("; ")}. Saved values remain inspectable.`,
  "source-stopping": p => `The engine is stopping source operations for ${p.source}; ${name(p)} cannot be checked or run now. No new operation was admitted.`,
  "source-missing": p => `${name(p)}: source ${p.source} is no longer configured. Saved values are kept.`,
  "source-path": p => `${name(p)}: the recorded path is not valid for ${p.source}. No jobs for this check were submitted.`,
  "source-unindexed": p => `${name(p)} on ${p.source} has not been indexed yet, so its workflow cannot be read.`,
  "workflow-missing": p => `${name(p)} has no embedded ComfyUI workflow and cannot provide a Variations recipe.`,
  "workflow-inexact": p => `${name(p)}'s recorded workflow cannot be preserved exactly: ${cause(p)}. Its numbers will not be silently rounded; nothing was queued by this check.`,
  "workflow-changed": p => `${name(p)}'s workflow changed since it was inspected. Nothing for this stale plan was queued; your edits remain.`,
  "inspection-retired": p => `${name(p)}: ${p.source} changed while its workflow was being read. The check was discarded; your edits remain here.`,
  "declarations-unavailable": p => `${name(p)}: cannot read node declarations from ${p.destination}: ${cause(p)}. No jobs for this plan were submitted.`,
  "origin-unavailable": p => `${name(p)}'s original source ${p.source ?? "(unavailable)"} is unavailable.`,
  "destination-invalid": p => `Run on must name a currently configured ComfyUI source; ${p.destination ?? "the requested destination"} is invalid or unsupported. No jobs were admitted by this request.`,
  "inspection-request": p => `Cannot inspect ${name(p)}: the client sent an invalid ${p.field}. No jobs were admitted by this check.`,
  "catalogue-location": p => `${name(p)}'s catalogue has an invalid input location ${p.path}: ${cause(p)}. Run cannot safely assign values; your setup is kept.`,
  "resource-root": p => fieldStatement(`resource root ${value(p.root)} is not supported.`),
  "schema-budget": p => `${name(p)}: ${p.destination}'s node schema ${p.path} exceeds the ${facts(p).limit}-entry expansion budget (requested at least ${facts(p).requested}).`,
  "schema-depth": p => `${name(p)}: schema ${p.path} on ${p.destination} exceeds nesting depth ${facts(p).limit} (requested ${facts(p).depth}).`,
  "schema-group": p => `${name(p)}: ${p.destination}, ${p.path} declares group max ${value(p.value)}; supported bounds are whole numbers 1 to ${facts(p).limit}.`,
  "exact-json": () => "This browser cannot preserve exact JSON numbers required by Variations. Your text is kept and numbers will not be rounded.",
  "recipe-internal": p => `Cannot prepare ${name(p)}'s recipe: internal field ${p.path} has incompatible data (${cause(p)}). Your edits remain.`,
  "plan-binding": p => imageStatement(`Run has an invalid source/plan binding for ${p.parameter ? label(p) : p.field ?? "the request"}: ${cause(p)}. No jobs were admitted by this request.`),
  "plan-scope": p => facts(p).admitted ? `Run will submit ${facts(p).jobs} jobs for ${facts(p).admitted} of ${facts(p).images} images. ${facts(p).blocked} images will remain; see each image's reason below.` : `0 of ${facts(p).images} images can run; 0 jobs.`,
  "value-encoding": p => fieldStatement(`value ${value(p.value)} cannot be preserved as ${p.expected ?? "a valid workflow value"}: ${cause(p)}. Your text is kept.`),
  "numeric-text": p => fieldStatement(`Enter a number for ${p.field}; ${value(p.value)} is not a complete finite number${p.expected === "INT" ? " or exact integer" : ""}. Your text is kept.`),
  "numeric-step": p => fieldStatement(`enter a valid positive Step of at least ${value(facts(p).minimum)}; received ${value(p.value)}. Your text is kept.`),
  "numeric-order": p => fieldStatement(`Minimum exceeds maximum: From ${value(facts(p).from)} exceeds To ${value(facts(p).to)}. Both values are kept for correction.`),
  "value-type": p => fieldStatement(`${p.expected} requires ${p.expected === "INT" ? "an exact integer" : p.expected === "FLOAT" ? "a finite number" : p.expected === "BOOLEAN" ? "true or false" : "text"}; received ${value(p.value)} (${p.actual}). Your text is kept.`, candidateQualifier(p)),
  "value-choice": p => fieldStatement(`value is not a declared option: ${value(p.value)} is not one of ${facts(p).options} options${p.destination ? ` on ${p.destination}` : ""}.`),
  "value-bound": p => fieldStatement(`value is ${p.side === "min" ? "below the declared minimum" : "above the declared maximum"}: ${value(p.value)} ${p.side === "min" ? "<" : ">"} ${value(facts(p).bound)}. Allowed range: ${value(facts(p).min ?? "unbounded")} to ${value(facts(p).max ?? "unbounded")}.`),
  "resource-reference": p => fieldStatement(`${value(p.value)} has no valid relative filename (${cause(p)}).`),
  "parameter-missing": p => imageStatement(`${label(p)} parameter is missing from this target; no matching workflow input exists.`),
  "transfer-unsupported": p => fieldStatement(`${p.resource ?? "selected file"} cannot be uploaded; this input ${cause(p)}.`),
  "template-empty": p => fieldStatement(`enter values for every template label; ${p.names.join(", ")} have 0 values, so this sweep produces 0 jobs.`),
  "candidate-connection": p => fieldStatement(`choose an existing node and nonnegative output slot; node ${value(p.node)}, slot ${value(p.slot)} is invalid.`, candidateQualifier(p)),
  "graph-link": p => fieldStatement(`${cause(p)}. ${p.node !== undefined ? `Node ${p.node}, slot ${p.slot ?? "unknown"}; ` : ""}${facts(p).outputs !== undefined ? `${facts(p).outputs} outputs available (slots 0 to ${facts(p).outputs - 1}).` : p.expected ? `Expected ${p.expected}; received ${p.actual}.` : ""}`),
  "range-integer": p => fieldStatement(`${p.relative ? "Exact relative integer ranges require integer offsets and bounds" : "Exact integer ranges require integer bounds/increment"}; ${p.field ?? "value"} is ${value(p.value)}.`),
  "range-step": p => fieldStatement(`every enabled range needs a positive increment; Step ${value(p.value)} must be finite and > 0.`),
  "range-bounds": p => fieldStatement(`range bounds must be finite; ${p.field} is ${value(p.value)}.`),
  "range-size": p => fieldStatement(`range is too large: ${value(facts(p).from)} to ${value(facts(p).to)} by ${value(facts(p).step)} contains ${facts(p).count} values, beyond supported exact count ${facts(p).limit}.`),
  "range-clamp": p => fieldStatement(`the destination did not provide clamp bounds for this relative sweep.`),
  "axis-budget": p => `${name(p)}: permutation axis work budget exceeded: ${facts(p).axes} enabled axes exceed the ${facts(p).limit}-axis planning limit; remove at least ${facts(p).axes - facts(p).limit} axes.`,
  "visit-budget": p => `${name(p)}: permutation work budget exceeded: this sweep requires at least ${facts(p).visits} planning visits, above ${facts(p).limit}. Largest axes: ${p.names.join(", ")}.`,
  "relative-clamped": p => fieldStatement(`offsets ${value(facts(p).from)} to ${value(facts(p).to)} from ${value(facts(p).current)} clamp to ${value(facts(p).lo)} to ${value(facts(p).hi)} within ${value(facts(p).min)} to ${value(facts(p).max)}; ${facts(p).jobs} new jobs.`),
  "plan-no-work": p => `${name(p)}: 0 jobs after excluding ${facts(p).excluded} unchanged combinations on ${p.destination}. ${p.names.length ? `${p.names.join(", ")} match the original.` : "No generation parameter differs from the original; Prefix/Suffix alone do not create a variation."}`,
  "plan-pending": p => `Checking ${facts(p).images} images before Run; job count is not available yet. No jobs are being submitted.`,
  "plan-failed": p => `Could not calculate jobs for ${facts(p).images} images: ${cause(p)}. Your setup is kept; Run is unavailable until this check succeeds.`,
  "plan-invalid-reply": p => `The engine returned an invalid job plan for ${facts(p).images} images (${cause(p)}). No jobs were sent by this check.`,
  "plan-input": p => `Cannot prepare the job-count request for ${facts(p).images} images: ${cause(p)}. Your setup is kept.`,
  "estimate-unsafe": p => `The local estimate ${facts(p).count} exceeds exact counting precision; waiting for the engine's per-image validation. Run is unavailable until an exact admitted plan is known.`,
  "images-checking": p => `Checking bytes for ${facts(p).pending} of ${facts(p).selected} images in ${label(p)}, including ${p.resource}. Nothing is queued by this check.`,
  operation: p => imageStatement(`${p.phase} failed: ${cause(p)}.`),
  "relative-absent": p => imageStatement(`${label(p)} is absent, so its relative sweep is not applied. ${facts(p).jobs} jobs use ${facts(p).applied} of ${facts(p).selected} selected parameters.`),
  "catalogue-install": p => `Cannot use the workflow catalogue for ${name(p)}: ${cause(p)}. Run is unavailable.`,
  "catalogue-destination": p => `The catalogue reply belongs to ${p.actual}, not selected ${p.expected}. Run remains unavailable.`,
  "no-destination": () => "No ComfyUI destination is configured for Run. Your setup is kept.",
  "connection-empty": p => parameterStatement(`no compatible known outputs among ${facts(p).nodes} nodes. This input needs ${p.expected ?? "a compatible output"}.`),
  "large-sweep": p => `This Run will queue ${facts(p).jobs} jobs across ${facts(p).images} images (${facts(p).maximum} maximum for one image; limit ${MAX_JOBS_PER_IMAGE}).`,
  "deduplicated": p => parameterStatement(`${facts(p).selected} selections represent ${facts(p).distinct} distinct values/images; ${facts(p).duplicates} duplicates are counted once.`),
  "name-shortened": p => `${name(p)}: source-name/token text was shortened from ${facts(p).before} to ${facts(p).after} UTF-8 bytes to fit the ${facts(p).limit}-byte output-name budget; Prefix/Suffix remain intact.`,
  naming: p => `${name(p)}: Run unavailable: ${cause(p)}. Job count is not permission to run with an invalid output name.`,
  busy: p => `Run was not started: ${p.detail ?? "submission or confirmation"} is still in progress.`,
  "session-changed": () => "This Variations session changed; the requested action was not applied. Your current editor was kept.",
  "progress-unavailable": p => `Submission continues, but progress could not be read: ${cause(p)}. Last known progress ${facts(p).sent ?? "--"} / ${facts(p).total ?? "--"}.`,
  "history-refresh": p => `Run completed, but the history list could not refresh: ${cause(p)}. Your queued jobs are unchanged.`,
  "history-cleanup": () => "Cleanup couldn't be confirmed. Kosmozoo will retry automatically. Your jobs are unaffected.",
  "recall-changed": p => `Saved Run ${p.runId} was not applied because the editor changed while it was loading. Your current edits are unchanged.`,
  "restore-failed": p => `Could not open saved Run ${p.runId}: ${cause(p)}. Saved values were not applied.`,
  "time-unavailable": p => `Time estimate unavailable for ${facts(p).missing} of ${facts(p).total} images (${p.names?.join(", ") || name(p)}): ${cause(p)}. Job count is unaffected.`,
  "folder-skipped": p => `Imported ${facts(p).images} images from ${p.path}; skipped ${facts(p).links} symbolic links and ${facts(p).other} unsupported/nonregular entries.`,
  "chooser-unavailable": p => `The engine's folder chooser is unavailable: ${cause(p)}.`,
  "listing-filtered": p => `Showing ${facts(p).visible} of ${facts(p).listed} ${p.root === "output" ? "generated" : "imported"} images from ${p.source}; ${facts(p).hidden} hidden by visibility preferences and ${facts(p).invalid} invalid paths omitted.`,
  "no-listing-source": () => "No configured ComfyUI source offers image listing.",
  "acquisition-retired": p => `${p.resource ?? "Image"} was not added to ${label(p)} because ${p.source ?? "the source/editor membership"} changed while loading. Your current set is unchanged.`,
  "preview-unavailable": p => `Preview unavailable for ${p.resource ?? name(p)}: no image address is available.`,
  "drop-unreadable": p => `Could not read ${facts(p).unreadable} dropped file items from the browser. No files were added for those items.`,
  "drop-skipped": p => parameterStatement(`added ${facts(p).added} images; skipped ${facts(p).skipped} unsupported files (${p.names?.join(", ") || "none"}); ${facts(p).folders} folders were not imported. Supported: PNG, JPEG, WebP, GIF, AVIF, BMP.`),
  "rotation-failed": p => `Could not rotate ${p.resource ?? "this image"} in ${label(p)}: ${cause(p)}. The image is unchanged.`,
  "images-merged": p => parameterStatement(`added ${facts(p).added} of ${facts(p).listed} images; ${facts(p).duplicates} were already in the set. Nothing was replaced.`),
  "pexels-unavailable": p => `Could not load Pexels services: ${cause(p)}. Your image set is unchanged; existing service data may be stale.`,
  "no-pexels": () => "No Pexels services configured.",
  "photos-skipped": p => `${p.source}, page ${facts(p).page}: showing ${facts(p).shown} of ${facts(p).received} photos; skipped ${facts(p).invalid} invalid records and ${facts(p).duplicates} duplicate IDs.`,
  "edit-failed": p => `Could not apply your edit to ${label(p)}: ${cause(p)}. Current values are kept.`,
  "opening-unavailable": p => facts(p).selected === 0 ? "Select at least 1 image." : `Could not open Variations: ${facts(p).missing} of ${facts(p).selected} selected images are unavailable (${p.names?.join(", ")}).`,
  "last-target": p => `${name(p)} is the last remaining target. This editor requires at least 1 target.`,
  "schema-incomplete": p => ({ subject: q => `${name(q)}, ${label(q)}`,
    statement: `declarations are incomplete (${cause(p)}). These inputs cannot be fully prechecked.` }),
  "template-budget": p => parameterStatement(`labels ${p.names?.join(", ")} expand to ${facts(p).requested} text candidates, beyond the existing ${facts(p).limit}-visit planning limit.`),
  "run-retired": p => `Saved Run ${p.runId} continued or ended after the editor closed. Its effects are retained in history.`,
  "run-settled": p => p.detail || "Run ended",
  "invalid-plan": p => imageStatement(`${cause(p).replace(/[.!]+$/, "")}.`),
  "work-budget": p => imageStatement(`${cause(p).replace(/[.!]+$/, "")}.`),
  "missing-class": p => p.names ? formats["destination-missing"](p) : imageStatement(`${cause(p).replace(/[.!]+$/, "")}.`),
  "no-work": p => Array.isArray(p.names) ? formats["plan-no-work"](p) : `${name(p)}: ${cause(p).replace(/[.!]+$/, "")}.`,
  "too-many": p => `${name(p)}: ${facts(p).count} jobs for this image; the limit is ${MAX_JOBS_PER_IMAGE} per image. Reduce the axes or increase the increment.`,
};
const actions = {
  "pexels-config": "Configure or repair the engine state file or directory, then Retry; preserve existing keys before repairing.",
  "pexels-name": "Correct Name; your draft is kept.",
  "pexels-key": "Enter a key, keep the saved key, or choose Remove saved key.",
  "pexels-limit": "Remove an unused service or edit an existing one before adding another.",
  "pexels-request": "Retry; if repeated, reopen or update the client.",
  "pexels-removed": "Choose another service or refresh the service list.",
  "pexels-storage": "Check engine state-directory permissions and storage, reload the saved list, then retry.",
  "pexels-reload": "Retry the list before another edit; do not repeat the successful change.",
  "pexels-list": "Retry; if the engine file is invalid, repair it without overwriting existing keys or configuration.",
  "pexels-status": "Retry its connection check; verify its URL and key in Settings. Selected images are unaffected.",
  "pexels-auth": "Add or correct its key in Settings, then Retry.",
  "pexels-rate": "Wait, then Retry; current selections are kept.",
  "pexels-missing": "Refresh the catalogue and choose another photo.",
  "pexels-http": "Retry, or check the service URL and server; selected images are unchanged.",
  "pexels-unreachable": "Check its address and connectivity, then Retry.",
  "pexels-stalled": "Retry loading it.",
  "pexels-size": "Choose a smaller image or fix the service's oversized reply.",
  "pexels-redirect": "Correct its base or image URL, or the server's redirects, then Retry.",
  "pexels-reply": "Retry; if repeated, verify this service supports the Pexels-compatible API.",
  "pexels-records": "Retry or repair the service's photo records.",
  "pexels-browse": "Search, or Retry after checking the service.",
  "pexels-photo": "Refresh and choose another photo, or repair the service record.",
  "pexels-mime": "Choose another photo or repair the service response.",
  "pexels-binding": "Refresh or reopen the picker, then select it from the current service; already added images are kept.",
  "pexels-page": "Retry loading more results.",
  "pexels-search": "Retry, or change the query or service.",
  "folder-not-directory": "Enter a folder path, or use Add files for individual browser files.",
  "folder-read": "Check the engine-host path and permissions, or choose another folder.",
  "folder-empty": `Use a folder containing ${[...IMAGE_EXTENSIONS].map(extension => extension.toUpperCase()).join(", ")} images.`,
  "folder-image": `Choose a real ${[...IMAGE_EXTENSIONS].map(extension => extension.toUpperCase()).join(", ")} file, then remove and re-add this item.`,
  "folder-not-added": "Finish the current action and add the folder again, or Retry its listing.",
  "chooser-failed": "Enter the path manually, or Retry.",
  "chooser-stale": "Choose again if you still want the chooser's path.",
  "history-io": "Restore engine storage or permissions and retry that history operation; inspect effects before retrying jobs.",
  "history-id": "Refresh history and choose the entry again; if repeated, update or report the client.",
  "history-record": "Refresh history; choose another entry or a compatible client.",
  "history-incomplete": "Re-add available files in a new Run; preserve this record for inspection.",
  "history-resource": "Re-add the original image or choose another saved Run.",
  "history-conflict": "Wait for the operation to finish, then start a fresh Run.",
  "history-admission": "Inspect recorded effects, fix the cause, then start a new Run with your kept setup.",
  "history-request": "Reopen or update matching client and engine; re-add invalid resources or select the target again.",
  "history-read": "Restore the named source/file or choose an available replacement, then retry the check or capture.",
  "history-binding": "Recheck the destination and recapture; never replay a modified or stale saved request.",
  "history-capture-state": "Inspect the record, restore missing files, and start a new Run from your kept setup.",
  "history-target-changed": "Reinspect the current image before starting a new Run.",
  "history-integrity": "Keep it for diagnosis; choose another saved Run or recapture the originals, not this snapshot as-is.",
  "history-target": "Refresh or reopen the history entry and choose a valid saved target.",
  "history-inactive": "Start a fresh Run if you intended to add or enable this image.",
  "history-effect": "Check destination files, backend queue and saved effects before retrying; do not automatically replay.",
  "history-receipt": "Check destination files and saved effects before retrying; start a new Run against the current destination.",
  "history-count": "Review image values and upload receipts, then start a new Run.",
  "history-page": "Refresh history from the first page.",
  "history-list": "Retry loading history; this does not rerun jobs.",
  "history-open": "Retry this entry or refresh history.",
  "history-delete": "Retry deletion only if the entry still exists after refresh.",
  "history-capture": "Resolve the capture error and retry with your kept setup.",
  "history-upload": "Keep the editor and browser file open; restore storage/connectivity and retry capture.",
  "history-admission-reply": "Inspect history, then start a fresh Run.",
  "history-codec": "Choose a compatible client/entry or recapture; report the named data path if repeated.",
  "recall-skip": "Use a compatible target or enter a valid value using its current catalogue.",
  "recall-summary": "Review skipped reasons before running this setup.",
  "recall-busy": "Wait for it to finish, then select the intended Run again.",
  "transition-failed": "Finish the visible confirmation or retry the intended action.",
  "comparison-current": "Restore it or choose another input, then retry comparison.",
  "comparison-existing": "Restore access and retry comparison.",
  "comparison-request": "Re-add or select the image; if repeated, update or report the client.",
  "comparison-reply": "Remove and re-add the image to recheck, or Retry comparison.",
  "image-changed": "Remove and re-add the file so its current bytes can be checked.",
  "source-list": "Retry, reconnect the source, or choose another source.",
  "source-list-shape": "Retry; if repeated, reopen or update the client and engine.",
  "acquisition-read": "Retry loading it or choose another image.",
  "preview-failed": "Retry preview or inspect the image's availability.",
  "picker-selection": "Clear search or load more to find other selected images.",
  "history-finish": "Check the backend before retrying jobs; retry history synchronization, not submission.",
  "source-retired": "Inspect saved history and the backend queue before retrying, then reopen Variations against the current source.",
  "enqueue-rejected": "Correct the named input/node and inspect full validation details before retrying failed work.",
  "enqueue-unknown": "Check the backend queue/history before retrying; do not automatically resubmit.",
  "enqueue-partial": "Check which outputs/jobs exist and the named node errors before retrying.",
  "dispatch-retired": "Inspect saved effects and the backend queue before starting a new Run against the current destination.",
  "dispatch-tracking": "Inspect the backend queue/history before retrying; do not assume nothing was sent.",
  "run-response-lost": "Do not Run again until you inspect saved history and the backend queue.",
  "run-receipt": "Check queue/history before retrying; unconfirmed is not queued-confirmed.",
  "run-request": "Reopen or update the client; your edits remain here.",
  "run-unbound": "Reopen or update the client and retry capture; do not use an unbound Run.",
  "legacy-backends": "Use the saved-history client or run one backend at a time.",
  "run-no-work": "Change the named parameters or the destination, then Run again.",
  "cohort-result": "Review current validation and each remaining image's cause; inspect uncertain effects before another Run. Edit a parameter to reuse a completed selection, or close Variations.",
  "upload-name": "Rename or re-add the file using a supported filename.",
  "upload-rejected": "Check destination permissions/storage or choose another image, then start a new Run.",
  "upload-unknown": "Check the destination input directory before retrying; no automatic duplicate upload is authorized.",
  "upload-retired": "Inspect saved upload effects before starting a new Run.",
  "upload-conflict": "Rename or re-add the file, or select the existing input, then Run again.",
  "output-type": "Enter a text filename prefix; do not change the output directory.",
  "output-path": "Use a valid relative filename within the original directory; correct the selected name or Prefix/Suffix.",
  "output-directory": "Keep the original directory and change only the filename leaf.",
  "output-budget": "Shorten the selected name or the affixes; selected names are not auto-shortened.",
  "output-separator": "Remove directory separators from this field.",
  "naming-token": "Choose an existing parameter token, or remove/correct it in this field.",
  "producer-ambiguous": "Use an image with an unambiguous producing node or repair the workflow's output prefixes.",
  "producer-missing": "Restore or select a valid output node, or use a compatible original.",
  "output-missing": "Add or restore an installed output node, or choose a compatible destination.",
  "dynamic-option": "Choose a declared option and inspect its branch inputs.",
  "dynamic-default": "Supply a supported branch/input or update that backend node.",
  "mutation-empty": "Choose parameters present on this image or remove it.",
  "mutation-lost": "Select compatible operations or restore the affected nodes.",
  "workflow-pending": "Wait for inspection to finish.", "destination-pending": "Wait for the destination check to finish.",
  "catalogue-read": "Retry the check or choose a reachable destination.", "catalogue-stale": "Reopen Variations to inspect the current workflow.",
  "catalogue-empty": "Choose an image with an embedded editable workflow, or another destination to rerun it unchanged.",
  "destination-conflicts": "Choose available values below or another destination.",
  "destination-missing": "Install these nodes there or choose a destination that has them.",
  "destination-recorded": "",
  "compatibility-exclusions": "",
  "destination-value": "Choose an available value, install the required resource, or select another destination.",
  "destination-unchecked": "Inspect or change these inputs, or use another destination; Run can attempt them but ComfyUI may reject them.",
  "saved-unavailable": "Restore the original sources or choose another supported destination; Run remains unavailable for this saved cohort.",
  "source-stopping": "Wait for the engine/source to return, then Retry.", "source-missing": "Restore it or select a configured ComfyUI destination.",
  "source-path": "Select the image again from that source.", "source-unindexed": "Wait for indexing and Retry, or choose an available image.",
  "workflow-missing": "Choose an original output that includes its workflow.", "workflow-inexact": "Use a valid original workflow or report this image.",
  "workflow-changed": "Inspect the current image and start a new Run.", "inspection-retired": "Reopen Variations against the current source.",
  "declarations-unavailable": "Reconnect or update the backend, or reduce unsupported schema complexity, then Retry.",
  "origin-unavailable": "Choose an available ComfyUI in Run on to inspect this saved workflow.",
  "destination-invalid": "Choose a supported destination from Run on.",
  "inspection-request": "Reopen Variations and select the image/destination again; if repeated, update or report the client.",
  "catalogue-location": "Retry a fresh catalogue, or repair/report the workflow.",
  "resource-root": "Choose input, output or temp as appropriate for the recorded reference; reopen the picker if its data is invalid.",
  "schema-budget": "Simplify or fix that node schema, or use a compatible workflow/destination, then Retry.",
  "schema-depth": "Simplify or fix the nested schema, or choose another compatible destination, then Retry.",
  "schema-group": "Correct or update the node declaration, or choose a compatible destination, then Retry.",
  "exact-json": "Update Chrome, Firefox or Safari before continuing.",
  "recipe-internal": "Reopen or update the client, or report this field; do not guess an internal binding fix.",
  "plan-binding": "Recheck the workflow and start a new Run; do not guess or replay this request.",
  "plan-scope": "Fix the reasons shown on each image or change the selection/destination.",
  "value-encoding": "Correct this candidate without rounding, or repair the recorded value.",
  "numeric-text": "Enter a finite number (a whole exact integer for INT); your text will not be rounded.",
  "numeric-step": "Enter a positive increment at or above the minimum.",
  "numeric-order": "Set From <= To.",
  "value-type": "Correct this candidate without rounding; your text is kept.",
  "value-choice": "Choose an available option in this field, or choose another destination.",
  "value-bound": "Enter a value within the declared bounds.",
  "resource-reference": "Choose a valid image reference from the source/feed or upload a supported file.",
  "parameter-missing": "Remove this parameter for the selection, remove the image, or choose compatible targets.",
  "transfer-unsupported": "Choose a declared existing value or an input that accepts file uploads.",
  "template-empty": "Enter at least 1 semicolon-separated value for each missing label.",
  "candidate-connection": "Choose an existing node and a whole output slot >= 0.",
  "graph-link": "Choose an existing compatible node/output or repair the recorded workflow; no jobs for this invalid plan were submitted.",
  "range-integer": "Enter whole offsets, bounds and Step without rounding.",
  "range-step": "Enter a finite positive Step.", "range-bounds": "Enter finite From and To bounds.",
  "range-size": "Narrow the range or increase Step.",
  "range-clamp": "Choose a fixed Value, another compatible parameter, or a destination with that declaration.",
  "axis-budget": "Remove enabled axes before Run.", "visit-budget": "Increase Step or reduce the largest axes.",
  "relative-clamped": "Change the offsets or another parameter to create different jobs.",
  "plan-no-work": "Choose another generation value, image or destination.",
  "plan-pending": "Wait for the check to finish.", "plan-failed": "Retry the check.",
  "plan-invalid-reply": "Retry; if repeated, reload or update the client and engine together.",
  "plan-input": "Correct the named field, or reopen/update the client if the internal data is incompatible.",
  "estimate-unsafe": "Wait for the engine's exact plan.", "images-checking": "Wait for comparison to finish.",
  operation: "Keep your setup, inspect the cause, and retry the failed operation, not an uncertain submission.",
  "relative-absent": "Remove this image or choose a shared parameter if all images must receive that edit.",
  "catalogue-install": "Retry; if repeated, update or report the incompatible catalogue.",
  "catalogue-destination": "Retry the destination check.",
  "no-destination": "Add or reconnect a ComfyUI source, then choose it in Run on.",
  "connection-empty": "Choose a compatible node, or inspect an unknown-port node using an explicit slot.",
  "large-sweep": "Check the count before running.",
  deduplicated: "Inspect the distinct values and unchanged exclusions in the count breakdown.",
  "name-shortened": "Inspect Example or use a shorter name.",
  naming: "Correct Prefix, Suffix or the selected output-name parameter.",
  busy: "Finish the current action first.", "session-changed": "Select the intended action again in the current editor.",
  "progress-unavailable": "Do not start another Run; wait for the final result or inspect history.",
  "history-refresh": "Retry loading history; do not resubmit.", "history-cleanup": "",
  "recall-changed": "Choose the saved Run again when ready.", "restore-failed": "Refresh history or choose another compatible Run.",
  "time-unavailable": "Retry metadata or continue without a time estimate.",
  "folder-skipped": "Use real supported files if you intended to include them.",
  "chooser-unavailable": "Enter an absolute engine-computer path manually, or retry checking chooser availability.",
  "listing-filtered": "Adjust visibility preferences or choose another feed/source.",
  "no-listing-source": "Add or reconnect a listing-capable source, or use Add files or Add folder.",
  "acquisition-retired": "Select it again from the current source if still wanted.",
  "preview-unavailable": "Reopen or re-add the image, or inspect its saved archive.",
  "drop-unreadable": "Use Add files to select them again.", "drop-skipped": "Use supported images; use Add folder for an engine-computer folder.",
  "rotation-failed": "Try again, or re-add the image.",
  "images-merged": "Inspect the set or choose different images.",
  "pexels-unavailable": "Retry loading services or open Pexels settings.",
  "no-pexels": "Add one in Settings to browse photos, or use ComfyUI images, files or folders.",
  "photos-skipped": "Refresh or inspect service data if expected photos are missing.",
  "edit-failed": "Reselect the field; reopen or report it if repeated.",
  "opening-unavailable": "Refresh or reselect the images and try again.",
  "last-target": "Close or replace the selection to remove it.",
  "schema-incomplete": "Repair or update that node, or inspect backend validation before Run.",
  "template-budget": "Reduce label values or axes before Run.",
  "run-retired": "Inspect saved effects and the backend queue before retrying.",
  "run-settled": "See History for details.",
  "invalid-plan": "Correct the named input or choose a compatible image or destination.",
  "work-budget": "Reduce label values or axes, or increase Step before Run.",
  "missing-class": "Install the required nodes there or choose a compatible destination.",
  "no-work": "Choose another generation value, image or destination; naming alone does not create a variation.",
  "too-many": "Check each selected parameter before running again.",
};
const data = value => typeof value === "bigint" || typeof value === "number" && !Number.isFinite(value) ? String(value)
  : Array.isArray(value) ? value.map(item => data(item) ?? null)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => [key, data(item)])) : value;
export function variationProblem(code, context = {}) {
  if (!Object.hasOwn(formats, code)) throw new Error(`Unknown variation problem code: ${code}`);
  const problem = { ...data(context), code, severity: context.severity ?? "error", phase: context.phase ?? "preflight" };
  const formatted = formats[code](problem);
  problem.action = actions[code];
  delete problem.qualifier;
  if (typeof formatted === "string") problem.statement = problem.message = formatted;
  else {
    const { subject, qualifier, statement, scopedContext } = formatted;
    problem.statement = scopedContext ? `${scopedContext}: ${statement}` : statement;
    if (qualifier) problem.qualifier = qualifier;
    problem.message = `${subject(problem)}${qualifier ? `, ${qualifier}` : ""}: ${statement}`;
  }
  return Object.freeze(problem);
}
// An informational problem may have no recovery instruction.
export const isVariationProblem = value => !!value?.message && Object.hasOwn(formats, value.code) && typeof value.action === "string";
export const problemText = problem => [problem?.message, problem?.action].filter(Boolean).join(" ");
const targetName = target => target.name ?? target.filename;
const targetSource = target => target.source ?? target.host;
function selectedTargetIndex(target, selected) {
  if (!target) return -1;
  if (target.id != null) return selected.findIndex(member => member.id === target.id);
  // Planner indices refer to its request, not the captured editor cohort.
  if (targetName(target) == null) return -1;
  const matches = selected.flatMap((member, index) => targetName(member) === targetName(target) &&
    (targetSource(target) == null || targetSource(member) === targetSource(target)) ? [index] : []);
  return matches.length === 1 ? matches[0] : -1;
}
export function problemTextWithin(problem, scope) {
  const full = problemText(problem);
  if (!scope?.parameter?.id || scope.parameter.id !== problem?.parameter?.id || typeof problem.statement !== "string")
    return { text: full, hint: full };
  const text = [problem.qualifier ? `${problem.qualifier}: ${problem.statement}` : problem.statement, problem.action].filter(Boolean).join(" ");
  if (!(scope.targets?.length > 1) || selectedTargetIndex(problem.target, scope.targets) < 0) return { text, hint: full };
  const shown = new Map();
  for (const item of [...(scope.problems ?? []), problem]) {
    if (item.code !== problem.code || item.severity !== problem.severity || item.statement !== problem.statement ||
        item.parameter?.id !== problem.parameter.id || item.qualifier !== problem.qualifier || item.action !== problem.action) continue;
    const key = selectedTargetIndex(item.target, scope.targets);
    if (key >= 0 && !shown.has(key)) shown.set(key, problemText(item));
  }
  return { text: `${shown.size} of ${scope.targets.length} images: ${text}`, hint: [...shown.values()].join("\n") };
}
export function problemFrom(error, context = {}) {
  if (error?.catalogueIssue) return variationProblem("catalogue-location", { ...context, ...error.catalogueIssue });
  if (error?.resourceIssue) return variationProblem("resource-root", { ...context, ...error.resourceIssue });
  const retained = error?.problem ?? (isVariationProblem(error) ? error : null);
  return retained ? variationProblem(retained.code, { ...context, ...retained,
    ...(context.target || retained.target ? { target: { ...context.target, ...retained.target } } : {}),
    ...(context.numbers || retained.numbers ? { numbers: { ...context.numbers, ...retained.numbers } } : {}),
    ...(context.parameter || retained.parameter ? { parameter: { ...context.parameter, ...retained.parameter } } : {}) }) : variationProblem(Object.hasOwn(formats, error?.code) ? error.code : context.code ?? "operation", { ...context,
    detail: error?.detail ?? error?.message ?? error?.error ?? String(error ?? "Unknown failure") });
}
export const problemError = problem => Object.assign(new Error(problem.message), { problem, code: problem.code });

// Both saved projection and its reader remove only complete represented causes.
// Recognize the old summary envelope, never infer coverage from a substring.
export function remainingRunError(error, problems) {
  if (typeof error !== "string") return null;
  const represented = new Set(problems.map(problem => problem.message));
  const legacy = /^Captured Run result: \d+ jobs confirmed\. ([\s\S]*) Keep editing and inspect saved effects\.$/.exec(error);
  const detail = legacy ? legacy[1] : error;
  if (represented.has(detail)) return null;
  return [...new Set(detail.split("\n").filter(line => line && !represented.has(line)))].join("\n") || null;
}
export function backendDetails(result) {
  const describe = issue => typeof issue === "string" ? issue : [issue?.message, issue?.details].filter(Boolean).join(": ") || JSON.stringify(issue);
  const nodes = Object.entries(result.nodeErrors ?? result.failure?.nodeErrors ?? {}).map(([id, detail]) => `${id}: ${(detail.errors ?? [detail]).map(describe).join("; ")}`);
  return [result.failure?.reason, ...nodes].filter(Boolean).join("; ") || result.error || "backend returned no usable receipt";
}
export function backendProblem(result, context = {}) {
  const upload = context.phase === "upload", kind = result.failure?.kind;
  const code = upload ? kind === "filename" ? "upload-name" : result.status && result.status < 500 ? "upload-rejected" : "upload-unknown"
    : result.acceptance === "partial" ? "enqueue-partial" : result.acceptance === "uncertain" || kind === "transport" || !result.status || result.status >= 500 ? "enqueue-unknown" : "enqueue-rejected";
  return variationProblem(code, { ...context, detail: backendDetails(result), nodeErrors: result.nodeErrors ?? result.failure?.nodeErrors,
    numbers: { ...context.numbers, status: result.failure?.status ?? result.status } });
}

// Durable per-permutation evidence, not target outcomes or optimistic counts.
export function effectCounts(jobs, total = null) {
  const confirmed = jobs.filter(job => job.state === "confirmed").length;
  const partial = jobs.filter(job => job.state === "partial").length;
  const unknown = jobs.filter(job => ["started", "uncertain", "unknown"].includes(job.state)).length;
  const sent = jobs.filter(job => job.sent === true || job.result?.sent === true).length;
  return { sent, confirmed, partial, unknown, unsent: Number.isSafeInteger(total) ? Math.max(0, total - jobs.filter(job => job.sent === true || job.result?.sent === true || ["confirmed", "partial", "uncertain", "unknown", "started"].includes(job.state)).length) : null };
}
export const effectMessage = effects => `${effects.confirmed ?? "--"} confirmed, ${effects.partial ?? "--"} partial, ${effects.unknown ?? "--"} unknown, ${effects.unsent ?? "--"} unsent; ${effects.sent ?? "--"} sent.`;
