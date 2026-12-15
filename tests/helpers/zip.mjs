// Build ordinary stored ZIP members in memory; no real media or ZIP tooling.
const encoder = new TextEncoder();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function testZip(members = [], comment = "") {
  const entries = members.map(({ name, text = "" }) => ({ name: encoder.encode(name), data: encoder.encode(text) }));
  const note = encoder.encode(comment);
  const localSize = entries.reduce((size, entry) => size + 30 + entry.name.length + entry.data.length, 0);
  const directorySize = entries.reduce((size, entry) => size + 46 + entry.name.length, 0);
  const bytes = new Uint8Array(localSize + directorySize + 22 + note.length);
  const view = new DataView(bytes.buffer);
  let local = 0, directory = localSize;
  for (const { name, data } of entries) {
    const checksum = crc32(data);
    view.setUint32(local, 0x04034b50, true);
    view.setUint16(local + 4, 20, true);
    view.setUint16(local + 6, 0x800, true);
    view.setUint32(local + 14, checksum, true);
    view.setUint32(local + 18, data.length, true);
    view.setUint32(local + 22, data.length, true);
    view.setUint16(local + 26, name.length, true);
    bytes.set(name, local + 30);
    bytes.set(data, local + 30 + name.length);

    view.setUint32(directory, 0x02014b50, true);
    view.setUint16(directory + 4, 20, true);
    view.setUint16(directory + 6, 20, true);
    view.setUint16(directory + 8, 0x800, true);
    view.setUint32(directory + 16, checksum, true);
    view.setUint32(directory + 20, data.length, true);
    view.setUint32(directory + 24, data.length, true);
    view.setUint16(directory + 28, name.length, true);
    view.setUint32(directory + 42, local, true);
    bytes.set(name, directory + 46);
    local += 30 + name.length + data.length;
    directory += 46 + name.length;
  }
  view.setUint32(directory, 0x06054b50, true);
  view.setUint16(directory + 8, entries.length, true);
  view.setUint16(directory + 10, entries.length, true);
  view.setUint32(directory + 12, directorySize, true);
  view.setUint32(directory + 16, localSize, true);
  view.setUint16(directory + 20, note.length, true);
  bytes.set(note, directory + 22);
  return bytes;
}

export const archiveName = "logo_set.zip";
export const archiveMembers = [
  { name: "icons/aurora.svg", text: "<svg/>" },
  { name: "manifest.txt", text: "Synthetic icon set" },
];
export const archiveGraph = {
  4: { class_type: "PrimitiveString", inputs: { value: "logo_set" } },
  "10:63": { class_type: "KosmozooOpticalIconSet", inputs: { filename_prefix: ["4", 0], theme: "Aurora" } },
  11: { class_type: "PreviewImage", inputs: { images: ["10:63", 0] } },
  12: { class_type: "PreviewAny", inputs: { source: ["10:63", 1] } },
  13: { class_type: "KosmozooZipDownload", inputs: { zip: ["10:63", 1] } },
};
export const archiveSchema = {
  PrimitiveString: { input: { required: { value: ["STRING"] } }, output: ["STRING"] },
  KosmozooOpticalIconSet: { input: { required: { filename_prefix: ["STRING"], theme: ["STRING"] } }, output: ["IMAGE", "STRING"], output_node: true },
  PreviewImage: { input: { required: { images: ["IMAGE"] } }, output_node: true },
  PreviewAny: { input: { required: { source: ["STRING"] } }, output_node: true },
  KosmozooZipDownload: { input: { required: { zip: ["STRING"] } }, output_node: true },
};
