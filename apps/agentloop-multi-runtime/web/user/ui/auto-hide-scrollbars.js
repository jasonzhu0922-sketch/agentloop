// Capture also covers nested scrollers created later (messages, previews, dialogs).
export function installAutoHideScrollbars(root = document) {
  const timers = new WeakMap();
  root.addEventListener("scroll", (event) => {
    const target = event.target === root ? root.scrollingElement : event.target;
    if (!target?.classList) return;
    clearTimeout(timers.get(target));
    target.classList.add("is-scrolling");
    timers.set(target, setTimeout(() => {
      target.classList.remove("is-scrolling");
      timers.delete(target);
    }, 800));
  }, { capture: true, passive: true });
}
