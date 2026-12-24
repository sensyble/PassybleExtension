// Whether the user can see a field of this frame: a page may embed another site's sign-in page hidden, tiny or covered.
const MIN_FRAME = { width: 160, height: 60 };
const MIN_FIELD = { width: 40, height: 12 };
const ANSWER_MS = 200;

/** Every frame above is of this origin, and none of their elements is hidden (browsers without IntersectionObserver v2). */
function framesShown(view) {
  try {
    for (let w = view; w !== w.top; w = w.parent) {
      const el = w.frameElement;
      if (!el || typeof el.checkVisibility !== 'function' || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The area of `field` the user sees, 0 when it isn't (fully) in view. The browser's answer, for the whole window:
 * IntersectionObserver v2 also knows covered, transparent and transformed frames. Without it (Firefox, Safari) only
 * frames of the top page's own origin can be checked; others count as not seen.
 */
export function areaInView(field, view = field?.ownerDocument?.defaultView) {
  const IO = view?.IntersectionObserver;
  if (!field?.isConnected || !IO || view.innerWidth < MIN_FRAME.width || view.innerHeight < MIN_FRAME.height) return Promise.resolve(0);
  const v2 = 'isVisible' in (view.IntersectionObserverEntry?.prototype || {});
  if (!v2 && !framesShown(view)) return Promise.resolve(0);
  return new Promise((resolve) => {
    let io = null;
    const done = (area) => { io?.disconnect(); clearTimeout(timer); resolve(area); };
    const timer = setTimeout(() => done(0), ANSWER_MS);
    io = new IO((entries) => {
      const e = entries.at(-1);
      const { width, height } = e.intersectionRect;
      const seen = e.isIntersecting && e.intersectionRatio >= 0.9 && width >= MIN_FIELD.width && height >= MIN_FIELD.height && (!v2 || e.isVisible === true);
      done(seen ? Math.round(width * height) : 0);
    }, v2 ? { trackVisibility: true, delay: 100 } : {});
    io.observe(field);
  });
}
