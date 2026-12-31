/**
 * Reading `cursor-agent --print --output-format stream-json
 * --stream-partial-output` (BOFF-36870).
 *
 * The CLI writes one JSON event per line while it works. With partial output
 * on, the reply text arrives as many small `assistant` events (each carries
 * `timestamp_ms`), and every finished segment of the reply (before a tool
 * call, and at the end) is repeated once as a whole `assistant` event, which
 * carries a `model_call_id` or no `timestamp_ms`. The run ends with a
 * `result` event whose `result` field is the whole reply.
 *
 * Bytes from a pipe can end in the middle of a line or of a UTF-8 character,
 * so lines are cut only at a newline and decoded with a streaming decoder.
 */

/** Splits a byte stream into complete text lines. */
export class LineSplitter {
  private readonly decoder = new TextDecoder();
  private pending = "";

  /** The complete lines in this piece; a trailing part waits for more. */
  push(bytes: Uint8Array): string[] {
    this.pending += this.decoder.decode(bytes, { stream: true });
    return this.takeLines();
  }

  /** The rest after the stream ended (a last line without newline). */
  finish(): string[] {
    this.pending += this.decoder.decode();
    const lines = this.takeLines();
    const rest = this.pending;
    this.pending = "";
    if (rest.trim()) lines.push(rest);
    return lines;
  }

  private takeLines(): string[] {
    const lines: string[] = [];
    let index = this.pending.indexOf("\n");
    while (index !== -1) {
      const line = this.pending.slice(0, index).replace(/\r$/, "");
      if (line.trim()) lines.push(line);
      this.pending = this.pending.slice(index + 1);
      index = this.pending.indexOf("\n");
    }
    return lines;
  }
}

export type CursorStreamEvent =
  | { kind: "delta"; text: string }
  | { kind: "result"; text: string; isError: boolean }
  | { kind: "other" };

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function assistantText(event: Record<string, unknown>): string {
  const content = record(event["message"])?.["content"];
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const item of content) {
    const part = record(item);
    if (part?.["type"] === "text" && typeof part["text"] === "string") {
      text += part["text"];
    }
  }
  return text;
}

/** One stream-json line as a text delta, the final result, or neither. */
export function parseCursorStreamLine(line: string): CursorStreamEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // A notice of the CLI that is not JSON is no part of the reply.
    return { kind: "other" };
  }
  const event = record(parsed);
  if (!event) return { kind: "other" };
  if (event["type"] === "result") {
    const text = typeof event["result"] === "string" ? event["result"] : "";
    return { kind: "result", text, isError: event["is_error"] === true };
  }
  if (event["type"] !== "assistant") return { kind: "other" };
  // The whole-segment repeat would show the segment twice.
  const isDelta =
    typeof event["timestamp_ms"] === "number" &&
    event["model_call_id"] === undefined;
  if (!isDelta) return { kind: "other" };
  const text = assistantText(event);
  return text ? { kind: "delta", text } : { kind: "other" };
}

/**
 * Forwards streamed text so that everything sent adds up to the final reply,
 * which is trimmed: leading and trailing white space is held back until text
 * follows it, and `finish` sends whatever the final reply has beyond what was
 * sent. The chat saves the sent pieces as the reply, so they must match it.
 */
export class TrimmedTextForwarder {
  private raw = "";
  private sent = "";

  constructor(private readonly emit: (text: string) => void) {}

  push(delta: string): void {
    this.raw += delta;
    const visible = this.raw.trimStart().replace(/\s+$/u, "");
    if (visible.length > this.sent.length && visible.startsWith(this.sent)) {
      this.emit(visible.slice(this.sent.length));
      this.sent = visible;
    }
  }

  /** Text sent so far. */
  get text(): string {
    return this.sent;
  }

  /**
   * Send the part of the final reply that is still missing. False when the
   * sent text is not the start of the final reply (nothing more is sent).
   */
  finish(finalText: string): boolean {
    if (!finalText.startsWith(this.sent)) return false;
    const rest = finalText.slice(this.sent.length);
    if (rest) this.emit(rest);
    this.sent = finalText;
    return true;
  }
}
