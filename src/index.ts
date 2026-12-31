/**
 * vibe-plugin-cursor
 *
 * Cursor AI agent provider for VibeControls Agent.
 * Implements the AIAgentProvider interface with dual-mode support:
 * - SDK mode: Uses @cursor/sdk (TypeScript SDK for Cursor agents) for direct API access
 * - CLI mode: Uses the `cursor-agent` CLI binary
 *
 * Mode auto-detection: SDK if CURSOR_API_KEY is set, CLI if `cursor-agent`
 * binary is found, error if neither is available.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import {
  LineSplitter,
  parseCursorStreamLine,
  TrimmedTextForwarder,
} from "./stream-json.js";
import type {
  HostServices,
  VibePlugin,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  BoundLogger,
  ProviderRegistry,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── AI Provider Contract Types ──────────────────────────────────────────
// (provider-specific contract — kept inline; not part of the SDK surface)

type ProviderMode = "sdk" | "cli";

interface AIModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
  inputPricePerMToken: number;
  outputPricePerMToken: number;
}

interface AIProviderCapabilities {
  streaming: boolean;
  vision: boolean;
  fileAttachments: boolean;
  toolUse: boolean;
  mcpSupport: boolean;
  voiceMode: boolean;
  cancelSupport: boolean;
  modelListing: boolean;
}

interface AIFileAttachment {
  filename: string;
  mimeType: string;
  content: Buffer | string;
  size: number;
}

type AISessionStatus =
  "active" | "idle" | "processing" | "error" | "terminated";
type AILogType =
  "input" | "output" | "thinking" | "event" | "error" | "metadata";

/** Per-session autonomy. `plan` runs cursor-agent in its read-only plan mode
 *  (`--mode plan`, no edits); `acceptEdits` is print mode, which may edit files
 *  but needs approval for shell commands; `fullAuto` adds `--force`. */
export type PermissionMode = "plan" | "acceptEdits" | "fullAuto";

interface AISessionConfig {
  name: string;
  agentType: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  workingDirectory?: string;
  /** Per-session autonomy level (CLI mode). Default: acceptEdits. */
  permissionMode?: PermissionMode;
  providerConfig?: Record<string, unknown>;
}

/**
 * Map permission mode to cursor-agent flags. Print mode (`--print`) has the
 * write and shell tools, so `plan`, which promises no edits, must select the
 * CLI's read-only plan mode explicitly. `fullAuto` → `--force` (commands run
 * without approval). `acceptEdits` and anything unknown → no extra flag.
 */
export function permissionFlags(mode: PermissionMode | undefined): string[] {
  switch (mode) {
    case "fullAuto":
      return ["--force"];
    case "plan":
      return ["--mode", "plan"];
    case "acceptEdits":
    default:
      return [];
  }
}

/** The folder the user chose for the session, or undefined when none was chosen. */
function chosenWorkingDirectory(config: AISessionConfig): string | undefined {
  const dir = config.workingDirectory?.trim();
  return dir ? dir : undefined;
}

const WORKSPACE_TRUST_HINT =
  "Cursor only runs in a folder it trusts. Choose a working folder for this session, and VibeControls trusts that folder for you.";

/** What to do when Cursor refused the API key (BOFF-36491). */
export const INVALID_KEY_STEP =
  "Create an API key at https://cursor.com/dashboard (Integrations > User API Keys), give it to the agent as CURSOR_API_KEY, and send the message again.";

/** What to do when cursor-agent has no sign-in at all. */
export const SIGN_IN_STEP =
  "Give the agent CURSOR_API_KEY (create one at https://cursor.com/dashboard), or run `cursor-agent login` once on the agent's machine, then send the message again.";

/** Colour codes and other terminal escapes. */
const ANSI_PATTERN = new RegExp(
  `${String.fromCharCode(27)}(?:\\[[0-9;?]*[ -/]*[@-~]|[0-_])`,
  "g",
);

/** The text without terminal colour codes, so it reads cleanly in the app. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** A stack frame or a lone bracket: no help to the user, and it shows paths. */
const NOISE_LINE = /^\s*at\s|file:\/\/|node:internal|^\s*[{}[\](),]*\s*$/;

/** A user's home folder in a path, on Linux, macOS and Windows. */
const HOME_PATH = /(?:\/home\/|\/Users\/|[A-Za-z]:\\Users\\)[^/\\\s'"`]+/g;

/**
 * The error text for a failed cursor-agent run (BOFF-36491). cursor-agent
 * prints a refused key as a yellow warning that names variables of another
 * product ("GROK_BUILD_API_KEY or CURSOR_API_KEY"); the chat showed it with
 * raw escape codes and no next step. Now a refused key is one sentence with
 * the next step, and every other failure keeps the CLI's last lines without
 * colour codes, stack frames or home folders.
 */
export function cursorCliFailureMessage(
  result: {
    exitCode: number | null;
    stdout: string;
    stderr: string;
  },
  secrets: Array<string | undefined> = [],
): string {
  return withoutSecrets(failureText(result), secrets);
}

/** Cursor user API keys and the usual `sk-` style secret keys. */
const KEY_PATTERNS = [/\bkey_[A-Za-z0-9]{32,}/g, /\bsk-[A-Za-z0-9_-]{20,}/g];

/**
 * The text with every known secret value and every recognisable API key
 * replaced by `[key]`: a CLI can echo its configuration in an error, and the
 * chat message must not carry the key (BOFF-36491).
 */
export function withoutSecrets(
  text: string,
  secrets: Array<string | undefined> = [],
): string {
  let out = text;
  for (const secret of secrets) {
    const value = secret?.trim();
    // Very short values would blank out ordinary words.
    if (value && value.length >= 8) out = out.split(value).join("[key]");
  }
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, "[key]");
  return out;
}

function failureText(result: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}): string {
  const output = stripAnsi(`${result.stderr}\n${result.stdout}`);
  if (
    /API key (is )?invalid|invalid API key|Unauthori[sz]ed|(?<![\w.:/-])401(?![\w.:/-])/i.test(
      output,
    )
  ) {
    return `${DISPLAY_NAME} refused the API key.\nNext step: ${INVALID_KEY_STEP}`;
  }
  if (
    /not (logged|signed) in|authentication required|please (run|use) .*login|No API key/i.test(
      output,
    )
  ) {
    return `${DISPLAY_NAME} CLI is not signed in.\nNext step: ${SIGN_IN_STEP}`;
  }
  const tail = output
    .split("\n")
    .filter((line) => line.trim() && !NOISE_LINE.test(line))
    .map((line) => line.replace(HOME_PATH, "~").trim())
    .slice(-6)
    .join("\n");
  const hint = /workspace trust required/i.test(output)
    ? ` ${WORKSPACE_TRUST_HINT}`
    : "";
  // A run can end with exit code 0 and still report an error in its result.
  const head =
    result.exitCode === 0
      ? `${DISPLAY_NAME} CLI reported an error`
      : `${DISPLAY_NAME} CLI exited with code ${result.exitCode}`;
  return `${head}${tail ? `: ${tail}` : "."}${hint}`;
}

