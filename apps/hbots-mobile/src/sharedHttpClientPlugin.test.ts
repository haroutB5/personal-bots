import * as NodeModule from "node:module";

import { describe, expect, it } from "vite-plus/test";

const require = NodeModule.createRequire(import.meta.url);
const { applyToMainApplication } = require("../plugins/withSharedHttpClient.cjs") as {
  applyToMainApplication: (contents: string) => string;
};

const TEMPLATE = `package com.haroutb5.hbots

import android.app.Application
import com.facebook.react.ReactApplication
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint

class MainApplication : Application(), ReactApplication {
  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
  }
}
`;

describe("withSharedHttpClient", () => {
  it("installs the shared client before React Native starts", () => {
    const output = applyToMainApplication(TEMPLATE);
    expect(output).toContain("private val sharedHttpClient: OkHttpClient by lazy {");
    expect(output).toContain("private class RememberingDns : Dns {");
    expect(output).toContain("if (cached != null && cached.isNotEmpty())");
    expect(output).toContain("refresh.execute");
    expect(output.indexOf("setOkHttpClientFactory")).toBeGreaterThan(-1);
    expect(output.indexOf("setOkHttpClientFactory")).toBeLessThan(
      output.indexOf("loadReactNative(this)"),
    );
    expect(output).toContain(".connectTimeout(3, TimeUnit.SECONDS)");
  });

  it("gives up on a read that stays silent, so a photo on a dead link stops loading", () => {
    const output = applyToMainApplication(TEMPLATE);
    const builder = output.slice(
      output.indexOf("OkHttpClientProvider.createClientBuilder(this)"),
      output.indexOf(".build()"),
    );
    expect(builder).toContain(".readTimeout(30, TimeUnit.SECONDS)");
  });

  it("pings every WebSocket, so a call on a silent link is dropped instead of staying live", () => {
    const output = applyToMainApplication(TEMPLATE);
    expect(output).toContain("import com.facebook.react.modules.websocket.WebSocketModule");
    expect(output).toContain("import com.facebook.react.modules.network.CustomClientBuilder");
    // The interval is read at each connect, so the server's kill switch reaches the next socket.
    expect(output).toContain("import expo.modules.hbotsnetwork.SocketPing");
    expect(output).toContain(
      "CustomClientBuilder { builder -> builder.pingInterval(SocketPing.seconds, TimeUnit.SECONDS) }",
    );
    expect(output.indexOf("WebSocketModule.setCustomClientBuilder(")).toBeGreaterThan(-1);
    expect(output.indexOf("WebSocketModule.setCustomClientBuilder(")).toBeLessThan(
      output.indexOf("loadReactNative(this)"),
    );
  });

  it("holds a call behind one still connecting, so it shares that connection", () => {
    const output = applyToMainApplication(TEMPLATE);
    const builder = output.slice(
      output.indexOf("OkHttpClientProvider.createClientBuilder(this)"),
      output.indexOf(".build()"),
    );
    expect(output).toContain("import expo.modules.hbotsnetwork.ColdConnectionGate");
    expect(builder).toContain(".addInterceptor(ColdConnectionGate.holdBehindConnecting)");
    expect(builder).toContain(".addNetworkInterceptor(ColdConnectionGate.releaseOnConnected)");
  });

  it("writes no response to a disk cache", () => {
    const output = applyToMainApplication(TEMPLATE);
    const builder = output.slice(
      output.indexOf("OkHttpClientProvider.createClientBuilder(this)"),
      output.indexOf(".build()"),
    );
    expect(builder).toContain(".cache(null)");
  });

  it("refreshes a cached host at most once at a time", () => {
    const output = applyToMainApplication(TEMPLATE);
    expect(output).toContain("private val refreshing = ConcurrentHashMap<String, Boolean>()");
    expect(output).toContain("if (refreshing.putIfAbsent(hostname, true) == null)");
    expect(output).toContain("refreshing.remove(hostname)");
  });

  it("leaves an already patched file alone", () => {
    const once = applyToMainApplication(TEMPLATE);
    expect(applyToMainApplication(once)).toBe(once);
  });
});
