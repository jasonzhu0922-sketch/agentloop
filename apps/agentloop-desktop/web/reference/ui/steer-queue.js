// Presentation snapshot of Multi Runtime: ui/steer-queue.js. No Router transport.
const labels = { accepted: '已接收，等待处理', processing: '正在处理', applied: '已应用', answered: '已回答', needs_clarification: '需要澄清', unprocessed: '未处理' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

export function renderSteerMessages(messages = []) {
  return messages.map(message => `<div class="steer-message" data-steer-message="${escape(message.id)}"><div class="steer-message-user">${escape(message.text)}</div><small>${escape(labels[message.status] || message.status)}</small>${message.decision?.explanation || message.decision?.reason ? `<div class="steer-message-decision">${escape(message.decision.explanation || message.decision.reason)}</div>` : ''}</div>`).join('');
}

/** Stable request identity survives reloads and unknown responses. Scope is account + Runtime + conversation. */
export function createSteerDrafts(storage, scope, { interruptedRequests } = {}) {
  const key = `agentloop.steer-drafts.v1:${JSON.stringify(scope)}`;
  let items;
  try { const saved = JSON.parse(storage.getItem(key) || '[]'); items = Array.isArray(saved) ? saved : []; } catch { items = []; }
  items = items.filter(item => item && typeof item.requestId === 'string' && typeof item.text === 'string');
  // Opening an empty queue is a read, not a storage mutation. A full browser
  // cache must not prevent mounting the composer. Retain interrupted request
  // identities in memory until an explicit retry or reconciliation persists them.
  const interrupted = interruptedRequests ?? new Set(items.filter(item => item.state === 'submitting').map(item => item.requestId));
  const restore = values => values.map(item => item?.state === 'submitting' && interrupted.has(item.requestId) ? { ...item, state: 'unknown' } : item);
  items = restore(items);
  const save = next => {
    const encoded = JSON.stringify(next), previous = storage.getItem(key);
    // Runtime events often reconcile an unchanged empty queue. Such reads
    // must not consume quota or throw into the event observer.
    if (encoded !== previous && !(next.length === 0 && previous === null)) storage.setItem(key, encoded);
    items = next;
  };
  const refresh = () => { const saved = JSON.parse(storage.getItem(key) || '[]'); if (Array.isArray(saved)) items = restore(saved); };
  return {
    list: () => { refresh(); return items.map(item => ({ ...item })); },
    add(text) { refresh(); if (!text.trim() || text.length > 16000) throw new Error('消息需为 1–16000 字符'); const item = { requestId: crypto.randomUUID(), text, state: 'draft' }; save([...items, item]); return item; },
    edit(id, text) { refresh(); const item = items.find(item => item.requestId === id); if (!item || item.state !== 'draft') throw new Error('消息已提交，不能编辑'); if (!text.trim() || text.length > 16000) throw new Error('消息需为 1–16000 字符'); save(items.map(item => item.requestId === id ? { ...item, text } : item)); },
    remove(id) { refresh(); const item = items.find(item => item.requestId === id); if (item && item.state !== 'draft') throw new Error('提交结果待确认，不能删除'); save(items.filter(item => item.requestId !== id)); },
    begin(id, runId) { refresh(); const item = items.find(item => item.requestId === id); if (!item || item.state === 'submitting') throw new Error('消息正在提交'); if (item.runId && item.runId !== runId) throw new Error('消息归属已绑定，请先确认原提交结果'); const next = { ...item, runId, state: 'submitting' }; save(items.map(item => item.requestId === id ? next : item)); interrupted.delete(id); return next; },
    failed(id, terminal = false) { refresh(); save(items.map(item => item.requestId !== id ? item : terminal ? { requestId: item.requestId, text: item.text, state: 'draft' } : { ...item, state: 'unknown' })); },
    reconcile(messages) { refresh(); const ids = new Set(messages.map(message => message.requestId)); save(items.filter(item => !ids.has(item.requestId))); },
  };
}

const databases = new WeakMap();
function openDraftDatabase(factory) {
  if (!factory) return Promise.reject(new Error('IndexedDB unavailable'));
  if (!databases.has(factory)) {
    const opened = new Promise((resolve, reject) => {
      const request = factory.open('agentloop.steer-drafts.v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('drafts');
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Draft database upgrade blocked'));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); databases.delete(factory); };
        resolve(db);
      };
    }).catch(error => { databases.delete(factory); throw error; });
    databases.set(factory, opened);
  }
  return databases.get(factory);
}

/** Durable browser queue, independent of Web Storage's small shared quota.
 * Read/modify/write runs in one transaction, including across browser windows.
 * Legacy data is removed only after its complete replacement has committed.
 */
export function createBrowserSteerDrafts(scope, { database = globalThis.indexedDB, legacyStorage = globalThis.localStorage } = {}) {
  const key = `agentloop.steer-drafts.v1:${JSON.stringify(scope)}`;
  let interrupted;
  async function operate(method, args) {
    let db;
    try { db = await openDraftDatabase(database); }
    catch (cause) { throw new Error('无法打开消息草稿存储，请检查浏览器存储权限后重试；输入内容不会清空', { cause }); }
    return new Promise((resolve, reject) => {
      let result, error, legacy, nextInterrupted;
      const transaction = db.transaction('drafts', 'readwrite');
      const store = transaction.objectStore('drafts');
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          legacy = request.result === undefined ? legacyStorage.getItem(key) : null;
          let encoded = request.result ?? legacy ?? null;
          let changed = legacy !== null;
          if (interrupted) nextInterrupted = new Set(interrupted);
          else {
            let saved;
            try { saved = JSON.parse(encoded || '[]'); } catch { saved = []; }
            nextInterrupted = new Set((Array.isArray(saved) ? saved : []).filter(item => item?.state === 'submitting').map(item => item.requestId));
          }
          const snapshot = { getItem: () => encoded, setItem: (_key, value) => { encoded = value; changed = true; } };
          result = createSteerDrafts(snapshot, scope, { interruptedRequests: nextInterrupted })[method](...args);
          if (changed) store.put(encoded, key);
        } catch (cause) { error = cause; transaction.abort(); }
      };
      transaction.onabort = () => reject(error ?? new Error('消息草稿保存失败，请释放浏览器磁盘空间后重试；输入内容不会清空', { cause: transaction.error }));
      transaction.oncomplete = () => {
        interrupted = nextInterrupted;
        if (legacy !== null && legacy !== undefined) {
          try { if (legacyStorage.getItem(key) === legacy) legacyStorage.removeItem(key); } catch { /* The committed database remains authoritative. */ }
        }
        resolve(result);
      };
    });
  }
  return Object.fromEntries(['list', 'add', 'edit', 'remove', 'begin', 'failed', 'reconcile'].map(method => [method, (...args) => operate(method, args)]));
}