interface AISession {
  id: string;
  name: string;
  status: AISessionStatus;
  agentType: string;
  provider: string;
  config: AISessionConfig;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

interface AIContext {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

interface AIResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingSteps?: string[];
  durationMs: number;
  metadata?: Record<string, unknown>;
}

interface AIStreamChunk {
  type: "text" | "thinking" | "error" | "done";
  content: string;
  tokensUsed?: number;
}

interface AILog {
  id: string;
  sessionId: string;
  type: AILogType;
  content: string;
  tokenCount?: number;
  model?: string;
  durationMs?: number;
  agentMetadata?: Record<string, unknown>;
  createdAt: string;
}

interface AILogFilter {
  types?: AILogType[];
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

interface AIUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  estimatedCostUsd: number;
  modelBreakdown?: Record<
    string,
    { inputTokens: number; outputTokens: number; requestCount: number }
  >;
}

interface AIAgentProvider {
  readonly name: string;
  createSession(config: AISessionConfig): Promise<AISession>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse>;
  streamPrompt?(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse>;
  getSessionLogs(sessionId: string, filter?: AILogFilter): Promise<AILog[]>;
  getUsageStats(sessionId: string): Promise<AIUsageStats>;
  configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void>;
  destroySession(sessionId: string): Promise<void>;
  listSessions(): Promise<AISession[]>;
  getSessionStatus(sessionId: string): Promise<AISessionStatus>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  listModels?(): Promise<AIModelInfo[]>;
  cancelRequest?(sessionId: string): Promise<void>;
  getCapabilities?(): AIProviderCapabilities;
  attachFiles?(sessionId: string, files: AIFileAttachment[]): Promise<void>;
  getMode?(): ProviderMode;
  setMode?(mode: ProviderMode): void;
  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null;
  sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }>;
}

// Log ingester interface (from ai plugin's service registry)
interface LogIngester {
  append(input: {
    sessionId: string;
    type: AILogType;
    content: string;
    tokenCount?: number;
    model?: string;
    durationMs?: number;
    agentMetadata?: Record<string, unknown>;
  }): unknown;
}

// ── Provider Adapter Interface ──────────────────────────────────────────

interface ProviderAdapter {
  readonly mode: ProviderMode;

  sendPrompt(
    prompt: string,
    config: AISessionConfig,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }>;

  streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }>;

  healthCheck(): Promise<{ ok: boolean; message?: string }>;
}

// ── Constants ───────────────────────────────────────────────────────────

const PROVIDER_NAME = "cursor";
const CLI_COMMAND = "cursor-agent";
const DISPLAY_NAME = "Cursor";

/**
 * Resolve the cursor-agent binary path with the platform-correct extension.
 * On Windows `Bun.spawn` calls CreateProcess directly which doesn't honour
 * PATHEXT, so a bare `cursor-agent` won't find `cursor-agent.exe`/`.cmd`.
 * `Bun.which` searches PATH the same way the shell does.
 */
function platformExeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

function resolveCursorAgentCmd(): string {
  const found =
    typeof Bun !== "undefined" && typeof Bun.which === "function"
      ? Bun.which(CLI_COMMAND, { PATH: process.env.PATH })
      : null;
  if (found) return found;
  // The official installer links the CLI into ~/.local/bin, which is often not
  // on the agent's PATH (a service or a shell that has not re-read its profile).
  if (process.platform !== "win32") {
    const installed = join(homedir(), ".local", "bin", CLI_COMMAND);
    if (existsSync(installed)) return installed;
  }
  return platformExeName(CLI_COMMAND);
}
// Cursor's model IDs. Local SDK agents refuse to start without an explicit
// model ("Local SDK agents require an explicit `model`"), so the plugin always
// sends one. "default" is Cursor's own name for the account's default model;
// the older "auto" id that earlier sessions stored is mapped to it
// (BOFF-25808, live check of 27 December 2026).
const DEFAULT_MODEL = "default";
const LEGACY_DEFAULT_MODEL_IDS = new Set(["auto", "default"]);
const MODEL_LIST_TTL_MS = 60 * 60 * 1000;

/** The model id to send to Cursor for a session's configured model. */
export function resolveCursorModelId(model: string | undefined): string {
  const trimmed = model?.trim();
  if (!trimmed || LEGACY_DEFAULT_MODEL_IDS.has(trimmed)) return DEFAULT_MODEL;
  return trimmed;
}

// A Cursor run can fail after it starts: the SDK then streams a
// `{ type: "status", status: "ERROR", message }` event and `run.wait()`
// resolves with `{ status: "error", error: { message, code } }` instead of
// throwing. Without these checks a refused run (for example a model the
// account's plan does not include) looked like an empty answer
// (BOFF-25808, live check of 27 December 2026).
interface CursorRunFailure {
  message: string;
  code?: string;
}

/** The failure carried by a streamed SDK status event, or null. */
export function cursorStreamFailure(message: unknown): CursorRunFailure | null {
  if (!message || typeof message !== "object") return null;
  const m = message as { type?: unknown; status?: unknown; message?: unknown };
  if (m.type !== "status") return null;
  const status = typeof m.status === "string" ? m.status.toUpperCase() : "";
  if (status !== "ERROR" && status !== "FAILED") return null;
  const text = typeof m.message === "string" ? m.message.trim() : "";
  return { message: text || "Cursor ended the run with an error." };
}

/** The failure carried by a `run.wait()` result, or null when it finished. */
export function cursorWaitFailure(result: unknown): CursorRunFailure | null {
  if (!result || typeof result !== "object") return null;
  const r = result as { status?: unknown; error?: unknown };
  const status = typeof r.status === "string" ? r.status.toLowerCase() : "";
  if (status !== "error" && status !== "failed") return null;
  const err = (r.error ?? {}) as { message?: unknown; code?: unknown };
  const text = typeof err.message === "string" ? err.message.trim() : "";
  return {
    message: text || "Cursor ended the run with an error.",
    ...(typeof err.code === "string" ? { code: err.code } : {}),
  };
}

const PLAN_REFUSAL_PATTERN = /unavailable on|plan|upgrade|included model/i;

/** A user-facing error that names the model and says what to do next. */
export function cursorRunError(
  model: string,
  failure: CursorRunFailure,
): Error {
  const planRefusal =
    failure.code === "RATE_LIMITED_CHANGEABLE" ||
    PLAN_REFUSAL_PATTERN.test(failure.message);
  const hint = planRefusal
    ? ` Pick a model your Cursor plan includes (for example "${DEFAULT_MODEL}") in the session's model picker, or upgrade the Cursor plan.`
    : "";
  const error = new Error(
    `Cursor could not answer with model "${model}": ${failure.message}${hint}`,
  );
  if (failure.code) (error as Error & { code?: string }).code = failure.code;
  return error;
}

