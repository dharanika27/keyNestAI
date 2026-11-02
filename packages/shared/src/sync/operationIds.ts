/**
 * Stable operation IDs. The format is the one already written by the IndexedDB
 * repository (`upsert:<vault>:<record>:<version>` and `delete:…`). A
 * record's version is part of the ID, so a changed intent always produces a
 * new ID: an operation ID is never reused for different content.
 */
export function upsertOperationId(vaultId: string, recordId: string, recordVersion: number): string {
  return `upsert:${vaultId}:${recordId}:${recordVersion}`;
}

export function deleteOperationId(vaultId: string, recordId: string, recordVersion: number): string {
  return `delete:${vaultId}:${recordId}:${recordVersion}`;
}
