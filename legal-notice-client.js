'use strict';
(() => {
  const TEXT = {
    ar: { dir: 'rtl', title: 'تنبيه قانوني وحقوق ملكية فكرية', body: [
      'هذا الموقع وجميع أنظمته وبرمجياته وشيفراته وتصميماته وقواعد بياناته ومحتوياته الأصلية ملك لصاحب المشروع، ومحمية بموجب القوانين المعمول بها.',
      'يُمنع منعًا باتًا نسخ أو إعادة نشر أو توزيع أو بيع أو استغلال أي جزء من المشروع دون موافقة خطية مسبقة من صاحب الحقوق.',
      'إن دخولك إلى الموقع أو استخدامك له لا يمنحك أي حق في ملكيته أو نسخ محتوياته أو استغلالها. كما أن الاطلاع على الأنظمة أو المشاركة في استخدامها لا يعني التنازل عن حقوق الملكية الفكرية.'] },
    en: { dir: 'ltr', title: 'LEGAL NOTICE & INTELLECTUAL PROPERTY', body: [
      'This website, including its original systems, software, source code, designs, databases, and content, is the property of its rights holder and is protected under applicable laws.',
      'Unauthorized copying, reproduction, redistribution, resale, or exploitation of any protected part of this project without prior written permission is strictly prohibited.',
      'Accessing or using this website does not grant any ownership, reproduction, or exploitation rights. Viewing or participating in the use of its systems does not constitute a transfer or waiver of intellectual property rights.'] }
  };
  const el = (tag, className, text) => Object.assign(document.createElement(tag), { className, textContent: text || '' });
  const block = ({ dir, title, body }) => {
    const box = el('div', 'ln-block'); box.dir = dir;
    box.append(el('h2', '', title), ...body.map((p) => el('p', '', p)));
    return box;
  };
  document.head.append(el('style', '', `
    .ln-frame{background:#050203;color:#eadede;border:1px solid #7a0c14;outline:1px solid #3d060a;outline-offset:-7px;padding:20px;font-family:Tahoma,Arial,sans-serif;line-height:1.8}
    .ln-frame h2{color:#c4222e;font-size:1.25rem;text-align:center;border-bottom:1px solid #5c0910;padding-bottom:8px;margin:0 0 10px}
    .ln-frame p{font-size:.92rem;margin:0 0 8px}
    #ln-banner{margin:10px 0;max-height:240px;overflow:auto;text-align:start}
    #ln-toast{position:fixed;bottom:12px;inset-inline:12px;margin-inline:auto;max-width:420px;max-height:45vh;overflow:auto;z-index:9500}
    #ln-toast button{display:block;width:100%;padding:8px;background:#3d060a;color:#eadede;border:1px solid #7a0c14}`));
  const banner = el('div', 'ln-frame'); banner.id = 'ln-banner';
  banner.append(block(TEXT.ar), block(TEXT.en));
  document.getElementById('login-mode')?.parentElement.querySelector('.classified-stamp')?.before(banner);

  function show() {
    if (document.getElementById('ln-toast')) return;
    const toast = el('div', 'ln-frame'); toast.id = 'ln-toast';
    toast.setAttribute('role', 'status');
    const close = el('button', '', 'فهمت | OK');
    close.onclick = () => { bound?.emit('legal:ack'); toast.remove(); };
    toast.append(block(TEXT.ar), block(TEXT.en), close);
    document.body.append(toast);
  }
  let bound = null;
  const bind = () => {
    const socket = typeof ciaSocket !== 'undefined' ? ciaSocket : null;
    if (socket && socket !== bound) { bound = socket; socket.on('legal:notice', show); }
  };
  bind();
  setInterval(bind, 100);
})();
