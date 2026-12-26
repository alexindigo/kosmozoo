// Judge each uninterrupted scrolling stretch against its own settled state.
// Event timestamps are diagnostics, never a substitute for feed activity.
function judgeRailMotion({ frames, events, transitions = [] }) {
  const reasons = [], stretches = [];
  let settled = null, stretch = null, transitionIndex = 0, settledBetweenFrames = false;
  for (const [index, frame] of frames.entries()) {
    while (transitionIndex < transitions.length && transitions[transitionIndex].at <= frame.at) {
      if (transitions[transitionIndex].activity === 'settled') {
        stretch = null;
        settled = null;
        settledBetweenFrames = true;
      }
      transitionIndex++;
    }
    if (frame.activity !== 'scrolling') {
      stretch = null;
      if (frame.activity === 'settled') {
        settled = frame;
        settledBetweenFrames = false;
      }
      continue;
    }
    if (!stretch) {
      // An observed settle may fall entirely between animation frames. There
      // is then no settled snapshot: freeze the new stretch's first frame.
      const reference = settled ?? (settledBetweenFrames ? frame : null);
      stretch = { start: index, reference, frames: 0, movingFrames: 0, markers: [] };
      stretches.push(stretch);
      settledBetweenFrames = false;
      if (!reference) reasons.push(`frame ${index}: scrolling without a preceding settled frame`);
    }
    stretch.frames++;
    if (!frame.marker) continue;
    if (frame.marker !== frame.target) reasons.push(`frame ${index}: marker does not follow target`);
    if (!stretch.reference) continue;
    for (const field of ['current', 'trail', 'url', 'memory', 'name']) {
      if (frame[field] !== stretch.reference[field]) reasons.push(`frame ${index}: ${field} changed while scrolling`);
    }
    if (frame.marker !== stretch.reference.marker) {
      stretch.movingFrames++;
      if (!stretch.markers.includes(frame.marker)) stretch.markers.push(frame.marker);
    }
  }
  if (events.length < 4) reasons.push('fewer than four scroll events');
  if (!stretches.some(s => s.movingFrames >= 3 && s.markers.length >= 2)) {
    reasons.push('no stretch has three moving frames and two different markers');
  }
  const eventGaps = events.slice(1).map((event, index) => event.at - events[index].at);
  return {
    ok: reasons.length === 0, reasons, events: events.length,
    maxGap: eventGaps.length ? Math.max(...eventGaps) : null,
    stretches: stretches.map(({ reference, ...summary }) => summary),
  };
}

module.exports = { judgeRailMotion };
