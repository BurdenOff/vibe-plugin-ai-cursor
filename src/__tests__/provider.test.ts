/**
 * vibe-plugin-cursor Provider Tests
 *
 * Tests for the CursorProvider class exported via the vibePlugin.
 */
import { beforeEach, describe, expect, it, mock } from "bun:test";

// Mock @cursor/sdk before importing the plugin.
// The plugin treats the SDK structurally: it expects an `Agent.create({...})`
// returning an instance with `send()` -> Run, where Run exposes
// `stream()` (async iterable of SDKMessage), `wait()`, `cancel()`, and
// `close()` on the agent itself.
mock.module("@cursor/sdk", () => {
  const buildAssistantMessage = (text: string) => ({
    type: "assistant",
    agent_id: "mock-agent",
    run_id: "mock-run",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
  });

  class MockRun {
    readonly id = "mock-run";
    readonly agentId = "mock-agent";
    private text: string;
    constructor(text: string) {
      this.text = text;
    }
    async *stream(): AsyncGenerator<unknown> {
      yield buildAssistantMessage(this.text);
    }
    async wait(): Promise<{ status: string }> {
      return { status: "finished" };
    }
    async cancel(): Promise<void> {
      /* noop */
    }
  }

  class MockAgentInstance {
    readonly agentId = "mock-agent";
    private text: string;
    constructor(text: string) {
      this.text = text;
    }
    async send(_message: string): Promise<MockRun> {
      return new MockRun(this.text);
    }
    close(): void {
      /* noop */
    }
  }

  const Agent = {
    create: mock(async (_options: Record<string, unknown>) => {
      return new MockAgentInstance("Hello from Cursor");
    }),
  };

  const Cursor = {
    me: mock(async () => ({ id: "mock-user", email: "test@example.com" })),
    models: {
      list: mock(async () => [{ id: "auto", displayName: "Cursor Auto" }]),
    },
  };

  return { Agent, Cursor };
});

const {
  createPlugin,
  cursorRunError,
  cursorStreamFailure,
  cursorWaitFailure,
  freePlanCursorModels,
  isCursorPlanRequired,
  resolveCursorModelId,
  toCursorModelInfos,
} = await import("../index.js");
const sdkMock = (await import("@cursor/sdk")) as unknown as {
  Agent: { create: ReturnType<typeof mock> };
  Cursor: { models: { list: ReturnType<typeof mock> } };
};
const vibePlugin = createPlugin({ name: "test", dataDir: "/tmp" });

// Extract the provider from the plugin
const provider = vibePlugin.providers!.ai!;

