// Browser mode found the Passyble app while the vault in this browser was unlocked: that vault stays unlocked for the
// one click that moves its items, by its own rules (idle time, computer locked, browser closed) and at most
// HELD_MAX_SECS idle. Nothing else can use it meanwhile: every request goes to the app. Any answer to the offer ends it.

/** The flag only, no secret; the key is where it was before (local/session.js). */
export const HELD_MOVE_KEY = 'passBrowserVaultHeld';
export const HELD_MAX_SECS = 15 * 60;

/** `local`: LocalBackend. `area`: storage.session, so a restarted service worker still knows. */
export function createHeldMove({ local, area }) {
  let held = null; // null: not read yet in this service worker

  async function on() {
    if (held !== null) return held;
    const stored = (await area?.get?.(HELD_MOVE_KEY).catch(() => null))?.[HELD_MOVE_KEY] === true;
    held ??= stored; // hold() or end() may have answered meanwhile
    return held;
  }

  async function end() {
    held = false;
    await Promise.resolve(area?.remove?.(HELD_MOVE_KEY)).catch(() => {});
  }

  return {
    /** Whether the vault is held, also in a service worker that just started. */
    on,

    /** The same without waiting: right once on() was asked, which building the vault does (its options depend on it). */
    get active() { return held === true; },

    /** Just before the switch to the app. `config`: the vault's options; one that confirms each use is never held. */
    async hold({ auto_lock_secs: lockSecs, verify_each_fill: verify }) {
      if (verify || (await local.info()).locked) return false;
      await local.setOptions({ auto_lock_secs: Math.min(lockSecs, HELD_MAX_SECS), verify_each_fill: verify });
      held = true;
      await area?.set?.({ [HELD_MOVE_KEY]: true });
      return true;
    },

    /** Whether the items can move without the password. An overdue lock happens first. */
    async unlocked() {
      if (!(await on())) return false;
      await local.tick();
      if (!(await local.info()).locked) return true;
      await this.release();
      return false;
    },

    /** Locks the vault in this browser, as the switch to the app does without an offer. */
    async release() {
      if (!(await on())) return;
      await end();
      await local.reset();
    },

    /** Browser mode again: the vault is in use, the options are the caller's. */
    end,
  };
}
