'use strict';
(() => {
  const DEF = { 'CIA CHIEF': ['CIA CHIEF'], 'SUPREME COMMANDER': ['Senior Commander CIA', 'SUPREME COMMANDER'], 'HIGH COMMANDER': ['High Commander', 'HIGH COMMANDER'], AGENT: ['Agent', 'AGENT'] };
  let map = new Map(), re = null, last = '', sock = null, changedAt = null;
  const seen = new WeakMap();
  const swap = (s) => (re ? s.replace(re, (m) => map.get(m)) : s);
  const skip = 'script,style,textarea,[contenteditable],[data-no-rename],#support-thread-history,#br-cipher-audit-list,#morse-audit-list,#radio-live-log-list,#chat-messages-box,#daily-audit-list,#ibp-messages-list';
  function text(node) {
    const p = node.parentElement;
    if (!p) return;
    let rec = seen.get(node);
    if (p.closest(skip)) { // restore the original wording inside historical containers
      if (rec && rec.out === node.data && rec.src !== node.data) node.data = rec.out = rec.src;
      return;
    }
    if (!rec || rec.out !== node.data) rec = { src: node.data };
    rec.out = swap(rec.src);
    seen.set(node, rec);
    if (rec.out === node.data) return;
    if (p.tagName === 'OPTION' && !p.hasAttribute('value')) p.value = p.value; // keep the technical value
    node.data = rec.out;
  }
  const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
  function attrs(node) {
    if (node.closest('[data-no-rename]')) return;
    const saved = seen.get(node) || {};
    for (const name of ATTRS) {
      const now = node.getAttribute(name);
      if (now === null) continue;
      let rec = saved[name];
      if (!rec || rec.out !== now) rec = saved[name] = { src: now };
      rec.out = swap(rec.src);
      if (rec.out !== now) node.setAttribute(name, rec.out);
    }
    seen.set(node, saved);
  }
  for (const name of ['alert', 'confirm', 'prompt']) {
    const native = window[name].bind(window);
    window[name] = (message = '', ...rest) => native(swap(String(message)), ...rest);
  }
  let pageTitle = null, shownTitle = null;
  function walk(root) {
    if (root.nodeType === 3) return text(root);
    if (root.nodeType === 1) [root, ...root.querySelectorAll('[placeholder],[title],[aria-label],[alt]')].forEach(attrs);
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) text(n);
  }
  // Documents created before the first rename keep their original wording.
  window.sectorKeepHistory = (element, date) => {
    if (!element) return;
    element.toggleAttribute('data-no-rename', !!(date && (!changedAt || date < changedAt)));
    walk(element);
  };
  function configure({ sector, titles, changedAt: since }) {
    changedAt = since;
    map = new Map();
    for (const [id, forms] of Object.entries(DEF)) if (titles[id] !== forms[0] || id === 'CIA CHIEF') forms.forEach((f) => map.set(f, titles[id]));
    if (sector !== 'CIA') map.set('CIA', sector);
    const keys = [...map.keys()].sort((a, b) => b.length - a.length);
    re = keys.length ? new RegExp('\\b(?:' + keys.join('|') + ')\\b', 'g') : null;
    walk(document.body);
    if (document.title !== shownTitle) pageTitle = document.title;
    document.title = shownTitle = swap(pageTitle);
  }
  async function load() {
    try {
      const raw = await (await fetch('/sector-identity.json', { cache: 'no-store' })).text();
      if (raw !== last) { last = raw; configure(JSON.parse(raw)); }
    } catch (_e) { /* retried on the next poll */ }
  }
  const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const call = (event, data) => new Promise((res, rej) => {
    if (!sock) return rej(new Error('لا يوجد اتصال.'));
    sock.timeout(8000).emit(event, data, (err, r) => (err || !r || r.ok === false || r.success === false ? rej(new Error((r && r.message) || 'تعذر الاتصال.')) : res(r.data || r)));
  });
  async function open() {
    const d = el('dialog', { dir: 'rtl' });
    d.setAttribute('data-no-rename', '');
    d.style.cssText = 'width:min(560px,92vw);max-height:85vh;overflow:auto;background:#0b1220;color:#e5eef7;border:1px solid var(--cyan-glow,#0cf)';
    const msg = el('p');
    d.append(el('button', { textContent: 'إغلاق', onclick: () => d.remove() }), msg);
    document.body.append(d); d.showModal();
    try {
      const data = await call('identity:get', {});
      const sector = el('input', { value: data.sector, maxLength: 40 });
      const inputs = {}, rows = [];
      for (const [id, title] of Object.entries(data.titles)) {
        inputs[id] = el('input', { value: title, maxLength: 40 });
        rows.push(el('fieldset', {}, el('legend', { textContent: title }), el('p', { textContent: data.descriptions[id] + ' — الأعضاء: ' + (data.members[id] || 0) + ' — الصلاحيات تتبع المعرف الثابت: ' + id }), inputs[id]));
      }
      const preview = el('button', { textContent: 'معاينة واقتراح المسميات', onclick: async () => {
        try {
          const r = await call('identity:get', { sector: sector.value });
          for (const id in inputs) inputs[id].value = r.suggested[id];
          msg.textContent = 'معاينة: ' + sector.value + ' — عدّل المسميات ثم أكد. لم يُحفظ شيء بعد.';
        } catch (e) { msg.textContent = e.message; }
      } });
      const save = el('button', { textContent: 'تأكيد التغيير', onclick: async () => {
        const titles = Object.fromEntries(Object.entries(inputs).map(([id, i]) => [id, i.value]));
        if (sector.value !== data.sector && !Object.values(titles).join().includes(sector.value)) msg.textContent = 'تنبيه: المسميات لا تتضمن اسم القطاع الجديد.';
        try { await call('identity:save', { sector: sector.value, titles }); await load(); d.remove(); } catch (e) { msg.textContent = e.message; }
      } });
      d.append(el('h3', { textContent: 'تغيير اسم القطاع' }), sector, preview, el('h3', { textContent: 'إدارة مسميات الرتب' }), ...rows, save,
        el('h3', { textContent: 'سجل التغييرات' }), ...data.history.map((h) => el('p', { textContent: h.from + ' ← ' + h.to + ' | ' + h.byName + ' | ' + new Date(h.at).toLocaleString('ar') })));
    } catch (e) { msg.textContent = e.message; }
  }
  const button = el('li', { id: 'sector-identity-nav', className: 'nav-btn', textContent: 'اسم القطاع والرتب', onclick: open });
  button.style.display = 'none';
  const anchor = document.getElementById('chief-nav');
  if (anchor) anchor.after(button);
  new MutationObserver((list) => list.forEach((m) => (m.type === 'characterData' ? text(m.target) : m.type === 'attributes' ? attrs(m.target) : m.addedNodes.forEach(walk)))).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  setInterval(() => {
    const current = typeof ciaSocket !== 'undefined' ? ciaSocket : null;
    if (current && current !== sock) { sock = current; sock.on('identity:changed', load); }
    button.style.display = typeof currentUser !== 'undefined' && currentUser && currentUser.rank === 'CIA CHIEF' ? '' : 'none';
  }, 1500);
  setInterval(load, 30000);
  load();
})();
