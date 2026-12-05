const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const magic = utf8.encode("Salted__");

function split(bytes) {
  if (bytes.length < 32 || (bytes.length - 16) % 16 !== 0 ||
      !magic.every((byte, i) => bytes[i] === byte)) throw new Error("Invalid sealed file");
  return [bytes.subarray(8, 16), bytes.subarray(16)];
}

async function keys(passphrase, salt, authenticated) {
  const { subtle } = globalThis.crypto;
  const password = await subtle.importKey("raw", utf8.encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 310000, hash: "SHA-256" }, password, authenticated ? 640 : 384
  ));
  const aes = await subtle.importKey("raw", bits.subarray(0, 32), "AES-CBC", false, ["encrypt", "decrypt"]);
  const mac = authenticated
    ? await subtle.importKey("raw", bits.subarray(48), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
    : null;
  return { aes, iv: bits.subarray(32, 48), mac };
}

// Keep the OpenSSL header and ciphertext format. Authenticate the JSON inside
// it with a separate key so a changed queue cannot become a valid instruction.
export async function sealOutside(value, passphrase) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(8));
  const { subtle } = globalThis.crypto;
  const { aes, iv, mac } = await keys(passphrase, salt, true);
  const json = JSON.stringify(value);
  const tag = new Uint8Array(await subtle.sign("HMAC", mac, utf8.encode(json)));
  const proof = Array.from(tag, byte => byte.toString(16).padStart(2, "0")).join("");
  const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, aes, utf8.encode(JSON.stringify({ json, proof }))));
  const bytes = new Uint8Array(16 + sealed.length);
  bytes.set(magic);
  bytes.set(salt, 8);
  bytes.set(sealed, 16);
  return bytes;
}

export async function openOutside(bytes, passphrase) {
  const [salt, ciphertext] = split(bytes);
  const { subtle } = globalThis.crypto;
  const { aes, iv, mac } = await keys(passphrase, salt, true);
  const { json, proof } = JSON.parse(decoder.decode(await subtle.decrypt({ name: "AES-CBC", iv }, aes, ciphertext)));
  if (typeof json !== "string" || typeof proof !== "string" || !/^[a-f0-9]{64}$/u.test(proof)) {
    throw new Error("Invalid sealed message");
  }
  const tag = Uint8Array.from(proof.match(/../gu), byte => parseInt(byte, 16));
  if (!await subtle.verify("HMAC", mac, tag, utf8.encode(json))) throw new Error("Invalid sealed message");
  return JSON.parse(json);
}

export async function openVault(base64, passphrase) {
  const [salt, ciphertext] = split(Uint8Array.from(atob(base64.trim()), char => char.charCodeAt(0)));
  const { aes, iv } = await keys(passphrase, salt, false);
  return decoder.decode(await globalThis.crypto.subtle.decrypt({ name: "AES-CBC", iv }, aes, ciphertext));
}
