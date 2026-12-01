import { makeHistoryClient } from "../../client-solid/features/variations/history-client.js";

export const preparedRun = (id, targetCount, admittedTotal) => ({
  id, targetCount, admittedTotal, manifestDigest: "a".repeat(64), captureState: "complete",
});

export const targetEffectCounts = (confirmed, unsent = 0) => ({
  sent: confirmed, confirmed, partial: 0, unknown: 0, unsent,
});

// Fake engine transport for the single-image, single-job editor scenarios. The
// real client must earn adoption from a compact receipt and paged proof.
export function singleJobHistory({ beforeRun = () => {}, beforeFinish = () => {}, proofHeader = header => header } = {}) {
  let captured, receipt;
  return makeHistoryClient({ api: {
    historyBegin(body) { captured = body; receipt = null; },
    historyPrepare(id) { return preparedRun(id, captured.targets.length, 1); },
    async historyRun(id, targetIndex, { manifestDigest }) {
      const problem = await beforeRun();
      const requestId = crypto.randomUUID();
      return receipt = { id, targetIndex, manifestDigest, requestId, planHash: "b".repeat(64),
        ...(problem ? { state: "rejected", effectCounts: targetEffectCounts(0, 1), problem }
          : { state: "confirmed", effectCounts: targetEffectCounts(1), proofHandle: requestId }) };
    },
    historyProof(_id, targetIndex, _proof, index) {
      const { id, host, filename, context } = captured.targets[targetIndex];
      const operations = [], applied = { ranges: [], imageParams: [] }, selections = { ranges: [], imageParams: [] };
      const operation = (channel, parameter, disposition) => operations.push({ id: `${channel}:${parameter}`, channel, parameter, disposition });
      const axis = (domain, channel, selection) => {
        for (const [parameter, { values }] of Object.entries(captured.recipe[domain])) {
          operation(selection, parameter, values.enabled ? "apply" : "off");
          selections[channel].push(parameter);
          if (values.enabled) { operation(channel, parameter, "apply"); applied[channel].push(parameter); }
        }
      };
      axis("numeric", "ranges", "rangeSelections");
      for (const domain of ["images", "enums", "texts", "candidates"]) axis(domain, "imageParams", "imageSelections");
      const naming = ["prefix", "suffix"];
      if (index !== undefined) return { index, promptId: "queued-1", applied, selections, naming };
      for (const field of naming) operation("naming", field, "apply");
      const { id: runId, requestId, manifestDigest, planHash } = receipt;
      return proofHeader({ id: runId, targetIndex, requestId, manifestDigest, planHash, total: 1, operations,
        acknowledgement: { version: 2, runId, requestId, target: { id, host, filename }, context } });
    },
    async historyFinish() {
      await beforeFinish();
      const { problem, effectCounts: effects } = receipt;
      return { submitted: effects.confirmed, total: 1, effects, outcome: problem ? "rejected" : "confirmed",
        leftovers: problem ? [{ index: 0, problem }] : [], problems: problem ? [problem] : [] };
    },
    historyProgress: () => ({ sent: receipt?.effectCounts.sent ?? 0, total: 1 }),
    historyList: () => ({ format: 1, items: [], nextCursor: null }),
  } });
}