const API_PREFIX = `/api/ai-${PROVIDER_NAME}`;
const SUPPORTED_MODES: ProviderMode[] = ["sdk", "cli"];
// The Cursor CLI installer (checked 2026-12-24): https://cursor.com/install
// installs the CLI as `agent` and keeps `cursor-agent` as its legacy name; the
// plugin calls `cursor-agent` because `agent` is too generic to find safely on
// PATH. macOS and Linux run the bash installer, Windows the PowerShell one.
const CLI_INSTALL_COMMAND_POSIX = [
  "bash",
  "-lc",
  "curl https://cursor.com/install -fsS | bash",
];
const CLI_INSTALL_COMMAND_WINDOWS = [
  "powershell.exe",
  "-NoProfile",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
  "irm 'https://cursor.com/install?win32=true' | iex",
];
const CLI_DOCS_URL = "https://cursor.com/cli";

// Fallback model catalog. Cursor's real list is account-scoped and comes from
// Cursor.models.list() at runtime; that call needs a paid Cursor plan (a free
// key answers 403 plan_required, and then only "default" is offered, see
// freePlanCursorModels). This list is what listModels() returns without a key
// or when the list call fails for another reason. Named models need a paid
// plan: a free plan's local agent refuses them ("Model unavailable on Free",
// checked 27 December 2026). Prices are billed by Cursor, not per token, so
// they stay 0.
const CURSOR_MODELS: AIModelInfo[] = [
  {
    id: "default",
    name: "Cursor default model",
    provider: PROVIDER_NAME,
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsVision: false,
    supportsStreaming: true,
    inputPricePerMToken: 0,
    outputPricePerMToken: 0,
  },
  {
    id: "composer-2.5",
    name: "Composer 2.5",
    provider: PROVIDER_NAME,
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsVision: false,
    supportsStreaming: true,
    inputPricePerMToken: 0,
    outputPricePerMToken: 0,
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5 (via Cursor)",
    provider: PROVIDER_NAME,
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsVision: false,
    supportsStreaming: true,
    inputPricePerMToken: 0,
    outputPricePerMToken: 0,
  },
  {
    id: "gpt-5.5",
    name: "GPT-5.5 (via Cursor)",
    provider: PROVIDER_NAME,
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsVision: false,
    supportsStreaming: true,
    inputPricePerMToken: 0,
    outputPricePerMToken: 0,
  },
  {
    id: "grok-4.7",
    name: "Grok 4.7 (via Cursor)",
    provider: PROVIDER_NAME,
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsVision: false,
    supportsStreaming: true,
    inputPricePerMToken: 0,
    outputPricePerMToken: 0,
  },
];

/** True when Cursor refused a call because the account is on the free plan. */
export function isCursorPlanRequired(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === "plan_required") return true;
  return typeof e.message === "string" && e.message.includes("[plan_required]");
}

/** The models a free Cursor plan can run from a local SDK agent. */
export function freePlanCursorModels(): AIModelInfo[] {
  return CURSOR_MODELS.filter((m) => m.id === DEFAULT_MODEL).map((m) => ({
    ...m,
    name: "Cursor default model (free plan)",
  }));
}

interface CursorSdkModelItem {
  id?: unknown;
  displayName?: unknown;
}

/** Maps Cursor.models.list() items to the provider contract; skips malformed rows. */
export function toCursorModelInfos(items: unknown[]): AIModelInfo[] {
  const out: AIModelInfo[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const { id, displayName } = item as CursorSdkModelItem;
    if (typeof id !== "string" || !id.trim() || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name:
        typeof displayName === "string" && displayName.trim()
          ? displayName
          : id,
      provider: PROVIDER_NAME,
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
      supportsVision: false,
      supportsStreaming: true,
      inputPricePerMToken: 0,
      outputPricePerMToken: 0,
    });
  }
  if (out.length > 0 && !seen.has(DEFAULT_MODEL)) {
    out.unshift({ ...CURSOR_MODELS[0]! });
  }
  return out;
}

// ── SDK Adapter ─────────────────────────────────────────────────────────

/**
 * Minimal structural types for @cursor/sdk so we don't need to import the
 * package at module load time (kept consistent with how the claude plugin
 * structurally types @anthropic-ai/sdk).
 */
interface CursorSdkRunResult {
  status?: string;
  errorCode?: string;
}

interface CursorSdkRun {
  readonly id: string;
  readonly agentId: string;
  stream(): AsyncIterable<unknown>;
  wait(): Promise<CursorSdkRunResult>;
  cancel(): Promise<void>;
}

interface CursorSdkAgentInstance {
  readonly agentId: string;
  send(
    message: string,
    options?: Record<string, unknown>,
  ): Promise<CursorSdkRun>;
  close(): void;
}

interface CursorSdkModule {
  Agent: {
    create(options: Record<string, unknown>): Promise<CursorSdkAgentInstance>;
  };
  Cursor: {
    me?(options?: Record<string, unknown>): Promise<unknown>;
    models?: {
      list(options?: Record<string, unknown>): Promise<unknown[]>;
    };
  };
}

type CursorAuthResolver = () => Promise<string | undefined>;

class CursorSdkAdapter implements ProviderAdapter {
  readonly mode: ProviderMode = "sdk";
  private sdk: CursorSdkModule | null = null;
  private resolveAuth: CursorAuthResolver;

  constructor(resolveAuth: CursorAuthResolver) {
    this.resolveAuth = resolveAuth;
  }

  private async getSdk(): Promise<{
    sdk: CursorSdkModule;
    apiKey: string;
  }> {
    const apiKey = await this.resolveAuth();
    if (!apiKey) {
      throw new Error(
        "Cursor SDK auth is not configured. Set CURSOR_API_KEY in the " +
          "environment, or store it in agent config (e.g. POST /api/config " +
          "{ key: 'CURSOR_API_KEY', value: '...' }).",
      );
    }

    if (this.sdk) return { sdk: this.sdk, apiKey };

    let mod: unknown;
    try {
      mod = await import("@cursor/sdk");
    } catch {
      throw new Error(
        "Failed to load @cursor/sdk. Install it with: bun add @cursor/sdk",
      );
    }

    this.sdk = mod as CursorSdkModule;
    return { sdk: this.sdk, apiKey };
  }

