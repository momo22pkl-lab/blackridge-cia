(function () {
  'use strict';

  // Change-site-name dialog. All checks (CIA CHIEF rank, password, validation, saving)
  // happen on the server; this file only shows the steps.
  var password = '';
  var overlay = null;
  var saving = false;

  function getSocket() {
    return window.blackRidgeSocket || null;
  }

  function make(tag, styles, text) {
    var el = document.createElement(tag);
    if (styles) el.style.cssText = styles;
    if (text) el.textContent = text;
    return el;
  }

  // Only removes the window; the password typed in step 1 must survive the move to step 2.
  function removeOverlay() {
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null;
  }

  // Real close (cancel / finished): forgets the password.
  function closeDialog() {
    password = '';
    saving = false;
    removeOverlay();
  }

  var INPUT_STYLE = 'width:100%;box-sizing:border-box;padding:10px;margin:10px 0 6px;background:#0b1119;color:#fff;border:1px solid var(--primary-gold, #d4af37);border-radius:5px;font-size:.95rem;';
  var GOLD_BUTTON = 'padding:8px 14px;background:var(--primary-gold, #d4af37);color:#000;border:0;border-radius:5px;font-weight:bold;cursor:pointer;';
  var DARK_BUTTON = 'padding:8px 14px;margin-right:6px;background:#111827;color:var(--primary-gold, #d4af37);border:1px solid var(--primary-gold, #d4af37);border-radius:5px;font-weight:bold;cursor:pointer;';

  function openDialog(title, buildBody) {
    removeOverlay();
    overlay = make('div', 'position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:16px;');
    overlay.setAttribute('dir', 'rtl');
    var box = make('div', 'width:100%;max-width:420px;background:#0f1722;border:1px solid var(--primary-gold, #d4af37);border-radius:10px;padding:18px;color:#e5e7eb;');
    box.appendChild(make('h4', 'margin:0 0 6px;color:var(--primary-gold, #d4af37);font-size:1rem;', title));
    buildBody(box);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    return box;
  }

  function showPasswordStep() {
    openDialog('تغيير اسم الموقع', function (box) {
      box.appendChild(make('p', 'margin:0;font-size:.8rem;color:#9ca3af;', 'أدخل كلمة المرور الخاصة للمتابعة.'));
      var input = make('input', INPUT_STYLE);
      input.type = 'password';
      input.autocomplete = 'off';
      var message = make('p', 'min-height:18px;margin:4px 0 10px;font-size:.78rem;color:#f87171;');
      var next = make('button', GOLD_BUTTON, 'متابعة');
      var cancel = make('button', DARK_BUTTON, 'إلغاء');
      next.type = 'button';
      cancel.type = 'button';
      cancel.onclick = closeDialog;
      function submit() {
        var socket = getSocket();
        if (!socket) { message.textContent = 'لا يوجد اتصال بالخادم حاليًا.'; return; }
        if (!input.value) { message.textContent = 'أدخل كلمة المرور.'; return; }
        next.disabled = true;
        message.textContent = '';
        socket.emit('siteName:unlock', { password: input.value }, function (result) {
          next.disabled = false;
          if (!result || result.ok !== true) {
            message.textContent = (result && result.message) || 'تعذر التحقق.';
            return;
          }
          password = input.value;
          showNameStep(result.name || '');
        });
      }
      next.onclick = submit;
      input.addEventListener('keydown', function (event) { if (event.key === 'Enter') submit(); });
      box.appendChild(input);
      box.appendChild(message);
      box.appendChild(next);
      box.appendChild(cancel);
      setTimeout(function () { input.focus(); }, 0);
    });
  }

  function showNameStep(currentName) {
    openDialog('اسم الموقع الجديد', function (box) {
      box.appendChild(make('p', 'margin:0;font-size:.8rem;color:#9ca3af;', 'اكتب الاسم الجديد الذي سيظهر في كامل الموقع وفي ملفات PDF الجديدة.'));
      var input = make('input', INPUT_STYLE);
      input.type = 'text';
      input.maxLength = 40;
      input.value = currentName;
      var message = make('p', 'min-height:18px;margin:4px 0 10px;font-size:.78rem;color:#f87171;');
      var save = make('button', GOLD_BUTTON, 'حفظ');
      var cancel = make('button', DARK_BUTTON, 'إلغاء');
      save.type = 'button';
      cancel.type = 'button';
      cancel.onclick = closeDialog;
      save.onclick = function () {
        var socket = getSocket();
        if (!socket || saving) return;
        saving = true;
        save.disabled = true;
        message.style.color = '#f87171';
        message.textContent = '';
        socket.emit('siteName:save', { password: password, name: input.value }, function (result) {
          saving = false;
          save.disabled = false;
          if (!result || result.ok !== true) {
            message.textContent = (result && result.message) || 'تعذر حفظ الاسم.';
            return;
          }
          message.style.color = '#34d399';
          message.textContent = 'تم حفظ الاسم. جارٍ تحديث الصفحة...';
          window.__siteNameJustSaved = true;
          setTimeout(function () { window.location.reload(); }, 1200);
        });
      };
      box.appendChild(input);
      box.appendChild(message);
      box.appendChild(save);
      box.appendChild(cancel);
      setTimeout(function () { input.focus(); input.select(); }, 0);
    });
  }

  function isChiefUser() {
    try {
      return typeof currentUser !== 'undefined' && !!currentUser && currentUser.rank === 'CIA CHIEF';
    } catch (_error) {
      return false;
    }
  }

  // The button stays hidden for every rank except CIA CHIEF (the server enforces this as well).
  function syncButton() {
    var button = document.getElementById('site-name-change-btn');
    if (button) button.style.display = isChiefUser() ? 'inline-block' : 'none';
  }
  setInterval(syncButton, 1000);

  window.openSiteNameChanger = function () {
    if (!isChiefUser()) return;
    showPasswordStep();
  };

  // Other signed-in users are told once; the page is not reloaded under them (the radio may be in use).
  function showUpdateNotice() {
    if (window.__siteNameJustSaved || document.getElementById('site-name-update-notice')) return;
    var bar = make('div', 'position:fixed;left:12px;right:12px;bottom:12px;z-index:100001;background:#0f1722;border:1px solid var(--primary-gold, #d4af37);border-radius:8px;padding:10px 12px;color:#e5e7eb;font-size:.82rem;display:flex;gap:10px;align-items:center;justify-content:space-between;');
    bar.id = 'site-name-update-notice';
    bar.setAttribute('dir', 'rtl');
    bar.appendChild(make('span', '', 'تم تغيير اسم الموقع. حدّث الصفحة لعرض الاسم الجديد.'));
    var refresh = make('button', GOLD_BUTTON, 'تحديث الآن');
    refresh.type = 'button';
    refresh.onclick = function () { window.location.reload(); };
    bar.appendChild(refresh);
    document.body.appendChild(bar);
  }

  var attempts = 0;
  var timer = setInterval(function () {
    var socket = getSocket();
    attempts += 1;
    if (socket) {
      clearInterval(timer);
      socket.on('siteName:changed', showUpdateNotice);
    } else if (attempts > 120) {
      clearInterval(timer);
    }
  }, 500);
})();
