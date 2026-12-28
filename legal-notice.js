'use strict';
// Shown to each account until it presses "close" once; never blocks the site.
function begin(socket, user) {
  if (!user.legalNoticeSeenAt) socket.emit('legal:notice');
}
function register(socket, { getUser, saveState }) {
  socket.on('legal:ack', () => {
    const user = socket.userId ? getUser(socket.userId) : null;
    if (!user || user.legalNoticeSeenAt) return;
    user.legalNoticeSeenAt = new Date().toISOString();
    saveState();
  });
}
module.exports = { begin, register };