  /**
   * The account's models from Cursor.models.list(). On a free plan the call
   * answers 403 plan_required, and a free plan's local agents refuse every
   * named model ("Model unavailable on Free"), so only Cursor's default model
   * is offered. Returns null when there is no key or the call fails for
   * another reason; the caller then falls back to the static list.
   */
  async listAccountModels(): Promise<AIModelInfo[] | null> {
    try {
      const { sdk, apiKey } = await this.getSdk();
      if (!sdk.Cursor.models?.list) return null;
      const items = await sdk.Cursor.models.list({ apiKey });
      const models = toCursorModelInfos(Array.isArray(items) ? items : []);
      return models.length > 0 ? models : null;
    } catch (err) {
      return isCursorPlanRequired(err) ? freePlanCursorModels() : null;
    }
  }

  private extractText(message: unknown): string {
    // SDKAssistantMessage shape:
    //   { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }, ...] } }
    if (!message || typeof message !== "object") return "";
    const m = message as { type?: string; message?: unknown; text?: string };
    if (m.type === "assistant" && m.message && typeof m.message === "object") {
      const inner = m.message as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const blocks = Array.isArray(inner.content) ? inner.content : [];
      return blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
    }
    return "";
  }

  async sendPrompt(
    prompt: string,
    config: AISessionConfig,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    const { sdk, apiKey } = await this.getSdk();
    const startTime = Date.now();
    const model = resolveCursorModelId(config.model);

    const agentOptions: Record<string, unknown> = {
      apiKey,
      model: { id: model },
      local: {
        cwd: config.workingDirectory || process.cwd(),
      },
    };

    const agent = await sdk.Agent.create(agentOptions);
    let cancelled = false;
    const onAbort = (): void => {
      cancelled = true;
    };
    signal?.addEventListener("abort", onAbort);

    let content = "";
    let failure: CursorRunFailure | null = null;
    try {
      const fullPrompt = config.systemPrompt
        ? `${config.systemPrompt}\n\n${prompt}`
        : prompt;
      const run = await agent.send(fullPrompt);
      for await (const message of run.stream()) {
        if (cancelled) {
          await run.cancel().catch(() => {});
          break;
        }
        failure ??= cursorStreamFailure(message);
        content += this.extractText(message);
      }
      if (!cancelled) {
        failure ??= cursorWaitFailure(await run.wait().catch(() => null));
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      agent.close();
    }

    if (failure) throw cursorRunError(model, failure);

    const durationMs = Date.now() - startTime;
    // Cursor SDK does not surface raw token counts at run-result level today;
    // approximate from character lengths so usage tracking still progresses.
    const inputTokens = Math.ceil(prompt.length / 4);
    const outputTokens = Math.ceil(content.length / 4);

    return {
      content,
      model,
      inputTokens,
      outputTokens,
      durationMs,
      metadata: { provider: PROVIDER_NAME, mode: "sdk" },
    };
  }

  async streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    const { sdk, apiKey } = await this.getSdk();
    const startTime = Date.now();
    const model = resolveCursorModelId(config.model);

    const agentOptions: Record<string, unknown> = {
      apiKey,
      model: { id: model },
      local: {
        cwd: config.workingDirectory || process.cwd(),
      },
    };

    const agent = await sdk.Agent.create(agentOptions);
    let cancelled = false;
    const onAbort = (): void => {
      cancelled = true;
    };
    signal?.addEventListener("abort", onAbort);

    let content = "";
    try {
      const fullPrompt = config.systemPrompt
        ? `${config.systemPrompt}\n\n${prompt}`
        : prompt;
      const run = await agent.send(fullPrompt);
      try {
        let failure: CursorRunFailure | null = null;
        for await (const message of run.stream()) {
          if (cancelled) {
            await run.cancel().catch(() => {});
            break;
          }
          failure ??= cursorStreamFailure(message);
          const text = this.extractText(message);
          if (text) {
            content += text;
            onChunk({ type: "text", content: text });
          }
        }
        if (!cancelled) {
          failure ??= cursorWaitFailure(await run.wait().catch(() => null));
        }
        if (failure) throw cursorRunError(model, failure);
      } catch (err) {
        onChunk({
          type: "error",
          content: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      agent.close();
    }

    onChunk({ type: "done", content: "" });

    const durationMs = Date.now() - startTime;
    const inputTokens = Math.ceil(prompt.length / 4);
    const outputTokens = Math.ceil(content.length / 4);

    return {
      content,
      model,
      inputTokens,
      outputTokens,
      durationMs,
      metadata: { provider: PROVIDER_NAME, mode: "sdk" },
    };
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    try {
      await this.getSdk();
      return {
        ok: true,
        message: `${DISPLAY_NAME} SDK ready (API key configured)`,
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error ? err.message : "SDK initialization failed",
      };
    }
  }
}

// ── CLI Adapter ─────────────────────────────────────────────────────────

class CursorCliAdapter implements ProviderAdapter {
  readonly mode: ProviderMode = "cli";
  private resolveAuth: CursorAuthResolver;

  constructor(resolveAuth: CursorAuthResolver) {
    this.resolveAuth = resolveAuth;
  }

  /**
   * Environment for one CLI process. The API key of the profile that owns
   * this adapter goes in CURSOR_API_KEY (never on the command line), so two
   * profiles of one agent never use each other's Cursor account.
   */
  private async buildEnv(): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === "string") env[k] = v;
    }
    const apiKey = await this.resolveAuth();
    if (apiKey) env["CURSOR_API_KEY"] = apiKey;
    else delete env["CURSOR_API_KEY"];
    return env;
  }

  private buildCliArgs(config: AISessionConfig): string[] {
    const args: string[] = [];
    // "default" (and an empty model) lets cursor-agent use the account's
    // default model; any other id, including the CLI's own "auto", is passed.
    const cliModel = config.model?.trim();
    if (cliModel && cliModel !== DEFAULT_MODEL) {
      args.push("--model", cliModel);
    }
    args.push(...permissionFlags(config.permissionMode));
    // cursor-agent uses `-p`/`--print` for non-interactive prompts.
    args.push("--print");
    // `--trust` answers the workspace-trust question, which a headless run
    // cannot answer: without it every prompt from the app ended with
    // "Workspace Trust Required" (BOFF-25808). It is passed only when the
    // user chose the session's working folder. Without a chosen folder the
    // CLI would run in the agent's own directory, which nobody picked, so it
    // is not trusted on the user's behalf; the CLI then decides itself.
    if (chosenWorkingDirectory(config)) args.push("--trust");
    // No prompt here: it goes on stdin (see sendPrompt). A prompt in the
    // argument list, as `-- <prompt>` before, is readable by every local user
    // in the process list (`ps`, `/proc/<pid>/cmdline`) while the CLI runs,
    // and from the second message on it holds the whole conversation context
    // (BOFF-36239). cursor-agent reads the prompt from stdin when it gets no
    // prompt argument and stdin is not a terminal.
    return args;
  }

