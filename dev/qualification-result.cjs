// Publication consumes this receipt only after the canonical runner completes.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const registry = require('../tests/e2e/registry.cjs');
const { discoverSource } = require('../tests/e2e/qualification-source.cjs');
const { engineImageIdentity } = require('../tests/e2e/qualification-prerequisites.cjs');

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function validateQualification(summary, expected, cases = registry.selectScenarios({ group: 'automated' }).selected) {
  requireCondition(/^sha256:[a-f0-9]{64}$/.test(expected.imageId) && typeof expected.revision === 'string' && expected.revision.length > 0 &&
    /^[a-f0-9]{64}$/.test(expected.sourceIdentity), 'Invalid expected qualification identity');
  requireCondition(summary?.complete === true && summary.group === 'automated' && summary.exitCode === 0 &&
    ['PASS', 'PARTIAL'].includes(summary.status) && summary.interrupted === false &&
    Array.isArray(summary.failures) && summary.failures.length === 0, 'Incomplete or failed qualification');
  requireCondition(isDeepStrictEqual(summary.selected, cases.map(item => item.id)), 'Automated selection differs from registry');
  requireCondition(Array.isArray(summary.receipts) && summary.receipts.length === cases.length, 'Missing or duplicate scenario receipts');
  validateEngineEvidence(summary.images, expected);
  const seen = new Set();
  for (const item of cases) {
    const matches = summary.receipts.filter(receipt => receipt.id === item.id);
    requireCondition(matches.length === 1, 'Missing or duplicate scenario: ' + item.id);
    const receipt = matches[0];
    requireCondition(receipt.mode === item.mode && (receipt.status === 'PASS' || item.partial && receipt.status === 'PARTIAL'), 'Unqualified scenario: ' + item.id);
    requireCondition(Array.isArray(receipt.failures) && receipt.failures.length === 0 && (!receipt.blocked || receipt.blocked.length === 0), 'Scenario failures: ' + item.id);
    requireCondition(receipt.sourceIdentity === expected.sourceIdentity && receipt.baselineIdentity === null, 'Scenario source drift');
    validateEngineEvidence(receipt.images, expected);
    requireCondition(typeof receipt.receiptPath === 'string' && /^receipts\/scenario-[0-9]+\.json$/.test(receipt.receiptPath) && !seen.has(receipt.receiptPath), 'Missing or duplicate receipt path');
    seen.add(receipt.receiptPath);
  }
  requireCondition(Array.isArray(summary.sources) && summary.sources.length === 1 && summary.sources[0].status === 'PASS' &&
    summary.sources[0].sourceIdentity === expected.sourceIdentity, 'Candidate source drift');
  requireCondition(Array.isArray(summary.preparations), 'Missing preparation receipts');
  requireCondition(isDeepStrictEqual(summary.preparations.map(item => item.kind).sort(),
    ['candidate-source', 'images', 'candidate-build', 'capability', 'candidate-source-after'].sort()), 'Missing or duplicate preparations');
  for (const receipt of summary.preparations) {
    if (receipt.kind === 'images') {
      requireCondition(Array.isArray(receipt.blocked) && receipt.blocked.length === 0, 'Blocked image preparation');
      validateEngineEvidence(receipt.images, expected);
    } else requireCondition(receipt.status === 'PASS' && Array.isArray(receipt.failures) && receipt.failures.length === 0, 'Failed preparation receipt');
    requireCondition(typeof receipt.receiptPath === 'string' && /^receipts\/preparation-[0-9]+\.json$/.test(receipt.receiptPath) &&
      !seen.has(receipt.receiptPath), 'Missing or duplicate preparation receipt path');
    seen.add(receipt.receiptPath);
  }
  for (const kind of ['candidate-source', 'candidate-build', 'candidate-source-after']) {
    const records = summary.preparations?.filter(item => item.kind === kind) ?? [];
    requireCondition(records.length === 1 && records[0].status === 'PASS' && records[0].sourceIdentity === expected.sourceIdentity &&
      Array.isArray(records[0].failures) && records[0].failures.length === 0, 'Missing or drifting ' + kind);
  }
  return { revision: expected.revision, imageId: expected.imageId, sourceIdentity: expected.sourceIdentity, summary: expected.summaryPath };
}

function validateEngineEvidence(images, expected) {
  requireCondition(images?.engine?.id === expected.imageId && images.engine.revision === expected.revision, 'Engine image/revision mismatch');
}

function validateImageInspection(values, imageId, revision) {
  const image = engineImageIdentity(values, imageId, revision);
  requireCondition(image.id === imageId, 'Build image ID mismatch');
  return image;
}

function verifyReceiptFiles(summary, summaryPath, io = fs) {
  for (const receipt of [...summary.receipts, ...summary.preparations]) {
    const stored = JSON.parse(io.readFileSync(path.join(path.dirname(summaryPath), receipt.receiptPath), 'utf8'));
    const { receiptPath, ...preparation } = receipt;
    requireCondition(isDeepStrictEqual(stored, receiptPath.startsWith('receipts/preparation-') ? preparation : receipt), 'Receipt file differs: ' + receiptPath);
  }
}

async function qualificationResultMain(args, io = fs) {
  const [mode, ...values] = args;
  const read = filename => JSON.parse(io.readFileSync(filename, 'utf8'));
  if (mode === 'source' && values.length === 2) {
    const [sourceRoot, filename] = values;
    const receipt = await discoverSource({ sourceRoot, cwd: sourceRoot, env: { PATH: process.env.PATH },
      logDir: path.dirname(filename), identity: 'candidate-before-build' });
    requireCondition(receipt.status === 'PASS', 'Candidate source discovery failed');
    io.writeFileSync(filename, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
  } else if (mode === 'inspect' && values.length === 3) {
    const [filename, imageId, revision] = values;
    return validateImageInspection(read(filename), imageId, revision);
  } else if (mode === 'verify' && values.length === 4) {
    const [summaryPath, imageId, revision, sourcePath] = values;
    const summary = read(summaryPath), candidate = read(sourcePath);
    requireCondition(candidate.status === 'PASS', 'Invalid candidate source receipt');
    const receipt = validateQualification(summary, { summaryPath, imageId, revision, sourceIdentity: candidate.sourceIdentity });
    verifyReceiptFiles(summary, summaryPath, io);
    return receipt;
  } else throw new Error('Usage: qualification-result.cjs source ROOT OUTPUT | inspect JSON ID REVISION | verify SUMMARY ID REVISION SOURCE');
}

if (require.main === module) qualificationResultMain(process.argv.slice(2)).then(result => {
  if (result) console.log(JSON.stringify(result, null, 2));
}).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { validateQualification, validateEngineEvidence, validateImageInspection, verifyReceiptFiles, qualificationResultMain };
