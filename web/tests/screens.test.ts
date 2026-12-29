import { describe, expect, it } from "bun:test";
import { HOME_SCREEN, screenForHash, stackForHash } from "../src/lib/screens";

describe("screenForHash", () => {
  it("names a tab by its own route", () => {
    expect(screenForHash("#/trips")).toEqual({ kind: "tab", tab: "trips" });
  });

  it("does not take an inherited object key for a tab", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(screenForHash(`#/${name}`)).toBeNull();
      expect(stackForHash(`#/${name}`)).toEqual([HOME_SCREEN]);
    }
  });
});
