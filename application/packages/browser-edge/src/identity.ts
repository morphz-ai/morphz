import {
  browserEdgeBinding,
  type BrowserEdgeBinding,
} from "../../core/src/execution-files.js";

export function hex(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function supportsBrowserEdgeStorage() {
  return (
    globalThis.isSecureContext &&
    typeof navigator.storage?.getDirectory === "function" &&
    typeof navigator.locks?.request === "function" &&
    typeof indexedDB !== "undefined" &&
    typeof globalThis.FileSystemFileHandle?.prototype.createWritable ===
      "function" &&
    typeof BroadcastChannel !== "undefined" &&
    typeof crypto.subtle?.sign === "function"
  );
}

function request<T>(operation: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => {
      try {
        resolve(operation.result);
      } catch (error) {
        reject(error);
      }
    };
    operation.onerror = () => reject(operation.error);
  });
}

async function identityStore() {
  const opening = indexedDB.open("morphz-browser-edge", 3);
  opening.onupgradeneeded = () => {
    const db = opening.result;
    if (!db.objectStoreNames.contains("device-keys"))
      db.createObjectStore("device-keys");
    if (!db.objectStoreNames.contains("session-bindings"))
      db.createObjectStore("session-bindings");
    db.createObjectStore("session-directories");
  };
  return await request(opening);
}

export async function browserMountedDirectory(
  scope: string,
  mountId: string,
  handle?: FileSystemDirectoryHandle,
) {
  const db = await identityStore();
  const key = [scope, mountId];
  try {
    if (!handle)
      return (await request(
        db
          .transaction("session-directories")
          .objectStore("session-directories")
          .get(key),
      )) as FileSystemDirectoryHandle | undefined;
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("session-directories", "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore("session-directories").put(handle, key);
    });
    return handle;
  } finally {
    db.close();
  }
}

export async function browserSessionBinding(
  scope: string,
  binding?: BrowserEdgeBinding,
) {
  const db = await identityStore();
  try {
    if (!binding) {
      const stored = await request(
        db
          .transaction("session-bindings")
          .objectStore("session-bindings")
          .get(scope),
      );
      return browserEdgeBinding.safeParse(stored).data;
    }
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("session-bindings", "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore("session-bindings").put(binding, scope);
    });
    return binding;
  } finally {
    db.close();
  }
}

async function signingKey(scope: string) {
  if (!supportsBrowserEdgeStorage())
    throw new Error("当前浏览器的文件工作区不可用。");
  return navigator.locks.request(
    `morphz-browser-edge-identity:${scope}`,
    async () => {
      const db = await identityStore();
      try {
        const existing = (await request(
          db.transaction("device-keys").objectStore("device-keys").get(scope),
        )) as CryptoKeyPair | undefined;
        const keys =
          existing ??
          (await crypto.subtle.generateKey("Ed25519", false, [
            "sign",
            "verify",
          ]));
        if (!existing) {
          const transaction = db.transaction("device-keys", "readwrite");
          await new Promise<void>((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
            transaction.objectStore("device-keys").add(keys, scope);
          });
        }
        return {
          publicKey: hex(await crypto.subtle.exportKey("raw", keys.publicKey)),
          sign: async (message: string) =>
            hex(
              await crypto.subtle.sign(
                "Ed25519",
                keys.privateKey,
                new TextEncoder().encode(message),
              ),
            ),
        };
      } finally {
        db.close();
      }
    },
  );
}

// Never replace a workspace's existing proof key, file namespace or grants.
// Only the association spans conversations of this owner in this center.
export async function browserIdentity(scope: string) {
  const [center, principal] = JSON.parse(scope);
  if (
    typeof center !== "string" ||
    !center ||
    typeof principal !== "string" ||
    !principal
  )
    throw new Error("无法确认当前浏览器工作区的身份。");
  const [workspace, profile] = await Promise.all([
    signingKey(scope),
    signingKey(JSON.stringify(["browser-profile-v1", center, principal])),
  ]);
  return {
    publicKey: workspace.publicKey,
    profilePublicKey: profile.publicKey,
    profileSignature: await profile.sign(
      `morphz-browser-profile-v1\0${workspace.publicKey}`,
    ),
    sign: (nodeId: string, challengeId: string, nonce: string) =>
      workspace.sign(
        `morphz-edge-connect-v1\0${nodeId}\0${challengeId}\0${nonce}`,
      ),
  };
}
