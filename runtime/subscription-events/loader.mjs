// Keep the optional observer outside pi's extension-loader failure boundary.
// Never expose the import exception: it may include private paths or provider data.
export async function loadObserver(pi, {
  load = () => import('./monitor.mjs'),
  notify = async () => (await import('./emit.mjs')).emitFailure('observer_unavailable'),
  warn = (text) => console.error(text),
} = {}) {
  try {
    const observer = await load();
    await observer.default(pi);
    return true;
  } catch {
    warn('SUBSCRIPTION_OBSERVER_UNAVAILABLE: 관찰 안 됨; lane execution may continue; startup/model unconfirmed');
    try { await notify(); }
    catch { warn('subscription observer warning final delivery unconfirmed'); }
    return false;
  }
}
export default function observerLoader(pi) { return loadObserver(pi); }
