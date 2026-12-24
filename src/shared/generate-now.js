// A new password by the user's generator options (generate-prefs.js): from the desktop app or the vault in this
// browser when it can make what is asked for, else here.
import { agentCanMake, agentParams, fromAgent, makeLocally, planFor } from '../content/generate-plan.js';

/**
 * `ask(params)`: the agent's `generate`. `words()`: resolves to the passphrase wordlist, or null. `refused(err)`: true
 * stops there (null is returned) instead of making one here. Returns `{ password, byAgent }`.
 */
export async function generateNow({ options, symbols = true, ask, words, refused = () => false }) {
  const plan = planFor(options, {}, symbols);
  try {
    const res = await ask(agentParams(plan));
    const made = fromAgent(plan, {}, res);
    if (made) return { password: made.password, byAgent: res.local !== true };
  } catch (err) {
    // An app that doesn't know this kind of password is no reason to say anything.
    if ((agentCanMake(plan) || err?.code !== 'not_supported') && refused(err)) return null;
  }
  const list = plan.mode === 'passphrase' ? await Promise.resolve(words()).catch(() => null) : null;
  return { password: makeLocally(plan, {}, { words: list }).password, byAgent: false };
}
