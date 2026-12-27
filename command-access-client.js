'use strict';
(() => {
  let data = null;
  const el = (tag, text, parent) => { const n = document.createElement(tag); if (text) n.textContent = text; if (parent) parent.append(n); return n; };
  const css = el('style', '.ca-box{position:fixed;inset:0;z-index:99999;overflow:auto;padding:20px;background:var(--bg-dark,#05080d);color:#e8e2cf;direction:rtl}.ca-box[hidden]{display:none}.ca-row{display:flex;gap:10px;align-items:center;padding:12px 0;border-bottom:1px solid #8a7440}.ca-row span{flex:1}.ca-row small{display:block;opacity:.7}.ca-box button{padding:9px 14px;margin:4px;cursor:pointer}.ca-closed{color:#ff6b6b}', document.head);
  const box = () => { const b = el('div', '', document.body); b.className = 'ca-box'; b.hidden = true; return b; };
  const panel = box();
  const wall = box();
  const call = (event, payload) => new Promise((done) => window.blackRidgeSocket.emit(event, payload, done));
  const button = (text, parent, run) => { const b = el('button', text, parent); b.type = 'button'; b.onclick = run; return b; };

  async function decide(sections, close) {
    if (!sections.length) return;
    if (close && !confirm('سيتم إغلاق:\n' + sections.map((s) => s.name).join('\n'))) return;
    const r = await call('command-access:decide', { ids: sections.map((s) => s.id), close });
    if (!r.ok) alert(r.message);
    await refresh();
  }
  function draw() {
    panel.replaceChildren();
    button('رجوع', panel, () => { panel.hidden = true; });
    el('h2', 'نظام قرارات القيادة', panel);
    const picked = () => data.sections.filter((s) => panel.querySelector(`input[value="${s.id}"]`).checked);
    button('تنفيذ القرار: إغلاق المحدد', panel, () => decide(picked(), true));
    button('فتح المحدد', panel, () => decide(picked(), false));
    button('إغلاق الجميع', panel, () => decide(data.sections, true));
    for (const s of data.sections) {
      const row = el('div', '', panel); row.className = 'ca-row';
      const tick = el('input', '', row); tick.type = 'checkbox'; tick.value = s.id;
      el('i', '', row).className = 'fa-solid fa-' + s.icon;
      const info = el('span', s.name, row);
      el('small', (s.closed ? 'مغلق' : 'مفتوح') + (s.at ? ` | ${s.by} | ${new Date(s.at).toLocaleString('ar')}` : ''), info).className = s.closed ? 'ca-closed' : '';
      button(s.closed ? 'إعادة الفتح' : 'إغلاق', row, () => decide([s], !s.closed));
    }
    button('سجل القرارات', panel, async () => {
      const r = await call('command-access:log');
      for (const e of r.entries || []) el('p', `${new Date(e.at).toLocaleString('ar')} | ${e.data.by} | ${({ close: 'إغلاق', open: 'فتح', denied: 'محاولة غير مصرح بها' })[e.data.action]} | ${(e.data.sections || []).join('، ')}`, panel);
    });
  }
  function block() {
    wall.replaceChildren();
    el('h2', data.message, wall);
    button('رجوع', wall, () => { wall.hidden = true; document.querySelector('.nav-btn').click(); });
    wall.hidden = false;
  }
  const locked = () => (data && !data.chief ? data.sections.filter((s) => s.closed) : []);
  async function refresh() {
    const r = await call('command-access:state');
    if (!r || !r.ok) { data = null; wall.hidden = true; panel.hidden = true; document.getElementById('command-access-nav')?.remove(); return; }
    const changed = JSON.stringify(r) !== JSON.stringify(data);
    data = r;
    const first = document.querySelector('.nav-btn');
    let nav = document.getElementById('command-access-nav');
    if (!r.chief) { nav?.remove(); panel.hidden = true; } else if (!nav && first) {
      nav = el('li', 'قرارات القيادة'); nav.id = 'command-access-nav'; nav.className = 'nav-btn';
      nav.onclick = () => { draw(); panel.hidden = false; };
      first.parentElement.append(nav);
    }
    if (changed && !panel.hidden) draw();
    if (locked().some((s) => s.panes.some((id) => document.getElementById(id)?.classList.contains('active')))) block();
  }
  document.addEventListener('click', (event) => {
    if (locked().some((s) => s.nav && event.target.closest(s.nav))) { event.preventDefault(); event.stopImmediatePropagation(); block(); }
  }, true);
  let bound = null;
  setInterval(() => {
    const socket = window.blackRidgeSocket;
    if (!socket) return;
    if (bound !== socket) { bound = socket; socket.on('command-access:changed', () => { wall.hidden = true; refresh(); }); }
    refresh();
  }, 4000);
})();
