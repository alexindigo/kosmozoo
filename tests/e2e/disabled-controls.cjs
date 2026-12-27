const path = require('node:path');

// The build's Babel parser is already in the qualification DENO_DIR. It is
// self-contained, so the Node browser driver can use the same locked parser.
function buildParserPath(lock, cache) {
  const versions = Object.keys(lock.npm).filter(key => key.startsWith('@babel/parser@'));
  if (versions.length !== 1) throw new Error('Expected one build Babel parser in deno.lock');
  return path.join(cache, 'npm/registry.npmjs.org/@babel/parser', versions[0].slice('@babel/parser@'.length), 'lib/index.js');
}

function findDisabledControls(source, file, parse) {
  const ast = parse(source, { sourceType: 'module', plugins: ['jsx'] });
  const found = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'JSXOpeningElement') {
      const element = source.slice(node.name.start, node.name.end);
      const labels = node.attributes.filter(attr => attr.type === 'JSXAttribute' &&
        ['class', 'variant', 'label', 'type', 'size'].includes(attr.name.name) && attr.value?.type === 'StringLiteral')
        .map(attr => `${attr.name.name}=${JSON.stringify(attr.value.value)}`).sort();
      const control = element + (labels.length ? '[' + labels.join(',') + ']' : '');
      function record(attribute, value) {
        found.push({ file, line: attribute.loc.start.line, control, disabled: value });
      }
      function spreadProperties(object) {
        if (object.type !== 'ObjectExpression') return;
        for (const property of object.properties) {
          if (property.type === 'SpreadElement') spreadProperties(property.argument);
          else if (property.type === 'ObjectProperty' &&
            ((!property.computed && property.key.name === 'disabled') || property.key.value === 'disabled'))
            record(property, source.slice(property.value.start, property.value.end));
        }
      }
      for (const attr of node.attributes) {
        if (attr.type === 'JSXAttribute' && attr.name.name === 'disabled') {
          const value = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value;
          record(attr, value ? source.slice(value.start, value.end) : 'true');
        } else if (attr.type === 'JSXSpreadAttribute') spreadProperties(attr.argument);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object' && value.type) visit(value);
    }
  }
  visit(ast);
  return found;
}

function compareDisabledControls(found, approved) {
  const key = row => JSON.stringify([row.file, row.control, row.disabled]);
  const remaining = [...found], failures = [];
  for (const row of approved) {
    if (!row.approval) throw new Error(`Missing approval text: ${key(row)}`);
    const index = remaining.findIndex(item => key(item) === key(row));
    if (index < 0) failures.push(`approved disabled control missing: ${row.file}: ${row.control}`);
    else remaining.splice(index, 1);
  }
  failures.push(...remaining.map(row => `unapproved disabled control: ${row.file}:${row.line}: ${row.control} disabled={${row.disabled}}`));
  return failures;
}

// Exact controls, not file exceptions. Generic forwarding primitives have
// their own documented component contracts; consumer attributes are separate.
const approvedDisabledControls = [
  { file: 'components/IconButton.tsx', control: 'button[type="button"]', disabled: 'props.disabled',
    approval: '~/Documents/kosmozoo/plans/topbar-source-progress/plan.md:340: IconButton gains optional disabled input.' },
  { file: 'components/Checkbox.tsx', control: 'input[type="checkbox"]', disabled: 'local.disabled',
    approval: '~/Documents/kosmozoo/plans/variations-dialog-polish/plan.md:49: native Checkbox includes disabled prop.' },
  { file: 'components/HostPicker.tsx', control: 'IconButton[variant="pin"]', disabled: '!!store.state.sourceSaving[n]',
    approval: '~/Documents/kosmozoo/plans/topbar-source-progress/plan.md:145: disable same-source toggles during save.' },
  { file: 'components/HostPicker.tsx', control: 'IconButton[variant="auto-refresh"]', disabled: 'h().kind === "folder" || !!store.state.sourceSaving[n]',
    approval: '~/Documents/kosmozoo/plans/topbar-source-progress/plan.md:138-145: folder refresh disabled with reason; toggles disabled during save.' },
  { file: 'components/EntryActions.tsx', control: 'IconButton[class="entry-action"]', disabled: 'action.disabled',
    approval: '~/Documents/kosmozoo/plans/archive-seen-and-star/plan.md:7,29-30: only archive voting buttons disabled.' },
  { file: 'components/ModeSwitch.tsx', control: 'button[type="button"]', disabled: 'props.disabled',
    approval: '~/Documents/kosmozoo/plans/variations-reset-autoresolve-seed/plan.md:14,26: seed switch disabled by override, shared switch forwarding.' },
  { file: 'components/ModeSwitch.tsx', control: 'IconButton', disabled: 'props.disabled',
    approval: '~/Documents/kosmozoo/plans/variations-reset-autoresolve-seed/plan.md:14,26: seed switch disabled by override, shared switch forwarding.' },
  { file: 'features/variations/ParameterRow.tsx', control: 'IconButton[size="sm",variant="plain vz-parameter-reset"]', disabled: '!props.row().canReset',
    approval: '~/Documents/kosmozoo/plans/variations-reset-autoresolve-seed/plan.md:7: Reset disabled at initial row state.' },
  { file: 'features/variations/InputPicker.tsx', control: 'IconButton[size="md"]', disabled: 'props.resourceRoot !== "output"',
    approval: '~/Documents/kosmozoo/plans/picker-judgment-filters/plan.md:13-14: input files have no votes; filters disabled.' },
  { file: 'features/variations/VariationsModal.tsx', control: 'ModeSwitch[label="Seed"]', disabled: 'seed().disabled',
    approval: '~/Documents/kosmozoo/plans/variations-reset-autoresolve-seed/plan.md:14: seed override wins and disables switch.' },
  { file: 'features/variations/VariationsModal.tsx', control: 'button[class="vz-run"]', disabled: '!!destinationProblem() || !read(editor.canRun)',
    approval: 'docs/spec.md:529: Run disabled without admitted work; ~/Documents/kosmozoo/plans/same-host-choice-conflict/plan.md:23: conflicts disable Run until resolved.' },
  { file: 'features/variations/VariationsModal.tsx', control: 'Checkbox[size="option"]', disabled: '!!decision()',
    approval: '~/Documents/kosmozoo/ARCHITECTURE.md, "Unavailable actions are absent": modal inert isolation is kept; this is the editor behind the discard question.' },
  // This check used to exempt the whole file. Kept as it was until the user
  // decides whether Cancel Run disappears once cancelling has started.
  { file: 'features/variations/VariationsModal.tsx', control: 'button[class="vz-cancel-run",type="button"]', disabled: '!read(editor.canCancelRun)',
    approval: 'Former whole-file exception of this check; user decision pending.' },
];

module.exports = { buildParserPath, findDisabledControls, compareDisabledControls, approvedDisabledControls };
