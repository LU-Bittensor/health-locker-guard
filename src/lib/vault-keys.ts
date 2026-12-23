/** Vault encryption-key history and wallet-signed key rotations.
 *
 * A rotation replaces the X25519 encryption key. The vault wallet does not change:
 * it owns the on-chain grants, and it signs each step so that people who already
 * trust the vault can follow the chain to its new key without comparing again.
 */
import { x25519 } from "@noble/curves/ed25519.js";
import { verifyMessage, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { VaultContents } from "@/lib/vault-crypto";

export type KeyRotation = {
  sequence: number;
  previous_public_key: string;
  next_public_key: string;
  signature: Hex;
};

function toBase64(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value));
}

/** Private key for a public key this vault holds now or held before a rotation. */
export function privateKeyFor(contents: VaultContents, publicKeyB64: string): string | null {
  if (contents.x25519PublicKeyB64 === publicKeyB64) return contents.x25519PrivateKeyB64;
  return (
    contents.retiredKeys?.find((key) => key.publicKeyB64 === publicKeyB64)?.privateKeyB64 ?? null
  );
}

function rotationMessage(
  userId: string,
  wallet: string,
  rotation: Omit<KeyRotation, "signature">,
): string {
  return JSON.stringify([
    "medilink-vault-key-rotation-v1",
    userId,
    wallet.toLowerCase(),
    rotation.sequence,
    rotation.previous_public_key,
    rotation.next_public_key,
  ]);
}

/** New vault contents with a fresh encryption key. Every retired key is kept to open old files. */
export async function rotateContents(
  userId: string,
  contents: VaultContents,
  recoveryMnemonic: string,
): Promise<VaultContents> {
  const next = x25519.keygen();
  const history = contents.keyRotations ?? [];
  const rotation = {
    sequence: history.length + 1,
    previous_public_key: contents.x25519PublicKeyB64,
    next_public_key: toBase64(next.publicKey),
  };
  const account = privateKeyToAccount(contents.evmPrivateKeyHex as Hex);
  const signature = await account.signMessage({
    message: rotationMessage(userId, contents.evmAddress, rotation),
  });
  return {
    ...contents,
    x25519PrivateKeyB64: toBase64(next.secretKey),
    x25519PublicKeyB64: rotation.next_public_key,
    recoveryMnemonic,
    retiredKeys: [
      ...(contents.retiredKeys ?? []),
      { publicKeyB64: contents.x25519PublicKeyB64, privateKeyB64: contents.x25519PrivateKeyB64 },
    ],
    keyRotations: [...history, { ...rotation, signature }],
    rewrapPending: true,
  };
}

/** Every key in a signed rotation history, oldest first. Throws if any step is not genuine. */
export async function verifyRotations(
  userId: string,
  wallet: string,
  rotations: KeyRotation[],
): Promise<string[]> {
  const keys: string[] = [];
  for (const [index, rotation] of rotations.entries()) {
    const linked = !keys.length || keys[keys.length - 1] === rotation.previous_public_key;
    const signed =
      rotation.sequence === index + 1 &&
      linked &&
      (await verifyMessage({
        address: wallet as Hex,
        message: rotationMessage(userId, wallet, rotation),
        signature: rotation.signature,
      }));
    if (!signed) throw new Error("This account's key rotation history is not valid.");
    if (!keys.length) keys.push(rotation.previous_public_key);
    keys.push(rotation.next_public_key);
  }
  if (new Set(keys).size !== keys.length)
    throw new Error("This account's key rotation history is not valid.");
  return keys;
}
