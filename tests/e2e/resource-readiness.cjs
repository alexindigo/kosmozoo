// Serializable browser predicate: an image mounts before its decoded src is published.
function decodedRootImage(image, search) {
  if (!image || !image.src) return false;
  return new URL(image.src).search === search && image.naturalWidth > 0;
}

module.exports = { decodedRootImage };
