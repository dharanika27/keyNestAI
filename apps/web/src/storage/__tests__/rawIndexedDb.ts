/**
 * Test-only helpers that talk to IndexedDB directly, so fixtures can be built
 * at historical schema versions. Production code never imports this module.
 */

export function uniqueDbName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random()}`
}

export function openRaw(
  name: string,
  version?: number,
  upgrade?: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version)
    request.onupgradeneeded = () => upgrade?.(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Creates the exact V2 schema shipped before this milestone. */
export function createV2Stores(db: IDBDatabase): void {
  db.createObjectStore('vaultMetadata', { keyPath: 'vaultId' })
  const records = db.createObjectStore('records', { keyPath: ['vaultId', 'id'] })
  records.createIndex('byVaultId', 'vaultId')
  db.createObjectStore('syncOutbox', { keyPath: 'operationId' })
  db.createObjectStore('syncState', { keyPath: 'vaultId' })
  db.createObjectStore('conflictRecords', { keyPath: 'conflictId' })
  db.createObjectStore('tombstones', { keyPath: ['vaultId', 'recordId'] })
}

/** Creates the exact V1 schema: vault metadata and records only. */
export function createV1Stores(db: IDBDatabase): void {
  db.createObjectStore('vaultMetadata', { keyPath: 'vaultId' })
  const records = db.createObjectStore('records', { keyPath: ['vaultId', 'id'] })
  records.createIndex('byVaultId', 'vaultId')
}

export function putRows(db: IDBDatabase, storeName: string, rows: readonly unknown[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite')
    const store = tx.objectStore(storeName)
    for (const row of rows) store.put(row)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'))
  })
}

export function readAll(db: IDBDatabase, storeName: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(storeName, 'readonly').objectStore(storeName).getAll()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Deterministic RFC 4122 v4-shaped UUID for a short label. The sync planner requires UUID identifiers. */
export function uuidFor(label: string): string {
  const hex = Array.from(label, (char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('')
  return `00000000-0000-4000-8000-${hex.padStart(12, '0')}`
}
