import { describe, expect, it } from "vitest";
import { decodeBase64, encodeBase64 } from "../base64.js";

describe("decodeBase64", () => {
  it("round-trips every length modulo three with the encoder", () => {
    for (let length = 0; length <= 64; length++) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + 11) & 0xff);
      expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
    }
  });

  it("decodes known vectors", () => {
    expect(decodeBase64("")).toEqual(new Uint8Array());
    expect(decodeBase64("AQIDBA==")).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(decodeBase64("AQI=")).toEqual(new Uint8Array([1, 2]));
    expect(decodeBase64("AQID")).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("refuses text whose length is not a multiple of four", () => {
    expect(() => decodeBase64("AQI")).toThrow(RangeError);
  });

  it("refuses characters outside the alphabet", () => {
    expect(() => decodeBase64("AQ!D")).toThrow(RangeError);
    expect(() => decodeBase64("AQ I")).toThrow(RangeError);
  });

  it("refuses padding that is not at the end", () => {
    expect(() => decodeBase64("AQ==AQID")).toThrow(RangeError);
    expect(() => decodeBase64("A===")).toThrow(RangeError);
  });

  it("refuses non-canonical trailing bits, so each accepted string re-encodes to itself", () => {
    // "AR==" decodes to the same byte as "AQ==" but is not the canonical form.
    expect(() => decodeBase64("AR==")).toThrow(RangeError);
    expect(() => decodeBase64("AAB=")).toThrow(RangeError);
    expect(decodeBase64("AQ==")).toEqual(new Uint8Array([1]));
  });
});
