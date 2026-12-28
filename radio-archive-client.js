'use strict';
(() => {
  let sock = null;
  const sessions = new Map(), pending = [];
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const call = (event, data) => new Promise((res, rej) => sock.timeout(20000).emit(event, data, (e, r) => (e || !r || !r.ok ? rej(new Error(r?.message || 'تعذر الاتصال.')) : res(r))));
  let sending = false;
  async function flush() { // parts stay queued until the server confirms them
    if (sending || !sock?.connected) return;
    sending = true;
    try { while (pending.length) { await call('radio:archive:upload', pending[0]); pending.shift(); } } catch (_e) { /* retry later */ }
    sending = false;
  }
  async function begin({ id }) {
    const session = { stopped: false };
    sessions.set(id, session);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (session.stopped) return stream.getTracks().forEach((t) => t.stop());
      const rec = new MediaRecorder(stream);
      let seq = 0;
      rec.ondataavailable = (e) => { if (e.data.size) pending.push({ id, seq: seq++, data: e.data }); flush(); };
      rec.onstop = () => { stream.getTracks().forEach((t) => t.stop()); pending.push({ id, total: seq }); flush(); };
      session.rec = rec;
      rec.start(1500);
    } catch (_e) { /* no parts arrive, so the archive marks it incomplete */ }
  }
  function end({ id }) {
    const s = sessions.get(id);
    if (!s) return;
    s.stopped = true;
    if (s.rec?.state === 'recording') s.rec.stop();
    sessions.delete(id);
  }
  function open() {
    const d = el('dialog', { dir: 'rtl' });
    d.style.cssText = 'width:min(720px,94vw);max-height:90vh;overflow:auto;background:#0b1220;color:#e5eef7;border:1px solid var(--cyan-glow,#0cf)';
    const q = el('input', { placeholder: 'الاسم أو الكود أو الموجة' }), from = el('input', { type: 'date' }), to = el('input', { type: 'date' });
    const list = el('div'), msg = el('p');
    let items = [], shownKey = '';
    const act = async (m, download) => {
      try {
        const r = await call('radio:archive:audio', { id: m.id, download });
        const url = URL.createObjectURL(new Blob([r.data], { type: 'audio/webm' }));
        if (download) return el('a', { href: url, download: m.channel + '-' + m.startedAt + '.webm' }).click();
        player.src = url; player.play();
      } catch (e) { msg.textContent = e.message; }
    };
    const player = el('audio', { controls: true });
    player.style.cssText = 'width:100%;position:sticky;top:0';
    const render = () => {
      let previous = null;
      list.replaceChildren(...items.filter((m) => {
        const day = new Date(m.startedAt).toLocaleDateString('en-CA');
        return (!q.value || [m.name, m.code, m.channel].join(' ').toLowerCase().includes(q.value.toLowerCase())) && (!from.value || day >= from.value) && (!to.value || day <= to.value);
      }).reverse().flatMap((m) => {
        const start = Date.parse(m.startedAt), newTalk = !previous || previous.channel !== m.channel || start - Date.parse(previous.endedAt || previous.startedAt) > 30000;
        previous = m;
        const row = el('p', {}, m.name + ' | ' + m.rank + ' | ' + m.code + ' | ' + (m.endedAt ? 'انتهى' : 'يتحدث الآن') + ' | ' + new Date(start).toLocaleTimeString('ar') + (m.endedAt ? ' – ' + new Date(m.endedAt).toLocaleTimeString('ar') + ' | ' + Math.round((Date.parse(m.endedAt) - start) / 1000) + ' ث' : '') + ' | ' + Math.ceil(m.size / 1024) + ' KB ' + (m.complete ? '' : '⚠️ غير مكتمل '),
          el('button', { textContent: 'تشغيل', onclick: () => act(m) }), el('button', { textContent: 'تنزيل', onclick: () => act(m, true) }),
          el('button', { textContent: 'حذف', onclick: async () => { if (confirm('حذف التسجيل نهائياً؟')) { await call('radio:archive:delete', { id: m.id }); load(); } } }));
        return newTalk ? [el('h4', { textContent: 'الموجة ' + m.channel + ' — ' + new Date(start).toLocaleString('ar') }), row] : [row];
      }));
    };
    const load = async () => {
      if (!d.isConnected) return clearInterval(timer);
      try { const r = await call('radio:archive:list', {}); const key = JSON.stringify(r.items); items = r.items; if (key !== shownKey) { shownKey = key; render(); } } catch (e) { msg.textContent = e.message; }
    };
    q.oninput = from.onchange = to.onchange = render;
    d.append(el('button', { textContent: 'إغلاق', onclick: () => d.remove() }), el('h3', { textContent: 'أرشيف الراديو العسكري | MILITARY RADIO ARCHIVE' }), q, from, to, player, msg, list);
    document.body.append(d); d.showModal();
    const timer = setInterval(load, 3000);
    load();
  }
  const button = el('li', { className: 'nav-btn', textContent: 'أرشيف الراديو العسكري', onclick: open });
  button.style.display = 'none';
  let placed = false, warned = false;
  setInterval(() => {
    const current = typeof ciaSocket !== 'undefined' ? ciaSocket : null;
    if (current && current !== sock) { sock = current; sock.on('radio:archive:begin', begin); sock.on('radio:archive:end', end); sock.on('disconnect', () => [...sessions.keys()].forEach((id) => end({ id }))); }
    const user = typeof currentUser !== 'undefined' ? currentUser : null;
    if (!placed) {
      const anchor = [...document.querySelectorAll('.nav-btn')].find((n) => n.textContent.includes('أكواد')) || document.getElementById('chief-nav');
      if (anchor) { anchor.after(button); placed = true; }
    }
    button.style.display = user && user.rank === 'CIA CHIEF' ? '' : 'none';
    if (user && !warned) {
      warned = true;
      const note = el('div', { textContent: 'تنبيه: اتصالات الراديو خاضعة للتسجيل والأرشفة.' });
      note.style.cssText = 'position:fixed;top:8px;inset-inline:12px;z-index:9400;background:#3d060a;color:#fff;padding:8px;text-align:center';
      document.body.append(note);
      setTimeout(() => note.remove(), 8000);
    }
    flush();
  }, 1000);
})();
