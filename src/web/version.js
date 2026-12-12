import { msg } from './language.js';

export function bindVersion() {
  const label = document.querySelector('#version');
  const button = document.querySelector('#update');
  const error = document.querySelector('#update-error');
  const headers = { 'X-BackSoon-Panel': '1' };
  let token, latest, busy = false;

  function render() {
    button.hidden = !latest;
    button.disabled = busy;
    if (!latest) return;
    button.title = busy ? msg('updating') : msg('updateTo', { version: latest });
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-busy', String(busy));
  }

  async function check() {
    if (busy) return;
    try {
      const info = await fetch('/api/version', { headers });
      if (!info.ok) return;
      const data = await info.json();
      label.textContent = 'v' + data.version;
      token = data.token;
      const response = await fetch('/api/update', { headers });
      if (response.ok) latest = (await response.json()).latest;
      render();
    } catch {
      // Offline version checks should never interrupt task or log refreshes.
    }
  }

  button.addEventListener('click', async () => {
    if (busy || !latest) return;
    busy = true;
    error.hidden = true;
    render();
    try {
      const response = await fetch('/api/update', {
        method: 'POST',
        headers: { ...headers, 'X-BackSoon-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ latest }),
      });
      if (response.ok && (await response.json()).version === latest) return location.reload();
    } catch { /* Keep the panel usable and let the user retry. */ }
    busy = false;
    error.hidden = false;
    render();
    await check();
  });
  check();
  setInterval(check, 60 * 60 * 1000);
  return render;
}
