import { describe, expect, it } from "vitest";
import { globToRegExp, resolveArea, thresholdFor } from "../src/config.js";
import { testConfig } from "./helpers.js";

describe("thresholds", () => {
  it("follows λ / (1 + λ)", () => {
    expect(thresholdFor(testConfig, "low")).toBe(0.5);
    expect(thresholdFor(testConfig, "medium")).toBe(0.8);
    expect(thresholdFor(testConfig, "high")).toBeCloseTo(0.952, 3);
    expect(thresholdFor(testConfig, "critical")).toBeNull();
  });
});

describe("areas", () => {
  it("matches globs", () => {
    expect(globToRegExp("art/**").test("art/sprites/duck.png")).toBe(true);
    expect(globToRegExp("src/**/*.ts").test("src/a.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });

  it("resolves by name, then path, then default", () => {
    expect(resolveArea(testConfig, "art").name).toBe("art");
    expect(resolveArea(testConfig, undefined, ["./src/ui/shop.tsx"]).name).toBe("ui");
    expect(resolveArea(testConfig, undefined, ["README.md"]).name).toBe("general");
    expect(() => resolveArea(testConfig, "nope")).toThrow(/Unknown area/);
  });
});
