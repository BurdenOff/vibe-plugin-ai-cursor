/**
 * CLI mode and prerequisite routes, run against a fake `cursor-agent`
 * executable placed first on PATH so no real Cursor CLI or account is needed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostServices } from "@vibecontrols/plugin-sdk";
import { createPlugin } from "../index.js";

const FAKE = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2026.12.23-fake"; exit 0; fi
argv="$*"
model=""; force=no; prompt=""; trust=no; mode=""; format=text; partial=no
while [ $# -gt 0 ]; do
  case "$1" in
    --model) model="$2"; shift 2 ;;
    --output-format)
      if [ -n "$FAKE_OLD_CLI" ]; then echo "error: unknown option '$1'" >&2; exit 1; fi
      format="$2"; shift 2 ;;
    --stream-partial-output)
      if [ -n "$FAKE_OLD_CLI" ]; then echo "error: unknown option '$1'" >&2; exit 1; fi
      partial=yes; shift ;;
    --mode) mode="$2"; shift 2 ;;
    --force) force=yes; shift ;;
    --print) shift ;;
    --trust) trust=yes; shift ;;
    --) echo "prompt leaked to argv" >&2; exit 8 ;;
    -*) echo "error: unknown option '$1'" >&2; exit 1 ;;
    *) echo "prompt leaked to argv" >&2; exit 8 ;;
  esac
done
# Like cursor-agent: no prompt argument and stdin not a terminal, so the
# prompt is read from stdin.
if [ -t 0 ]; then echo "stdin is a terminal" >&2; exit 7; fi
prompt="$(cat)"
if [ "$trust" != "yes" ]; then echo "Workspace Trust Required" >&2; exit 1; fi
# Only in a folder the test chose, never in the repository.
printf '%s' "$argv" > "$(pwd)/argv.txt"
if [ "$model" = "broken" ]; then echo "unknown model" >&2; exit 4; fi
if [ "$model" = "slow" ]; then echo $$ > "$(pwd)/cli.pid"; exec sleep 30; fi
case "$*$prompt" in *synth-key*) echo "key leaked to argv" >&2; exit 9 ;; esac
if [ "$format" = "stream-json" ]; then
  if [ "$partial" != "yes" ]; then echo "partial output expected" >&2; exit 5; fi
  printf '{"type":"system","subtype":"init","session_id":"s"}\\n'
  if [ "$model" = "refused" ]; then echo "ActionRequiredError: Model unavailable on Free" >&2; exit 1; fi
  if [ "$model" = "result-error" ]; then
    printf '{"type":"assistant","timestamp_ms":1,"message":{"role":"assistant","content":[{"type":"text","text":"Working"}]}}\\n'
    printf '{"type":"result","subtype":"error","is_error":true,"result":"Usage limit reached for key_%s"}\\n' "0123456789abcdef0123456789abcdef"
    exit 0
  fi
  # Deltas over time; a JSON line and a UTF-8 character (e, acute) are split
  # across two writes. Then the whole-segment repeat, a tool call, the second
  # segment and the result, like cursor-agent 2026.09.
  printf '{"type":"assistant","timestamp_ms":1,"message":{"role":"assistant","content":[{"type":"text","text":"Caf'
  sleep 0.3
  printf '\\303'
  sleep 0.3
  printf '\\251 opens"}]}}\\n'
  sleep 0.3
  printf '{"type":"assistant","timestamp_ms":2,"message":{"role":"assistant","content":[{"type":"text","text":" at 7."}]}}\\n'
  printf '{"type":"assistant","timestamp_ms":3,"model_call_id":"m-0","message":{"role":"assistant","content":[{"type":"text","text":"Caf\\303\\251 opens at 7."}]}}\\n'
  printf '{"type":"tool_call","subtype":"started","timestamp_ms":4}\\n'
  sleep 0.3
  printf '{"type":"assistant","timestamp_ms":5,"message":{"role":"assistant","content":[{"type":"text","text":" Bring %s."}]}}\\n' "$prompt"
  printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":" Bring %s."}]}}\\n' "$prompt"
  printf '{"type":"result","subtype":"success","is_error":false,"result":"Caf\\303\\251 opens at 7. Bring %s."}\\n' "$prompt"
  exit 0
fi
if [ -n "$mode" ]; then printf 'mode=%s ' "$mode"; fi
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

    it("trusts the workspace and passes a prompt that starts with dashes on stdin", async () => {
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

    it("keeps the prompt out of the process list (BOFF-36239)", async () => {
      const { plugin, hs, ai } = await start();
      const work = mkdtempSync(join(tmpdir(), "vibe-cursor-argv-"));
      const session = await ai.createSession({
        name: "cli-argv",
        agentType: "cursor",
        workingDirectory: work,
      });
      const reply = await ai.sendPrompt(session.id, "private-prompt-36239");
      expect(reply.content).toContain("prompt=private-prompt-36239");
      const argv = readFileSync(join(work, "argv.txt"), "utf8");
      expect(argv).toContain("--print");
      expect(argv).not.toContain("private-prompt-36239");
      rmSync(work, { recursive: true, force: true });
      await plugin.onServerStop?.(hs);
    });

    it("does not trust a folder the user did not choose", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-no-folder",
        agentType: "cursor",
      });
      const message = await ai.sendPrompt(session.id, "hello").then(
        () => "",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(message).toContain("Workspace Trust Required");
      expect(message).toContain("Choose a working folder for this session");
      await plugin.onServerStop?.(hs);
    });

    it("runs plan sessions in the CLI's read-only plan mode", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-plan",
        agentType: "cursor",
        workingDirectory: dir,
        permissionMode: "plan",
      });
      const reply = await ai.sendPrompt(session.id, "look only");
      expect(reply.content).toBe(
        "mode=plan key=none model= force=no prompt=look only",
      );
      await plugin.onServerStop?.(hs);
    });

    it("stops the CLI process when the request is cancelled", async () => {
      const { plugin, hs, ai } = await start();
      const work = mkdtempSync(join(tmpdir(), "vibe-cursor-cancel-"));
      const session = await ai.createSession({
        name: "cli-cancel",
        agentType: "cursor",
        model: "slow",
        workingDirectory: work,
      });
      const pending = ai.sendPrompt(session.id, "take your time");
      const pidFile = join(work, "cli.pid");
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
        await Bun.sleep(20);
      }
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await ai.cancelRequest?.(session.id);
      await expect(pending).rejects.toThrow("Request cancelled");
      let alive = true;
      for (let i = 0; i < 100 && alive; i++) {
        try {
          process.kill(pid, 0);
          await Bun.sleep(20);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
      rmSync(work, { recursive: true, force: true });
      await plugin.onServerStop?.(hs);
    });

    it("stops the CLI process when the plugin stops (BOFF-36239)", async () => {
      const { plugin, hs, ai } = await start();
      const work = mkdtempSync(join(tmpdir(), "vibe-cursor-stop-"));
      const session = await ai.createSession({
        name: "cli-stop",
        agentType: "cursor",
        model: "slow",
        workingDirectory: work,
      });
      const pending = ai.sendPrompt(session.id, "take your time");
      const pidFile = join(work, "cli.pid");
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
        await Bun.sleep(20);
      }
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await plugin.onServerStop?.(hs);
      await expect(pending).rejects.toThrow("Request cancelled");
      let alive = true;
      for (let i = 0; i < 100 && alive; i++) {
        try {
          process.kill(pid, 0);
          await Bun.sleep(20);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
      rmSync(work, { recursive: true, force: true });
    });

    it("streams the CLI reply while it is written (BOFF-36870)", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-stream",
        agentType: "cursor",
        workingDirectory: dir,
      });
      const chunks: { type: string; content: string; at: number }[] = [];
      const started = Date.now();
      const reply = await ai.streamPrompt!(session.id, "tea", undefined, (c) =>
        chunks.push({ ...c, at: Date.now() - started }),
      );
      const text = chunks.filter((c) => c.type === "text");
      // Several pieces, spread over the run, not one piece at the end.
      expect(text.length).toBeGreaterThanOrEqual(3);
      expect(text.at(-1)!.at - text[0]!.at).toBeGreaterThanOrEqual(300);
      // The split character arrives whole, and the pieces add up to the
      // CLI's own result: no repeated segment, nothing lost.
      expect(text.map((c) => c.content).join("")).toBe(
        "Caf\u00e9 opens at 7. Bring tea.",
      );
      expect(reply.content).toBe("Caf\u00e9 opens at 7. Bring tea.");
      expect(chunks.at(-1)?.type).toBe("done");
      expect(
        (ai.getCapabilities as () => { streaming: boolean })().streaming,
      ).toBe(true);
      await plugin.onServerStop?.(hs);
    });

    it("answers in one piece with a cursor-agent that cannot stream", async () => {
      const { plugin, hs, ai } = await start();
      process.env["FAKE_OLD_CLI"] = "1";
      try {
        const session = await ai.createSession({
          name: "cli-old",
          agentType: "cursor",
          workingDirectory: dir,
        });
        const chunks: { type: string; content: string }[] = [];
        const reply = await ai.streamPrompt!(session.id, "hi", undefined, (c) =>
          chunks.push(c),
        );
        expect(reply.content).toBe("key=none model= force=no prompt=hi");
        expect(chunks).toEqual([
          { type: "text", content: "key=none model= force=no prompt=hi" },
          { type: "done", content: "" },
        ]);
      } finally {
        delete process.env["FAKE_OLD_CLI"];
      }
      await plugin.onServerStop?.(hs);
    });

    it("reports a refused streamed run with the CLI's message, not its JSON", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-refused",
        agentType: "cursor",
        model: "refused",
        workingDirectory: dir,
      });
      const err = await ai.streamPrompt!(
        session.id,
        "x",
        undefined,
        () => {},
      ).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toContain("Model unavailable on Free");
      expect(err?.message).not.toContain('"type"');
      await plugin.onServerStop?.(hs);
    });

    it("fails a streamed run whose result reports an error, also with text", async () => {
      const { plugin, hs, ai } = await start();
      const session = await ai.createSession({
        name: "cli-result-error",
        agentType: "cursor",
        model: "result-error",
        workingDirectory: dir,
      });
      const chunks: Array<{ type: string }> = [];
      const err = await ai.streamPrompt!(session.id, "x", undefined, (c) =>
        chunks.push(c),
      ).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toBe(
        "Cursor CLI reported an error: Usage limit reached for [key]",
      );
      // The key in the CLI's message never reaches the chat.
      expect(err?.message).not.toContain("0123456789abcdef");
      expect(chunks.some((c) => c.type === "done")).toBe(false);
      await plugin.onServerStop?.(hs);
    });

    it("stops a streamed run when the request is cancelled", async () => {
      const { plugin, hs, ai } = await start();
      const work = mkdtempSync(join(tmpdir(), "vibe-cursor-stream-cancel-"));
      const session = await ai.createSession({
        name: "cli-stream-cancel",
        agentType: "cursor",
        model: "slow",
        workingDirectory: work,
      });
      const chunks: { type: string }[] = [];
      const pending = ai.streamPrompt!(session.id, "wait", undefined, (c) =>
        chunks.push(c),
      );
      const pidFile = join(work, "cli.pid");
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) {
        await Bun.sleep(20);
      }
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      await ai.cancelRequest?.(session.id);
      await expect(pending).rejects.toThrow("Request cancelled");
      let alive = true;
      for (let i = 0; i < 100 && alive; i++) {
        try {
          process.kill(pid, 0);
          await Bun.sleep(20);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
      expect(chunks.some((c) => c.type === "text")).toBe(false);
      rmSync(work, { recursive: true, force: true });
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