describe("CursorProvider", () => {
  const sessionConfig = {
    name: "test-session",
    agentType: "cursor",
    model: "auto",
    maxTokens: 4096,
  };

  beforeEach(() => {
    // Ensure SDK mode is used
    process.env["CURSOR_API_KEY"] = "test-key-123";
    provider.setMode!("sdk");
  });

  // ── Session Lifecycle ───────────────────────────────────────────

  describe("createSession", () => {
    it("creates a new session with generated ID", async () => {
      const session = await provider.createSession(sessionConfig);

      expect(session.id).toBeDefined();
      expect(session.name).toBe("test-session");
      expect(session.agentType).toBe("cursor");
      expect(session.provider).toBe("cursor");
      expect(session.status).toBe("active");
      expect(session.stats.inputTokens).toBe(0);
      expect(session.stats.outputTokens).toBe(0);
      expect(session.stats.requestCount).toBe(0);
      expect(session.createdAt).toBeDefined();
    });

    it("uses provided sessionId from providerConfig", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: "custom-id-001" },
      });

      expect(session.id).toBe("custom-id-001");
    });

    it("returns existing session if ID already exists", async () => {
      const session1 = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: "reuse-id" },
      });
      const session2 = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: "reuse-id" },
      });

      expect(session1.id).toBe(session2.id);
      expect(session2.status).toBe("active");
    });
  });

  describe("configureSession", () => {
    it("updates session config", async () => {
      const session = await provider.createSession({ ...sessionConfig });
      await provider.configureSession(session.id, { model: "gpt-5" });

      // Verify by listing sessions
      const sessions = await provider.listSessions();
      const updated = sessions.find((s) => s.id === session.id);
      expect(updated?.config.model).toBe("gpt-5");
    });

    it("throws for non-existent session", async () => {
      await expect(
        provider.configureSession("does-not-exist", { model: "x" }),
      ).rejects.toThrow("not found");
    });
  });

  describe("destroySession", () => {
    it("terminates session and cleans up", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: "destroy-me" },
      });

      await provider.destroySession(session.id);

      const status = await provider.getSessionStatus(session.id);
      expect(status).toBe("terminated");
    });

    it("no-ops for unknown session ID", async () => {
      // Should not throw
      await provider.destroySession("nonexistent-session");
    });
  });

  describe("listSessions", () => {
    it("returns all sessions", async () => {
      const id = `list-test-${Date.now()}`;
      await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: id },
      });

      const sessions = await provider.listSessions();
      expect(sessions.length).toBeGreaterThanOrEqual(1);
      expect(sessions.some((s) => s.id === id)).toBe(true);
    });
  });

  describe("getSessionStatus", () => {
    it("returns status for existing session", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: `status-${Date.now()}` },
      });

      const status = await provider.getSessionStatus(session.id);
      expect(status).toBe("active");
    });

    it("returns terminated for unknown session", async () => {
      const status = await provider.getSessionStatus("totally-unknown");
      expect(status).toBe("terminated");
    });
  });

  // ── sendPrompt ──────────────────────────────────────────────────

  describe("sendPrompt", () => {
    it("sends prompt via SDK adapter and returns response", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: `prompt-${Date.now()}` },
      });

      const response = await provider.sendPrompt(session.id, "What is 2+2?");

      expect(response.content).toBe("Hello from Cursor");
      expect(response.model).toBe("default");
      expect(response.inputTokens).toBeGreaterThan(0);
      expect(response.outputTokens).toBeGreaterThan(0);
      expect(response.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("accumulates usage stats across multiple prompts", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: `multi-prompt-${Date.now()}` },
      });

      await provider.sendPrompt(session.id, "First prompt");
      await provider.sendPrompt(session.id, "Second prompt");

      const stats = await provider.getUsageStats(session.id);
      expect(stats.inputTokens).toBeGreaterThan(0);
      expect(stats.outputTokens).toBeGreaterThan(0);
      expect(stats.requestCount).toBe(2);
    });

    it("throws for non-existent session", async () => {
      await expect(provider.sendPrompt("ghost", "Hello")).rejects.toThrow(
        "not found",
      );
    });

    it("throws for terminated session", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: `terminated-prompt-${Date.now()}` },
      });
      await provider.destroySession(session.id);

      await expect(provider.sendPrompt(session.id, "Hello")).rejects.toThrow(
        "terminated",
      );
    });
  });

  // ── getUsageStats ───────────────────────────────────────────────

  describe("getUsageStats", () => {
    it("returns zero stats for fresh session", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: `fresh-stats-${Date.now()}` },
      });

      const stats = await provider.getUsageStats(session.id);
      expect(stats.inputTokens).toBe(0);
      expect(stats.outputTokens).toBe(0);
      expect(stats.requestCount).toBe(0);
      expect(stats.estimatedCostUsd).toBe(0);
    });

    it("returns default stats for unknown session", async () => {
      const stats = await provider.getUsageStats("no-such-session");
      expect(stats.inputTokens).toBe(0);
      expect(stats.requestCount).toBe(0);
    });
  });

  // ── healthCheck ─────────────────────────────────────────────────

  describe("healthCheck", () => {
    it("returns ok when SDK is available", async () => {
      const result = await provider.healthCheck();
      expect(result.ok).toBe(true);
      expect(result.message).toContain("SDK");
    });
  });

  // ── getCapabilities ─────────────────────────────────────────────

  describe("getCapabilities", () => {
    it("returns correct capabilities for SDK mode", () => {
      provider.setMode!("sdk");
      const caps = provider.getCapabilities!();

      expect(caps.streaming).toBe(true);
      expect(caps.vision).toBe(false);
      expect(caps.fileAttachments).toBe(true);
      expect(caps.toolUse).toBe(true);
      expect(caps.mcpSupport).toBe(false);
      expect(caps.cancelSupport).toBe(true);
      expect(caps.modelListing).toBe(true);
    });

    it("returns correct capabilities for CLI mode", () => {
      provider.setMode!("cli");
      const caps = provider.getCapabilities!();

      // cursor-agent's stream-json output is read as it arrives (BOFF-36870).
      expect(caps.streaming).toBe(true);
      expect(caps.vision).toBe(false);
      expect(caps.cancelSupport).toBe(false);

      // Restore SDK mode
      provider.setMode!("sdk");
    });
  });

  // ── getMode / setMode ───────────────────────────────────────────

  describe("getMode / setMode", () => {
    it("defaults to sdk when CURSOR_API_KEY is set", () => {
      process.env["CURSOR_API_KEY"] = "key";
      const mode = provider.getMode!();
      expect(mode).toBe("sdk");
    });

    it("allows explicit mode switching", () => {
      provider.setMode!("cli");
      expect(provider.getMode!()).toBe("cli");

      provider.setMode!("sdk");
      expect(provider.getMode!()).toBe("sdk");
    });
  });

  // ── listModels ──────────────────────────────────────────────────

  describe("listModels", () => {
    it("returns available Cursor models", async () => {
      const models = await provider.listModels!();

      expect(models.length).toBeGreaterThanOrEqual(2);
      expect(models.every((m) => m.provider === "cursor")).toBe(true);

      const def = models.find((m) => m.id === "default");
      expect(def).toBeDefined();
      expect(def!.supportsStreaming).toBe(true);
      expect(def!.contextWindow).toBe(200_000);
    });

    it("returns a copy (not the internal array)", async () => {
      const models1 = await provider.listModels!();
      const models2 = await provider.listModels!();
      expect(models1).not.toBe(models2);
      expect(models1).toEqual(models2);
    });
  });

  // ── cancelRequest ───────────────────────────────────────────────

  describe("cancelRequest", () => {
    it("throws for unknown session", async () => {
      await expect(provider.cancelRequest!("missing")).rejects.toThrow(
        "not found",
      );
    });
  });

  // ── attachFiles ─────────────────────────────────────────────────

  describe("attachFiles", () => {
    it("attaches files to an existing session", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        providerConfig: { sessionId: `files-${Date.now()}` },
      });

      await provider.attachFiles!(session.id, [
        {
          filename: "test.txt",
          mimeType: "text/plain",
          content: "hello",
          size: 5,
        },
      ]);

      // No error means success
    });

    it("throws for non-existent session", async () => {
      await expect(
        provider.attachFiles!("none", [
          { filename: "f.txt", mimeType: "text/plain", content: "x", size: 1 },
        ]),
      ).rejects.toThrow("not found");
    });
  });
  describe("streamPrompt (SDK)", () => {
    it("streams assistant text then done, and records usage", async () => {
      const session = await provider.createSession({
        ...sessionConfig,
        systemPrompt: "Be brief.",
        model: "gpt-5",
      });
      const chunks: { type: string; content: string }[] = [];
      const result = await provider.streamPrompt!(
        session.id,
        "Hi",
        [{ id: "c1", type: "selection", content: "ctx" }],
        (c) => chunks.push(c),
      );
      expect(result.content).toBe("Hello from Cursor");
      expect(chunks.map((c) => c.type)).toEqual(["text", "done"]);
      const stats = await provider.getUsageStats(session.id);
      expect(stats.requestCount).toBe(1);
    });

    it("works without a chunk callback", async () => {
      const session = await provider.createSession(sessionConfig);
      const result = await provider.streamPrompt!(session.id, "Hi");
      expect(result.content).toBe("Hello from Cursor");
    });
  });

  describe("sdkOneShot and launch spec", () => {
    it("answers a one-shot prompt through the SDK", async () => {
      const out = await provider.sdkOneShot({ prompt: "ping" });
      expect(out.text).toBe("Hello from Cursor");
    });

    it("launches the CLI with the configured key in the environment", () => {
      expect(provider.getCliLaunchSpec()).toEqual({
        binary: "cursor-agent",
        env: { CURSOR_API_KEY: "test-key-123" },
      });
    });
  });

  describe("healthCheck without a key", () => {
    it("explains how to set the key", async () => {
      delete process.env["CURSOR_API_KEY"];
      const fresh = createPlugin({ name: "nokey", dataDir: "/tmp" }).providers!
        .ai!;
      fresh.setMode!("sdk");
      const health = await fresh.healthCheck();
      expect(health.ok).toBe(false);
      expect(health.message).toContain("CURSOR_API_KEY");
    });
  });
});

