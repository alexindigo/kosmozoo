// Raster-only text evidence. Dominant pixels supply the painted background;
// the strongest text pixels must fit attention's blend line, not quiet text's.
function analyzeNamePaint(pixels, attention, quiet) {
  const rgb = color => color.match(/[\d.]+/g).slice(0, 3).map(Number);
  const counts = new Map();
  for (const pixel of pixels) {
    const key = pixel.join(',');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const background = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0].split(',').map(Number);
  if (!background) return { painted: false, strongest: [] };
  const distance = pixel => Math.hypot(...pixel.map((v, i) => v - background[i]));
  const maximum = Math.max(...pixels.map(distance));
  const lineDistance = (pixel, color) => {
    const direction = color.map((v, i) => v - background[i]);
    const square = direction.reduce((sum, v) => sum + v * v, 0);
    const alpha = square ? Math.max(0, Math.min(1, direction.reduce((sum, v, i) => sum + v * (pixel[i] - background[i]), 0) / square)) : 0;
    return Math.max(...pixel.map((v, i) => Math.abs(v - background[i] - alpha * direction[i])));
  };
  // LCD antialiasing uses separate coverage per channel at glyph edges. The
  // top 20% of contrast still includes those colored fringes. Inspect the peak
  // ink (including its one-level rounding peers), not partially covered edges.
  const strongest = pixels.filter(pixel => distance(pixel) >= Math.max(8, maximum - 1)).map(pixel => ({
    attention: lineDistance(pixel, rgb(attention)), quiet: lineDistance(pixel, rgb(quiet)),
  }));
  return { background, maximum, strongest, painted: strongest.length > 0 &&
    strongest.every(pixel => pixel.attention <= 4 && pixel.quiet > pixel.attention + 3) };
}
module.exports = { analyzeNamePaint };
