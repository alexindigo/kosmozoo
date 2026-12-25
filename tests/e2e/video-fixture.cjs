// Executed in the browser before publishing any generated fixture.
async function recordTallVideo() {
  const canvas = document.createElement('canvas');
  canvas.width = 1080; canvas.height = 1920;
  const ctx = canvas.getContext('2d');
  const stream = canvas.captureStream(0), chunks = [];
  const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
  let frames, timer, url;
  const video = document.createElement('video');
  function drawFrame() {
    ctx.fillStyle = '#285770'; ctx.fillRect(0, 0, 1080, 1920);
    ctx.fillStyle = '#477b65'; ctx.fillRect(540, 0, 540, 1920);
    stream.getVideoTracks()[0].requestFrame();
  }
  const failed = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Tall video fixture produced no decodable frame')), 30000);
    recorder.onerror = () => reject(new Error('Tall video fixture recording failed'));
    video.onerror = () => reject(new Error('Tall video fixture decoding failed'));
  });
  async function recordAndDecode() {
    const firstData = new Promise(resolve => {
      recorder.ondataavailable = event => {
        if (event.data.size) { chunks.push(event.data); resolve(); }
      };
    });
    const stopped = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start(100);
    frames = setInterval(drawFrame, 50);
    drawFrame();
    await firstData;
    clearInterval(frames);
    recorder.stop(); await stopped;
    const blob = new Blob(chunks, { type: 'video/webm' });
    if (!blob.size) throw new Error('Tall video fixture is empty');
    const decoded = new Promise(resolve => { video.onloadeddata = resolve; });
    video.muted = true; video.preload = 'auto';
    url = URL.createObjectURL(blob); video.src = url;
    video.load(); await decoded;
    if (video.readyState < 2 || video.videoWidth !== 1080 || video.videoHeight !== 1920) {
      throw new Error('Tall video fixture has no decoded 1080x1920 frame');
    }
    let binary = '';
    for (const byte of new Uint8Array(await blob.arrayBuffer())) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  try { return await Promise.race([recordAndDecode(), failed]); }
  finally {
    clearTimeout(timer); clearInterval(frames);
    if (recorder.state !== 'inactive') recorder.stop();
    stream.getTracks().forEach(track => track.stop());
    video.removeAttribute('src'); video.load();
    if (url) URL.revokeObjectURL(url);
  }
}

module.exports = { recordTallVideo };
