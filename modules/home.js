// =========================================================================
// HOME EXTRAS: recently used row and backup reminder
// =========================================================================
export const RECENTS_KEY = 'weblauncher_recents_v1';
export const BACKUP_KEY = 'weblauncher_last_backup_v1';
export const SNOOZE_KEY = 'weblauncher_backup_snooze_v1';
export const FIRST_KEY = 'weblauncher_first_seen_v1';

const DAY = 86400000;
const get = (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } };
const set = (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} };

export function recentIds() {
  try { const l = JSON.parse(get(RECENTS_KEY) || '[]'); return Array.isArray(l) ? l.map(String) : []; } catch (_) { return []; }
}
export function noteLaunch(id) {
  set(RECENTS_KEY, JSON.stringify([String(id), ...recentIds().filter(x => x !== String(id))].slice(0, 12)));
}

// no id = clear the whole list
export function forgetRecent(id) {
  set(RECENTS_KEY, JSON.stringify(id == null ? [] : recentIds().filter(x => x !== String(id))));
}

export function markBackup() { set(BACKUP_KEY, String(Date.now())); }

// null when no reminder is due, otherwise the text to show.
export function backupMessage(now = Date.now()) {
  if (!get(FIRST_KEY)) set(FIRST_KEY, String(now));
  if (now < Number(get(SNOOZE_KEY) || 0)) return null;
  const last = Number(get(BACKUP_KEY) || 0);
  const since = last || Number(get(FIRST_KEY));
  if (now - since < 7 * DAY) return null;
  return last ? `Last backup was ${Math.floor((now - last) / DAY)} days ago.` : 'You have not saved a backup for over a week.';
}

export function renderBackupNudge(hasApps, onBackup) {
  const host = document.getElementById('backup-nudge');
  if (!host) return;
  const text = hasApps ? backupMessage() : null;
  host.style.display = text ? 'flex' : 'none';
  if (!text) { host.innerHTML = ''; return; }
  host.innerHTML = '<span></span><button type="button" data-a="go">Back up</button><button type="button" data-a="later">Later</button>';
  host.querySelector('span').textContent = text;
  host.querySelector('[data-a="go"]').onclick = onBackup;
  host.querySelector('[data-a="later"]').onclick = () => { set(SNOOZE_KEY, String(Date.now() + 2 * DAY)); renderBackupNudge(hasApps, onBackup); };
}
