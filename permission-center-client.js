(() => {
  const s = typeof socket !== 'undefined' ? socket : window.socket;
  if (!s) return;
  const $ = q => root.querySelector(q);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const date = v => new Date(v).toLocaleString('ar-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' });
  const style = document.createElement('style');
  style.textContent = `
  .pc-open{position:fixed;left:12px;bottom:80px;z-index:9998}
  .pc-open,.pc button,.pc input,.pc select{font:inherit;color:#ece6d8;background:#0c0d0f;border:1px solid #3a3224;border-radius:8px;padding:9px 14px;cursor:pointer}
  dialog.pc{width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;padding:12px;border:0;background:#050506;color:#ece6d8;overflow:auto}
  .pc *{box-sizing:border-box}.pc h2,.pc h3{margin:0 0 10px;color:#e2bd6e}
  .pc-grid{display:grid;grid-template-columns:220px minmax(0,1fr) 250px;gap:12px}
  .pc-box{background:linear-gradient(160deg,#101114,#08090a);border:1px solid #2e291f;border-radius:12px;padding:14px;margin-bottom:12px}
  .pc nav button{display:block;width:100%;text-align:right;margin-top:8px}
  .pc button.on,.pc button.gold{background:linear-gradient(#e2bd6e,#a9833f);color:#15100a;font-weight:700}
  .pc :focus-visible{outline:2px solid #fff}.pc button:disabled{opacity:.25;cursor:default}
  .pc-row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}
  .pc-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px;align-items:start}
  .pc summary{cursor:pointer;color:#e2bd6e;font-weight:700}
  .pc-perm{padding:8px 0;border-top:1px solid #1d1b17}
  .pc-seg button{padding:4px 10px;border-radius:0;font-size:13px}
  .pc-face{width:64px;height:64px;border-radius:10px;border:1px solid #a9833f;display:grid;place-items:center;font-size:28px;color:#e2bd6e}
  .pc input[type=checkbox]{appearance:none;width:42px;height:22px;padding:0;border-radius:20px;background:radial-gradient(circle at 11px 50%,#888 8px,#222 9px)}
  .pc input[type=checkbox]:checked{background:radial-gradient(circle at 31px 50%,#fff 8px,#c59a4b 9px)}
  @media(max-width:900px){.pc-grid{grid-template-columns:1fr}.pc nav button{display:inline-block;width:auto}}`;
  const open = document.createElement('button');
  open.className = 'pc-open';
  open.textContent = '🛡 مركز الصلاحيات';
  const root = document.createElement('dialog');
  root.className = 'pc'; root.dir = 'rtl';
  document.head.append(style); document.body.append(open, root);
  let d, view = 'members', uid = '', tid = '', draft, dirty = false;

  const load = () => {
    const m = d.members[uid], t = d.titles[tid];
    draft = view === 'titles'
      ? { name: t?.name || '', permissions: [...(t?.permissions || [])] }
      : { titles: [...(m?.titles || [])], grant: [...(m?.grant || [])], deny: [...(m?.deny || [])] };
    dirty = false;
  };
  const call = (event, payload = {}, done) => s.timeout(10000).emit(event, payload, (err, r) => {
    if (err || !r?.ok) return alert(r?.message || 'تعذر الاتصال بالخادم');
    d = r; done?.(); load(); draw();
    if (!root.open) root.showModal();
  });
  const leave = () => !dirty || confirm('تجاهل التغييرات غير المحفوظة؟');
  const effective = () => d.catalog.filter(p => !draft.deny.includes(p.key) &&
    (draft.grant.includes(p.key) || draft.titles.some(t => d.titles[t]?.permissions.includes(p.key))));
  const who = id => d.users.find(u => u.id === id)?.name || d.titles[id]?.name || 'محذوف';
  const action = { 'title:save': 'حفظ مسمى', 'title:delete': 'حذف مسمى', 'member:save': 'تعديل صلاحيات' };
  const entry = a => `<details class="pc-perm"><summary>${action[a.action]}: ${esc(a.after?.name || who(a.target))}</summary>
    <small>${esc(a.byName)}، ${date(a.at)}</small><pre style="white-space:pre-wrap">قبل: ${esc(JSON.stringify(a.before))}\nبعد: ${esc(JSON.stringify(a.after))}</pre></details>`;

  function control(p) {
    if (view === 'titles') return `<input type="checkbox" data-tp="${p.key}" aria-label="${esc(p.label)}"${draft.permissions.includes(p.key) ? ' checked' : ''}>`;
    const v = draft.deny.includes(p.key) ? 'deny' : draft.grant.includes(p.key) ? 'grant' : '';
    return `<span class="pc-seg">${[['', 'افتراضي'], ['grant', 'منح'], ['deny', 'منع']].map(([k, label]) =>
      `<button data-set="${k}" data-key="${p.key}" class="${v === k ? 'on' : ''}"${k === 'grant' && !p.grantable ? ' disabled title="المنح غير مربوط بعد"' : ''}>${label}</button>`).join('')}</span>`;
  }
  function cards() {
    const list = d.catalog.filter(p => view !== 'titles' || p.grantable);
    return `<div class="pc-cards">${[...new Set(list.map(p => p.system))].map(sys => `<details class="pc-box" data-sys="${sys}" open><summary>${sys}</summary>
      ${list.filter(p => p.system === sys).map(p => `<div class="pc-row pc-perm" data-p><span>${p.label}</span>${control(p)}</div>`).join('')}</details>`).join('')}</div>`;
  }
  const actions = () => `<div class="pc-box pc-row"><button class="gold" data-a="save">✓ حفظ التغييرات</button><button data-a="undo">↺ إلغاء التغييرات</button></div>`;
  const tools = () => `<div class="pc-box pc-row"><input data-q placeholder="ابحث عن صلاحية"><span><button data-a="all">تحديد الكل</button> <button data-a="none">إلغاء الكل</button></span></div>`;

  function memberView() {
    const u = d.users.find(x => x.id === uid);
    return `<div class="pc-box"><h3>اختيار العضو</h3><input data-find placeholder="البحث بالاسم أو الكود العسكري">
      <select data-u><option value="">اختر عضواً</option>${d.users.map(x => `<option value="${esc(x.id)}"${x.id === uid ? ' selected' : ''}>${esc(x.name)} | ${esc(x.code)} | ${esc(x.rank)}</option>`).join('')}</select></div>
      ${u ? `<div class="pc-box pc-row"><span class="pc-face">${esc(u.name?.[0])}</span><div><h2>${esc(u.name)}</h2>${esc(u.code)} <b>${esc(u.rank)}</b></div>
        <div><h3>الصلاحيات الإضافية</h3>${effective().map(p => `<div>✅ ${p.label}</div>`).join('') || 'لا توجد'}</div></div>
      <div class="pc-box pc-row"><b>المسميات</b>${Object.entries(d.titles).map(([i, t]) => `<label><input type="checkbox" data-mt="${i}"${draft.titles.includes(i) ? ' checked' : ''}> ${esc(t.name)}</label>`).join('') || 'أنشئ مسمى أولاً'}</div>
      ${tools()}${cards()}${actions()}` : ''}`;
  }
  const titlesView = () => `<div class="pc-box pc-row"><select data-t><option value="">+ مسمى جديد</option>${Object.entries(d.titles).map(([i, t]) => `<option value="${i}"${i === tid ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
    <input data-name placeholder="اسم المسمى" value="${esc(draft.name)}">${tid ? '<button data-a="del">حذف المسمى</button>' : ''}</div>${tools()}${cards()}${actions()}`;

  function draw() {
    const shut = [...root.querySelectorAll('[data-sys]:not([open])')].map(x => x.dataset.sys);
    const top = root.scrollTop;
    const last = [...d.audit].find(a => view !== 'members' || !uid || a.target === uid);
    const nav = [['members', 'إدارة الصلاحيات'], ['titles', 'المسميات الوظيفية'], ['log', 'سجل الصلاحيات']];
    root.innerHTML = `<div class="pc-box pc-row"><h2>BLACKRIDGE CIA</h2><button data-a="close">✕ إغلاق</button></div>
    <div class="pc-grid"><nav class="pc-box"><h3>🛡 مركز إدارة الصلاحيات</h3>${nav.map(([k, l]) => `<button data-v="${k}" class="${view === k ? 'on' : ''}">${l}</button>`).join('')}</nav>
    <main>${view === 'log' ? `<div class="pc-box"><h3>سجل التدقيق</h3>${d.audit.map(entry).join('') || 'لا توجد عمليات بعد'}</div>` : view === 'titles' ? titlesView() : memberView()}</main>
    <aside><div class="pc-box"><h3>آخر تعديل</h3>${last ? `${esc(last.byName)}<br>${date(last.at)}` : 'لا يوجد'}</div>
    <div class="pc-box"><h3>أحدث العمليات</h3>${d.audit.slice(0, 4).map(entry).join('') || 'لا يوجد'}</div></aside></div>`;
    shut.forEach(n => $(`[data-sys="${n}"]`)?.removeAttribute('open'));
    root.scrollTop = top;
  }
  const set = (key, v) => {
    draft.grant = draft.grant.filter(k => k !== key); draft.deny = draft.deny.filter(k => k !== key);
    if (v) draft[v].push(key);
  };
  const toggle = (list, key, on) => on ? [...new Set([...list, key])] : list.filter(k => k !== key);
  open.onclick = () => call('perm:get');
  root.oncancel = e => { if (!leave()) e.preventDefault(); };
  root.onchange = ({ target: t }) => {
    if (t.matches('[data-u],[data-t]')) {
      const old = t.matches('[data-u]') ? uid : tid;
      if (!leave()) { t.value = old; return; }
      if (t.matches('[data-u]')) uid = t.value; else tid = t.value;
      load(); return draw();
    }
    if (t.dataset.tp) draft.permissions = toggle(draft.permissions, t.dataset.tp, t.checked);
    else if (t.dataset.mt) draft.titles = toggle(draft.titles, t.dataset.mt, t.checked);
    else return;
    dirty = true; draw();
  };
  root.oninput = ({ target: t }) => {
    const q = t.value.toLowerCase();
    if (t.matches('[data-name]')) { draft.name = t.value; dirty = true; }
    if (t.matches('[data-find]')) root.querySelectorAll('[data-u] option').forEach(o => { o.hidden = !o.text.toLowerCase().includes(q); });
    if (t.matches('[data-q]')) root.querySelectorAll('[data-p]').forEach(l => { l.style.display = l.textContent.includes(q) ? '' : 'none'; });
  };
  root.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    const { a, v, set: value, key } = b.dataset;
    if (v && leave()) { view = v; load(); draw(); }
    if (value !== undefined) { set(key, value); dirty = true; draw(); }
    if (a === 'close' && leave()) { load(); root.close(); }
    if (a === 'undo') { load(); draw(); }
    if (a === 'all' || a === 'none') {
      const on = a === 'all';
      if (view === 'titles') draft.permissions = on ? d.catalog.filter(p => p.grantable).map(p => p.key) : [];
      else d.catalog.forEach(p => set(p.key, on && p.grantable ? 'grant' : ''));
      dirty = true; draw();
    }
    if (a === 'save') {
      if (view === 'members') return call('perm:member:save', { userId: uid, ...draft });
      const known = Object.keys(d.titles);
      call('perm:title:save', { id: tid, ...draft }, () => { tid ||= Object.keys(d.titles).find(i => !known.includes(i)) || ''; });
    }
    if (a === 'del' && confirm('حذف المسمى وإزالته من كل أعضائه؟')) call('perm:title:delete', { id: tid }, () => { tid = ''; });
  };
})();
