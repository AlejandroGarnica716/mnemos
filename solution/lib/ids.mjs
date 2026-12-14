// Memory identifiers: mn_<yyyymmdd>_<6 hex>, e.g. mn_20261213_4fa91c.
// Sortable by creation day, short enough to say aloud, safe as a file name on every OS.

import { randomBytes } from 'node:crypto';

export const ID_RE = /^mn_\d{8}_[0-9a-f]{6}$/;

export function newId(now = new Date(), random = randomBytes) {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  return `mn_${d}_${random(3).toString('hex')}`;
}

/** Valid id? Checked before any id is turned into a file path, so no path tricks get through. */
export function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}
