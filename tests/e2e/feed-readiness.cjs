function settledFeed(state, col) {
  const virtualizer = state.feedVirtualizer();
  return !!col && !!virtualizer && state.feedActivity() === 'settled' &&
    !virtualizer.scrollState && state.feedScrollTop() === col.scrollTop;
}

async function waitForSettledFeed(page) {
  return page.poll(`(async()=>(${settledFeed.toString()})(
    (await import('/store/instance.js')).appStore.state,
    document.querySelector('#candidatesCol')))()`, 20000);
}

module.exports = { settledFeed, waitForSettledFeed };
