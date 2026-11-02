import { describe, expect, it } from "vitest";
import { encodeBase64, encodedBase64Length } from "../base64.js";
import { deriveBaseVersion, serverRecordVersion } from "../entry.js";
import { deleteOperationId, upsertOperationId } from "../operationIds.js";

describe("encodeBase64", () => {
  it("matches the RFC 4648 test vectors", () => {
    const vectors: [string, string][] = [
      ["", ""],
      ["f", "Zg=="],
      ["fo", "Zm8="],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg=="],
      ["fooba", "Zm9vYmE="],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [plain, encoded] of vectors) {
      expect(encodeBase64(new TextEncoder().encode(plain))).toBe(encoded);
    }
  });

  it("agrees with Node's canonical encoder for every length from 0 to 64 bytes", () => {
    for (let length = 0; length <= 64; length++) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + 11) & 0xff);
      expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    }
  });

  it("produces the length reported by encodedBase64Length", () => {
    for (let length = 0; length <= 40; length++) {
      expect(encodeBase64(new Uint8Array(length)).length).toBe(encodedBase64Length(length));
    }
  });
});

describe("operation IDs", () => {
  it("use exactly the format already written by the IndexedDB repository", () => {
    const vault = "0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a";
    const record = "7d2c1f0a-9e8b-4c3d-a1f2-3b4c5d6e7f80";
    expect(upsertOperationId(vault, record, 3)).toBe(`upsert:${vault}:${record}:3`);
    expect(deleteOperationId(vault, record, 3)).toBe(`delete:${vault}:${record}:3`);
  });

  it("change whenever the version changes, so an ID never carries different intent", () => {
    const vault = "0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a";
    const record = "7d2c1f0a-9e8b-4c3d-a1f2-3b4c5d6e7f80";
    expect(upsertOperationId(vault, record, 2)).not.toBe(upsertOperationId(vault, record, 3));
    expect(upsertOperationId(vault, record, 2)).not.toBe(deleteOperationId(vault, record, 2));
  });
});

describe("base versions", () => {
  it("creates have no base and the server assigns version 1", () => {
    expect(deriveBaseVersion("upsert", 1)).toBeNull();
    expect(serverRecordVersion("upsert", 1)).toBe(1);
  });

  it("an update of version n is based on n − 1 and the server assigns n", () => {
    expect(deriveBaseVersion("upsert", 4)).toBe(3);
    expect(serverRecordVersion("upsert", 4)).toBe(4);
  });

  it("a delete of version n is based on n and the server assigns n + 1", () => {
    expect(deriveBaseVersion("delete", 4)).toBe(4);
    expect(serverRecordVersion("delete", 4)).toBe(5);
  });
});
