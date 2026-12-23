import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "@noble/hashes/utils.js";
import { generateMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { argon2id } from "hash-wasm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { KeyRotation } from "@/lib/vault-keys";

export const VAULT_VERSION = 1 as const;

const KDF_MEMORY = 65536;
const KDF_ITERATIONS = 3;
const KDF_PARALLELISM = 1;
const KEY_LENGTH = 32;
const NONCE_LENGTH = 12;

export type VaultContents = {
  evmPrivateKeyHex: string;
  evmAddress: string;
  x25519PrivateKeyB64: string;
  x25519PublicKeyB64: string;
  recoveryMnemonic: string;
  /** Encryption keys replaced by a rotation. Kept to open files and shares made with them. */
  retiredKeys?: { publicKeyB64: string; privateKeyB64: string }[];
  keyRotations?: KeyRotation[];
  /** True until every owned document key is wrapped with the current encryption key. */
  rewrapPending?: boolean;
};

type SealedBox = { nonce_b64: string; ciphertext_b64: string };

/** One way to unlock the recovery copy. Add another `method` to support, say, a passkey. */
export type RecoverySlot = { method: "phrase"; salt_b64: string; wrapped_key: SealedBox };

/**
 * A second copy of the vault, sealed with a random key that each slot wraps.
 * Vaults created before recovery existed do not have it until their next unlock.
 */
export type VaultRecovery = { version: 1; sealed: SealedBox; slots: RecoverySlot[] };

export type VaultBlob = {
  version: typeof VAULT_VERSION;
  userId: string;
  kdf: {
    name: "argon2id";
    salt_b64: string;
    memory: number;
    iterations: number;
    parallelism: number;
  };
  cipher: {
    name: "aes-256-gcm";
    nonce_b64: string;
    ciphertext_b64: string;
  };
  recovery?: VaultRecovery;
};

/** The password did not open the vault. The recovery phrase may still do so. */
export class VaultLockedError extends Error {}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Copy into a fresh ArrayBuffer-backed view for Web Crypto BufferSource typing. */
function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function aadBytes(userId: string, version: number): Uint8Array<ArrayBuffer> {
  return asBufferSource(new TextEncoder().encode(`${userId}:${version}`));
}

async function deriveVaultKey(password: string, salt: Uint8Array): Promise<Uint8Array> {
  const hexKey = await argon2id({
    password,
    salt,
    parallelism: KDF_PARALLELISM,
    iterations: KDF_ITERATIONS,
    memorySize: KDF_MEMORY,
    hashLength: KEY_LENGTH,
    outputType: "hex",
  });
  return hexToBytes(hexKey);
}

export function generateVaultContents(): VaultContents {
  const evmPrivateKeyHex = generatePrivateKey();
  const account = privateKeyToAccount(evmPrivateKeyHex);
  const x25519Keys = x25519.keygen();
  return {
    evmPrivateKeyHex,
    evmAddress: account.address,
    x25519PrivateKeyB64: toBase64(x25519Keys.secretKey),
    x25519PublicKeyB64: toBase64(x25519Keys.publicKey),
    recoveryMnemonic: generateRecoveryPhrase(),
  };
}

export function generateRecoveryPhrase(): string {
  return generateMnemonic(wordlist, 128);
}

async function seal(key: Uint8Array, data: Uint8Array, aad: string): Promise<SealedBox> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
  const cryptoKey = await crypto.subtle.importKey("raw", asBufferSource(key), "AES-GCM", false, [
    "encrypt",
  ]);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: asBufferSource(new TextEncoder().encode(aad)) },
    cryptoKey,
    asBufferSource(data),
  );
  return { nonce_b64: toBase64(nonce), ciphertext_b64: toBase64(new Uint8Array(sealed)) };
}

async function open(key: Uint8Array, box: SealedBox, aad: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", asBufferSource(key), "AES-GCM", false, [
    "decrypt",
  ]);
  const opened = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: asBufferSource(fromBase64(box.nonce_b64)),
      additionalData: asBufferSource(new TextEncoder().encode(aad)),
    },
    cryptoKey,
    asBufferSource(fromBase64(box.ciphertext_b64)),
  );
  return new Uint8Array(opened);
}

/** The phrase carries 128 random bits, so HKDF is enough; it is not a guessable password. */
function phraseKey(phrase: string, salt: Uint8Array, userId: string): Uint8Array {
  const words = phrase.trim().toLowerCase().split(/\s+/).join(" ");
  let entropy: Uint8Array;
  try {
    entropy = mnemonicToEntropy(words, wordlist);
  } catch {
    throw new Error(
      "That is not a valid recovery phrase. Check the spelling and order of all 12 words.",
    );
  }
  return hkdf(
    sha256,
    entropy,
    salt,
    new TextEncoder().encode(`medilink-vault-recovery-phrase-v1:${userId}`),
    KEY_LENGTH,
  );
}

