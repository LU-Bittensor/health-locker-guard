/** Client document format v1: X25519/HKDF-SHA256 key wrapping + AES-256-GCM.
 * Content keys and X25519 private keys never leave the unlocked browser vault.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { privateKeyToAccount } from "viem/accounts";
import { verifyMessage, type Hex } from "viem";
import { privateKeyFor, verifyRotations, type KeyRotation } from "./vault-keys";
import type { VaultSession } from "./vault-session";

export type Manifest = {
  version: 1;
  record_id: string;
  owner_id: string;
  owner_wallet: string;
  owner_public_key: string;
  mime: string;
  size: number;
  ciphertext_sha256: string;
};
export type KeyEnvelope = {
  recipient_id: string;
  recipient_public_key: string;
  wrapped_key: string;
  signature: Hex;
  /** Set when the owner's key was rotated after the document was encrypted. The manifest keeps
   * the original owner key because the ciphertext is bound to it. */
  version?: 2;
  sender_public_key?: string;
};
export type EncryptionInfo = { manifest: Manifest; envelope: KeyEnvelope };
export const bytes = (a: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(a);
export function b64(a: Uint8Array): string {
  let s = "";
  for (const n of a) s += String.fromCharCode(n);
  return btoa(s);
}
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const utf8 = (s: string) => new TextEncoder().encode(s);
function core(m: Manifest) {
  return [
    "medilink-document-v1",
    m.record_id,
    m.owner_id,
    m.owner_wallet.toLowerCase(),
    m.owner_public_key,
    m.mime,
    m.size,
  ];
}
function context(m: Manifest, recipient: string, publicKey: string) {
  return JSON.stringify([...core(m), m.ciphertext_sha256, recipient, publicKey]);
}
/** The owner key that wrapped this envelope. */
export function senderKey(m: Manifest, e: Omit<KeyEnvelope, "signature">): string {
  if (e.version === undefined) return m.owner_public_key;
  if (e.version !== 2 || !e.sender_public_key)
    throw new Error("Unsupported document key envelope.");
  return e.sender_public_key;
}
export function envelopeMessage(m: Manifest, e: Omit<KeyEnvelope, "signature">): string {
  if (e.version !== undefined)
    return JSON.stringify([
      "medilink-document-envelope-v2",
      context(m, e.recipient_id, e.recipient_public_key),
      senderKey(m, e),
      e.wrapped_key,
    ]);
  return JSON.stringify([
    "medilink-document-envelope-v1",
    context(m, e.recipient_id, e.recipient_public_key),
    e.wrapped_key,
  ]);
}
/** Binds a wrapped key to its document, recipient and, after a rotation, the owner's new key. */
function wrapContext(m: Manifest, e: Omit<KeyEnvelope, "signature" | "wrapped_key">) {
  const base = context(m, e.recipient_id, e.recipient_public_key);
  return e.version === undefined
    ? base
    : JSON.stringify(["medilink-document-wrap-v2", base, e.sender_public_key]);
}
async function aes(key: Uint8Array, data: Uint8Array, aad: string, decrypt = false) {
  const k = await crypto.subtle.importKey("raw", bytes(key), "AES-GCM", false, [
    decrypt ? "decrypt" : "encrypt",
  ]);
  const nonce = decrypt ? bytes(data.slice(0, 12)) : crypto.getRandomValues(new Uint8Array(12));
  if (decrypt && data.length < 28) throw new Error("Invalid encrypted document.");
  const options = { name: "AES-GCM", iv: nonce, additionalData: utf8(aad), tagLength: 128 };
  if (decrypt)
    return new Uint8Array(await crypto.subtle.decrypt(options, k, bytes(data.slice(12))));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(options, k, bytes(data)));
  const result = new Uint8Array(12 + encrypted.length);
  result.set(nonce);
  result.set(encrypted, 12);
  return result;
}
async function wrappingKey(privateKey: string, publicKey: string, info: string) {
  const shared = x25519.getSharedSecret(unb64(privateKey), unb64(publicKey));
  if (shared.every((n) => n === 0)) throw new Error("Invalid recipient encryption key.");
  try {
    const input = await crypto.subtle.importKey("raw", bytes(shared), "HKDF", false, [
      "deriveBits",
    ]);
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: utf8("medilink-document-wrap-v1"),
          info: utf8(info),
        },
        input,
        256,
      ),
    );
  } finally {
    shared.fill(0);
  }
}
export async function digest(data: Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(data))), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
function validateVault(session: VaultSession) {
  const c = session.contents;
  if (
    b64(x25519.getPublicKey(unb64(c.x25519PrivateKeyB64))) !== c.x25519PublicKeyB64 ||
    privateKeyToAccount(c.evmPrivateKeyHex as Hex).address.toLowerCase() !==
      c.evmAddress.toLowerCase()
  )
    throw new Error("Vault public and private keys do not match.");
}
export async function identityFingerprint(user: string, wallet: string, publicKey: string) {
  return digest(utf8(JSON.stringify([user, wallet.toLowerCase(), publicKey])));
}
export async function wrapDocumentKey(
  key: Uint8Array,
  manifest: Manifest,
  session: VaultSession,
  recipientId: string,
  recipientPublic: string,
): Promise<KeyEnvelope> {
  validateVault(session);
  if (
    manifest.owner_id !== session.userId ||
    !privateKeyFor(session.contents, manifest.owner_public_key) ||
    manifest.owner_wallet.toLowerCase() !== session.contents.evmAddress.toLowerCase()
  )
    throw new Error("Only the document's original vault can share its key.");
  const current = session.contents.x25519PublicKeyB64;
  const header = {
    recipient_id: recipientId,
    recipient_public_key: recipientPublic,
    ...(manifest.owner_public_key === current
      ? {}
      : { version: 2 as const, sender_public_key: current }),
  };
  const info = wrapContext(manifest, header);
  const wrapping = await wrappingKey(session.contents.x25519PrivateKeyB64, recipientPublic, info);
  try {
    const envelope = { ...header, wrapped_key: b64(await aes(wrapping, key, info)) };
    const account = privateKeyToAccount(session.contents.evmPrivateKeyHex as Hex);
    return {
      ...envelope,
      signature: await account.signMessage({ message: envelopeMessage(manifest, envelope) }),
    };
  } finally {
    wrapping.fill(0);
  }
}
export async function unwrapDocumentKey(info: EncryptionInfo, session: VaultSession) {
  validateVault(session);
  const { manifest: m, envelope: e } = info;
  const sender = senderKey(m, e);
  const privateKey = privateKeyFor(session.contents, e.recipient_public_key);
  if (e.recipient_id === session.userId && !privateKey)
    throw new Error(
      "This document uses a vault key this device does not have. Sign out and unlock your vault again.",
    );
  if (
    m.version !== 1 ||
    e.recipient_id !== session.userId ||
    !privateKey ||
    !(await verifyMessage({
      address: m.owner_wallet as Hex,
      message: envelopeMessage(m, e),
      signature: e.signature,
    }))
  ) {
    throw new Error("Document key signature or recipient does not match this vault.");
  }
  if (
    m.owner_id === session.userId &&
    (!privateKeyFor(session.contents, sender) ||
      m.owner_wallet.toLowerCase() !== session.contents.evmAddress.toLowerCase())
  )
    throw new Error("This document belongs to a different vault key.");
  const ctx = wrapContext(m, e);
  const wrapping = await wrappingKey(privateKey, sender, ctx);
  try {
    const key = await aes(wrapping, unb64(e.wrapped_key), ctx, true);
    if (key.length !== 32) throw new Error("Invalid document key.");
    return key;
  } finally {
    wrapping.fill(0);
  }
}
export async function encryptDocument(
  content: Uint8Array,
  mime: string,
  session: VaultSession,
  recordId: string = crypto.randomUUID(),
) {
  if (!content.length || content.length > 10 * 1024 * 1024)
    throw new Error("Choose a document up to 10 MB.");
  const key = crypto.getRandomValues(new Uint8Array(32));
  const manifest: Manifest = {
    version: 1,
    record_id: recordId,
    owner_id: session.userId,
    owner_wallet: session.contents.evmAddress,
    owner_public_key: session.contents.x25519PublicKeyB64,
    mime,
    size: content.length,
    ciphertext_sha256: "",
  };
  try {
    const ciphertext = await aes(key, content, JSON.stringify(core(manifest)));
    manifest.ciphertext_sha256 = await digest(ciphertext);
    const envelope = await wrapDocumentKey(
      key,
      manifest,
      session,
      session.userId,
      session.contents.x25519PublicKeyB64,
    );
    return { ciphertext, info: { manifest, envelope } };
  } finally {
    key.fill(0);
  }
}
export async function decryptDocument(
  ciphertext: Uint8Array,
  info: EncryptionInfo,
  session: VaultSession,
) {
  if ((await digest(ciphertext)) !== info.manifest.ciphertext_sha256)
    throw new Error("Encrypted document integrity check failed.");
  const key = await unwrapDocumentKey(info, session);
  try {
    const result = await aes(key, ciphertext, JSON.stringify(core(info.manifest)), true);
    if (result.length !== info.manifest.size) throw new Error("Document size does not match.");
    return result;
  } finally {
    key.fill(0);
  }
}

