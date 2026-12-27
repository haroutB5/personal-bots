import "./browserPolyfills";
import "./i18n/initializeI18n";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { MANAGED_AUTH_SKIPPED } from "./cloud/managedAuthBoot";
import { trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./cloud/publicConfig";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { preloadConnectOnboardingDialog } from "./components/cloud/ConnectOnboardingDialogHost";
import { checkStaleReleaseAtBoot } from "./features/personal/staleRelease";
import { chunkRecovery } from "./lib/chunkLoadRecovery";
import { chunkLoadState } from "./lib/chunkReloadGuard";
import { installRouterChunkReloadGuard } from "./lib/routerChunkReloadGuard";
import { whenLocaleReady } from "./i18n/runtime";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const cloudConfig = resolveCloudPublicConfig();
const { clerkPublishableKey } = cloudConfig;

// The first open after a release boots the previous client from the saved shell; go straight to the new one.
if (!isElectron) {
  void checkStaleReleaseAtBoot(() => {
    chunkLoadState.reloadScheduled = true;
  });
}

// hbots hold chunk-recovery: a failed chunk usually means a deploy went stale; reload only while the
// server answers (lib/chunkLoadRecovery). Upstream's bootstrap.ts reloads at once through
// handleChunkLoadErrors; that call must not stay beside this listener.
let reloadStarted = false;
window.addEventListener("vite:preloadError", () => {
  const outcome = chunkRecovery().onPreloadError();
  if (outcome.kind !== "check") return;
  chunkLoadState.reloadScheduled = true;
  void outcome.settled.then((result) => {
    if (result === "reloaded") reloadStarted = true;
    else if (!reloadStarted) chunkLoadState.reloadScheduled = false;
  });
});

// The router's own reload for a missing route chunk gets the same rule.
installRouterChunkReloadGuard(() => chunkRecovery().away());

const app = <AppRoot router={router} />;

// Split by runtime to keep Clerk out of local startup and clerk-js out of browser builds.
const managedAuthShellModule =
  hasCloudPublicConfig(cloudConfig) && !MANAGED_AUTH_SKIPPED
    ? isElectron
      ? import("./components/clerk/ElectronManagedAuthShell")
      : import("./components/clerk/BrowserManagedAuthShell")
    : null;

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

export const startup = Promise.all([
  managedAuthShellModule?.then((module) => module.default) ?? null,
  hasCloudPublicConfig(cloudConfig) && !MANAGED_AUTH_SKIPPED
    ? preloadConnectOnboardingDialog().catch(() => undefined)
    : null,
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  initialRouteLoad.then(whenLocaleReady),
])
  .then(async ([ManagedAuthShell]) => {
    // A chunk that failed during load is still being judged: paint once it is known whether a reload is coming.
    await chunkRecovery().idle();
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        {ManagedAuthShell && clerkPublishableKey ? (
          <ManagedAuthShell publishableKey={clerkPublishableKey}>{app}</ManagedAuthShell>
        ) : (
          app
        )}
      </React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
