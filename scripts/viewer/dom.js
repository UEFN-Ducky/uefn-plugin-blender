import BRAND from "./brand.json";

/** Megabytes at a time come through here while the view moves: a plain loop is many times faster than Uint8Array.from. */
export function bytes(b64) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
  const text = atob(b64), out = new Uint8Array(text.length);
  for (let i = 0; i < out.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** The numbers in some bytes, without a copy when they start where numbers of that size may. */
export function numbers(Type, raw) {
  const size = Type.BYTES_PER_ELEMENT, own = raw.byteOffset % size ? raw.slice() : raw;
  return new Type(own.buffer, own.byteOffset, own.byteLength / size);
}

export const report = (err) => console.error(`[${BRAND.id}] 3D view`, err);

/** For everything the browser calls: the app switches the whole plugin off for an error nobody caught. */
export const safe = (fn) => (...args) => {
  try {
    const out = fn(...args);
    return typeof out?.catch === "function" ? out.catch(report) : out;
  } catch (err) {
    return report(err);
  }
};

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
  b.onclick = safe(onclick);
  return b;
}