/** Move an owned document's key, and every share of it, to the vault's current key.
 * Each recipient's key comes from the share the owner already signed, so this never
 * trusts a recipient key supplied by the server.
 */
export async function rewrapEnvelopes(
  info: EncryptionInfo,
  shares: KeyEnvelope[],
  session: VaultSession,
): Promise<{ envelope: KeyEnvelope; shares: KeyEnvelope[] }> {
  const { manifest } = info;
  const key = await unwrapDocumentKey(info, session);
  try {
    const wrap = (recipient: string, publicKey: string) =>
      wrapDocumentKey(key, manifest, session, recipient, publicKey);
    const rewrapped: KeyEnvelope[] = [];
    for (const share of shares) {
      const genuine = await verifyMessage({
        address: session.contents.evmAddress as Hex,
        message: envelopeMessage(manifest, share),
        signature: share.signature,
      });
      if (!genuine) throw new Error("A saved share of this document was not signed by this vault.");
      rewrapped.push(await wrap(share.recipient_id, share.recipient_public_key));
    }
    return {
      envelope: await wrap(session.userId, session.contents.x25519PublicKeyB64),
      shares: rewrapped,
    };
  } finally {
    key.fill(0);
  }
}

/** Explicit first-contact pinning. Compare fingerprint via a separate trusted channel.
 * A changed key is accepted only when the pinned wallet signed the rotation that led to it.
 * Sharing requires the newest key; opening also accepts an older one, because files sent
 * before a rotation still carry it. Pins are local to this browser.
 */
