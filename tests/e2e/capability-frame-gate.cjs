// Delay knowledge, not its revision. A warmed engine may first publish known
// capabilities: give that epoch a controlled unknown predecessor, then release
// the original newer frame unchanged. Never consume its revision while held.
function createCapabilityFrameGate() {
  let pending = null, observedEpoch = null;
  function membershipOnly(frame) {
    for (const source of Object.values(frame.sources)) {
      delete source.online;
      delete source.capabilities;
      delete source.stale;
    }
    return { data: JSON.stringify(frame), lastEventId: `${frame.epoch}:${frame.revision}` };
  }
  function accept(event, held) {
    const frame = JSON.parse(event.data);
    if (held && (pending || Object.values(frame.sources).some(source => source.capabilities !== null))) {
      pending = { data: event.data, lastEventId: event.lastEventId };
      if (observedEpoch !== frame.epoch) {
        if (frame.revision < 1) throw new Error('Known first frame needs a predecessor revision');
        observedEpoch = frame.epoch;
        frame.revision--;
        return membershipOnly(frame);
      }
      return null;
    }
    observedEpoch = frame.epoch;
    // Withhold the registry observation as a whole. Membership-only frames
    // are valid and leave discovery responsible for acquiring that knowledge.
    if (held) return membershipOnly(frame);
    return event;
  }
  function release() {
    const event = pending;
    pending = null;
    return event;
  }
  return { accept, release };
}

module.exports = { createCapabilityFrameGate };
