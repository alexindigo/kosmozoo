import { mediaExtension } from "/shared/backings/mime.mjs";

// Picker discovery only: the catalogue stays complete for upload collision
// evidence, and chosen or captured images keep their membership.
const PICKER_IMAGE_TYPES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif"]);

export const pickerImage = name => PICKER_IMAGE_TYPES.has(mediaExtension(name));
