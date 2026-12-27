/**
 * CLI mode and prerequisite routes, run against a fake `cursor-agent`
 * executable placed first on PATH so no real Cursor CLI or account is needed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostServices } from "@vibecontrols/plugin-sdk";
import { createPlugin } from "../index.js";

const FAKE = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2026.12.23-fake"; exit 0; fi
model=""; force=no; prompt=""; trust=no
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model="$2"; shift 2 ;;
    --force) force=yes; shift ;;
    --print) shift ;;
    --trust) trust=yes; shift ;;
    --) prompt="$2"; shift 2 ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) shift ;;
  esac
done
if [ "$trust" != "yes" ]; then echo "Workspace Trust Required" >&2; exit 1; fi
if [ "$model" = "broken" ]; then echo "unknown model" >&2; exit 4; fi
case "$*$prompt" in *synth-key*) echo "key leaked to argv" >&2; exit 9 ;; esac
printf 'key=%s model=%s force=%s prompt=%s' "\${CURSOR_API_KEY:-none}" "$model" "$force" "$prompt"
`;

function hostServices(apiKey?: string): HostServices {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    getConfig(key: string) {
      if (key === "CURSOR_API_KEY") return Promise.resolve(apiKey);
      return Promise.resolve(undefined);
    },
  } as unknown as HostServices;
}

interface ModeSwitch {
  setMode(mode: "sdk" | "cli"): void;
  getMode(): "sdk" | "cli";
}

describe.skipIf(process.platform === "win32")(
  "Cursor CLI mode (fake binary)",
  () => {
    let dir = "";
    let savedPath: string | undefined;
    let savedKey: string | undefined;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "vibe-cursor-cli-"));
      const bin = join(dir, "cursor-agent");
      writeFileSync(bin, FAKE);
      chmodSync(bin, 0o755);
      savedPath = process.env.PATH;
      process.env.PATH = `${dir}:${savedPath ?? ""}`;
      savedKey = process.env["CURSOR_API_KEY"];
      delete process.env["CURSOR_API_KEY"];
    });

    afterAll(() => {
      process.env.PATH = savedPath;
      if (savedKey === undefined) delete process.env["CURSOR_API_KEY"];
      else process.env["CURSOR_API_KEY"] = savedKey;
      rmSync(dir, { recursive: true, force: true });
    });

    async function start(apiKey?: string) {
      const plugin = createPlugin({ name: "cli", dataDir: dir });
      const hs = hostServices(apiKey);
      await plugin.onServerStart?.({}, hs);
      const ai = plugin.providers!.ai!;
      (ai as unknown as ModeSwitch).setMode("cli");
      return { plugin, hs, ai };
    }

    it("passes the profile's key in the environment, not on the command line", async () => {
      const { plugin, hs, ai } = await start("synth-key-a");
      const session = await ai.createSession({
        name: "cli",
        agentType: "cursor",
        model: "auto",
        permissionMode: "fullAuto",
        workingDirectory: dir,
      });
      const reply = await ai.sendPrompt(session.id, "hello");
      expect(reply.content).toBe(
        "key=synth-key-a model=auto force=yes prompt=hello",
      );
      await plugin.onServerStop?.(hs);
    });

    it("leaves the model to cursor-agent when the session uses the default model", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-default",
        agentType: "cursor",
        model: "default",
        workingDirectory: dir,
      });
      const reply = await ai.sendPrompt(session.id, "hello");
      expect(reply.content).toBe("key=none model= force=no prompt=hello");
      await plugin.onServerStop?.(hs);
    });

    it("trusts the workspace and keeps a prompt that starts with dashes as the prompt", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-context",
        agentType: "cursor",
        workingDirectory: dir,
      });
      const reply = await ai.sendPrompt(
        session.id,
        "--- Context (conversation): --- what did I say?",
      );
      expect(reply.content).toBe(
        "key=none model= force=no prompt=--- Context (conversation): --- what did I say?",
      );
      await plugin.onServerStop?.(hs);
    });

    it("streams the CLI reply as one text chunk followed by done", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-stream",
        agentType: "cursor",
        workingDirectory: dir,
      });
      const chunks: { type: string; content: string }[] = [];
      const reply = await ai.streamPrompt!(session.id, "hi", undefined, (c) =>
        chunks.push(c),
      );
      expect(reply.content).toContain("key=none");
      expect(chunks.map((c) => c.type)).toEqual(["text", "done"]);
      await plugin.onServerStop?.(hs);
    });

    it("reports a CLI failure with its own error text", async () => {
      const { plugin, hs, ai } = await start("synth-key-a");
      const session = await ai.createSession({
        name: "cli-broken",
        agentType: "cursor",
        model: "broken",
        workingDirectory: dir,
      });
      await expect(ai.sendPrompt(session.id, "x")).rejects.toThrow(
        /exited with code 4: unknown model/,
      );
      await plugin.onServerStop?.(hs);
    });

    it("reports the CLI version in the health check", async () => {
      const { plugin, hs, ai } = await start();
      const health = await ai.healthCheck();
      expect(health.ok).toBe(true);
      expect(health.message).toContain("2026.12.23-fake");
      await plugin.onServerStop?.(hs);
    });

    it("picks CLI mode when only the binary is available", async () => {
      const plugin = createPlugin({ name: "detect", dataDir: dir });
      const hs = hostServices(undefined);
      await plugin.onServerStart?.({}, hs);
      expect((plugin.providers!.ai! as unknown as ModeSwitch).getMode()).toBe(
        "cli",
      );
      await plugin.onServerStop?.(hs);
    });

    it("serves the prerequisite routes", async () => {
      const plugin = createPlugin({ name: "routes", dataDir: dir });
      const routes = plugin.createRoutes?.() as unknown as {
        handle(req: Request): Promise<Response>;
      };
      const status = (await (
        await routes.handle(new Request("http://localhost/prereqs/status"))
      ).json()) as { satisfied: boolean };
      expect(status.satisfied).toBe(true);
      const install = (await (
        await routes.handle(
          new Request("http://localhost/prereqs/install", { method: "POST" }),
        )
      ).json()) as { ok: boolean; installed: string[] };
      expect(install).toMatchObject({ ok: true, installed: ["cursor-agent"] });
    });
  },
);
