// Keep the conversation mounted while the current tab displays local settings.
export function installSettingsPage({ element, settings }) {
  const chat = element('chat-page'), page = element('model-settings');
  const back = element('model-settings-close');
  const account = element('account-actions'), chatFooter = account.parentElement;
  const settingsFooter = element('settings-account');
  const title = document.title;
  let opener;
  function enter() {
    chat.hidden = true;
    page.hidden = false;
    settingsFooter.append(account);
    document.title = '设置 · 玄武';
    back.focus();
    void settings.open(history.state?.section, section => {
      history.replaceState({ ...history.state, section }, '', '/settings');
    });
  }
  function leave() {
    settings.reset();
    page.hidden = true;
    element('settings-logout-error').textContent = '';
    chatFooter.append(account);
    chat.hidden = false;
    document.title = title;
    (opener ?? element('message')).focus({ preventScroll: true });
  }
  function canLeave() {
    if (settings.canLeave()) return true;
    page.querySelector('section:not([hidden]) [role="status"].error:not(:empty)')?.scrollIntoView({ block: 'nearest' });
    return false;
  }
  settingsFooter.addEventListener('click', event => {
    if (event.target.closest('#logout') && !canLeave()) event.stopPropagation();
  }, true);
  for (const id of ['model-settings-open', 'model-settings-mobile']) {
    const button = element(id);
    button.disabled = false;
    button.onclick = () => {
      opener = button;
      history.pushState({ fromChat: true }, '', '/settings');
      enter();
    };
  }
  back.onclick = () => {
    if (!canLeave()) return;
    if (history.state?.fromChat) history.back();
    else {
      history.replaceState(null, '', '/');
      leave();
    }
  };
  window.addEventListener('popstate', () => {
    if (location.pathname === '/settings') {
      if (page.hidden) enter();
    } else if (!page.hidden) {
      // Back has already moved the history cursor. Restore the same entry
      // without reloading its form or adding another history entry.
      if (canLeave()) leave();
      else history.forward();
    }
  });
  if (location.pathname === '/settings') enter();
}
