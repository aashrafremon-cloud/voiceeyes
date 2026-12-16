import { describe, expect, it } from "vitest";
import { hasExactFdaNameMatch } from "./fda-label-match";

describe("FDA medication-name matching", () => {
  it("accepts an exact generic or brand name while ignoring case and punctuation", () => {
    expect(hasExactFdaNameMatch("Acetaminophen", { generic_name: ["acetaminophen"] })).toBe(true);
    expect(hasExactFdaNameMatch("Tylenol Extra-Strength", { brand_name: ["TYLENOL EXTRA STRENGTH"] })).toBe(true);
  });

  it("rejects substring matches to combination medicines", () => {
    expect(hasExactFdaNameMatch("amoxicillin", { generic_name: ["amoxicillin and clavulanate potassium"] })).toBe(false);
  });

  it("rejects short or non-English text that cannot exactly identify an FDA name", () => {
    expect(hasExactFdaNameMatch("AB", { brand_name: ["AB"] })).toBe(false);
    expect(hasExactFdaNameMatch("باراسيتامول", { generic_name: ["acetaminophen"] })).toBe(false);
  });
});