// ── Model selection (BOFF-25808 live check, 27 December 2026) ─────────

describe("Cursor model selection", () => {
  const lastCreateOptions = (): Record<string, unknown> => {
    const calls = sdkMock.Agent.create.mock.calls;
    return calls[calls.length - 1]![0] as Record<string, unknown>;
  };

  beforeEach(() => {
    process.env["CURSOR_API_KEY"] = "test-key-123";
    provider.setMode!("sdk");
  });

  it("maps an empty, auto or default model to Cursor's default model", () => {
    expect(resolveCursorModelId(undefined)).toBe("default");
    expect(resolveCursorModelId("")).toBe("default");
    expect(resolveCursorModelId("  ")).toBe("default");
    expect(resolveCursorModelId("auto")).toBe("default");
    expect(resolveCursorModelId("default")).toBe("default");
    expect(resolveCursorModelId(" composer-2.5 ")).toBe("composer-2.5");
  });

  it("always sends an explicit model to a local SDK agent", async () => {
    const session = await provider.createSession({
      name: "no-model",
      agentType: "cursor",
      providerConfig: { sessionId: `no-model-${Date.now()}` },
    });
    const reply = await provider.sendPrompt(session.id, "hi");
    expect(lastCreateOptions()["model"]).toEqual({ id: "default" });
    expect(reply.model).toBe("default");
  });

  it("passes a chosen model id through unchanged", async () => {
    const session = await provider.createSession({
      name: "chosen",
      agentType: "cursor",
      model: "claude-opus-5-5",
      providerConfig: { sessionId: `chosen-${Date.now()}` },
    });
    await provider.sendPrompt(session.id, "hi");
    expect(lastCreateOptions()["model"]).toEqual({ id: "claude-opus-5-5" });
  });

  it("sends the default model on the streaming path too", async () => {
    const session = await provider.createSession({
      name: "stream-auto",
      agentType: "cursor",
      model: "auto",
      providerConfig: { sessionId: `stream-auto-${Date.now()}` },
    });
    await provider.streamPrompt!(session.id, "hi", undefined, () => {});
    expect(lastCreateOptions()["model"]).toEqual({ id: "default" });
  });

  it("lists the account's models when Cursor allows it and caches them", async () => {
    sdkMock.Cursor.models.list.mockClear();
    sdkMock.Cursor.models.list.mockImplementationOnce(async () => [
      { id: "composer-2.5", displayName: "Composer 2.5" },
      { id: "grok-4.7" },
      { id: "" },
      null,
    ]);
    const models = await provider.listModels!();
    expect(models.map((m) => m.id)).toEqual([
      "default",
      "composer-2.5",
      "grok-4.7",
    ]);
    expect(models[2]!.name).toBe("grok-4.7");
    await provider.listModels!();
    expect(sdkMock.Cursor.models.list).toHaveBeenCalledTimes(1);
    expect(sdkMock.Cursor.models.list.mock.calls[0]![0]).toEqual({
      apiKey: "test-key-123",
    });
  });

  it("offers only the default model when the plan refuses the model list", async () => {
    sdkMock.Cursor.models.list.mockImplementationOnce(async () => {
      throw Object.assign(new Error("[plan_required] upgrade to Pro"), {
        status: 403,
        code: "plan_required",
      });
    });
    const models = await provider.listModels!();
    expect(models.map((m) => m.id)).toEqual(["default"]);
    expect(models[0]!.name).toContain("free plan");
  });

  it("falls back to the built-in list when the model list call fails otherwise", async () => {
    sdkMock.Cursor.models.list.mockImplementationOnce(async () => {
      throw Object.assign(new Error("socket hang up"), { status: 503 });
    });
    const models = await provider.listModels!();
    expect(models.map((m) => m.id)).toContain("default");
    expect(models.map((m) => m.id)).toContain("composer-2.5");
    expect(models.map((m) => m.id)).not.toContain("auto");
    expect(models.every((m) => m.supportsVision === false)).toBe(true);
  });

  it("recognises plan refusals by code or message", () => {
    expect(isCursorPlanRequired({ code: "plan_required" })).toBe(true);
    expect(
      isCursorPlanRequired(new Error("[plan_required] Please upgrade")),
    ).toBe(true);
    expect(isCursorPlanRequired(new Error("timeout"))).toBe(false);
    expect(isCursorPlanRequired(null)).toBe(false);
    expect(freePlanCursorModels().map((m) => m.id)).toEqual(["default"]);
  });

  it("keeps Cursor's own default entry when the account list has one", () => {
    const models = toCursorModelInfos([
      { id: "default", displayName: "Default" },
      { id: "default", displayName: "Duplicate" },
    ]);
    expect(models).toHaveLength(1);
    expect(models[0]!.name).toBe("Default");
    expect(toCursorModelInfos([])).toEqual([]);
  });
});

