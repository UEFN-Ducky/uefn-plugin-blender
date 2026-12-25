export const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}

/** A button that shows an icon; ``shapes`` is trusted SVG markup from this code. */
export function iconButton(cls, label, shapes, onclick) {
  const b = el("button", cls);
  b.type = "button";
  b.title = label;
  b.setAttribute("aria-label", label);
  b.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`;
  b.onclick = onclick;
  return b;
}
