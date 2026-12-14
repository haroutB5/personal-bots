// hbots hold intl-polyfills: the shared work-log summaries format plural messages through GT,
// which needs Intl.PluralRules (and Intl.Locale, English DisplayNames to check the locale).
// Hermes has none of them, so a chat with a tool group threw MISSING_INTL_API on open (1.68.0).
// Upstream's app loads the same set in apps/mobile/src/i18n/intl-polyfills.ts; hbots is English only.
import "@formatjs/intl-getcanonicallocales/polyfill";
import "@formatjs/intl-locale/polyfill";
// polyfill-force skips shouldPolyfill(), which matches every locale on each Hermes cold start.
import "@formatjs/intl-displaynames/polyfill-force";
import "@formatjs/intl-displaynames/locale-data/en";
import "@formatjs/intl-pluralrules/polyfill-force";
import "@formatjs/intl-pluralrules/locale-data/en";

// The polyfill runs decimal arithmetic on every select, and the markdown view asks per count it
// mounts; a category depends only on the rules' resolved options and the number (as upstream).
const selectPlural = Intl.PluralRules.prototype.select;
const rulesKeys = new WeakMap<Intl.PluralRules, string>();
const categoriesByRules = new Map<string, Map<number, Intl.LDMLPluralRule>>();
Intl.PluralRules.prototype.select = function (this: Intl.PluralRules, value: number) {
  if (typeof value !== "number") return selectPlural.call(this, value);
  let key = rulesKeys.get(this);
  if (key === undefined) {
    key = JSON.stringify(this.resolvedOptions());
    rulesKeys.set(this, key);
  }
  let categories = categoriesByRules.get(key);
  if (!categories || categories.size > 1000) {
    categories = new Map();
    categoriesByRules.set(key, categories);
  }
  const cached = categories.get(value);
  if (cached !== undefined) return cached;
  const category = selectPlural.call(this, value);
  categories.set(value, category);
  return category;
};