async function sealRecovery(userId: string, contents: VaultContents): Promise<VaultRecovery> {
  const recoveryKey = crypto.getRandomValues(new Uint8Array(KEY_LENGTH));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const wrapping = phraseKey(contents.recoveryMnemonic, salt, userId);
  try {
    return {
      version: 1,
      sealed: await seal(
        recoveryKey,
        new TextEncoder().encode(JSON.stringify(contents)),
        `medilink-vault-recovery-v1:${userId}`,
      ),
      slots: [
        {
          method: "phrase",
          salt_b64: toBase64(salt),
          wrapped_key: await seal(
            wrapping,
            recoveryKey,
            `medilink-vault-recovery-v1:${userId}:phrase`,
          ),
        },
      ],
    };
  } finally {
    recoveryKey.fill(0);
    wrapping.fill(0);
  }
}

function parseContents(opened: Uint8Array): VaultContents {
  const parsed = JSON.parse(new TextDecoder().decode(opened)) as VaultContents;
  if (
    !parsed?.evmPrivateKeyHex ||
    !parsed?.evmAddress ||
    !parsed?.x25519PrivateKeyB64 ||
    !parsed?.x25519PublicKeyB64 ||
    !parsed?.recoveryMnemonic
  ) {
    throw new Error("Vault plaintext is incomplete.");
  }
  return parsed;
}

/** Open the vault with its recovery phrase, without the password. */
export async function decryptVaultWithPhrase(
  phrase: string,
  userId: string,
  blob: VaultBlob,
): Promise<VaultContents> {
  if (blob.userId !== userId) throw new Error("Vault blob does not belong to this account.");
  const slot = blob.recovery?.slots.find((item) => item.method === "phrase");
  if (!blob.recovery || !slot)
    throw new Error(
      "This vault was last saved before recovery phrases could unlock it. Use the password it was last opened with.",
    );
  const wrapping = phraseKey(phrase, fromBase64(slot.salt_b64), userId);
  try {
    const recoveryKey = await open(
      wrapping,
      slot.wrapped_key,
      `medilink-vault-recovery-v1:${userId}:phrase`,
    );
    return parseContents(
      await open(recoveryKey, blob.recovery.sealed, `medilink-vault-recovery-v1:${userId}`),
    );
  } catch {
    throw new Error(
      "This recovery phrase does not open your vault. If you replaced your vault key, use the newest phrase.",
    );
  } finally {
    wrapping.fill(0);
  }
}

export async function encryptVault(
  password: string,
  userId: string,
  contents: VaultContents,
): Promise<VaultBlob> {
  if (!userId) throw new Error("userId is required to encrypt the vault.");
  if (!password) throw new Error("password is required to encrypt the vault.");

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
  const keyBytes = asBufferSource(await deriveVaultKey(password, salt));
  const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const plaintext = asBufferSource(new TextEncoder().encode(JSON.stringify(contents)));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aadBytes(userId, VAULT_VERSION) },
      cryptoKey,
      plaintext,
    ),
  );

  return {
    version: VAULT_VERSION,
    userId,
    kdf: {
      name: "argon2id",
      salt_b64: toBase64(salt),
      memory: KDF_MEMORY,
      iterations: KDF_ITERATIONS,
      parallelism: KDF_PARALLELISM,
    },
    cipher: {
      name: "aes-256-gcm",
      nonce_b64: toBase64(nonce),
      ciphertext_b64: toBase64(sealed),
    },
    recovery: await sealRecovery(userId, contents),
  };
}

export async function decryptVault(
  password: string,
  userId: string,
  blob: VaultBlob,
): Promise<VaultContents> {
  if (!blob || blob.version !== VAULT_VERSION) {
    throw new Error("Unsupported or missing vault blob version.");
  }
  if (blob.userId !== userId) {
    throw new Error("Vault blob does not belong to this account.");
  }
  if (blob.kdf?.name !== "argon2id" || blob.cipher?.name !== "aes-256-gcm") {
    throw new Error("Unsupported vault crypto parameters.");
  }

  try {
    const salt = asBufferSource(fromBase64(blob.kdf.salt_b64));
    const nonce = asBufferSource(fromBase64(blob.cipher.nonce_b64));
    const ciphertext = asBufferSource(fromBase64(blob.cipher.ciphertext_b64));
    const keyBytes = asBufferSource(await deriveVaultKey(password, salt));
    const cryptoKey = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
    const opened = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce, additionalData: aadBytes(userId, blob.version) },
        cryptoKey,
        ciphertext,
      ),
    );
    return parseContents(opened);
  } catch {
    throw new VaultLockedError("Wrong password or corrupt vault.");
  }
}

export function isVaultBlob(value: unknown): value is VaultBlob {
  if (!value || typeof value !== "object") return false;
  const candidate = value as VaultBlob;
  return (
    candidate.version === VAULT_VERSION &&
    typeof candidate.userId === "string" &&
    typeof candidate.kdf?.salt_b64 === "string" &&
    typeof candidate.cipher?.ciphertext_b64 === "string"
  );
}
