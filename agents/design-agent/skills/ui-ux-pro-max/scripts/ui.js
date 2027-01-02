// Included in the offline document. A page opts in by calling PrototypeUI.
window.PrototypeUI = function PrototypeUI(state, render, actions = {}) {
  const screens = new Map();
  for (const node of document.querySelectorAll('[data-screen]')) {
    const key = node.dataset.screen;
    if (!key || screens.has(key)) throw Error('Invalid screen');
    screens.set(key, node);
  }
  const history = [];
  let current = screens.keys().next().value;
  const paint = () => {
    for (const [key, node] of screens) {
      node.hidden = key !== current;
      node.classList.toggle('active', key === current);
    }
    render(state, current, ui);
  };
  const ui = {
    state,
    update(patch) { Object.assign(state, patch); paint(); },
    go(key) {
      if (!screens.has(key)) throw Error('Unknown screen');
      if (key !== current) history.push(current);
      current = key;
      paint();
    },
    back() { if (history.length) { current = history.pop(); paint(); } },
    adjust(key, delta, min = 0, max = Infinity) {
      ui.update({ [key]: Math.max(min, Math.min(max, state[key] + delta)) });
    },
    list(container, items, makeNode) { container.replaceChildren(...items.map(makeNode)); },
    dialog(id, open = true) {
      const dialog = document.getElementById(id);
      if (open) dialog.showModal();
      else dialog.close();
    },
  };
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-action],[data-go],[data-back],[data-open],[data-close]');
    if (!button || event.defaultPrevented || button.matches(':disabled,[aria-disabled="true"]')) return;
    const {action, go, back, open, close} = button.dataset;
    if (action && !Object.hasOwn(actions, action)) return;
    event.preventDefault();
    if (action) actions[action](state, ui, button);
    else if (go) ui.go(go);
    else if (back !== undefined) ui.back();
    else if (open) ui.dialog(open);
    else if (close !== undefined) button.closest('dialog')?.close();
  });
  paint();
  return ui;
};