  async sendPrompt(
    prompt: string,
    config: AISessionConfig,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    const startTime = Date.now();
    if (signal?.aborted) throw new Error("Request cancelled");
    const finalPrompt = config.systemPrompt
      ? `${config.systemPrompt}\n\n${prompt}`
      : prompt;
    const args = this.buildCliArgs(config);

    const env = await this.buildEnv();
    const proc = Bun.spawn([resolveCursorAgentCmd(), ...args], {
      // The prompt and then end-of-input; never in the argument list, where
      // other local users could read it (BOFF-36239). A prompt that starts
      // with dashes (the conversation context) is no option on stdin either.
      stdin: new TextEncoder().encode(finalPrompt),
      stdout: "pipe",
      stderr: "pipe",
      cwd: chosenWorkingDirectory(config) ?? process.cwd(),
      env,
      timeout: (config.providerConfig?.["timeoutMs"] as number) || 300_000,
    });
    // A cancelled request, an ended session or a stopped plugin aborts the
    // signal: stop the CLI then, so no cursor-agent process keeps running
    // (and possibly editing) after nobody waits for it.
    const onAbort = (): void => {
      proc.kill();
    };
    signal?.addEventListener("abort", onAbort);

    let stdout: string;
    let stderr: string;
    let exitCode: number;
    try {
      stdout = await new Response(proc.stdout).text();
      stderr = await new Response(proc.stderr).text();
      exitCode = await proc.exited;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    const durationMs = Date.now() - startTime;

    if (signal?.aborted) throw new Error("Request cancelled");

    if (exitCode !== 0 && !stdout) {
      throw new Error(
        cursorCliFailureMessage({ exitCode, stdout, stderr }, [
          env["CURSOR_API_KEY"],
        ]),
      );
    }

    // Only stderr: a notice of the CLI, which may carry colour codes.
    const content = stdout.trim() || stripAnsi(stderr).trim();
    // CLI does not provide real token counts; approximate from character lengths
    const inputTokens = Math.ceil(prompt.length / 4);
    const outputTokens = Math.ceil(content.length / 4);
    const model = config.model || DEFAULT_MODEL;

    return {
      content,
      model,
      inputTokens,
      outputTokens,
      durationMs,
      metadata: { exitCode, provider: PROVIDER_NAME, mode: "cli" },
    };
  }

  async streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    if (signal?.aborted) throw new Error("Request cancelled");
    const startTime = Date.now();
    const finalPrompt = config.systemPrompt
      ? `${config.systemPrompt}\n\n${prompt}`
      : prompt;
    // The reply as the CLI writes it: one JSON event per line, the text in
    // small pieces (BOFF-36870). The prompt still goes on stdin.
    const args = [
      ...this.buildCliArgs(config),
      "--output-format",
      "stream-json",
      "--stream-partial-output",
    ];
    const env = await this.buildEnv();
    const proc = Bun.spawn([resolveCursorAgentCmd(), ...args], {
      stdin: new TextEncoder().encode(finalPrompt),
      stdout: "pipe",
      stderr: "pipe",
      cwd: chosenWorkingDirectory(config) ?? process.cwd(),
      env,
      timeout: (config.providerConfig?.["timeoutMs"] as number) || 300_000,
    });
    const onAbort = (): void => {
      proc.kill();
    };
    signal?.addEventListener("abort", onAbort);

    const forwarder = new TrimmedTextForwarder((text) => {
      // Nothing reaches the chat after Stop.
      if (!signal?.aborted) onChunk({ type: "text", content: text });
    });
    const splitter = new LineSplitter();
    const stderrText = new Response(proc.stderr).text();
    let resultText: string | null = null;
    let resultIsError = false;
    let exitCode: number;
    const handle = (lines: string[]): void => {
      for (const line of lines) {
        const event = parseCursorStreamLine(line);
        if (event.kind === "delta") forwarder.push(event.text);
        else if (event.kind === "result") {
          resultText = event.text;
          resultIsError = event.isError;
        }
      }
    };
    try {
      for await (const piece of proc.stdout as ReadableStream<Uint8Array>) {
        if (signal?.aborted) break;
        handle(splitter.push(piece));
      }
      if (!signal?.aborted) handle(splitter.finish());
      exitCode = await proc.exited;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (signal?.aborted) throw new Error("Request cancelled");
    const stderr = await stderrText;
    const durationMs = Date.now() - startTime;

    // An older cursor-agent without these options: answer the old way.
    if (
      exitCode !== 0 &&
      resultText === null &&
      !forwarder.text &&
      /unknown option|unrecognized option|output-format|stream-partial-output/i.test(
        stderr,
      )
    ) {
      const whole = await this.sendPrompt(prompt, config, signal);
      if (whole.content) onChunk({ type: "text", content: whole.content });
      onChunk({ type: "done", content: "" });
      return whole;
    }

    const finalText = (resultText ?? forwarder.text).trim();
    if (resultIsError) {
      // The CLI reports a failed run; its `result` is the reason, not a
      // reply. Shown through the same sanitizer as other failures.
      throw new Error(
        cursorCliFailureMessage(
          { exitCode, stdout: resultText ?? "", stderr },
          [env["CURSOR_API_KEY"]],
        ),
      );
    }
    if (exitCode !== 0 && !finalText) {
      // The event lines on stdout are no message for the user.
      throw new Error(
        cursorCliFailureMessage({ exitCode, stdout: "", stderr }, [
          env["CURSOR_API_KEY"],
        ]),
      );
    }
    // Only stderr: a notice of the CLI, which may carry colour codes.
    const content = finalText || stripAnsi(stderr).trim();
    // Sends what the final reply has beyond the streamed text. The stream
    // pieces add up to the CLI's own `result`, so the saved reply equals it.
    forwarder.finish(content);
    onChunk({ type: "done", content: "" });

    const model = config.model || DEFAULT_MODEL;
    return {
      content,
      model,
      inputTokens: Math.ceil(prompt.length / 4),
      outputTokens: Math.ceil(content.length / 4),
      durationMs,
      metadata: { exitCode, provider: PROVIDER_NAME, mode: "cli" },
    };
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    const check = await checkCliVersion();
    switch (check.state) {
      case "ok":
        return { ok: true, message: `${DISPLAY_NAME} CLI ${check.version}` };
      case "missing":
        return {
          ok: false,
          message: `${DISPLAY_NAME} CLI not installed or not in PATH`,
        };
      case "timeout":
        // Installed, but too slow to answer on a busy machine: that is no
        // reason to call it "not installed" (BOFF-36504). The status tracker
        // of vibe-plugin-ai keeps the last known state for this error.
        throw new StatusCheckTimeoutError(
          `${DISPLAY_NAME} CLI is installed but did not answer \`${CLI_COMMAND} --version\` in time; the agent's machine is busy. Checking again.`,
        );
      case "failed":
        return {
          ok: false,
          message: `${DISPLAY_NAME} CLI not available (exit code ${check.exitCode})`,
        };
    }
  }
}

// ── Provider Implementation ─────────────────────────────────────────────

interface ManagedSession {
  id: string;
  config: AISessionConfig;
  status: AISessionStatus;
  stats: AIUsageStats;
  abortController: AbortController | null;
  files: AIFileAttachment[];
  createdAt: string;
  updatedAt: string;
}

class CursorProvider implements AIAgentProvider {
  readonly name = PROVIDER_NAME;
  private sessions = new Map<string, ManagedSession>();
  private logIngester: LogIngester | null = null;
  private hostServices: HostServices | null = null;
  private logger: BoundLogger | null = null;
  private activeMode: ProviderMode | null = null;
  private adapter: ProviderAdapter | null = null;
  private cachedApiKey: string | undefined;
  private modelCache: { models: AIModelInfo[]; expiresAt: number } | null =
    null;

