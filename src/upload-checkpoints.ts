export type UploadPartCheckpoint = { sha256: string; size: number; etag: string | null };
export type UploadCheckpoint = {
  assetId: string;
  uploadId: string;
  projectId: string;
  filename: string;
  size: number;
  lastModified: number;
  mimeType: string;
  chunkSize: number;
  totalParts: number;
  parts: Record<string, UploadPartCheckpoint>;
  createdAt: number;
  updatedAt: number;
};

const DB_NAME = "reelforge-upload-checkpoints";
const STORE_NAME = "uploads";
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: "assetId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open local upload checkpoints."));
  });
  return dbPromise;
}

export async function listUploadCheckpoints(): Promise<UploadCheckpoint[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve((request.result as UploadCheckpoint[]).sort((a,b)=>b.updatedAt-a.updatedAt));
    request.onerror = () => reject(request.error || new Error("Could not read upload checkpoints."));
  });
}

export async function saveUploadCheckpoint(checkpoint: UploadCheckpoint): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const request = db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).put(checkpoint);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error || new Error("Could not save upload checkpoint."));
  });
}

export async function removeUploadCheckpoint(assetId: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const request = db.transaction(STORE_NAME, "readwrite").objectStore(STORE_NAME).delete(assetId);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error || new Error("Could not remove upload checkpoint."));
  });
}

export async function hashUploadChunk(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function requestPersistentStorage(): Promise<void> {
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
  } catch {
    // Browser storage persistence is best-effort; IndexedDB remains the checkpoint store.
  }
}
