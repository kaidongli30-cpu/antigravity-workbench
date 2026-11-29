const activePanels = new WeakMap();
const pollingStates = new Set(['starting', 'ready']);
const states = {
  starting: '正在启动…', ready: '', done: '命令已完成。', unavailable: '当前环境没有这项命令。',
  blocked: '当前操作受限。', error: '命令执行失败。', closed: '命令会话已关闭。',
};
const keyLabels = {
  up: '上一项', down: '下一项', left: '向左', right: '向右', tab: '下一控件', shiftTab: '上一控件',
  enter: '确认', escape: '返回', space: '空格', pageUp: '上一页', pageDown: '下一页',
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function button(label, run, className = 'secondary') {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', run);
  return node;
}
function textForm(label, submitLabel, run) {
  const form = element('form', 'command-panel-form');
  const caption = element('label', 'command-field', label);
  const input = element('input', 'field');
  input.type = 'text';
  input.autocomplete = 'off';
  input.maxLength = 2048;
  const submit = element('button', 'primary', submitLabel);
  submit.type = 'submit';
  caption.append(input);
  form.append(caption, submit);
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!submit.disabled) run(input.value);
  });
  return {form, input, submit};
}

// Return true when Start supplied a session for this selection, false on cancellation before launch.
// The routing caller owns the chat draft. This panel only edits its own argument and field inputs.
export function showCommandPanel(ctx, {name, label, argument}, args = '') {
  const previous = activePanels.get(ctx)?.();
  const {repoId, threadId, model} = ctx.get();
  const composer = document.getElementById('prompt');
  const caret = composer && {value:composer.value, start:composer.selectionStart,
    end:composer.selectionEnd, direction:composer.selectionDirection};
  const view = ctx.dialog((label || name) + '  /' + name);
  const root = element('section', 'command-panel');
  const status = element('p', 'command-panel-status empty-info');
  status.setAttribute('role', 'status');
  const error = element('p', 'command-panel-error dialog-error');
  error.setAttribute('role', 'alert');
  const lines = element('div', 'command-panel-lines');
  const tabs = element('div', 'command-panel-tabs dialog-actions');
  const options = element('div', 'command-panel-options command-list');
  const keys = element('div', 'command-panel-keys dialog-actions');
  const fields = element('div', 'command-panel-fields');
  const actions = element('div', 'dialog-actions');
  const retry = button('重新读取', () => { void read(); });
  actions.append(retry, button('关闭', () => { void close(); }));
  for (const [group, title] of [[tabs,'分类'],[options,'可选项'],[keys,'操作']]) {
    group.setAttribute('role','group');
    group.setAttribute('aria-label',title);
  }
  for (const node of [status, error, lines, tabs, options, keys, fields, retry]) node.hidden = true;
  root.append(status, error, tabs, lines, options, fields, keys, actions);
  view.body.append(root);

  let settleStart;
  const accepted = new Promise(resolve => { settleStart = resolve; });
  let startRequest, release, id, snapshot, argumentForm, promptForm, fieldLabel;
  let disposed = false, starting = false, sending = false, needsRead = false;
  let epoch = 0, reading = null, nextRead = 0;
  let inputError = '', readError = '';
  const signatures = new Map();
  const sameSelection = () => ctx.get().repoId === repoId && ctx.get().threadId === threadId;
  const current = () => !disposed && view.current() && sameSelection() && root.parentNode === view.body;

  function message(node, text) {
    if (node.textContent !== text) node.textContent = text;
    node.hidden = !text;
  }
  function syncControls() {
    const locked = sending || needsRead || !pollingStates.has(snapshot?.state);
    for (const group of [tabs, options, keys]) {
      for (const control of group.children) control.disabled = locked;
    }
    if (promptForm) {
      promptForm.submit.disabled = locked;
      promptForm.input.readOnly = locked;
    }
    retry.hidden = !id || !needsRead;
    retry.disabled = reading !== null || sending;
    message(error, [inputError, readError].filter(Boolean).join('\n'));
  }

  // Preserve focus, text selection and scrolling when polling returns the same controls.
  function changed(host, data) {
    const signature = JSON.stringify(data);
    if (signatures.get(host) === signature) return false;
    signatures.set(host, signature);
    return true;
  }
  function choices(host, items, property) {
    if (!changed(host, items)) return;
    const focus = host.contains(document.activeElement) ? document.activeElement.dataset.choice : null;
    const buttons = items.map(item => {
      const b = button(item.label, () => { void input({[property]:item.id}); },
        item.selected ? (property === 'tabId' ? 'primary current' : 'secondary current') : 'secondary');
      b.dataset.choice = item.id;
      if (property !== 'key') b.setAttribute('aria-pressed', String(!!item.selected));
      return b;
    });
    host.replaceChildren(...buttons);
    host.hidden = !items.length;
    if (focus != null) buttons.find(b => b.dataset.choice === focus)?.focus({preventScroll:true});
  }
  function render(data) {
    if (data.id !== id || !Object.hasOwn(states, data.state) || !Number.isSafeInteger(data.revision)) {
      throw Error('命令面板返回了无效的会话快照。');
    }
    if (snapshot && data.revision < snapshot.revision) return;
    snapshot = data;
    message(status, data.message || states[data.state]);
    const live = pollingStates.has(data.state);
    const labels = new Set(live ? data.options.map(item => item.label) : []);
    if (live && data.field) labels.add(data.field.label);
    const prose = labels.size ? data.lines.filter(text => !labels.has(text.trim().replace(/^[>›❯▶▸]\s+/u,''))) : data.lines;
    if (changed(lines, prose)) {
      lines.replaceChildren(...prose.map(text => element('p', '', text)));
      lines.hidden = !prose.length;
    }
    choices(tabs, live ? data.tabs : [], 'tabId');
    choices(options, live ? data.options : [], 'optionId');
    const availableKeys = live ? data.keys.filter(key => Object.hasOwn(keyLabels, key)) : [];
    choices(keys, availableKeys.map(key => ({id:key, label:keyLabels[key]})), 'key');
    const field = live && data.field;
    if (changed(fields, field || null)) {
      fields.replaceChildren();
      promptForm = null;
      fieldLabel = field?.label;
      if (field?.secret) fields.append(element('p', 'empty-info', '请通过账号界面完成身份验证。'));
      else if (field) {
        promptForm = textForm(field.label || '输入内容', '提交', text => { void input({text}); });
        promptForm.input.required = true;
        fields.append(promptForm.form);
      }
      fields.hidden = !field;
    }
    syncControls();
  }

  async function read() {
    if (!current() || !id || sending || reading !== null || (snapshot && !pollingStates.has(snapshot.state))) return;
    const version = epoch;
    reading = version;
    try {
      const data = await ctx.api('commandRead', {id});
      if (!current() || version !== epoch) return;
      needsRead = false;
      readError = '';
      render(data);
    } catch (e) {
      if (current() && version === epoch) {
        needsRead = true;
        readError = e.message;
        nextRead = Date.now() + 1600;
      }
    } finally {
      if (reading === version) reading = null;
      if (current()) syncControls();
    }
  }
  async function input(payload) {
    if (!current() || sending || needsRead || !pollingStates.has(snapshot?.state)) return;
    if ('text' in payload && (!promptForm || !validText(payload.text))) return;
    const previousField = fieldLabel;
    epoch++;
    reading = null; // A read issued before this click can no longer render over its result.
    sending = true;
    inputError = '';
    syncControls();
    try {
      const data = await ctx.api('commandInput', {id, revision:snapshot.revision, ...payload});
      if (!current()) return;
      render(data);
      if ('text' in payload && fieldLabel === previousField && promptForm?.input.value === payload.text) {
        promptForm.input.value = '';
      }
    } catch (e) {
      if (current()) { inputError = e.message; needsRead = true; }
    } finally {
      sending = false;
      if (current()) {
        syncControls();
        if (needsRead) await read();
      }
    }
  }
  function validText(value) {
    if (typeof value === 'string' && value.length <= 2048 &&
        !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)) return true;
    inputError = '请输入最多 2048 个字符的单行文字。';
    syncControls();
    return false;
  }
  function showArguments(value) {
    argumentForm = textForm(argument || '命令参数', '运行 /' + name, launch);
    argumentForm.input.value = value;
    fields.replaceChildren(argumentForm.form);
    fields.hidden = false;
    argumentForm.input.focus();
  }
  async function launch(value) {
    if (!current() || starting || id || !validText(value)) return;
    starting = true;
    inputError = '';
    if (argumentForm) argumentForm.submit.disabled = argumentForm.input.readOnly = true;
    syncControls();
    message(status, states.starting);
    try {
      await previous;
      if (!current()) return;
      startRequest = ctx.api('commandStart', {command:name, args:value, model:threadId ? undefined : model || undefined, repoId:repoId || null, threadId:threadId || null});
      const data = await startRequest;
      id = data.id;
      if (!id) throw Error('工作台没有返回命令会话编号。');
      if (!current()) { void close(); return; }
      argumentForm = null;
      fields.replaceChildren();
      render(data);
      settleStart(true);
    } catch (e) {
      if (!current()) return;
      inputError = e.message;
      message(status, '');
      if (!id) {
        startRequest = null;
        showArguments(value);
      } else {
        needsRead = true;
        settleStart(true);
      }
      syncControls();
    } finally { starting = false; }
  }

  async function releaseSession(unloading) {
    // Closing while Start is in flight still releases the ID returned by that request.
    if (!startRequest && !id) { await previous; return; }
    const session = id || (await startRequest?.catch(() => null))?.id;
    if (!session) return;
    const payload = {id:session};
    if (unloading) {
      await fetch('/api/commandClose', {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify(payload), keepalive:true}).catch(() => {});
      return;
    }
    try { await ctx.api('commandClose', payload); }
    catch { await ctx.api('commandClose', payload); } // Idempotent even if the first response was lost.
    if (sameSelection()) await ctx.reload();
  }
  function close(unloading = false) {
    if (disposed) return release;
    disposed = true;
    settleStart(false);
    clearInterval(timer);
    observer.disconnect();
    hostDialog?.removeEventListener('close', onClose);
    window.removeEventListener('pagehide', onHide);
    if (view.current()) view.close();
    // Native dialog focus restoration can collapse the textarea selection on Windows.
    if (!unloading && root.parentNode === view.body && sameSelection() &&
        composer?.isConnected && composer.value === caret.value) {
      composer.setSelectionRange(caret.start, caret.end, caret.direction);
    }
    release = releaseSession(unloading).catch(e => ctx.toast(e.message)).finally(() => {
      if (activePanels.get(ctx) === close) activePanels.delete(ctx);
    });
    return release;
  }
  const onClose = () => { if (!current()) void close(); };
  const onHide = () => { void close(true); };
  const hostDialog = root.closest('dialog');
  hostDialog?.addEventListener('close', onClose);
  window.addEventListener('pagehide', onHide);
  const observer = new MutationObserver(onClose);
  observer.observe(view.body, {childList:true});
  const timer = setInterval(() => {
    if (!current()) void close();
    else if (Date.now() >= nextRead) void read();
  }, 400);
  activePanels.set(ctx, close);
  if (argument && !args) showArguments('');
  else if (validText(args)) void launch(args);
  else showArguments(args);
  return accepted;
}
