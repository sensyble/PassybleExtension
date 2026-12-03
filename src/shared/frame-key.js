// The save banner (src/content/banner.js) opens its edit frame with a random key in the URL fragment and
// sends the same key with its one 'init'. The page around the frame can post to it too, with the same
// e.source, but it never sees the key: the frame takes the banner's own init only, and only once.

const KEY_RE = /^[0-9a-f]{32}$/;

/** A function that says yes to the first message carrying this frame's key, then never again. */
export function initGate(hash) {
  const key = typeof hash === 'string' && hash.startsWith('#') ? hash.slice(1) : '';
  let used = !KEY_RE.test(key); // opened without a key: no init is taken
  return (data) => {
    if (used || !data || typeof data !== 'object' || data.key !== key) return false;
    used = true;
    return true;
  };
}

/** A new frame key for banner.js: 16 random bytes in hex. */
export function newFrameKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}
