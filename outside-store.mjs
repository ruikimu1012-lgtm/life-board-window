import { openOutside, openVault, sealOutside } from "./outside-crypto.mjs?v=20261205215721";

const ROOT = "https://api.github.com/repos/ruikimu1012-lgtm/shirube-data/contents/board/";
const NAME = /^\d{13}-[a-f0-9]{32}$/;
const SEALED_PATH = /^(?:queue|receipts)\/\d{13}-[a-f0-9]{32}\.enc$/;
const CACHE_SCOPE = new URL(".", globalThis.location?.href ?? "http://127.0.0.1/").pathname;
const SCOPE = "life-board-window:" + CACHE_SCOPE;
const operationLifetime = 7 * 86_400_000;

export function encodeFile(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binary);
}

export function decodeFile(content) {
  return Uint8Array.from(atob(content), char => char.charCodeAt(0));
}

export async function openSession(vault, pass) {
  const token = (await openVault(vault, pass)).trim();
  if (!/^(gh[opsu]_|github_pat_)[a-zA-Z0-9_]+$/.test(token)) throw new Error("passphrase");
  return { token, pass };
}

export async function openSnapshot(bytes, pass) {
  const data = await openOutside(bytes, pass);
  if (data?.version !== 1 ||
      ![data.today?.lead, data.today?.rest, data.questions, data.projects,
        data.waiting?.requested, data.waiting?.running, data.waiting?.returned].every(Array.isArray)) {
    throw new Error("snapshot");
  }
  return data;
}

export function githubStore({ token, fixture = false }) {
  const isLoopback = ["127.0.0.1", "localhost", "[::1]"].includes(globalThis.location?.hostname);
  const base = fixture && isLoopback ? "/outside-fixture/contents/board/" : ROOT;

  async function request(path, { body, optional, raw } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const headers = {
        Authorization: "Bearer " + token,
        Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      };
      const options = { headers, cache: "no-store", redirect: "error", signal: controller.signal };
      if (body) {
        options.method = "PUT";
        options.body = JSON.stringify(body);
        headers["Content-Type"] = "application/json";
      }
      const response = await fetch(base + path, options);
      if (response.status === 404 && optional) return undefined;
      if (!response.ok) {
        const error = new Error("github");
        error.status = response.status;
        throw error;
      }
      if (body) return;
      if (raw) return new Uint8Array(await response.arrayBuffer());
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async file(path) {
      if (path !== "meta.json" && path !== "snapshot.enc" && !SEALED_PATH.test(path)) throw new Error("file");
      return request(path, { optional: true, raw: true });
    },
    async files(dir) {
      if (dir !== "queue" && dir !== "receipts") throw new Error("directory");
      const entries = await request(dir, { optional: true });
      return (entries ?? []).flatMap(entry => {
        if (entry.type !== "file" || !entry.name.endsWith(".enc")) return [];
        const id = entry.name.slice(0, -4);
        return NAME.test(id) ? [id] : [];
      });
    },
    async enqueue(id, ciphertext) {
      if (!NAME.test(id)) throw new Error("id");
      const path = "queue/" + id + ".enc";
      await request(path, { body: { message: "board queue", content: ciphertext, branch: "main" } });
    },
  };
}

function deviceRecord(mode, operation) {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error("storage"));
    const opening = indexedDB.open("life-board-window", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("credentials");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const tx = db.transaction("credentials", mode);
      const req = operation(tx.objectStore("credentials"));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export async function rememberPassphrase(pass) {
  // Files carry a fresh salt. Opening them after reload needs the passphrase itself.
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(pass));
  await deviceRecord("readwrite", store => store.put({ key, iv, sealed }, SCOPE));
}

export async function rememberedPassphrase() {
  const record = await deviceRecord("readonly", store => store.get(SCOPE));
  if (!record) return undefined;
  const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: record.iv }, record.key, record.sealed);
  return new TextDecoder().decode(raw);
}

export function forgetPassphrase() {
  return deviceRecord("readwrite", store => store.delete(SCOPE));
}

function readLocal(key) {
  try {
    return JSON.parse(localStorage.getItem(SCOPE + key));
  } catch {
    return undefined;
  }
}

function writeLocal(key, value) {
  localStorage.setItem(SCOPE + key, JSON.stringify(value));
}

export function savedSnapshot() {
  return readLocal(":copy");
}

export function saveSnapshot(updatedAt, ciphertext) {
  writeLocal(":copy", { updatedAt, ciphertext });
}

export function savedOperations() {
  try {
    const keys = Object.keys(localStorage).filter(key => key.startsWith(SCOPE + ":op:"));
    const now = Date.now();
    return keys.flatMap(key => {
      const id = key.slice((SCOPE + ":op:").length);
      if (!NAME.test(id)) return [];
      const entry = readLocal(":op:" + id);
      if (!entry || typeof entry.ciphertext !== "string") return [];
      if (expiredOperation({ ...entry, id }, now)) {
        localStorage.removeItem(key);
        return [];
      }
      return [{ ...entry, id }];
    }).sort((a, b) => b.id.localeCompare(a.id));
  } catch {
    return [];
  }
}

export function expiredOperation({ id, receipt }, now) {
  return Boolean(receipt) && Number(id.slice(0, 13)) < now - operationLifetime;
}

export function removeSavedOperation(id) {
  localStorage.removeItem(SCOPE + ":op:" + id);
}

export function saveOperation(operation) {
  const { id, ciphertext, sent, receipt } = operation;
  writeLocal(":op:" + id, { ciphertext, sent, receipt });
}

export async function prepareOperation(payload, pass) {
  const entropy = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, "0")).join("");
  const id = String(Date.now()) + "-" + entropy;
  const ciphertext = encodeFile(await sealOutside({ version: 1, id, ...payload }, pass));
  return { id, ciphertext, payload, sent: false };
}

async function openReceipt(bytes, id, pass) {
  const result = await openOutside(bytes, pass);
  if (result?.version !== 1 || result.id !== id || !["done", "mac", "failed"].includes(result.status)) {
    throw new Error("receipt");
  }
  return result;
}

async function readReceipt(store, operation, pass) {
  const raw = await store.file("receipts/" + operation.id + ".enc");
  if (!raw) return undefined;
  const result = await openReceipt(raw, operation.id, pass);
  return { ...operation, sent: true, receipt: encodeFile(raw), result };
}

export async function readOperation(operation, pass) {
  const payload = await openOutside(decodeFile(operation.ciphertext), pass);
  if (payload?.version !== 1 || payload.id !== operation.id || !["add", "answer"].includes(payload.kind)) {
    throw new Error("operation");
  }
  const result = operation.receipt ? await openReceipt(decodeFile(operation.receipt), operation.id, pass) : undefined;
  return { ...operation, payload, result };
}

export async function refreshOperation(store, operation, pass) {
  if (operation.result) return operation;
  return await readReceipt(store, operation, pass) ?? operation;
}

export async function sendOperation(store, operation, pass, { firstAttempt = false } = {}) {
  if (!firstAttempt) {
    const finished = await readReceipt(store, operation, pass);
    if (finished) return finished;
  }
  try {
    await store.enqueue(operation.id, operation.ciphertext);
  } catch (error) {
    // A failed response can follow a successful write. Retry only the exact same envelope.
    if ([401, 403].includes(error.status)) throw error;
    const queued = await store.file("queue/" + operation.id + ".enc");
    if (!queued || encodeFile(queued) !== operation.ciphertext) {
      const finished = await readReceipt(store, operation, pass);
      if (!finished) throw error;
      return finished;
    }
  }
  return { ...operation, sent: true };
}
