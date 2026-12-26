// Install before navigation's media mounts. readyState describes decoded data,
// not whether the compositor has presented a frame for the current seek/source.
function observePresentedFrames(doc = document, Observer = MutationObserver) {
  const states = new Map();
  function forget(video) {
    const state = states.get(video);
    if (!state) return;
    video.cancelVideoFrameCallback(state.callback);
    video.removeEventListener('seeking', state.reset);
    video.removeEventListener('emptied', state.reset);
    states.delete(video);
  }
  function scan() {
    for (const video of states.keys()) if (!video.isConnected) forget(video);
    for (const video of doc.querySelectorAll('.fr-preview video')) {
      if (states.has(video)) continue;
      const state = { presented: false, source: null, time: null, callback: null };
      state.reset = () => { state.presented = false; };
      function presented() {
        // Chromium can present the sought frame before publishing seeked and
        // HAVE_CURRENT_DATA. Remember that presentation; has() still requires
        // the same source/position to finish becoming ready.
        state.presented = true;
        state.source = video.currentSrc;
        state.time = video.currentTime;
        state.callback = video.requestVideoFrameCallback(presented);
      }
      states.set(video, state);
      video.addEventListener('seeking', state.reset);
      video.addEventListener('emptied', state.reset);
      state.callback = video.requestVideoFrameCallback(presented);
    }
  }
  const observer = new Observer(scan);
  observer.observe(doc, { childList: true, subtree: true });
  scan();
  return {
    has(video) {
      const state = states.get(video);
      return !!state?.presented && state.source === video.currentSrc && state.time === video.currentTime &&
        video.isConnected && video.readyState >= 2 && !video.seeking;
    },
    dispose() {
      observer.disconnect();
      for (const video of states.keys()) forget(video);
    },
  };
}

module.exports = { observePresentedFrames };
