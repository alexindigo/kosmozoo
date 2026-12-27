function observePointerTargets(doc = document, now = () => performance.now()) {
  const events = [];
  function record(event) {
    events.push({ type: event.type, at: now(), x: event.clientX, y: event.clientY,
      trusted: event.isTrusted, buttons: event.buttons,
      tag: event.target.tagName, id: event.target.id, className: event.target.className,
      rail: event.target.closest?.('#feedRail')?.id,
      entry: event.target.closest?.('.fr-row')?.querySelector('.fr-tick')?.dataset.entryId });
  }
  const types = ['pointerover', 'pointerout', 'pointermove', 'pointerdown', 'pointerup', 'scroll', 'scrollend'];
  for (const type of types) doc.addEventListener(type, record, true);
  return { events, dispose() { for (const type of types) doc.removeEventListener(type, record, true); } };
}
async function hoverAt(page, x, y) {
  // CDP's button field also affects Chromium's delivered buttons mask.
  // A hover must name "none", not inherit the driver's click default.
  await page.mouse('mouseMoved', x, y, { button: 'none', buttons: 0 });
}
async function settleFeed(page, store) {
  const frames = 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))';
  // Input completion can precede the compositor's scroll notification. First
  // let the app observe it, then let its settle/snap owner finish before browsing.
  await page.evaluate(frames);
  await page.poll(`(async()=>${store}.state.feedActivity()==='settled')()`);
  await page.evaluate(frames);
}

module.exports = { observePointerTargets, hoverAt, settleFeed };
