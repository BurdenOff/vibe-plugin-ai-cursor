/**
 * BOFF-36491: a refused Cursor key reads as one sentence with the next step,
 * without terminal colour codes or another product's variable names.
 *
 * BOFF-36504: the CLI version check no longer blocks the agent and no longer
 * turns a slow answer on a busy machine into "not installed".
 *
 * The tests run the real plugin against a fake `cursor-agent` on PATH.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { HostServices } from "@vibecontrols/plugin-sdk";
import {
  StatusCheckTimeoutError,
  checkCliVersion,
  clearCliVersionCache,
  createPlugin,
  cursorCliFailureMessage,
} from "../index.js";

const ESC = String.fromCharCode(27);

/** What cursor-agent 2026.09 printed for a wrong key in production. */
const WRONG_KEY_STDERR = `${ESC}[33m⚠ Warning: The provided API key is invalid.${ESC}[0m The API key was loaded from the GROK_BUILD_API_KEY or CURSOR_API_KEY environment variable. Unset it or provide a valid key.`;

const hostServices = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  getConfig: () => Promise.resolve(undefined),
} as unknown as HostServices;

interface ModeSwitch {
  setMode(mode: "sdk" | "cli"): void;
}

describe.skipIf(process.platform === "win32")(
  "Cursor CLI failures and version checks (fake binary)",
  () => {
    let dir = "";
    let savedPath: string | undefined;
    let savedKey: string | undefined;

    /** Install a fake cursor-agent with this shell body. */
    function fake(body: string): void {
      const bin = join(dir, "cursor-agent");
      writeFileSync(bin, `#!/bin/sh\n${body}\n`);
      chmodSync(bin, 0o755);
      clearCliVersionCache();
    }

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "vibe-cursor-36491-"));
      savedPath = process.env.PATH;
      process.env.PATH = `${dir}:${savedPath ?? ""}`;
      savedKey = process.env["CURSOR_API_KEY"];
      process.env["CURSOR_API_KEY"] = "wrong-key-36491";
    });

    afterAll(() => {
      process.env.PATH = savedPath;
      if (savedKey === undefined) delete process.env["CURSOR_API_KEY"];
      else process.env["CURSOR_API_KEY"] = savedKey;
      rmSync(dir, { recursive: true, force: true });
    });

    async function send(): Promise<string> {
      const plugin = createPlugin({ name: "t", dataDir: dir });
      await plugin.onServerStart?.({}, hostServices);
      const ai = plugin.providers!.ai!;
      (ai as unknown as ModeSwitch).setMode("cli");
      try {
        const s = await ai.createSession({
          name: "t",
          agentType: "cursor",
          workingDirectory: dir,
        });
        return await ai
          .sendPrompt(s.id, "hi")
          .then(() => "")
          .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      } finally {
        await plugin.onServerStop?.(hostServices);
      }
    }

    it("shows a refused key as one sentence with the next step", async () => {
      writeFileSync(join(dir, "stderr.txt"), WRONG_KEY_STDERR);
      fake(`cat >/dev/null; cat '${join(dir, "stderr.txt")}' >&2; exit 1`);
      const error = await send();
      expect(error).toBe(
        "Cursor refused the API key.\nNext step: Create an API key at https://cursor.com/dashboard (Integrations > User API Keys), give it to the agent as CURSOR_API_KEY, and send the message again.",
      );
      expect(error).not.toContain(ESC);
      expect(error).not.toContain("GROK");
      expect(error).not.toContain("wrong-key-36491");
    });

    it("strips colour codes and home folders from other failures", async () => {
      fake(
        `cat >/dev/null; printf '${ESC}[31mError: model gpt-x not found${ESC}[0m\\n    at run (file:///home/alice/.local/x.js:1:2)\\nlog in /home/alice/.cursor/log.txt\\n' >&2; exit 4`,
      );
      const error = await send();
      expect(error).toBe(
        "Cursor CLI exited with code 4: Error: model gpt-x not found\nlog in ~/.cursor/log.txt",
      );
    });

    it("never shows the key, also when the CLI prints it", async () => {
      // A Cursor-style key, built at run time so no scanner takes it for one.
      const cursorLike = `key_${"a1".repeat(20)}`;
      fake(
        `cat >/dev/null; echo "Error: proxy rejected apiKey=$CURSOR_API_KEY" >&2; echo 'cached ${cursorLike}' >&2; exit 3`,
      );
      const error = await send();
      expect(error).toContain("proxy rejected apiKey=[key]");
      expect(error).not.toContain("wrong-key-36491");
      expect(error).not.toContain(cursorLike);
    });

    it("names the sign-in when the CLI has none", () => {
      expect(
        cursorCliFailureMessage({
          exitCode: 1,
          stdout: "",
          stderr:
            "Authentication required. Please run 'cursor-agent login' first.",
        }),
      ).toContain("Next step: Give the agent CURSOR_API_KEY");
    });

    it("keeps the agent's event loop running during the version check", async () => {
      fake('if [ "$1" = "--version" ]; then sleep 1; echo 2026.12.28-fake; fi');
      let ticks = 0;
      const timer = setInterval(() => ticks++, 50);
      const check = await checkCliVersion();
      clearInterval(timer);
      expect(check).toEqual({ state: "ok", version: "2026.12.28-fake" });
      // spawnSync held the loop for the whole second: no tick at all.
      expect(ticks).toBeGreaterThanOrEqual(5);
    });

    it("does not call a slow CLI 'not installed'", async () => {
      fake('if [ "$1" = "--version" ]; then sleep 5; echo late; fi');
      expect(await checkCliVersion([150, 150])).toEqual({ state: "timeout" });
    });

    it("keeps the last answered version when a later check is only slow", async () => {
      fake(
        `if [ "$1" = "--version" ]; then [ -f '${join(dir, "slow")}' ] && sleep 5; echo 2026.12.28-fake; fi`,
      );
      expect(await checkCliVersion([2000])).toEqual({
        state: "ok",
        version: "2026.12.28-fake",
      });
      writeFileSync(join(dir, "slow"), "");
      try {
        expect(await checkCliVersion([150])).toEqual({
          state: "ok",
          version: "2026.12.28-fake",
        });
      } finally {
        rmSync(join(dir, "slow"), { force: true });
      }
    });

    it("marks a status-check timeout so the status tracker can tell it from a failure", () => {
      const err = new StatusCheckTimeoutError("slow");
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe("STATUS_CHECK_TIMEOUT");
    });

    // The plugin also looks in ~/.local/bin (the official installer's folder).
    it.skipIf(existsSync(join(homedir(), ".local", "bin", "cursor-agent")))(
      "reports a missing CLI as missing",
      async () => {
        rmSync(join(dir, "cursor-agent"), { force: true });
        const saved = process.env.PATH;
        const savedHome = process.env.HOME;
        process.env.PATH = dir;
        process.env.HOME = dir;
        try {
          expect(await checkCliVersion([500])).toEqual({ state: "missing" });
        } finally {
          process.env.PATH = saved;
          process.env.HOME = savedHome;
        }
      },
    );
  },
);
