// A new password by the user's generator options (generate-prefs.js): from the desktop app or the vault in this
// browser when it can make what is asked for, else here.
import { agentCanMake, makeLocally, planFor } from '../content/generate-plan.js';
import { isPlainPassword } from './generator.js';

/**
 * `ask(params)`: the agent's `generate`. `words()`: resolves to the passphrase wordlist, or null. `refused(err)`: true
 * stops there (null is returned) instead of making one here. Returns `{ password, byAgent }`.
 */
export async function generateNow({ options, symbols = true, ask, words, refused = () => false }) {
  const plan = planFor(options, {}, symbols);
  if (agentCanMake(plan)) {
    try {
      const res = await ask({ length: plan.length, ...(plan.symbols ? {} : { symbols: false }) });
      if (typeof res?.password === 'string' && res.password && (plan.symbols || isPlainPassword(res.password))) {
        return { password: res.password, byAgent: res.local !== true };
      }
    } catch (err) {
      if (refused(err)) return null;
    }
  }
  const list = plan.mode === 'passphrase' ? await Promise.resolve(words()).catch(() => null) : null;
  return { password: makeLocally(plan, {}, { words: list }).password, byAgent: false };
}
