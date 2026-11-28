(() => {
  const checkInterval = 6 * 60 * 60 * 1000;
  let notice;

  function showUpdate(update) {
    if (notice) return;

    notice = document.createElement('section');
    notice.setAttribute('role', 'status');
    notice.style.cssText = [
      'position:fixed',
      'z-index:2147483647',
      'right:20px',
      'bottom:20px',
      'width:min(380px,calc(100vw - 32px))',
      'padding:20px',
      'border:1px solid #8652ff',
      'border-radius:16px',
      'background:#14111d',
      'color:#f5f2ff',
      'box-shadow:0 16px 48px #0009',
      'font:14px/1.5 Segoe UI,sans-serif'
    ].join(';');

    const title = document.createElement('strong');
    title.textContent = `Доступно обновление ${update.version}`;
    title.style.cssText = 'display:block;font-size:16px;margin-bottom:8px';

    const notes = document.createElement('p');
    notes.textContent = update.notes || 'Установите новую версию приложения.';
    notes.style.cssText = 'margin:0 0 14px;color:#c5bfd4;white-space:pre-wrap';

    const status = document.createElement('p');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = 'margin:0 0 12px;color:#ff9eaa';

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Скачать и установить';
    button.style.cssText = 'border:0;border-radius:10px;padding:10px 14px;background:#9b5cff;color:#fff;font:inherit;font-weight:700;cursor:pointer';
    button.addEventListener('click', async () => {
      button.disabled = true;
      button.textContent = 'Запускаю установку…';
      try {
        const response = await fetch('/desktop/update/install', {
          method: 'POST',
          cache: 'no-store'
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || `Ошибка ${response.status}`);
        await monitorInstall(button, status);
      } catch (error) {
        button.disabled = false;
        button.textContent = 'Повторить установку';
        status.textContent = error.message || 'Не удалось установить обновление.';
      }
    });

    notice.append(title, notes, status, button);
    document.body.appendChild(notice);
  }

  async function monitorInstall(button, status) {
    while (true) {
      await new Promise(resolve => window.setTimeout(resolve, 1000));
      const response = await fetch('/desktop/update/install-status', { cache: 'no-store' });
      if (!response.ok) throw new Error(`Ошибка проверки установки: ${response.status}`);
      const current = await response.json();

      if (current.state === 'failed') {
        throw new Error(current.error || 'Не удалось установить обновление.');
      }
      if (current.state === 'installing') {
        button.textContent = 'Установка обновления…';
      } else if (current.state === 'restarting') {
        button.textContent = 'Перезапускаю приложение…';
        return;
      } else if (current.state === 'downloading') {
        const total = current.contentLength;
        const percent = total
          ? ` ${Math.min(99, Math.round(current.downloadedBytes * 100 / total))}%`
          : '';
        button.textContent = `Загрузка обновления…${percent}`;
      }
    }
  }

  async function checkForUpdate() {
    try {
      const response = await fetch('/desktop/update', { cache: 'no-store' });
      if (!response.ok) throw new Error(`Ошибка ${response.status}`);
      const update = await response.json();
      if (update.available) showUpdate(update);
    } catch (error) {
      console.warn('Не удалось проверить обновления:', error);
    }
  }

  function openExternal(url) {
    fetch('/desktop/open-external', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
      cache: 'no-store'
    }).catch(error => console.error('Не удалось открыть ссылку:', error));
  }

  document.addEventListener('click', event => {
    const anchor = event.target.closest('a[href]');
    if (!anchor) return;

    const target = new URL(anchor.href, window.location.href);
    if (target.origin !== window.location.origin || anchor.target === '_blank') {
      event.preventDefault();
      openExternal(target.href);
    }
  });

  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === ',') {
      event.preventDefault();
      window.location.href = '/setup.html';
    }
  });

  window.open = (url) => {
    if (typeof url === 'string') openExternal(url);
    return null;
  };

  window.setTimeout(checkForUpdate, 2500);
  window.setInterval(checkForUpdate, checkInterval);
})();
