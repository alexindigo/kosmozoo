// Transform only the fixed catalogue's literal expected wording, never product output.
const scopedCodes = new Set([
  'history-receipt', 'output-type', 'output-path', 'output-directory', 'output-budget',
  'dynamic-option', 'dynamic-default', 'destination-missing', 'destination-value',
  'destination-unchecked', 'resource-root', 'plan-binding', 'value-encoding',
  'numeric-text', 'numeric-step', 'numeric-order', 'value-type', 'value-choice',
  'value-bound', 'resource-reference', 'parameter-missing', 'transfer-unsupported',
  'template-empty', 'candidate-connection', 'graph-link', 'range-integer',
  'range-step', 'range-bounds', 'range-size', 'range-clamp', 'relative-clamped',
  'operation', 'relative-absent', 'connection-empty', 'deduplicated', 'drop-skipped',
  'images-merged', 'template-budget', 'invalid-plan', 'work-budget', 'missing-class', 'schema-incomplete',
]);
function expectedScopedMessage(test) {
  if (test.context?.parameter?.id !== 'n.steps') return test.message;
  if (test.code === 'comparison-reply') return test.message.replace(/, (?:Steps|Image):/, ':');
  if (!scopedCodes.has(test.code)) return test.message;
  return test.message.replace(/^(?:(?:b\.png, )?(?:Steps|Output name|Image)|b\.png)(?:, (?:Value|From|To|Step))?(?:: |, )/, '');
}
module.exports = { expectedScopedMessage };
