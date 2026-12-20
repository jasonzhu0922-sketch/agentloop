let nextTextId = 0;

// Measure rendered lines so both explicit newlines and wrapping count. The
// complete text stays in the DOM and in the owning message for copying/sending.
export function installUserMessageFolding(container) {
  const controls = new WeakMap();
  function refresh() {
    for (const message of container.querySelectorAll('.msg.user')) {
      const text = message.querySelector('.msg-text');
      if (!text || !text.getClientRects().length) continue;
      const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight);
      if (!Number.isFinite(lineHeight)) continue;
      const overflowing = text.scrollHeight > lineHeight * 15 + 1;
      let button = controls.get(text);
      if (!button && overflowing) {
        text.id ||= `user-message-text-${++nextTextId}`;
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'user-message-toggle';
        button.textContent = '显示更多';
        button.setAttribute('aria-expanded', 'false');
        button.setAttribute('aria-controls', text.id);
        button.onclick = () => {
          const expanded = message.classList.toggle('user-input-expanded');
          button.setAttribute('aria-expanded', String(expanded));
          button.textContent = expanded ? '收起' : '显示更多';
        };
        text.after(button);
        controls.set(text, button);
      }
      if (button) button.hidden = !overflowing;
    }
  }
  const mutations = new MutationObserver(records => {
    // Assistant streaming and the toggle's own label do not require measuring
    // all user messages again.
    if (records.some(record => [...record.addedNodes].some(node =>
      node.nodeType === 1 && (node.matches('.msg.user') || node.querySelector('.msg.user'))))) refresh();
  });
  mutations.observe(container, { childList: true, subtree: true });
  let width;
  const resize = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width === width) return;
    width = entry.contentRect.width;
    refresh();
  });
  resize.observe(container);
  refresh();
  return () => { mutations.disconnect(); resize.disconnect(); };
}
