import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { HostServices } from "@vibecontrols/plugin-sdk";
import { createPlugin } from "../index.js";

function makeHostServices(apiKey: string): HostServices {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    getConfig(key: string) {
      if (key === "CURSOR_API_KEY") return Promise.resolve(apiKey);
      return Promise.resolve(undefined);
    },
  } as unknown as HostServices;
}

// Private members read through a structural view: the test checks state that
// the provider deliberately does not expose on its public contract.
interface ProviderInternals {
  hostServices?: HostServices | null;
  cachedApiKey?: string;
  setMode(mode: "sdk" | "cli"): void;
  getAdapter(): { buildEnv(): Promise<Record<string, string>> };
  getCliLaunchSpec(): { binary: string; env?: Record<string, string> } | null;
}

describe("vibe-plugin-ai-cursor per-profile isolation (BOFF-25808)", () => {
  let savedKey: string | undefined;

  beforeEach(() => {
    savedKey = process.env["CURSOR_API_KEY"];
    delete process.env["CURSOR_API_KEY"];
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env["CURSOR_API_KEY"];
    else process.env["CURSOR_API_KEY"] = savedKey;
  });

  it("keeps provider instances, keys and sessions separate per profile", async () => {
    const pluginA = createPlugin({ name: "profile-a", dataDir: "/tmp/vc-a" });
    const pluginB = createPlugin({ name: "profile-b", dataDir: "/tmp/vc-b" });

    expect(pluginA.providers?.ai).toBeDefined();
    expect(pluginA.providers?.ai).not.toBe(pluginB.providers?.ai);
    expect(pluginA.onServerStart).not.toBe(pluginB.onServerStart);
    expect(pluginA.onServerStop).not.toBe(pluginB.onServerStop);

    const hsA = makeHostServices("synth-key-profile-a");
    const hsB = makeHostServices("synth-key-profile-b");
    await pluginA.onServerStart?.({}, hsA);
    await pluginB.onServerStart?.({}, hsB);
    await new Promise((r) => setTimeout(r, 15));

    const provA = pluginA.providers!.ai! as unknown as ProviderInternals;
    const provB = pluginB.providers!.ai! as unknown as ProviderInternals;
    expect(provA.hostServices).toBe(hsA);
    expect(provB.hostServices).toBe(hsB);
    expect(provA.cachedApiKey).toBe("synth-key-profile-a");
    expect(provB.cachedApiKey).toBe("synth-key-profile-b");
    expect(provA.getCliLaunchSpec()?.env).toEqual({
      CURSOR_API_KEY: "synth-key-profile-a",
    });
    expect(provB.getCliLaunchSpec()?.env).toEqual({
      CURSOR_API_KEY: "synth-key-profile-b",
    });

    // The CLI process of each profile gets that profile's key in its
    // environment, never on the command line.
    provA.setMode("cli");
    provB.setMode("cli");
    expect((await provA.getAdapter().buildEnv())["CURSOR_API_KEY"]).toBe(
      "synth-key-profile-a",
    );
    expect((await provB.getAdapter().buildEnv())["CURSOR_API_KEY"]).toBe(
      "synth-key-profile-b",
    );

    const sessionA = await pluginA.providers!.ai!.createSession({
      name: "session-a",
      agentType: "cursor",
      workingDirectory: "/tmp/vc-a",
    });
    const sessionB = await pluginB.providers!.ai!.createSession({
      name: "session-b",
      agentType: "cursor",
      workingDirectory: "/tmp/vc-b",
    });
    expect(
      (await pluginA.providers!.ai!.listSessions()).map((s) => s.id),
    ).toEqual([sessionA.id]);
    expect(
      (await pluginB.providers!.ai!.listSessions()).map((s) => s.id),
    ).toEqual([sessionB.id]);

    await pluginA.onServerStop?.(hsA);
    expect(await pluginA.providers!.ai!.listSessions()).toHaveLength(0);
    expect(provA.cachedApiKey).toBeUndefined();
    expect(provA.hostServices).toBeNull();
    expect(
      (await pluginB.providers!.ai!.listSessions()).map((s) => s.id),
    ).toEqual([sessionB.id]);
    expect(provB.cachedApiKey).toBe("synth-key-profile-b");

    await pluginB.onServerStop?.(hsB);
    expect(await pluginB.providers!.ai!.listSessions()).toHaveLength(0);
  });
});
