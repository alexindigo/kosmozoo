// Match browser-applied offsets using the virtualizer's rounding tolerance.
export const matchesScrollOffset = (actual, expected) => Math.abs(actual - expected) < 1.5;

export function makeProgrammaticMotion() {
  const expected = [];
  let landing = false;
  return {
    expect(top, kind) {
      if (!Number.isFinite(top)) return;
      expected.push({ top, kind });
      if (kind === "landing") landing = true;
    },
    classify(top) {
      // Match the closest write, preferring the latest on ties. The browser
      // can deliver or coalesce writes independently of their registration.
      let match = -1;
      for (let i = 0; i < expected.length; i++) {
        const offset = expected[i].top;
        if (matchesScrollOffset(top, offset) &&
            (match < 0 || Math.abs(top - offset) <= Math.abs(top - expected[match].top))) match = i;
      }
      return match < 0 ? "user" : expected.splice(match, 1)[0].kind;
    },
    retire() {
      expected.length = 0;
      const wasLanding = landing;
      landing = false;
      return wasLanding;
    },
  };
}
