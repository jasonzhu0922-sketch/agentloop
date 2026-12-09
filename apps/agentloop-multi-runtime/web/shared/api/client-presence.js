/** A lease belongs to this document, never to a saved login or a background Run. */
export function startClientPresence(report) {
  const clientId = crypto.randomUUID();
  let timer, pending = false, stopped = false;
  async function heartbeat() {
    if (pending || stopped) return;
    pending = true;
    try { await report({ clientId, online: true }); } catch { /* The server expires unreachable leases. */ }
    finally { pending = false; }
  }
  function resume() { stopped = false; clearInterval(timer); void heartbeat(); timer = setInterval(heartbeat, 25_000); }
  function pause() { stopped = true; clearInterval(timer); }
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  window.addEventListener("online", heartbeat);
  resume();
  return pause;
}
