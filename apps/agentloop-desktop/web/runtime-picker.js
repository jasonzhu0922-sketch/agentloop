// Browsing is local to the carousel. Only an explicit choice starts a conversation.
export function createRuntimePicker({ element, node, onSelect }) {
  const dock = element('runtime-dock'), carousel = element('runtime-carousel'), track = element('runtime-track');
  const menu = element('runtime-menu'), dialog = element('runtime-picker'), list = element('runtime-options');
  const doc = dock.ownerDocument;
  const reducedMotion = doc.defaultView.matchMedia('(prefers-reduced-motion: reduce)');
  let runtimes = [], current = -1, preview = 0, direction = 1, timer;

  function show(index, animate = true) {
    preview = index;
    track.classList.toggle('sliding', animate);
    track.style.transform = `translateX(${-100 * preview}%)`;
    const name = runtimes[preview]?.displayName ?? '';
    carousel.title = name;
    carousel.setAttribute('aria-label', `${name}，${preview === current ? '当前助手' : '点击切换'}`);
  }
  function pause() { clearTimeout(timer); }
  function browse(delay = 400) {
    pause();
    if (carousel.disabled || reducedMotion.matches || doc.hidden || dialog.open) return;
    timer = setTimeout(() => {
      if (preview === runtimes.length - 1) direction = -1;
      else if (preview === 0) direction = 1;
      show(preview + direction);
      browse(680);
    }, delay);
  }
  function reset() { pause(); show(Math.max(0, current), false); }
  carousel.onpointerenter = event => { if (event.pointerType === 'mouse') browse(); };
  carousel.onpointerleave = reset;
  carousel.onpointerdown = event => {
    pause();
    // During a transition the outgoing card can still be under the pointer.
    const card = event.target.closest('.runtime-card');
    if (card) show(Array.from(track.children).indexOf(card), false);
  };
  carousel.onfocus = pause;
  carousel.onblur = reset;
  carousel.onkeydown = event => {
    pause();
    if (carousel.disabled || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    show((preview + (event.key === 'ArrowRight' ? 1 : -1) + runtimes.length) % runtimes.length);
  };
  doc.addEventListener('visibilitychange', reset);
  reducedMotion.addEventListener('change', reset);

  function openPicker() {
    if (menu.disabled || menu.hidden) return;
    reset();
    list.replaceChildren();
    runtimes.forEach((runtime, index) => {
      const option = node('button', 'runtime-option', runtime.displayName);
      option.type = 'button';
      option.setAttribute('aria-current', String(index === current));
      option.onclick = () => {
        dialog.close();
        if (index !== current) return onSelect(runtime.id);
      };
      list.append(option);
    });
    dialog.showModal();
  }
  menu.onclick = openPicker;
  carousel.onclick = () => {
    pause();
    if (carousel.disabled) return;
    return preview === current ? openPicker() : onSelect(runtimes[preview].id);
  };
  element('runtime-close').onclick = () => dialog.close();
  dialog.onkeydown = event => { if (event.key === 'Escape') event.stopPropagation(); };

  return {
    setRuntimes(rows) {
      runtimes = rows;
      dock.hidden = !rows.length;
      track.replaceChildren();
      for (const runtime of rows) {
        const card = node('span', 'runtime-card');
        card.append(node('strong', '', runtime.displayName), node('small'));
        track.append(card);
      }
    },
    update(runtimeId, locked) {
      current = runtimes.findIndex(runtime => runtime.id === runtimeId);
      menu.hidden = !runtimes.length || (runtimes.length === 1 && current >= 0);
      carousel.disabled = menu.disabled = locked || menu.hidden;
      if (dialog.open) dialog.close();
      runtimes.forEach((_, index) => {
        track.children[index].lastChild.textContent = index === current ? '当前助手' : '点击切换';
      });
      reset();
    },
  };
}
