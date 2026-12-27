const assert = require('node:assert/strict');
const { addParameter } = require('./variation-add-helpers.cjs');
async function parameterRemoval({ cdp, check, parameterId }) {
  const row = `[data-param-key="${parameterId}"]`, button = row + ' .vz-parameter-remove';
  const read = `(()=>{const h=document.querySelector('${row} .vz-parameter-heading').getBoundingClientRect(),el=document.querySelector('${button}'),b=el.getBoundingClientRect(),s=el.querySelector('svg').getBoundingClientRect();return {header:h.toJSON(),button:b.toJSON(),gaps:[s.left-b.left,b.right-s.right,s.top-b.top,b.bottom-s.bottom],checkboxes:document.querySelectorAll('${row} .vz-parameter-heading input').length,native:el instanceof HTMLButtonElement,enabled:!el.disabled,name:el.getAttribute('aria-label')?.trim()||el.title.trim()}})()`;
  const removed = `(()=>{const item=document.querySelector('[data-catalogue-id="${parameterId}"]');return !document.querySelector('${row}')&&!!item&&!item.classList.contains('vz-catalogue-hidden')&&item.getClientRects().length>0})()`;
  const geometry = await cdp.evaluate(read);
  assert.equal(geometry.checkboxes, 0);
  assert(Math.max(...geometry.gaps)-Math.min(...geometry.gaps)<=1);
  assert(Math.abs(geometry.header.right-geometry.button.right)<=1);
  assert(geometry.native && geometry.enabled && geometry.name, 'enabled native Remove button has an accessible name');
  assert(geometry.button.width > 0 && geometry.button.height > 0, 'Remove button has a visible border box');
  await cdp.clickAt(button);
  await cdp.poll(removed);
  await addParameter(cdp, parameterId);
  const restored = await cdp.evaluate(read);
  assert(restored.native && restored.enabled);
  assert.deepEqual([restored.button.width, restored.button.height, restored.name], [geometry.button.width, geometry.button.height, geometry.name]);
  await cdp.evaluate(`document.querySelector('${button}').focus()`);
  await cdp.keyTrusted(' ', { code:'Space', vk:32 });
  await cdp.poll(removed);
  await addParameter(cdp, parameterId);
  check('parameter removal: top-right named native button, symmetric gaps, pointer/Space catalogue return and re-add', true, JSON.stringify(geometry));
}
module.exports = parameterRemoval;
