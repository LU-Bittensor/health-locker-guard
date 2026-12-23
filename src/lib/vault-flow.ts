import { rewrapOwnedDocuments } from "@/lib/grant-api";
import {
  decryptVault,
  decryptVaultWithPhrase,
  encryptVault,
  generateVaultContents,
  type VaultContents,
} from "@/lib/vault-crypto";
import { enrollUnlockedVault } from "@/lib/vault-enroll";
import { rotateContents } from "@/lib/vault-keys";
import { getVaultSession, setVaultSession } from "@/lib/vault-session";
import { downloadVault, fetchVaultStatus, uploadVaultBlob } from "@/lib/vault-storage";

export type UnlockResult =
  | { kind: "unlocked"; contents: VaultContents }
  | { kind: "created"; contents: VaultContents; recoveryMnemonic: string };

/**
 * After Supabase auth: unlock existing Hippius/local vault or create one.
 * Password is used only client-side for Argon2id; never sent to grant_api.
 */
export async function unlockOrCreateVault(params: {
  userId: string;
  password: string;
  demoUser?: string;
}): Promise<UnlockResult> {
  const { userId, password, demoUser } = params;
  const status = await fetchVaultStatus(demoUser);

  if (status.exists) {
    const { blob, revision } = await downloadVault(demoUser);
    const contents = await decryptVault(password, userId, blob);
    if (!blob.recovery) {
      // Older vaults showed a recovery phrase that could not open anything. Make it work.
      try {
        await uploadVaultBlob(await encryptVault(password, userId, contents), revision, demoUser);
      } catch {
        // The vault is still usable; the next unlock tries again.
      }
    }
    setVaultSession(userId, contents);
    return { kind: "unlocked", contents };
  }

  const contents = generateVaultContents();
  const blob = await encryptVault(password, userId, contents);
  await uploadVaultBlob(blob, null, demoUser);
  setVaultSession(userId, contents);
  return {
    kind: "created",
    contents,
    recoveryMnemonic: contents.recoveryMnemonic,
  };
}

/**
 * Open the vault without its current password and save it under `newPassword`.
 * The keys stay the same, so every file and share keeps working. Accepts the recovery
 * phrase, or the vault's old password after an account password reset.
 */
export async function recoverVault(params: {
  userId: string;
  newPassword: string;
  secret: { phrase: string } | { oldPassword: string };
  demoUser?: string;
}): Promise<VaultContents> {
  const { userId, newPassword, secret, demoUser } = params;
  const { blob, revision } = await downloadVault(demoUser);
  const contents =
    "phrase" in secret
      ? await decryptVaultWithPhrase(secret.phrase, userId, blob)
      : await decryptVault(secret.oldPassword, userId, blob);
  await uploadVaultBlob(await encryptVault(newPassword, userId, contents), revision, demoUser);
  setVaultSession(userId, contents);
  return contents;
}

export type RotationResult = { total: number; failed: string[]; complete: boolean };

/**
 * Replace the vault's encryption key and recovery phrase. No file is re-uploaded.
 *
 * The new vault, holding both the new key and all retired ones, is saved before anything
 * else changes. An interruption after that leaves every file readable, and
 * `finishRotation` completes the work at the next sign-in.
 */
export async function rotateVaultKey(params: {
  userId: string;
  password: string;
  /** The new phrase. Show it to the user and have them save it before calling this. */
  recoveryMnemonic: string;
  demoUser?: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<RotationResult> {
  const { userId, password, recoveryMnemonic, demoUser, onProgress } = params;
  // Start from the stored vault: this device's unlocked copy may be out of date.
  const { blob, revision } = await downloadVault(demoUser);
  const contents = await rotateContents(
    userId,
    await decryptVault(password, userId, blob),
    recoveryMnemonic,
  );
  await uploadVaultBlob(await encryptVault(password, userId, contents), revision, demoUser);
  setVaultSession(userId, contents);
  try {
    return await finishRotation({
      userId,
      password,
      ...(demoUser === undefined ? {} : { demoUser }),
      ...(onProgress ? { onProgress } : {}),
    });
  } catch {
    return { total: 0, failed: [], complete: false };
  }
}

/** Publish the current key and move every document key to it. Does nothing if already done. */
export async function finishRotation(params: {
  userId: string;
  password: string;
  demoUser?: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<RotationResult> {
  const { userId, password, demoUser, onProgress } = params;
  const session = getVaultSession();
  if (!session || session.userId !== userId) throw new Error("Unlock your vault first.");
  if (!session.contents.rewrapPending) return { total: 0, failed: [], complete: true };
  // The API refuses envelopes from a retired key, so the new key must be published first.
  await enrollUnlockedVault(demoUser);
  const result = await rewrapOwnedDocuments(demoUser, onProgress);
  if (result.failed.length) return { ...result, complete: false };

  const { blob, revision } = await downloadVault(demoUser);
  const stored = await decryptVault(password, userId, blob);
  if (stored.x25519PublicKeyB64 !== session.contents.x25519PublicKeyB64)
    throw new Error("Your vault was changed on another device. Unlock it again.");
  delete stored.rewrapPending;
  await uploadVaultBlob(await encryptVault(password, userId, stored), revision, demoUser);
  delete session.contents.rewrapPending;
  return { ...result, complete: true };
}

/** Throws unless `password` opens the stored vault. */
export async function checkVaultPassword(userId: string, password: string): Promise<void> {
  await decryptVault(password, userId, (await downloadVault()).blob);
}