export async function confirmDocumentIdentity(
  viewer: string,
  user: string,
  wallet: string,
  publicKey: string,
  rotations: KeyRotation[] = [],
  purpose: "share" | "open" = "share",
) {
  const chain = await verifyRotations(user, wallet, rotations);
  const position = chain.indexOf(publicKey);
  const newest = chain[chain.length - 1];
  if (purpose === "share" && newest !== undefined && newest !== publicKey)
    throw new Error("This account has a newer encryption key. Refresh and try again.");
  // Show and save the newest key: it is the one the other person sees on their screen.
  const fingerprint = await identityFingerprint(
    user,
    wallet,
    position >= 0 && newest !== undefined ? newest : publicKey,
  );
  const pinKey = `medilink-document-identity-v1:${viewer}:${user}`;
  const saved = localStorage.getItem(pinKey);
  if (saved === fingerprint) return;
  if (saved && position >= 0) {
    for (const key of chain) {
      if ((await identityFingerprint(user, wallet, key)) !== saved) continue;
      localStorage.setItem(pinKey, fingerprint);
      return;
    }
  }
  if (saved)
    throw new Error(
      "This account's encryption identity changed. Verify it out of band before resetting its saved identity pin.",
    );
  if (
    !window.confirm(
      `Verify the encryption identity of account ${user} through a separate trusted channel.\nWallet: ${wallet}\nFingerprint: ${fingerprint}\n\nOnly continue if the fingerprint matches. Save this identity?`,
    )
  )
    throw new Error("Encryption identity was not confirmed.");
  localStorage.setItem(pinKey, fingerprint);
}
