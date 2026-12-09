/** Only an open, authenticated Desktop document renews a presence lease. */
export function startDesktopPresence(csrfToken) {
  const clientId = crypto.randomUUID();
  let timer, pending = false, stopped = false;
  async function heartbeat() {
    if (pending || stopped) return;
    pending = true;
    try {
      await fetch('/api/presence', { method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', 'X-Desktop-CSRF': csrfToken }, body: JSON.stringify({ clientId, online: true }) });
    } catch { /* The account service expires unreachable leases. */ }
    finally { pending = false; }
  }
  function resume() { stopped = false; clearInterval(timer); void heartbeat(); timer = setInterval(heartbeat, 25_000); }
  window.addEventListener('pagehide', () => { stopped = true; clearInterval(timer); });
  window.addEventListener('pageshow', resume);
  window.addEventListener('online', heartbeat);
  resume();
}