  setHostServices(hs: HostServices): void {
    this.hostServices = hs;
    this.logger = new BoundLogger(hs.logger, `${PROVIDER_NAME}-provider`);
    const registry = new ProviderRegistry(hs);
    this.logIngester =
      registry.getProvider<LogIngester>("ai", "log-ingester") ?? null;

    // Warm the cache so detectMode() can see DB-stored credentials.
    void Promise.resolve(hs.getConfig?.("CURSOR_API_KEY"))
      .then((apiKey) => {
        const trimmed = apiKey?.trim();
        if (trimmed) this.cachedApiKey = trimmed;
      })
      .catch(() => {});
  }

  /** Ends every session of this profile; one failing session does not stop the rest. */
  async destroyAllSessions(): Promise<void> {
    await Promise.all(
      Array.from(this.sessions.keys()).map((id) =>
        this.destroySession(id).catch(() => {}),
      ),
    );
  }

  /** Drops every per-profile reference so a stopped profile keeps nothing in memory. */
  dispose(): void {
    // A stopped or reloaded plugin ends every running request, so no
    // cursor-agent process outlives it.
    for (const session of this.sessions.values()) {
      session.abortController?.abort();
    }
    this.sessions.clear();
    this.cachedApiKey = undefined;
    this.modelCache = null;
    this.adapter = null;
    this.activeMode = null;
    this.hostServices = null;
    this.logIngester = null;
    this.logger = null;
  }

  getSupportedModes(): ProviderMode[] {
    return [...SUPPORTED_MODES];
  }

  getDisplayName(): string {
    return DISPLAY_NAME;
  }

  getPrereqApiPrefix(): string {
    return API_PREFIX;
  }

