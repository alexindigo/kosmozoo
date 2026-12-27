// Serializable browser predicate: an image mounts before its decoded src is published.
function decodedRootImage(image, search) {
  if (!image || !image.src) return false;
  return new URL(image.src).search === search && image.naturalWidth > 0;
}

function acceptedFaceRecordForHash(record, hash) {
  return !!hash && record?.image?.hash === hash ? record : false;
}

async function waitForAcceptedFaceRecord(page, side, hash) {
  return page.poll(`(async()=>{
    const store=(await import('/store/instance.js')).appStore;
    return (${acceptedFaceRecordForHash.toString()})(store.actions['face-alignment'].acceptedRecord(${JSON.stringify(side)}),${JSON.stringify(hash)});
  })()`, 20000);
}

async function withHeldDetectorReplies(page, run) {
  await page.send('Fetch.enable', { patterns: [{
    urlPattern: '*/api/plugins/detector/detect', requestStage: 'Response',
  }] });
  try { return await run(); }
  finally { await page.send('Fetch.disable'); }
}

module.exports = { decodedRootImage, acceptedFaceRecordForHash, waitForAcceptedFaceRecord, withHeldDetectorReplies };
