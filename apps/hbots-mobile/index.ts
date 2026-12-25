import "./src/personal/startMain";
import "./src/polyfills";
import "./src/intlPolyfills";
import "./src/time/followPhoneTimeZone";
// After the Intl polyfills and before any shared client runtime code (gt-i18n 12).
import "./src/gtInit";
import "./src/expoFirst";

import { registerRootComponent } from "expo";

import App from "./src/App";

registerRootComponent(App);
