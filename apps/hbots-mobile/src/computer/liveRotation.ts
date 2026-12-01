import { requireOptionalNativeModule } from "expo";

interface RotationModule {
  setRotationAllowed(allowed: boolean): boolean;
}

let native: RotationModule | null | undefined;

function module(): RotationModule | null {
  if (native === undefined) {
    try {
      native = requireOptionalNativeModule<RotationModule>("HbotsLiveView") ?? null;
    } catch {
      native = null;
    }
  }
  return native;
}

/**
 * The full-screen live view turns with the phone while it is open; the rest
 * of the app stays portrait. False when the native module is missing.
 */
export function setLiveRotationAllowed(allowed: boolean): boolean {
  try {
    return module()?.setRotationAllowed(allowed) === true;
  } catch {
    return false;
  }
}
