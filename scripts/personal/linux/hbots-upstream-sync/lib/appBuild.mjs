/**
 * The gates that must pass before the signed phone app is built beside the others. The Kotlin gate
 * is one: its prebuild clears `android/`, and the app build then loses its folder (1.68.26).
 * Here because the installed sync job has only its own lib.
 */
export const APP_BUILD_AFTER = "preflight,hbots-mobile,hbots-mobile-kotlin";
