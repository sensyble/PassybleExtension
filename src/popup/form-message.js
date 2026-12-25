// What is wrong with a popup form, said between the form and its buttons: always in view, and read out.
function describe(field, id, on) {
  const ids = (field.getAttribute('aria-describedby') || '').split(/\s+/).filter((x) => x && x !== id);
  if (on) ids.push(id);
  if (ids.length) field.setAttribute('aria-describedby', ids.join(' '));
  else field.removeAttribute('aria-describedby');
}

/** `show(text, field)`: `field` is the one to fix, which gets the focus and stays marked until something is typed (`clear`). */
export function formMessage(id) {
  const node = document.createElement('p');
  node.className = 'ed-msg';
  node.id = id;
  node.setAttribute('role', 'alert');
  let marked = null;

  function clear() {
    node.textContent = '';
    if (!marked) return;
    marked.removeAttribute('aria-invalid');
    describe(marked, id, false);
    marked = null;
  }

  function show(text, field = null) {
    clear();
    node.textContent = text;
    if (field) {
      marked = field;
      field.setAttribute('aria-invalid', 'true');
      describe(field, id, true);
      field.focus();
    }
    // A popup shorter than its form (a zoomed browser) scrolls as a whole.
    node.scrollIntoView?.({ block: 'nearest' });
  }

  return { node, show, clear };
}
