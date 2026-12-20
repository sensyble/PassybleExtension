// Automatic breach checks for the vault in this browser (Quick settings' "Check saved passwords for breaches
// automatically", off by default). While the vault is unlocked a chrome.alarms alarm wakes this
// every 6 hours; the vault's WebAssembly says which passwords are due (never checked, changed, or checked
// over a week ago) and keeps what was found, sealed in this browser's vault file only. Only the first 5
// characters of a password's SHA-1 leave the browser: GET https://api.pwnedpasswords.com/range/<prefix>
// with Add-Padding, at most one request every 2 seconds. A login found in a breach is notified once (one
// notification for one, a grouped one for several). In app mode the Passyble app does the checks.

export const BREACH_ALARM = 'pass-breach-watch';
export const BREACH_PERIOD_MIN = 6 * 60;
/** The first check after an unlock or after the setting is turned on. */
export const BREACH_FIRST_MIN = 1;
export const BREACH_GAP_MS = 2000;
/** Requests in one run at most (300 an hour, as the desktop app). */
export const BREACH_MAX_PER_RUN = 300;
export const RANGE_URL = 'https://api.pwnedpasswords.com/range/';
export const BREACH_NOTIFICATION = 'pass-breach-alert';

const PREFIX_RE = /^[0-9A-F]{5}$/;

/**
 * `local`: the LocalBackend. `enabled()`: the setting. `browserMode()`: whether the vault in this browser is
 * the one in use. `notify(alerts)`: shows a notification, true if it was shown. `fetch`, `now` and `sleep`
 * are injectable for tests.
 */
export function createBreachWatch({ local, alarms, enabled, browserMode, notify, fetch = (...args) => globalThis.fetch(...args),
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console }) {
  let running = null;
  let stopped = 0; // bumped by a lock or the setting turned off: a run in progress ends at its next step

  async function active() {
    try {
      return (await browserMode()) && (await enabled());
    } catch {
      return false;
    }
  }

  async function schedule(delayInMinutes = BREACH_FIRST_MIN) {
    if (!alarms) return;
    try {
      await alarms.create(BREACH_ALARM, { delayInMinutes, periodInMinutes: BREACH_PERIOD_MIN });
    } catch (err) {
      log.warn?.('[Passyble] breach check alarm failed', err);
    }
  }

  async function unschedule() {
    try { await alarms?.clear(BREACH_ALARM); } catch { /* none */ }
  }

  async function unlocked() {
    try {
      const info = await local.info();
      return !!info.hasVault && !info.locked;
    } catch {
      return false;
    }
  }

  /** Fetches one range; `null` on any failure (the vault then waits an hour before that prefix again). */
  async function range(prefix) {
    try {
      const res = await fetch(`${RANGE_URL}${prefix}`, {
        method: 'GET', headers: { 'Add-Padding': 'true' }, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      });
      if (!res?.ok) return null;
      return await res.text();
    } catch {
      return null;
    }
  }

  async function alertPending() {
    const { alerts } = await local.breachWatchAlerts();
    const list = Array.isArray(alerts) ? alerts.filter((a) => a && typeof a.item_id === 'string') : [];
    if (!list.length) return 0;
    let shown = false;
    try { shown = await notify(list); } catch { shown = false; }
    if (shown) await local.breachWatchMarkNotified(list.map((a) => a.item_id));
    return shown ? list.length : 0;
  }

  async function runOnce() {
    const mine = stopped;
    if (!(await active()) || !(await unlocked())) return { checked: 0, notified: 0 };
    await local.setBreachWatchEnabled(true);
    let checked = 0;
    while (checked < BREACH_MAX_PER_RUN && mine === stopped) {
      const { checks } = await local.breachWatchPlan(now(), 1);
      const check = Array.isArray(checks) ? checks[0] : null;
      if (!check || !PREFIX_RE.test(check.prefix)) break;
      if (checked > 0) await sleep(BREACH_GAP_MS);
      if (mine !== stopped || !(await unlocked())) break;
      const body = await range(check.prefix);
      if (mine !== stopped) break;
      if (body === null) {
        await local.breachWatchRecordError(check.prefix, now());
        break; // offline or refused: the rest waits for the next run
      }
      try {
        await local.breachWatchRecord(check.prefix, body, now());
      } catch {
        break; // not a range answer: recorded as an error by the vault
      }
      checked++;
    }
    const notified = mine === stopped && (await unlocked()) ? await alertPending() : 0;
    return { checked, notified };
  }

  /** One run at a time; a second call while one runs gets the same run. */
  function run() {
    running ??= runOnce().catch((err) => {
      log.warn?.('[Passyble] breach check failed', err);
      return { checked: 0, notified: 0 };
    }).finally(() => { running = null; });
    return running;
  }

  return {
    run,

    onAlarm(alarm) {
      if (alarm?.name !== BREACH_ALARM) return null;
      return run();
    },

    /** The vault locked or unlocked: the alarm runs only while it is unlocked. */
    async onLockState(locked) {
      if (locked) {
        stopped++;
        await unschedule();
        return;
      }
      if (await active()) await schedule();
    },

    /** The setting changed (any device's storage event): the vault's own switch follows it. */
    async onSetting(on) {
      if (!(await browserMode().catch(() => false))) return;
      if (!on) {
        stopped++;
        await unschedule();
      }
      if (await unlocked()) {
        try { await local.setBreachWatchEnabled(!!on); } catch { /* an older build: checks stay off */ }
        if (on) await schedule();
      }
    },

    /** Item ids of the logins found in a breach (for the popup's badges); empty while locked or off. */
    async found() {
      if (!(await active()) || !(await unlocked())) return [];
      try {
        const { found } = await local.breachWatchFound();
        return Array.isArray(found) ? found.map((f) => f?.item_id).filter((id) => typeof id === 'string') : [];
      } catch {
        return [];
      }
    },
  };
}

/** The notification's title and text for `alerts` (`[{ item_id, title }]`): one login, or several grouped. */
export function breachNotice(alerts, { t, tp }) {
  const title = t('noticeBreachTitle');
  if (alerts.length === 1) return { title, message: t('noticeBreachText', alerts[0].title || '') };
  return { title, message: tp('noticeBreachMany', alerts.length) };
}
