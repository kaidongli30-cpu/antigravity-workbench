function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export async function showAccountSwitch(ctx) {
  const dialog = ctx.dialog('Google 账号');
  const message = element('p', '正在读取账号状态…', 'empty-info');
  message.setAttribute('role', 'status');
  const current = element('p');
  const controls = element('div');
  const error = element('p', '', 'dialog-error');
  error.setAttribute('role', 'alert');
  dialog.body.replaceChildren(current, message, controls, error);

  let state, ticket, timer, pending = false, revision = 0, rendered;
  const api = (operation, extra = {}) => ctx.api('accountSwitch', { operation, ...extra });
  function button(text, run) {
    const b = element('button', text, 'secondary');
    b.type = 'button';
    b.onclick = run;
    controls.append(b);
    return b;
  }
  function watch() {
    clearTimeout(timer);
    if (state?.active && dialog.current()) timer = setTimeout(() => request('status', {}, true), 500);
  }
  function render() {
    const key = JSON.stringify([state, ticket]);
    if (key === rendered) return;
    rendered = key;
    current.textContent = state.account ? '最近核验的 agy 账号：' + state.account : '当前没有已核验的 agy 账号';
    message.textContent = state.message;
    controls.replaceChildren();
    if (ticket) {
      message.textContent = '退出会清除这台电脑上 agy 保存的登录信息。之后仍可在此面板重新登录。';
      button('返回', () => { ticket = null; render(); });
      button('确认退出 ' + state.account, () => request('logout', { confirmed: true, confirmation: ticket }));
    } else if (state.phase === 'awaitingCode') {
      const link = element('a', '备用链接：在 Google 选择账号');
      const url = new URL(state.url);
      if (url.origin !== 'https://accounts.google.com' || url.username || url.password) throw Error('登录地址无效。');
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const field = element('input');
      field.type = 'password';
      field.autocomplete = 'off';
      field.spellcheck = false;
      field.maxLength = 8192;
      const label = element('label', '授权码或官方回调地址');
      label.append(field);
      controls.append(link, label);
      button('提交给 agy', () => {
        if (!field.value.trim()) { error.textContent = '请先粘贴授权码或回调地址。'; field.focus(); return; }
        const code = field.value;
        field.value = '';
        return request('code', { id: state.id, code });
      });
      button('取消本次登录', () => request('cancel', { id: state.id }));
    } else if (state.phase === 'starting' && state.kind === 'login') {
      button('取消本次登录', () => request('cancel', { id: state.id }));
    } else if (!state.active) {
      button('开始 Google 登录或切换账号（可能打开浏览器）', () => request('login'));
      button('重新核验', () => request('verify'));
      if (state.account) button('退出当前账号…', () => request('prepareLogout'));
    }
  }
  async function request(operation, extra = {}, poll = false) {
    if (!dialog.current() || (pending && !poll)) return;
    const version = ++revision;
    clearTimeout(timer);
    if (!poll) {
      pending = true;
      error.textContent = '';
      for (const b of controls.querySelectorAll('button')) b.disabled = true;
      if (operation === 'verify') { rendered = null; message.textContent = '正在从 agy 核验当前账号…'; }
    }
    try {
      const result = await api(operation, extra);
      if (!dialog.current() || version !== revision) return;
      if (poll) error.textContent = '';
      ticket = operation === 'prepareLogout' ? result.confirmation : null;
      const { confirmation, ...next } = result;
      state = next;
      render();
    } catch (e) {
      if (!dialog.current() || version !== revision) return;
      error.textContent = e.message;
      if (!state) state = { phase: 'idle', active: false, account: null, message: '无法读取账号状态，可重新核验。' };
      if (operation === 'logout') ticket = null;
      if (!poll) rendered = null;
      render();
    } finally {
      if (dialog.current() && version === revision) {
        pending = false;
        for (const b of controls.querySelectorAll('button')) b.disabled = false;
        watch();
      }
    }
  }
  await request('status');
}
