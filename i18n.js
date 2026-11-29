// Interface language: Greek / English.
// English text is the key; EL holds the Greek translation (lang/el.js).
import { EL } from "./lang/el.js";

const pick = () => {
  try {
    const s = JSON.parse(localStorage.getItem("te-settings") || "{}");
    if (s.lang === "el" || s.lang === "en") return s.lang;
  } catch {}
  return (navigator.language || "").toLowerCase().startsWith("en") ? "en" : "el";
};
let LANG = pick();

export const getLang = () => LANG;
export function setLang(l) {
  LANG = l === "en" ? "en" : "el";
  document.documentElement.lang = LANG;
}
export const locale = () => (LANG === "el" ? "el-GR" : "en-GB");

// Translate. Placeholders: T("Added {n} expense(s)", { n: 3 })
export function T(s, vars) {
  let out = (LANG === "el" && EL[s]) || s;
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] ?? m));
  return out;
}
// Singular/plural: P(n, "{n} day", "{n} days")
export const P = (n, one, many, vars = {}) => T(n === 1 ? one : many, { n, ...vars });

// Run fn with another language (used to print the report in a different language)
export function withLang(l, fn) {
  const prev = LANG;
  LANG = l;
  try {
    return fn();
  } finally {
    LANG = prev;
  }
}

// Static page text: data-i18n (text), data-i18n-ph (placeholder), data-i18n-title (tooltip)
export function applyStatic(root = document) {
  for (const el of root.querySelectorAll("[data-i18n]")) {
    el.dataset.i18n ||= el.textContent.trim();
    el.textContent = T(el.dataset.i18n);
  }
  for (const el of root.querySelectorAll("[data-i18n-ph]")) {
    el.dataset.i18nPh ||= el.placeholder;
    el.placeholder = T(el.dataset.i18nPh);
  }
  for (const el of root.querySelectorAll("[data-i18n-title]")) {
    el.dataset.i18nTitle ||= el.title;
    el.title = T(el.dataset.i18nTitle);
  }
  document.documentElement.lang = LANG;
}
