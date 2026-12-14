import "./src/personal/startMain";
import "./src/polyfills";
import "./src/intlPolyfills";
import "./src/expoFirst";

import { registerRootComponent } from "expo";

import App from "./src/App";

registerRootComponent(App);
