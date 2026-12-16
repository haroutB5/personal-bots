// hbots hold gt-i18n-12-startup: gt-i18n 12 throws from m()/mSource() until initializeGT() runs,
// and shared runtime text uses them. initializeGT() sets its state synchronously before its first
// await, so importing this once after intlPolyfills (it needs Intl) and before the app is enough.
// English is the source text, so there are no catalogs to load.
import { initializeGT } from "gt-i18n";

export const GT_SOURCE_LOCALE = "en";

export const gtReady: Promise<void> = initializeGT({
  defaultLocale: GT_SOURCE_LOCALE,
  locales: [GT_SOURCE_LOCALE],
}).catch((error: unknown) => {
  // Source text still renders; a failure here only means no translations, which hbots has none of.
  console.warn("[hbots] GT set-up failed; showing source text", error);
});
