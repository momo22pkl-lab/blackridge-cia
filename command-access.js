'use strict';
// [id, name, icon, socket event prefixes, nav selector, pane ids, http paths]
const q = (p) => `[onclick*="'${p}'"]`;
const S = [
  ['bank','البنك والراتب','building-columns',['bank:'],'#bank-nav',['bank'],[]],
  ['operations','المهمات ومركز العمليات','crosshairs',['operation:'],'#operations-nav',['operations'],[]],
  ['map','الخريطة التفاعلية','map-location-dot',['map:'],'#map-nav',['tactical-map-view'],[]],
  ['ibp','مركز قيادة القطاع والكتائب','satellite-dish',['ibp:'],'#ibp-nav',[],[]],
  ['dossier','الملفات العسكرية والمستندات','folder-open',['mpd:'],'#military-personnel-dossier-nav',[],[]],
  ['reports','التقارير والعمليات','file-contract',['report:'],q('reports'),['reports'],[]],
  ['cases','أرشيف القضايا والأدلة','box-archive',['case:'],q('cases-vault'),['cases-vault'],[]],
  ['vradio','الراديو الصوتي','microphone',['vradio:'],'#voice-radio-nav',['voice-radio-view'],['/r/']],
  ['radio','الراديو وأكواد النداء','walkie-talkie',['radio:'],q('radio'),['radio'],[]],
  ['chat','الاتصالات المشفرة','comments',['chat:'],q('chat'),['chat'],[]],
  ['sos','بلاغات الاستغاثة وخريطتها','triangle-exclamation',['sos:'],`${q('sos-alerts')},${q('sos-history-map-view')}`,['sos-alerts','sos-history-map-view'],[]],
  ['armory','الأسلحة والمخزون','gun',['weapon-armory:'],'#weapon-armory-nav',[],[]],
  ['wanted','المطلوبون','user-ninja',['wanted-persons:'],'#wanted-persons-nav',[],[]],
  ['members','دليل الأعضاء والحضور','users',['duty:'],q('agents-directory'),['agents-directory'],[]],
  ['cipher','الشفرات وأدوات مورس','key',['cipher:','morse:'],'#morse-nav,#blackridge-cipher-nav,#cia-cipher-hub-nav',['blackridge-cipher-view'],[]],
  ['voice','استوديو الصوت','sliders',['cia-voice:'],'#cia-voice-studio-nav',[],[]],
  ['puzzles','الألغاز','puzzle-piece',['puzzles:'],'#puzzles-nav',[],[]],
  ['warnings','الإنذارات الرسمية','bell',['official-warning:'],'#official-warnings-nav',['official-warnings-view'],[]],
  ['osd','بوابة OSD','building-shield',['osd:'],'',[],['/osd','/api/osd']]
].map(([id,name,icon,events,nav,panes,paths]) => ({ id,name,icon,events,nav,panes,paths }));
const MESSAGE = 'تم إغلاق هذا القسم بقرار من رئاسة القيادة.';

function createCommandAccess() {
  let pool = null;
  const state = new Map();
  const closed = (s) => !!s && state.get(s.id)?.closed === true;
  const byEvent = (e) => S.find((s) => s.events.some((p) => String(e).startsWith(p)));
  const byPath = (path) => S.find((s) => s.paths.some((p) => path.toLowerCase().startsWith(p)));

  async function initialize(pg) {
    await pg.query('CREATE TABLE IF NOT EXISTS command_access_sections (section_id text PRIMARY KEY, data jsonb NOT NULL)');
    await pg.query('CREATE TABLE IF NOT EXISTS command_access_log (id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), data jsonb NOT NULL)');
    for (const r of (await pg.query('SELECT * FROM command_access_sections')).rows) state.set(r.section_id, r.data);
    pool = pg;
  }
  const log = (data) => pool && pool.query('INSERT INTO command_access_log (data) VALUES ($1)', [data]);

  async function decide(actor, ids, close) {
    const list = S.filter((s) => Array.isArray(ids) && ids.includes(s.id));
    if (!pool) return { ok: false, message: 'قاعدة البيانات غير متاحة؛ لم يُنفذ القرار.' };
    if (!list.length || typeof close !== 'boolean') return { ok: false, message: 'طلب غير صالح.' };
    const at = new Date().toISOString();
    const client = await pool.connect();
    const next = list.map((s) => [s.id, { ...state.get(s.id), closed: close, by: actor.name, byId: actor.id, at, ...(close ? {} : { reopenedAt: at }) }]);
    try {
      await client.query('BEGIN');
      for (const row of next) await client.query('INSERT INTO command_access_sections VALUES ($1,$2) ON CONFLICT (section_id) DO UPDATE SET data = $2', row);
      await client.query('INSERT INTO command_access_log (data) VALUES ($1)', [{ action: close ? 'close' : 'open', by: actor.name, byId: actor.id, sections: list.map((s) => s.name) }]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
    for (const [id, data] of next) state.set(id, data);
    return { ok: true };
  }

  // Server-side gate for every socket packet.
  function guard(socket, getUser, isChief) {
    socket.use((packet, next) => {
      const section = byEvent(packet[0]);
      const user = closed(section) && getUser(socket);
      if (!closed(section) || (user && isChief(user))) return next();
      const ack = packet[packet.length - 1];
      if (typeof ack === 'function') ack({ ok: false, code: 'SECTION_CLOSED', message: MESSAGE });
    });
  }
  // Plain page requests carry no chief identity, so closed paths are closed to all links.
  const http = (req, res, next) => (closed(byPath(req.path))
    ? res.status(423).json({ ok: false, message: MESSAGE }) : next());

  function register(socket, { getUser, isChief, io }) {
    const on = (event, run) => socket.on(event, async (payload, cb) => {
      if (typeof cb !== 'function') return;
      try {
        const user = getUser(socket);
        if (!user) return cb({ ok: false });
        return cb(await run(user, payload || {}));
      } catch (error) {
        console.error('[BLACK RIDGE] Command access:', error.message);
        return cb({ ok: false, message: 'تعذّر تنفيذ الطلب.' });
      }
    });
    on('command-access:state', (user) => ({ ok: true, chief: isChief(user), message: MESSAGE,
      sections: S.map(({ id, name, icon, nav, panes }) => ({ id, name, icon, nav, panes, ...(isChief(user) ? state.get(id) : null), closed: closed({ id }) })) }));
    on('command-access:decide', async (user, p) => {
      if (!isChief(user)) {
        await log({ action: 'denied', by: user.name, byId: user.id });
        return { ok: false, message: 'هذا للقائد الأعلى فقط.' };
      }
      const result = await decide(user, p.ids, p.close);
      if (result.ok) io.emit('command-access:changed');
      return result;
    });
    on('command-access:log', async (user) => (isChief(user) && pool
      ? { ok: true, entries: (await pool.query('SELECT at, data FROM command_access_log ORDER BY id DESC LIMIT 50')).rows }
      : { ok: false }));
  }
  const inject = (html) => html.replace('</body>', '<script src="/command-access-client.js" defer></script>\n</body>');
  return { initialize, decide, guard, http, register, inject };
}
module.exports = { createCommandAccess, SECTIONS: S, MESSAGE };
