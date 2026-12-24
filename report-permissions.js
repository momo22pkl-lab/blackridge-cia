'use strict';

function canDeleteReport(actor, { isChief, isLeadership, permissionCenter }) {
  if (!actor) return false;
  if (isChief(actor)) return true;
  if (permissionCenter.denied(actor, 'reports.delete')) return false;
  return isLeadership(actor) || permissionCenter.granted(actor, 'reports.delete');
}

module.exports = { canDeleteReport };
