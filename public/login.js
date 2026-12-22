const scheme = matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => {
  document.documentElement.dataset.theme = scheme.matches ? 'dark' : 'light';
};
applyTheme();
scheme.addEventListener('change', applyTheme);

const form = document.getElementById('pair-form');
const input = document.getElementById('pair-code');
const errorBox = document.getElementById('pair-error');
const submitBtn = document.getElementById('pair-submit');

function showError(msg) {
  errorBox.textContent = msg || '';
  errorBox.hidden = !msg;
}

const initialError = new URLSearchParams(location.search).get('error');
if (initialError) showError(initialError);

form.addEventListener('submit', async e => {
  e.preventDefault();
  const code = input.value.trim();
  if (!code) { showError('请输入 6 位配对码'); return; }
  showError('');
  submitBtn.disabled = true;
  submitBtn.textContent = '正在验证…';
  try {
    const res = await fetch('/api/remote/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw Error(data.error || '配对失败（' + res.status + '）');
    location.replace('/');
  } catch (err) {
    showError(err.message || String(err));
    submitBtn.disabled = false;
    submitBtn.textContent = '配对并进入工作台';
    input.focus();
    input.select();
  }
});