export function createSteerQueueView({ container, drafts, getRunId, submit, read, onAccepted, onMoveToComposer, onError }) {
  let editing, editText = '', rendered, revision = 0, disposed = false;
  async function render() {
    const current = ++revision;
    const items = await drafts.list(), active = getRunId();
    if (disposed || current !== revision) return;
    const signature = JSON.stringify([items, active, editing]);
    if (signature === rendered) return;
    rendered = signature;
    container.hidden = items.length === 0; container.replaceChildren();
    if (items.length) { const label = document.createElement('small'); label.className = 'steer-queue-label'; label.textContent = `待处理 · ${items.length}`; container.append(label); }
    for (const item of items) {
      const row = document.createElement('div'); row.className = `steer-queue-item${editing === item.requestId ? ' is-editing' : ''}`;
      const text = document.createElement('textarea'); text.value = editing === item.requestId ? editText : item.text; text.rows = editing === item.requestId ? 3 : 1; text.oninput = () => { editText = text.value; }; text.maxLength = 16000;
      text.readOnly = editing !== item.requestId; text.setAttribute('aria-label', '待处理消息'); row.append(text);
      const controls = document.createElement('div'); controls.className = 'steer-queue-actions'; row.append(controls);
      const button = (label, operation, disabled = false) => { const target = document.createElement('button'); target.type = 'button'; target.textContent = label; target.disabled = disabled; target.onclick = async () => { try { await operation(); } catch (error) { onError(error); } }; controls.append(target); };
      button(item.state === 'submitting' ? '提交中…' : item.state === 'unknown' ? '确认并重试' : active ? 'Steer' : '移入输入框', async () => {
        if (!active && item.state === 'draft') { onMoveToComposer(item.text); await drafts.remove(item.requestId); await render(); return; }
        const runId = item.runId || active;
        if (!runId) return;
        if (item.state === 'unknown') { const messages = await read(runId); await drafts.reconcile(messages); if (messages.some(message => message.requestId === item.requestId)) { onAccepted(messages, runId); await render(); return; } }
        const pending = await drafts.begin(item.requestId, runId); await render();
        let message;
        try { message = await submit(runId, { requestId: pending.requestId, text: pending.text }); }
        catch (error) { await drafts.failed(item.requestId, error.status === 409); onError(error); await render(); return; }
        onAccepted([message], runId); await drafts.reconcile([message]);
        await render();
      }, item.state === 'submitting' || editing === item.requestId);
      button(editing === item.requestId ? '保存' : '编辑', async () => { if (editing === item.requestId) { await drafts.edit(item.requestId, text.value); editing = undefined; } else { editing = item.requestId; editText = item.text; } await render(); }, item.state !== 'draft');
      button('删除', async () => { await drafts.remove(item.requestId); await render(); }, item.state !== 'draft');
      container.append(row);
    }
  }
  const refresh = () => render().catch(error => { if (!disposed) onError(error); });
  void refresh();
  return { render: refresh, dispose() { disposed = true; revision++; }, async add(text) { await drafts.add(text); await refresh(); }, async reconcile(messages) { try { await drafts.reconcile(messages); await render(); } catch (error) { if (!disposed) onError(error); } } };
}
