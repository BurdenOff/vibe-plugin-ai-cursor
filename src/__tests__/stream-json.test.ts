import { describe, expect, it } from "bun:test";
import {
  LineSplitter,
  parseCursorStreamLine,
  TrimmedTextForwarder,
} from "../stream-json.js";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("LineSplitter (BOFF-36870)", () => {
  it("cuts lines only at a newline and keeps split characters whole", () => {
    const splitter = new LineSplitter();
    const all = bytes('{"a":"\u00e9\u{1F600}"}\n{"b":1}\r\n\n{"c":');
    const lines: string[] = [];
    // One byte at a time: every UTF-8 sequence and every line is split.
    for (const byte of all) lines.push(...splitter.push(Uint8Array.of(byte)));
    expect(lines).toEqual(['{"a":"\u00e9\u{1F600}"}', '{"b":1}']);
    lines.push(...splitter.push(bytes("2}")));
    expect(splitter.finish()).toEqual(['{"c":2}']);
  });

  it("returns nothing more at the end when the last line was complete", () => {
    const splitter = new LineSplitter();
    expect(splitter.push(bytes("x\n"))).toEqual(["x"]);
    expect(splitter.finish()).toEqual([]);
  });
});

describe("parseCursorStreamLine (BOFF-36870)", () => {
  const assistant = (extra: string, text: string): string =>
    `{"type":"assistant"${extra},"message":{"role":"assistant","content":[{"type":"text","text":${JSON.stringify(text)}},{"type":"image"}]}}`;

  it("reads partial text, skips the whole-segment repeats", () => {
    expect(parseCursorStreamLine(assistant(',"timestamp_ms":1', "Hi"))).toEqual(
      { kind: "delta", text: "Hi" },
    );
    expect(
      parseCursorStreamLine(
        assistant(',"timestamp_ms":1,"model_call_id":"m"', "Hi there"),
      ),
    ).toEqual({ kind: "other" });
    expect(parseCursorStreamLine(assistant("", "Hi there"))).toEqual({
      kind: "other",
    });
    expect(parseCursorStreamLine(assistant(',"timestamp_ms":1', ""))).toEqual({
      kind: "other",
    });
  });

  it("reads the result and ignores other lines", () => {
    expect(
      parseCursorStreamLine('{"type":"result","is_error":true,"result":"no"}'),
    ).toEqual({ kind: "result", text: "no", isError: true });
    expect(parseCursorStreamLine('{"type":"result"}')).toEqual({
      kind: "result",
      text: "",
      isError: false,
    });
    expect(parseCursorStreamLine("not json")).toEqual({ kind: "other" });
    expect(parseCursorStreamLine("[1]")).toEqual({ kind: "other" });
    expect(parseCursorStreamLine('{"type":"thinking","text":"x"}')).toEqual({
      kind: "other",
    });
    expect(
      parseCursorStreamLine('{"type":"assistant","timestamp_ms":1}'),
    ).toEqual({ kind: "other" });
  });
});

describe("TrimmedTextForwarder (BOFF-36870)", () => {
  it("holds back outer white space so the pieces add up to the trimmed reply", () => {
    const sent: string[] = [];
    const forwarder = new TrimmedTextForwarder((t) => sent.push(t));
    for (const piece of ["\n  ", "Hello", " ", "\n", "world", "  \n"]) {
      forwarder.push(piece);
    }
    expect(sent).toEqual(["Hello", " \nworld"]);
    expect(forwarder.finish("Hello \nworld!")).toBe(true);
    expect(sent.join("")).toBe("Hello \nworld!");
    expect(forwarder.text).toBe("Hello \nworld!");
  });

  it("sends nothing more when the final reply does not start with the streamed text", () => {
    const sent: string[] = [];
    const forwarder = new TrimmedTextForwarder((t) => sent.push(t));
    forwarder.push("abc");
    expect(forwarder.finish("xyz")).toBe(false);
    expect(sent).toEqual(["abc"]);
  });
});
