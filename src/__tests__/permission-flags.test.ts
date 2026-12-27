import { describe, expect, it } from "bun:test";

const { permissionFlags } = await import("../index.js");

describe("cursor permissionFlags", () => {
  it("fullAuto → --force (auto-approve all tools)", () => {
    expect(permissionFlags("fullAuto")).toEqual(["--force"]);
  });

  it("plan → read-only plan mode (print mode alone may edit)", () => {
    expect(permissionFlags("plan")).toEqual(["--mode", "plan"]);
  });

  it("acceptEdits → no flag", () => {
    expect(permissionFlags("acceptEdits")).toEqual([]);
  });

  it("undefined / unknown → acceptEdits (no --force)", () => {
    expect(permissionFlags(undefined)).toEqual([]);
    expect(permissionFlags("bogus" as never)).toEqual([]);
  });
});
