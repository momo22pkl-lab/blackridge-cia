(() => {
  const s = window.blackRidgeSocket;
  if (!s) return;
  const $ = q => root.querySelector(q);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const date = v => new Date(v).toLocaleString('ar-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' });
  const style = document.createElement('style');
  style.textContent = `
  .pc button,.pc input,.pc select{font:inherit;color:#ece6d8;background:#0c0d0f;border:1px solid #3a3224;border-radius:8px;padding:9px 14px;cursor:pointer}
  dialog.pc{box-sizing:border-box;width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;padding:12px;border:0;background:#050506;color:#ece6d8;overflow:auto}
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
  .pc-seg{display:inline-flex;gap:4px}.pc .pc-seg button{padding:8px 14px;border-radius:20px;font-size:14px}
  .pc .pc-seg button.on[data-set=grant]{background:#1f8a4c;color:#fff}.pc .pc-seg button.on[data-set=deny]{background:#a8322d;color:#fff}
  .pc-face{width:64px;height:64px;border-radius:10px;border:1px solid #a9833f;display:grid;place-items:center;font-size:28px;color:#e2bd6e}
  .pc input[type=checkbox]{appearance:none;width:42px;height:22px;padding:0;border-radius:20px;background:radial-gradient(circle at 11px 50%,#888 8px,#222 9px)}
  .pc input[type=checkbox]:checked{background:radial-gradient(circle at 31px 50%,#fff 8px,#c59a4b 9px)}
  .pc header{border-bottom:2px solid #a9833f}.pc-brand{display:flex;gap:10px;align-items:center}.pc-brand h2{margin:0;color:#ddd;letter-spacing:2px}
  .pc-logo{width:48px;height:48px;border-radius:50%;border:2px solid #e2bd6e;color:#e2bd6e;display:grid;place-items:center;font-size:24px}
  .pc .pc-tabs button{border-color:transparent;background:none}.pc .pc-tabs button.on{border-color:#e2bd6e;color:#e2bd6e}
  .pc-grid{grid-template-columns:250px minmax(0,1fr) 250px;direction:rtl}.pc nav svg{width:100%;margin-top:30px}
  .pc nav button{padding:13px}.pc-ctl{display:flex;gap:8px;align-items:center}
  .pc .pc-ctl .pc-no{padding:0 4px;border:0;background:none;opacity:.25}.pc .pc-ctl .pc-no.on{opacity:1}
  .pc .pc-ctl .pc-sw{width:44px;height:23px;padding:0;border-radius:20px;background:radial-gradient(circle at calc(100% - 11px) 50%,#999 8px,#24242a 9px)}
  .pc .pc-ctl .pc-sw[aria-checked=true]{background:radial-gradient(circle at 11px 50%,#fff 8px,#c59a4b 9px)}
  @media(max-width:900px){.pc-grid{grid-template-columns:1fr}.pc nav{order:-1}.pc aside{order:1}.pc nav p,.pc nav svg,.pc .pc-tabs{display:none}.pc nav button{display:inline-block;width:auto;padding:8px}}
  .pc-sw:disabled{opacity:1}.pc [data-p]>span:first-child{overflow-wrap:anywhere;min-width:0}
  @media(orientation:portrait),(max-width:900px){.pc-grid{grid-template-columns:minmax(0,1fr)}.pc-cards{grid-template-columns:minmax(0,1fr)}.pc nav{order:-1}.pc aside{order:1}.pc nav p,.pc nav svg,.pc .pc-tabs{display:none}}`;
  const open = document.getElementById('pc-nav');
  if (!open) return;
  const root = document.createElement('dialog');
  root.className = 'pc'; root.dir = 'rtl';
  document.head.append(style); document.body.append(root);
  let d, view = 'members', uid = '', tid = '', draft, dirty = false;

  const load = () => {
    const m = d.members[uid], t = d.titles[tid];
    const r = d.ranks[tid];
    draft = view === 'ranks' ? { grant: [...(r?.grant || [])], deny: [...(r?.deny || [])] } : view === 'titles'
      ? { name: t?.name || '', en: t?.en || '', desc: t?.desc || '', icon: t?.icon || '', color: t?.color || '#e2bd6e', active: t?.active !== false, permissions: [...(t?.permissions || [])] }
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
  const action = { 'rank:save': 'صلاحيات رتبة', 'title:save': 'حفظ مسمى', 'title:delete': 'حذف مسمى', 'member:save': 'تعديل صلاحيات' };
  const entry = a => `<details class="pc-perm"><summary>${action[a.action]}: ${esc(a.after?.name || who(a.target))}</summary>
    <small>${esc(a.byName)}، ${date(a.at)}</small><pre style="white-space:pre-wrap">قبل: ${esc(JSON.stringify(a.before))}\nبعد: ${esc(JSON.stringify(a.after))}</pre></details>`;

  function control(p) {
    if (view === 'titles') return `<input type="checkbox" data-tp="${p.key}" aria-label="${esc(p.label)}"${draft.permissions.includes(p.key) ? ' checked' : ''}>`;
    const no = draft.deny.includes(p.key), yes = draft.grant.includes(p.key);
    return `<span class="pc-ctl"><button class="pc-no${no ? ' on' : ''}" data-set="${no ? '' : 'deny'}" data-key="${p.key}" title="منع" aria-label="منع ${esc(p.label)}">منع</button>
      <button role="switch" aria-checked="${yes}" aria-label="منح ${esc(p.label)}" class="pc-sw" data-set="${yes ? '' : 'grant'}" data-key="${p.key}"${p.grantable ? '' : ' disabled title="المنح غير مربوط بعد"'}></button></span>`;
  }
  const icons = { 'العمليات': '', 'الكتائب': '', 'التقارير': '', 'القضايا': '', 'الراديو': '', 'البنك': '', 'المراسلات': '', 'الطوارئ': '', 'التشفير': '', 'الخريطة': '', 'إدارة الصلاحيات': '' };
  function cards() {
    const list = d.catalog.filter(p => view === 'members' ? d.me.chief || p.key !== 'permissions.manage' : p.key !== 'permissions.manage' && (view === 'ranks' || p.grantable));
    return `<div class="pc-cards">${[...new Set(list.map(p => p.system))].map(sys => `<details class="pc-box" data-sys="${sys}" open><summary>${icons[sys] || ''} ${sys}</summary>
      ${list.filter(p => p.system === sys).map(p => `<div class="pc-row pc-perm" data-p><span>${p.label}</span>${control(p)}</div>`).join('')}</details>`).join('')}</div>`;
  }
  const actions = () => `<div class="pc-box pc-row"><button class="gold" data-a="save">حفظ التغييرات</button><button data-a="undo">إلغاء التغييرات</button></div>`;
  const tools = () => `<div class="pc-box pc-row"><b>الصلاحيات</b><span><button data-a="all">تحديد الكل</button> <button data-a="none">إلغاء الكل</button></span></div>`;

  function memberView() {
    const u = d.users.find(x => x.id === uid);
    return `<div class="pc-box"><h3>اختيار العضو</h3><input data-find placeholder="البحث بالاسم أو الكود العسكري">
      <select data-u><option value="">اختر عضواً</option>${d.users.map(x => `<option value="${esc(x.id)}"${x.id === uid ? ' selected' : ''}>${esc(x.name)} | ${esc(x.code)} | ${esc(x.rank)}</option>`).join('')}</select></div>
      ${u ? `<div class="pc-box pc-row"><span class="pc-face">${esc(u.name?.[0])}</span><div><h2>${esc(u.name)}</h2>${esc(u.code)} <b>${esc(u.rank)}</b></div>
        <div><h3>الصلاحيات الإضافية</h3>${d.catalog.map(p => { const from = draft.deny.includes(p.key) ? '' : [draft.grant.includes(p.key) && 'فردي', ...draft.titles.filter(t => d.titles[t]?.permissions.includes(p.key)).map(t => d.titles[t].name), d.ranks[u.rank]?.grant.includes(p.key) && !d.ranks[u.rank]?.deny.includes(p.key) && 'الرتبة'].filter(Boolean).join('، '); return from ? `<div>${p.label} <small>(${esc(from)})</small></div>` : ''; }).join('') || 'لا توجد'}</div></div>
      <div class="pc-box pc-row"><b>المسميات</b>${Object.entries(d.titles).map(([i, t]) => `<label><input type="checkbox" data-mt="${i}"${draft.titles.includes(i) ? ' checked' : ''}> ${esc(t.name)}</label>`).join('') || 'أنشئ مسمى أولاً'}</div>
      ${tools()}${cards()}${actions()}` : ''}`;
  }
  const count = id => d.users.filter(u => d.members[u.id]?.titles.includes(id)).length;
  const titlesView = () => `<div class="pc-cards">${Object.entries(d.titles).map(([i, t]) => `<button data-title="${i}" class="pc-box" style="border-color:${esc(t.color || '#3a3224')};${i === tid ? 'outline:2px solid #e2bd6e;' : ''}opacity:${t.active === false ? .5 : 1}">${esc(t.icon || '')} ${esc(t.name)}<br><small>${esc(t.en)} · ${count(i)} عضو</small></button>`).join('')}<button data-title="" class="pc-box">+ مسمى جديد</button></div>
    <div class="pc-box pc-row">${[['name', 'الاسم بالعربية'], ['en', 'الاسم الرسمي بالإنجليزية'], ['desc', 'وصف الوظيفة'], ['icon', 'الرمز']].map(([f, l]) => `<input data-f="${f}" placeholder="${l}" value="${esc(draft[f])}">`).join('')}
    <label>اللون <input type="color" data-f="color" value="${esc(draft.color)}"></label><label>مفعّل <input type="checkbox" data-f="active"${draft.active ? ' checked' : ''}></label>${tid ? '<button data-a="del">حذف المسمى</button>' : ''}</div>${tools()}${cards()}${actions()}`;

  function ranksView() {
    const ranks = [...new Set(d.users.map(u => u.rank))].filter(r => r && r !== 'CIA CHIEF');
    const list = d.users.filter(u => u.rank === tid);
    return `<div class="pc-box pc-row">${ranks.map(r => `<button data-rank="${esc(r)}" class="${r === tid ? 'on' : ''}">${esc(r)}</button>`).join('')}</div>
      ${tid ? `<div class="pc-box"><h3>أعضاء الرتبة (${list.length})</h3>${list.map(u => esc(u.name)).join('، ')}</div>${tools()}${cards()}${actions()}` : ''}`;
  }
  function draw() {
    const shut = [...root.querySelectorAll('[data-sys]:not([open])')].map(x => x.dataset.sys);
    const top = root.scrollTop;
    const last = [...d.audit].find(a => view !== 'members' || !uid || a.target === uid);
    const nav = [['members', 'توزيع الأعضاء والصلاحيات الفردية'], ...(d.me.chief ? [['ranks', 'صلاحيات الرتب'], ['titles', 'المسميات وصلاحياتها']] : []), ['log', 'سجل الصلاحيات']];
    const tabs = nav.map(([k, l]) => `<button data-v="${k}" class="${view === k ? 'on' : ''}">${l}</button>`).join('');
    const sky = [50, 90, 65, 130, 80, 110, 55, 150, 70, 95, 60].map((h, i) => `<rect x="${i * 20}" y="${160 - h}" width="17" height="${h}"/>`).join('');
    root.innerHTML = `<header class="pc-box pc-row"><div class="pc-brand"><span class="pc-logo"></span><div><h2>BLACKRIDGE CIA</h2><small>INTELLIGENCE • CONTROL • SECURITY</small></div></div>
      <div class="pc-tabs">${tabs}</div><div class="pc-brand"><b>${esc(d.me.name)}</b><button data-a="close">إغلاق</button></div></header>
    <div class="pc-grid"><aside><div class="pc-box"><h3>معلومات إضافية</h3><small>آخر تعديل بواسطة</small><br>${last ? `${esc(last.byName)}<br>${date(last.at)}` : 'لا يوجد'}</div>
      <div class="pc-box"><h3>سجل الصلاحيات</h3>${d.audit.slice(0, 4).map(entry).join('') || 'لا يوجد'}</div></aside>
    <main>${view === 'log' ? `<div class="pc-box"><h3>سجل التدقيق</h3>${d.audit.map(entry).join('') || 'لا توجد عمليات بعد'}</div>` : view === 'titles' ? titlesView() : view === 'ranks' ? ranksView() : memberView()}</main>
    <nav class="pc-box"><h2>مركز إدارة الصلاحيات</h2><small>Permissions Management</small><p>إدارة الصلاحيات بشكل فردي، ومنح أي عضو صلاحيات محددة بغض النظر عن رتبته.</p>${tabs}
      <svg viewBox="0 0 220 160" fill="#1b1a17" aria-hidden="true">${sky}</svg></nav></div>`;
    shut.forEach(n => $(`[data-sys="${n}"]`)?.removeAttribute('open'));
    root.scrollTop = top;
  }
  const set = (key, v) => {
    draft.grant = draft.grant.filter(k => k !== key); draft.deny = draft.deny.filter(k => k !== key);
    if (v) draft[v].push(key);
  };
  const toggle = (list, key, on) => on ? [...new Set([...list, key])] : list.filter(k => k !== key);
  open.onclick = () => call('perm:get');
  setInterval(() => s.timeout(4000).emit('perm:whoami', {}, (err, r) => {
    open.style.display = !err && r?.ok ? '' : 'none';
    if (!err && !r?.ok && root.open) root.close();
  }), 3000);
  root.oncancel = e => { if (!leave()) e.preventDefault(); };
  root.onchange = ({ target: t }) => {
    if (t.matches('[data-u],[data-t]')) {
      const old = t.matches('[data-u]') ? uid : tid;
      if (!leave()) { t.value = old; return; }
      if (t.matches('[data-u]')) uid = t.value; else tid = t.value;
      load(); return draw();
    }
    if (t.dataset.f) { dirty = true; return; }
    if (t.dataset.tp) draft.permissions = toggle(draft.permissions, t.dataset.tp, t.checked);
    else if (t.dataset.mt) draft.titles = toggle(draft.titles, t.dataset.mt, t.checked);
    else return;
    dirty = true; draw();
  };
  root.oninput = ({ target: t }) => {
    const q = t.value.toLowerCase();
    if (t.dataset.f) { draft[t.dataset.f] = t.type === 'checkbox' ? t.checked : t.value; dirty = true; }
    if (t.matches('[data-find]')) root.querySelectorAll('[data-u] option').forEach(o => { o.hidden = !o.text.toLowerCase().includes(q); });
    if (t.matches('[data-q]')) root.querySelectorAll('[data-p]').forEach(l => { l.style.display = l.textContent.includes(q) ? '' : 'none'; });
  };
  root.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.title !== undefined) { if (leave()) { tid = b.dataset.title; load(); draw(); } return; }
    if (b.dataset.rank && leave()) { tid = b.dataset.rank; load(); return draw(); }
    const { a, v, set: value, key } = b.dataset;
    if (v && leave()) { view = v; tid = ''; load(); draw(); }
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
      if (view === 'ranks') return call('perm:rank:save', { rank: tid, ...draft });
      if (view === 'members') return call('perm:member:save', { userId: uid, ...draft });
      const known = Object.keys(d.titles);
      call('perm:title:save', { id: tid, ...draft }, () => { tid ||= Object.keys(d.titles).find(i => !known.includes(i)) || ''; });
    }
    if (a === 'del' && confirm('حذف المسمى وإزالته من كل أعضائه؟')) call('perm:title:delete', { id: tid }, () => { tid = ''; });
  };
})();