  private async resolveAuth(): Promise<string | undefined> {
    const envKey = process.env["CURSOR_API_KEY"]?.trim();
    if (envKey) return envKey;

    if (this.cachedApiKey) return this.cachedApiKey;

    if (this.hostServices?.getConfig) {
      try {
        const apiKey = (
          await this.hostServices.getConfig("CURSOR_API_KEY")
        )?.trim();
        if (apiKey) {
          this.cachedApiKey = apiKey;
          return apiKey;
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  // ── Mode Management ──────────────────────────────────────────────────

  getMode(): ProviderMode {
    if (this.activeMode) return this.activeMode;
    return this.detectMode();
  }

  setMode(mode: ProviderMode): void {
    if (!SUPPORTED_MODES.includes(mode)) {
      throw new Error(`${DISPLAY_NAME} does not support ${mode} mode`);
    }
    this.activeMode = mode;
    this.adapter = null; // Force re-creation on next use
    this.modelCache = null;
    this.log("info", `Mode explicitly set to: ${mode}`);
  }

  private detectMode(): ProviderMode {
    if (process.env["CURSOR_API_KEY"]?.trim() || this.cachedApiKey) {
      return "sdk";
    }

    try {
      // Cross-platform binary discovery via Bun.which (handles PATHEXT on Windows).
      if (Bun.which(CLI_COMMAND, { PATH: process.env.PATH })) return "cli";
    } catch {
      // CLI not found
    }

    // Default to SDK mode; healthCheck will report the actual failure
    return "sdk";
  }

  private getAdapter(): ProviderAdapter {
    if (this.adapter) return this.adapter;

    const mode = this.getMode();
    this.adapter =
      mode === "sdk"
        ? new CursorSdkAdapter(() => this.resolveAuth())
        : new CursorCliAdapter(() => this.resolveAuth());
    this.activeMode = mode;
    this.log("info", `Adapter initialized in ${mode} mode`);
    return this.adapter;
  }

  // ── Session Management ───────────────────────────────────────────────

  async createSession(config: AISessionConfig): Promise<AISession> {
    const id =
      (config.providerConfig?.["sessionId"] as string) || crypto.randomUUID();
    const now = new Date().toISOString();

    // If session already exists in memory, return it
    const existing = this.sessions.get(id);
    if (existing) {
      existing.status = "active";
      existing.updatedAt = now;
      return this.toAISession(existing);
    }

    const session: ManagedSession = {
      id,
      config,
      status: "active",
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      },
      abortController: null,
      files: [],
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(id, session);
    this.log("info", `Session created: ${id} (${config.name})`);

    return this.toAISession(session);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse> {
    const session = this.getSession(sessionId);
    session.status = "processing";
    session.updatedAt = new Date().toISOString();

    const abortController = new AbortController();
    session.abortController = abortController;

    const fullPrompt = this.buildFullPrompt(prompt, context, session.files);

    this.logIngester?.append({
      sessionId,
      type: "input",
      content: prompt,
    });

    try {
      const adapter = this.getAdapter();
      const result = await adapter.sendPrompt(
        fullPrompt,
        session.config,
        abortController.signal,
      );

      this.updateSessionStats(session, result.inputTokens, result.outputTokens);

      this.logIngester?.append({
        sessionId,
        type: "output",
        content: result.content,
        tokenCount: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      });

      return {
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      session.status = "error";
      session.updatedAt = new Date().toISOString();

      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({
        sessionId,
        type: "error",
        content: errorMsg,
      });

      throw err;
    } finally {
      // Only this request's controller: a newer request keeps its own.
      if (session.abortController === abortController)
        session.abortController = null;
    }
  }

  async streamPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse> {
    const session = this.getSession(sessionId);
    session.status = "processing";
    session.updatedAt = new Date().toISOString();

    const abortController = new AbortController();
    session.abortController = abortController;

    const fullPrompt = this.buildFullPrompt(prompt, context, session.files);

    this.logIngester?.append({
      sessionId,
      type: "input",
      content: prompt,
    });

    try {
      const adapter = this.getAdapter();
      const chunkHandler = onChunk ?? ((_c: AIStreamChunk) => {});

      const result = await adapter.streamPrompt(
        fullPrompt,
        session.config,
        chunkHandler,
        abortController.signal,
      );

      this.updateSessionStats(session, result.inputTokens, result.outputTokens);

      this.logIngester?.append({
        sessionId,
        type: "output",
        content: result.content,
        tokenCount: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      });

      return {
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      session.status = "error";
      session.updatedAt = new Date().toISOString();

      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({
        sessionId,
        type: "error",
        content: errorMsg,
      });

      throw err;
    } finally {
      // Only this request's controller: a newer request keeps its own.
      if (session.abortController === abortController)
        session.abortController = null;
    }
  }

  // ── Extended Methods ─────────────────────────────────────────────────

  async listModels(): Promise<AIModelInfo[]> {
    if (this.modelCache && this.modelCache.expiresAt > Date.now()) {
      return this.modelCache.models.map((m) => ({ ...m }));
    }
    let models: AIModelInfo[] | null = null;
    if (this.getMode() === "sdk" && (await this.resolveAuth())) {
      const adapter = this.getAdapter();
      if (adapter instanceof CursorSdkAdapter) {
        models = await adapter.listAccountModels();
      }
    }
    if (!models) return CURSOR_MODELS.map((m) => ({ ...m }));
    this.modelCache = { models, expiresAt: Date.now() + MODEL_LIST_TTL_MS };
    return models.map((m) => ({ ...m }));
  }

  async cancelRequest(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    if (session.abortController) {
      session.abortController.abort();
      session.abortController = null;
      session.status = "active";
      session.updatedAt = new Date().toISOString();
      this.log("info", `Request cancelled for session: ${sessionId}`);
    }
  }

  getCapabilities(): AIProviderCapabilities {
    const mode = this.getMode();
    return {
      // SDK runs stream their events; CLI runs read the stream-json output
      // of cursor-agent (BOFF-36870).
      streaming: true,
      // Attached files are added to the prompt as text, so no image input.
      vision: false,
      fileAttachments: true,
      // The local Cursor agent runs its own file and shell tools in the
      // session's working directory.
      toolUse: mode === "sdk",
      // MCP servers are not passed to the agent by this plugin.
      mcpSupport: false,
      voiceMode: false,
      cancelSupport: mode === "sdk",
      modelListing: true,
    };
  }

  async attachFiles(
    sessionId: string,
    files: AIFileAttachment[],
  ): Promise<void> {
    const session = this.getSession(sessionId);
    session.files.push(...files);
    session.updatedAt = new Date().toISOString();
    this.log(
      "debug",
      `Attached ${files.length} file(s) to session ${sessionId}`,
    );
  }

  // ── Standard Methods ─────────────────────────────────────────────────

  async getSessionLogs(
    _sessionId: string,
    _filter?: AILogFilter,
  ): Promise<AILog[]> {
    return [];
  }

  async getUsageStats(sessionId: string): Promise<AIUsageStats> {
    const session = this.sessions.get(sessionId);
    return (
      session?.stats ?? {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      }
    );
  }

  async configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void> {
    const session = this.getSession(sessionId);
    Object.assign(session.config, config);
    session.updatedAt = new Date().toISOString();
  }

  async destroySession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      if (session.abortController) {
        session.abortController.abort();
        session.abortController = null;
      }
      session.status = "terminated";
      session.files = [];
      session.updatedAt = new Date().toISOString();
      this.log("info", `Session terminated: ${sessionId}`);
    }
  }

  async listSessions(): Promise<AISession[]> {
    return Array.from(this.sessions.values()).map((s) => this.toAISession(s));
  }

  async getSessionStatus(sessionId: string): Promise<AISessionStatus> {
    return this.sessions.get(sessionId)?.status ?? "terminated";
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    const adapter = this.getAdapter();
    return adapter.healthCheck();
  }

  // ── `vibe ai run` / `vibe ai sdk` integration ────────────────────────

  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null {
    const env: Record<string, string> = {};
    const apiKey = process.env["CURSOR_API_KEY"]?.trim() || this.cachedApiKey;
    if (apiKey) env["CURSOR_API_KEY"] = apiKey;
    return { binary: CLI_COMMAND, env };
  }

  async sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }> {
    const adapter = new CursorSdkAdapter(() => this.resolveAuth());
    const config: AISessionConfig = {
      name: "vibe-ai-sdk",
      agentType: PROVIDER_NAME,
      model: opts.model ?? DEFAULT_MODEL,
      maxTokens: opts.maxTokens,
      providerConfig: opts.extras,
    };
    const result = await adapter.sendPrompt(opts.prompt, config);
    return {
      text: result.content,
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      },
    };
  }

  // ── Private Helpers ──────────────────────────────────────────────────

  private getSession(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");
    return session;
  }

  private buildFullPrompt(
    prompt: string,
    context?: AIContext[],
    files?: AIFileAttachment[],
  ): string {
    let fullPrompt = prompt;

    if (context && context.length > 0) {
      const contextStr = context
        .map((c) => `--- Context (${c.type}): ---\n${c.content}`)
        .join("\n\n");
      fullPrompt = `${prompt}\n\n${contextStr}`;
    }

    if (files && files.length > 0) {
      const fileStr = files
        .map((f) => {
          const textContent =
            typeof f.content === "string"
              ? f.content
              : f.content.toString("utf-8");
          return `--- File: ${f.filename} (${f.mimeType}, ${f.size} bytes) ---\n${textContent}`;
        })
        .join("\n\n");
      fullPrompt = `${fullPrompt}\n\n${fileStr}`;
    }

    return fullPrompt;
  }

  private updateSessionStats(
    session: ManagedSession,
    inputTokens: number,
    outputTokens: number,
  ): void {
    const model = session.config.model || DEFAULT_MODEL;
    const modelInfo = CURSOR_MODELS.find((m) => m.id === model);

    session.stats.inputTokens += inputTokens;
    session.stats.outputTokens += outputTokens;
    session.stats.requestCount += 1;

    if (modelInfo) {
      const cost =
        (inputTokens / 1_000_000) * modelInfo.inputPricePerMToken +
        (outputTokens / 1_000_000) * modelInfo.outputPricePerMToken;
      session.stats.estimatedCostUsd += cost;
    }

    if (!session.stats.modelBreakdown) {
      session.stats.modelBreakdown = {};
    }
    const breakdown = session.stats.modelBreakdown[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: 0,
    };
    breakdown.inputTokens += inputTokens;
    breakdown.outputTokens += outputTokens;
    breakdown.requestCount += 1;
    session.stats.modelBreakdown[model] = breakdown;

    session.status = "active";
    session.updatedAt = new Date().toISOString();
  }

  private toAISession(s: ManagedSession): AISession {
    return {
      id: s.id,
      name: s.config.name,
      status: s.status,
      agentType: s.config.agentType,
      provider: PROVIDER_NAME,
      config: s.config,
      stats: s.stats,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private log(level: "info" | "error" | "debug", msg: string): void {
    this.logger?.[level](msg);
  }
}

// ── Plugin Export ────────────────────────────────────────────────────────

/**
 * Error of a status check that ran out of time. vibe-plugin-ai's status
 * tracker keeps the provider's last known state for it, or shows it as
 * "checking", instead of "not installed" (BOFF-36504).
 */
export class StatusCheckTimeoutError extends Error {
  readonly code = "STATUS_CHECK_TIMEOUT";
  constructor(message: string) {
    super(message);
    this.name = "StatusCheckTimeoutError";
  }
}

/** First and second time limit of `cursor-agent --version`. */
export const VERSION_TIMEOUTS_MS = [8_000, 30_000] as const;

export type CliVersionCheck =
  | { state: "ok"; version: string }
  | { state: "missing" }
  | { state: "timeout" }
  | { state: "failed"; exitCode: number | null };

/** The last version a binary answered, by path and modification time. */
const lastGoodVersion = new Map<string, { mtimeMs: number; version: string }>();

/** Forget remembered versions (after an install, and in tests). */
export function clearCliVersionCache(): void {
  lastGoodVersion.clear();
}

function binaryPath(): string | null {
  const cmd = resolveCursorAgentCmd();
  if (existsSync(cmd)) return cmd;
  const found =
    typeof Bun !== "undefined" && typeof Bun.which === "function"
      ? Bun.which(cmd, { PATH: process.env.PATH })
      : null;
  return found && existsSync(found) ? found : null;
}

async function runVersion(
  bin: string,
  timeoutMs: number,
): Promise<{ exitCode: number | null; stdout: string; timedOut: boolean }> {
  const proc = Bun.spawn([bin, "--version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const output = new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  clearTimeout(timer);
  if (timedOut && exitCode !== 0) {
    // A child of a shell wrapper can keep the pipe open after the kill;
    // nobody waits for its output.
    void output.catch(() => undefined);
    return { exitCode, stdout: "", timedOut: true };
  }
  // A clean exit closes the pipe at once, unless a grandchild still holds it.
  const stdout = await Promise.race([output, Bun.sleep(1_000).then(() => "")]);
  return { exitCode, stdout, timedOut: false };
}

/**
 * `cursor-agent --version` without blocking the agent's event loop. It used
 * to run with `Bun.spawnSync` and a 5 s limit, which held the whole agent for
 * up to 5 s and reported a CLI that answers in 7 s on a busy machine as "not
 * installed" (BOFF-36504). Now it runs asynchronously, a timeout is tried
 * once more with a longer limit, and a binary that answered before and has
 * not changed keeps its version when a later check only runs out of time.
 */
export async function checkCliVersion(
  timeoutsMs: readonly number[] = VERSION_TIMEOUTS_MS,
): Promise<CliVersionCheck> {
  const bin = binaryPath();
  if (!bin) return { state: "missing" };
  let mtimeMs: number;
  try {
    mtimeMs = statSync(bin).mtimeMs;
  } catch {
    return { state: "missing" };
  }
  let last: { exitCode: number | null; stdout: string; timedOut: boolean } = {
    exitCode: null,
    stdout: "",
    timedOut: true,
  };
  for (const timeoutMs of timeoutsMs) {
    try {
      last = await runVersion(bin, timeoutMs);
    } catch {
      return { state: "missing" };
    }
    if (!last.timedOut) break;
  }
  if (last.exitCode === 0) {
    const version = last.stdout.trim() || "installed";
    lastGoodVersion.set(bin, { mtimeMs, version });
    return { state: "ok", version };
  }
  if (last.timedOut) {
    const known = lastGoodVersion.get(bin);
    if (known && known.mtimeMs === mtimeMs) {
      return { state: "ok", version: known.version };
    }
    return { state: "timeout" };
  }
  return { state: "failed", exitCode: last.exitCode };
}

async function getCliVersion(): Promise<string | null> {
  const check = await checkCliVersion();
  return check.state === "ok" ? check.version : null;
}

function createPrereqsRoutes() {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", async () => {
      const version = await getCliVersion();
      return {
        satisfied: Boolean(version),
        missing: version
          ? []
          : [
              {
                name: CLI_COMMAND,
                kind: "binary" as const,
                requiresSudo: false,
                description: `${DISPLAY_NAME} CLI for CLI mode`,
              },
            ],
      };
    })
    .post("/install", async () => {
      if (await getCliVersion()) {
        return {
          ok: true,
          installed: [CLI_COMMAND],
          pendingSudo: [],
          errors: [],
        };
      }

      const installCommand =
        process.platform === "win32"
          ? CLI_INSTALL_COMMAND_WINDOWS
          : CLI_INSTALL_COMMAND_POSIX;
      const proc = Bun.spawnSync(installCommand, {
        timeout: 180_000,
        stdout: "pipe",
        stderr: "pipe",
      });
      clearCliVersionCache();
      if (proc.exitCode === 0 && (await getCliVersion())) {
        return {
          ok: true,
          installed: [CLI_COMMAND],
          pendingSudo: [],
          errors: [],
        };
      }
      return {
        ok: false,
        installed: [],
        pendingSudo: [],
        errors: [
          {
            name: CLI_COMMAND,
            message:
              `${proc.stderr.toString().trim() || `${DISPLAY_NAME} CLI installer exited with code ${proc.exitCode}`}. ` +
              `Install it by hand with \`${installCommand.slice(-1)[0]}\` ` +
              `(see ${CLI_DOCS_URL}), then retry.`,
          },
        ],
      };
    });
}

const PLUGIN_NAME = "cursor";

/** The version in package.json, so `vibe plugin list` shows the released version (BOFF-25807). */
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

type CursorVibePlugin = VibePlugin & {
  providers?: { ai?: AIAgentProvider };
};

/**
 * One provider per profile: each profile gets its own sessions, cached
 * credentials, adapter and lifecycle, and stopping one profile leaves the
 * others running (BOFF-25808, the same fix as BOFF-17650 for the other
 * providers).
 */
export const createPlugin = (_ctx: ProfileContext): CursorVibePlugin => {
  const provider = new CursorProvider();

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.provider.ready",
    onInit: (hostServices: HostServices) => {
      provider.setHostServices(hostServices);
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, hostServices).emit(
        "ai.provider.ready",
        { provider: PLUGIN_NAME },
      );
    },
    onShutdown: async () => {
      await provider.destroyAllSessions();
      provider.dispose();
    },
  });

  return {
    capabilities: {
      secrets: "read",
      subprocess: true,
      gateway: false,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Cursor AI agent provider for VibeControls (dual-mode: SDK + CLI)",
    tags: ["provider", "integration"],
    apiPrefix: API_PREFIX,
    prerequisites: [
      {
        name: CLI_COMMAND,
        kind: "binary",
        requiresSudo: false,
      },
    ],
    providers: { ai: provider },
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
};