// ── Refused runs (BOFF-25808 live check, 27 December 2026) ────────────
//
// Cursor reports a refused run (for example a model the free plan does not
// include) as a streamed status event and a `wait()` result, not as a thrown
// error. The plugin must surface it instead of answering with empty text.

const PLAN_MESSAGE =
  "Model unavailable on Free Free includes Grok 4.7, Grok 4.6, and Auto with fixed settings. Switch to an included model to continue.";

function refusingAgent(): unknown {
  const run = {
    id: "refused-run",
    agentId: "mock-agent",
    async *stream(): AsyncGenerator<unknown> {
      yield { type: "status", status: "RUNNING" };
      yield { type: "status", status: "ERROR", message: PLAN_MESSAGE };
    },
    async wait(): Promise<unknown> {
      return {
        status: "error",
        error: { message: PLAN_MESSAGE, code: "RATE_LIMITED_CHANGEABLE" },
      };
    },
    async cancel(): Promise<void> {
      /* noop */
    },
  };
  return {
    agentId: "mock-agent",
    send: async () => run,
    close: () => {
      /* noop */
    },
  };
}

describe("Cursor refused runs", () => {
  beforeEach(() => {
    process.env["CURSOR_API_KEY"] = "test-key-123";
    provider.setMode!("sdk");
  });

  const newSession = () =>
    provider.createSession({
      name: "refused",
      agentType: "cursor",
      model: "composer-2.5",
      providerConfig: { sessionId: `refused-${Date.now()}-${Math.random()}` },
    });

  it("sendPrompt throws a clear error instead of an empty answer", async () => {
    sdkMock.Agent.create.mockImplementationOnce(async () => refusingAgent());
    const session = await newSession();
    const attempt = provider.sendPrompt(session.id, "hi");
    await expect(attempt).rejects.toThrow(
      'Cursor could not answer with model "composer-2.5"',
    );
    await expect(attempt).rejects.toThrow("Pick a model your Cursor plan");
    expect(await provider.getSessionStatus(session.id)).toBe("error");
  });

  it("streamPrompt emits an error chunk and no done chunk", async () => {
    sdkMock.Agent.create.mockImplementationOnce(async () => refusingAgent());
    const session = await newSession();
    const chunks: Array<{ type: string; content: string }> = [];
    await expect(
      provider.streamPrompt!(session.id, "hi", undefined, (c) => {
        chunks.push(c);
      }),
    ).rejects.toThrow("Model unavailable on Free");
    expect(chunks.some((c) => c.type === "error")).toBe(true);
    expect(chunks.some((c) => c.type === "done")).toBe(false);
  });

  it("still answers normally when the run finishes", async () => {
    const session = await newSession();
    const reply = await provider.sendPrompt(session.id, "hi");
    expect(reply.content).toBe("Hello from Cursor");
  });

  it("reads failures from stream events and wait results", () => {
    expect(cursorStreamFailure({ type: "status", status: "RUNNING" })).toBe(
      null,
    );
    expect(cursorStreamFailure({ type: "assistant", message: {} })).toBe(null);
    expect(cursorStreamFailure(null)).toBe(null);
    expect(
      cursorStreamFailure({ type: "status", status: "ERROR", message: " x " }),
    ).toEqual({ message: "x" });
    expect(cursorStreamFailure({ type: "status", status: "failed" })).toEqual({
      message: "Cursor ended the run with an error.",
    });
    expect(cursorWaitFailure({ status: "finished" })).toBe(null);
    expect(cursorWaitFailure(undefined)).toBe(null);
    expect(cursorWaitFailure({ status: "error" })).toEqual({
      message: "Cursor ended the run with an error.",
    });
    expect(
      cursorWaitFailure({
        status: "error",
        error: { message: "m", code: "C" },
      }),
    ).toEqual({ message: "m", code: "C" });
  });

  it("adds the plan hint only for plan refusals", () => {
    const other = cursorRunError("gpt-5.5", { message: "network reset" });
    expect(other.message).toBe(
      'Cursor could not answer with model "gpt-5.5": network reset',
    );
    const byCode = cursorRunError("gpt-5.5", {
      message: "refused",
      code: "RATE_LIMITED_CHANGEABLE",
    }) as Error & { code?: string };
    expect(byCode.message).toContain('for example "default"');
    expect(byCode.code).toBe("RATE_LIMITED_CHANGEABLE");
  });
});
