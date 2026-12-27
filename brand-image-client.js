'use strict';
(() => {
  let version = null, sock = null;
  const PATHS = ['/brand-image', '/brand-seal.jpg', '/blackridge-push-icon-192.png'];
  function refresh(img) {
    const url = new URL(img.src || '/', location.href);
    if (!version || url.origin !== location.origin || !PATHS.includes(url.pathname) || url.searchParams.get('v') === version) return;
    url.searchParams.set('v', version);
    img.style.objectFit = 'contain'; // never stretch an uploaded image
    img.src = url.pathname + url.search;
  }
  async function load() {
    try {
      const r = await (await fetch('/brand-image.json', { cache: 'no-store' })).json();
      version = r.id ? r.id.slice(0, 12) : 'original';
      document.querySelectorAll('img').forEach(refresh);
    } catch (_e) { /* retried on the next poll */ }
  }
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  function open() {
    const d = el('dialog', { dir: 'rtl' });
    d.style.cssText = 'width:min(420px,92vw);background:#0b1220;color:#e5eef7;border:1px solid var(--cyan-glow,#0cf)';
    const input = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp' });
    const preview = el('img', { alt: 'معاينة' });
    preview.style.cssText = 'display:block;width:180px;height:180px;object-fit:contain;margin:12px auto';
    preview.src = '/brand-image?t=' + Date.now();
    const msg = el('p');
    const send = (payload) => {
      if (!sock) { msg.textContent = 'لا يوجد اتصال.'; return; }
      msg.textContent = 'جارٍ الحفظ...';
      sock.timeout(30000).emit('brandImage:change', payload, async (err, r) => {
        if (err || !r || !r.ok) { msg.textContent = (r && r.message) || 'تعذر الاتصال.'; return; }
        await load(); d.remove();
      });
    };
    const confirmButton = el('button', { textContent: 'تأكيد التغيير', disabled: true, onclick: () => send({ data: input.files[0] }) });
    input.onchange = () => {
      const file = input.files[0];
      confirmButton.disabled = !file || file.size > 4 * 1024 * 1024;
      msg.textContent = file && confirmButton.disabled ? 'الحد الأقصى 4MB.' : '';
      if (file) preview.src = URL.createObjectURL(file);
    };
    d.append(el('h3', { textContent: 'تغيير صورة الموقع' }), input, preview, confirmButton,
      el('button', { textContent: 'الرجوع إلى الصورة السابقة', onclick: () => send({ restore: true }) }),
      el('button', { textContent: 'إلغاء', onclick: () => d.remove() }), msg);
    document.body.append(d); d.showModal();
  }
  const button = el('button', { type: 'button', textContent: 'تغيير صورة الموقع | CHANGE SITE IMAGE', onclick: open });
  button.style.display = 'none';
  document.getElementById('chief-panel')?.prepend(button);
  setInterval(() => {
    const current = typeof ciaSocket !== 'undefined' ? ciaSocket : null;
    if (current && current !== sock) { sock = current; sock.on('identity:changed', load); }
    button.style.display = typeof currentUser !== 'undefined' && currentUser && currentUser.rank === 'CIA CHIEF' ? '' : 'none';
    document.querySelectorAll('img').forEach(refresh);
  }, 1500);
  setInterval(load, 20000);
  load();
})();
