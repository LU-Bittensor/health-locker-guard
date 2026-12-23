/** Vault recovery and key rotation across accounts and devices, through the real client code.
 *
 * Uses an in-memory API by default. To run the same scenarios against the Python API, see
 * "Automated checks" in backend/CLIENT_DOCUMENT_ENCRYPTION.md.
 */
import { writeFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unwrapDocumentKey, type EncryptionInfo, type KeyEnvelope } from "@/lib/document-crypto";
import {
  grantRequest,
  shareDocumentKey,
  uploadDocument,
  viewDocument,
  type GrantUser,
} from "@/lib/grant-api";
import { interimCommitment, matchCommitment } from "@/lib/registry-wallet";
import { decryptVault, generateRecoveryPhrase, type VaultBlob } from "@/lib/vault-crypto";
import { enrollUnlockedVault } from "@/lib/vault-enroll";
import {
  finishRotation,
  recoverVault,
  rotateVaultKey,
  unlockOrCreateVault,
} from "@/lib/vault-flow";
import { privateKeyFor, verifyRotations } from "@/lib/vault-keys";
import { clearVaultSession, getVaultSession, setVaultSession } from "@/lib/vault-session";
import { downloadVault, uploadVaultBlob } from "@/lib/vault-storage";
import { createFakeApi } from "@/lib/fixtures/fake-grant-api";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: { user: { id: auth.userId }, access_token: auth.userId } },
        error: null,
      }),
    },
  },
}));
// The real password KDF is deliberately slow and has its own tests in vault-crypto.test.ts.
vi.mock("hash-wasm", () => ({
  argon2id: async ({ password, salt }: { password: string; salt: Uint8Array }) =>
    bytesToHex(sha256(concatBytes(utf8ToBytes(password), salt))),
}));
vi.mock("@/lib/faucet", () => ({ ensureGas: vi.fn() }));
// Grants use the off-chain API path here; the on-chain commitment has its own test below.
vi.mock("@/lib/registry-wallet", async (original) => ({
  ...(await original<typeof import("@/lib/registry-wallet")>()),
  registryConfigured: () => false,
}));

/** Port of a disposable local API. Never a full URL: .env names a deployed API, which these
 * tests must not write to. */
const livePort = process.env["VAULT_LIVE_API_PORT"];
const realFetch = globalThis.fetch;
const sendToLocalApi = (url: string, init?: RequestInit) => {
  const { pathname, search } = new URL(url);
  return realFetch(`http://127.0.0.1:${Number(livePort)}${pathname}${search}`, init);
};
const PASSWORD = "first password";
let alice: string, bob: string;
let intercept: (url: string, init?: RequestInit) => Response | undefined;
let confirmIdentity: ReturnType<typeof vi.fn>;
let pins: Map<string, string>;

async function signIn(userId: string, password = PASSWORD) {
  clearVaultSession();
  auth.userId = userId;
  const result = await unlockOrCreateVault({ userId, password });
  await enrollUnlockedVault();
  return result.contents;
}
const upload = (text: string) =>
  uploadDocument(new File([text], "visit.txt", { type: "text/plain" }), "", "");
const read = async (id: string) =>
  (await viewDocument(id, "", new AbortController().signal)).text();
const envelopes = (id: string) =>
  grantRequest<EncryptionInfo & { shares: KeyEnvelope[] }>(`/records/${id}/envelopes`, "");
async function share(id: string, recipientId: string) {
  const users = await grantRequest<GrantUser[]>("/users", "");
  await shareDocumentKey(
    id,
    users.find((user) => user.id === recipientId)!,
    "",
  );
  await grantRequest("/grants", "", {
    method: "POST",
    body: JSON.stringify({ recipient_id: recipientId, record_ids: [id] }),
  });
}
async function rotate(password = PASSWORD) {
  const recoveryMnemonic = generateRecoveryPhrase();
  const result = await rotateVaultKey({ userId: auth.userId, password, recoveryMnemonic });
  return { ...result, recoveryMnemonic };
}

beforeEach(() => {
  alice = crypto.randomUUID();
  bob = crypto.randomUUID();
  intercept = () => undefined;
  const send = livePort ? sendToLocalApi : createFakeApi();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    return intercept(url, init) ?? send(url, init);
  });
  pins = new Map();
  confirmIdentity = vi.fn(() => true);
  vi.stubGlobal("window", { confirm: confirmIdentity });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => pins.get(key) ?? null,
    setItem: (key: string, value: string) => pins.set(key, value),
  });
});
afterEach(() => {
  clearVaultSession();
  vi.unstubAllGlobals();
});

describe("rotating a vault key", () => {
  it("keeps existing files and shares, and cuts off the old key", async () => {
    const bobKey = (await signIn(bob)).x25519PublicKeyB64;
    const before = structuredClone(await signIn(alice));
    const shared = await upload("shared before rotation");
    const own = await upload("private before rotation");
    await share(shared.id, bob);
    const oldEnvelopes = await envelopes(shared.id);
    await signIn(bob);
    expect(await read(shared.id)).toBe("shared before rotation");
    const prompts = confirmIdentity.mock.calls.length;

    await signIn(alice);
    const result = await rotate();
    expect(result).toMatchObject({ complete: true, failed: [], total: 2 });
    const after = getVaultSession()!.contents;
    expect(after.x25519PublicKeyB64).not.toBe(before.x25519PublicKeyB64);
    expect(after.evmAddress).toBe(before.evmAddress);
    expect(await read(shared.id)).toBe("shared before rotation");
    expect(await read(own.id)).toBe("private before rotation");

    const moved = await envelopes(shared.id);
    expect(moved.manifest).toEqual(oldEnvelopes.manifest);
    expect(moved.shares).toHaveLength(1);
    for (const envelope of [moved.envelope, ...moved.shares])
      expect(envelope.sender_public_key).toBe(after.x25519PublicKeyB64);
    expect(moved.shares[0]!.recipient_public_key).toBe(bobKey);
    // Someone holding only the old vault can no longer unwrap the stored key.
    await expect(
      unwrapDocumentKey(moved, { userId: alice, unlockedAt: 0, contents: before }),
    ).rejects.toThrow("vault key this device does not have");

    // The recipient follows the signed rotation without comparing fingerprints again.
    await signIn(bob);
    expect(await read(shared.id)).toBe("shared before rotation");
    expect(confirmIdentity).toHaveBeenCalledTimes(prompts);

    if (process.env["VAULT_ROTATION_FIXTURE"])
      writeFileSync(
        process.env["VAULT_ROTATION_FIXTURE"],
        JSON.stringify({
          user_id: alice,
          wallet: after.evmAddress,
          recipient_id: bob,
          recipient_public_key: bobKey,
          rotations: after.keyRotations,
          before: oldEnvelopes,
          after: moved,
        }) + "\n",
      );
  });

  it("works repeatedly, with uploads and shares in between", async () => {
    await signIn(bob);
    await signIn(alice);
    const first = await upload("one");
    await rotate();
    const second = await upload("two");
    await share(first.id, bob);
    await share(second.id, bob);
    expect((await rotate()).complete).toBe(true);
    expect(getVaultSession()!.contents.keyRotations).toHaveLength(2);
    expect([await read(first.id), await read(second.id)]).toEqual(["one", "two"]);
    await signIn(bob);
    expect([await read(first.id), await read(second.id)]).toEqual(["one", "two"]);
  });

  it("lets a recipient rotate and still open files shared before and after", async () => {
    await signIn(bob);
    await signIn(alice);
    const early = await upload("sent before");
    const late = await upload("sent after");
    await share(early.id, bob);
    await signIn(bob);
    await rotate();
    expect(await read(early.id)).toBe("sent before");
    await signIn(alice);
    const prompts = confirmIdentity.mock.calls.length;
    await share(late.id, bob);
    expect(confirmIdentity).toHaveBeenCalledTimes(prompts);
    // Rotating the owner as well must keep the share made to the recipient's old key.
    await rotate();
    await signIn(bob);
    expect([await read(early.id), await read(late.id)]).toEqual(["sent before", "sent after"]);
  });

  it("stays readable when interrupted and finishes at the next sign-in", async () => {
    await signIn(alice);
    const record = await upload("survives an outage");
    const failRewrap = (url: string, init?: RequestInit) =>
      url.endsWith("/envelopes") && init?.method === "POST"
        ? Response.json({ error: "offline" }, { status: 503 })
        : undefined;
    intercept = failRewrap;
    expect(await rotate()).toMatchObject({ complete: false, failed: ["visit.txt"] });
    expect(await read(record.id)).toBe("survives an outage");
    intercept = () => undefined;
    expect((await signIn(alice)).rewrapPending).toBe(true);
    expect(await read(record.id)).toBe("survives an outage");
    expect((await finishRotation({ userId: alice, password: PASSWORD })).complete).toBe(true);
    expect((await signIn(alice)).rewrapPending).toBeUndefined();
    expect((await envelopes(record.id)).envelope.version).toBe(2);
  });

  it("publishes the new key later if the API was down just after the vault was saved", async () => {
    await signIn(alice);
    const record = await upload("not lost");
    intercept = (url) =>
      url.endsWith("/enroll") ? Response.json({ error: "offline" }, { status: 503 }) : undefined;
    expect((await rotate()).complete).toBe(false);
    intercept = () => undefined;
    await signIn(alice);
    expect((await finishRotation({ userId: alice, password: PASSWORD })).complete).toBe(true);
    expect(await read(record.id)).toBe("not lost");
  });

  it("changes nothing when the password is wrong", async () => {
    await signIn(alice);
    const { revision } = await downloadVault();
    await expect(rotate("wrong password")).rejects.toThrow("Wrong password");
    expect((await downloadVault()).revision).toBe(revision);
  });
});

describe("several devices", () => {
  it("stops a device with the old key from undoing a rotation", async () => {
    await signIn(alice);
    const record = await upload("medical note");
    const { revision } = await downloadVault();
    const otherDevice = structuredClone(getVaultSession()!);
    await rotate();
    const rotated = (await downloadVault()).revision;

    setVaultSession(alice, otherDevice.contents);
    await expect(upload("from the old device")).rejects.toThrow("another device");
    await expect(read(record.id)).rejects.toThrow("unlock your vault again");
    await expect(uploadVaultBlob({} as VaultBlob, revision)).rejects.toThrow("another device");
    await expect(uploadVaultBlob({} as VaultBlob, null)).rejects.toThrow("another device");
    expect((await downloadVault()).revision).toBe(rotated);

    await signIn(alice);
    expect(await read(record.id)).toBe("medical note");
    expect(await read((await upload("works again")).id)).toBe("works again");
  });
});

describe("recovering a vault on a new device", () => {
  it("opens files and shares with the phrase and a new password", async () => {
    await signIn(bob);
    const { recoveryMnemonic, x25519PublicKeyB64 } = await signIn(alice);
    const mine = await upload("my scan");
    await share(mine.id, bob);
    clearVaultSession();
    pins.clear(); // A new device has no saved state.

    const recover = (phrase: string) =>
      recoverVault({ userId: alice, newPassword: "second password", secret: { phrase } });
    await expect(recover(generateRecoveryPhrase())).rejects.toThrow("does not open your vault");
    await expect(recover("not a phrase")).rejects.toThrow("not a valid recovery phrase");
    expect(getVaultSession()).toBeNull();
    const messy = `  ${recoveryMnemonic.toUpperCase().replaceAll(" ", "\n ")} `;
    expect((await recover(messy)).x25519PublicKeyB64).toBe(x25519PublicKeyB64);
    await enrollUnlockedVault();
    expect(await read(mine.id)).toBe("my scan");

    await expect(signIn(alice, PASSWORD)).rejects.toThrow("Wrong password");
    await signIn(alice, "second password");
    expect(await read(mine.id)).toBe("my scan");
    await signIn(bob);
    expect(await read(mine.id)).toBe("my scan");
  });

  it("recovers a rotated vault with the new phrase only", async () => {
    const old = (await signIn(alice)).recoveryMnemonic;
    const record = await upload("older than the rotation");
    const { recoveryMnemonic } = await rotate();
    clearVaultSession();
    const recover = (phrase: string) =>
      recoverVault({ userId: alice, newPassword: "second password", secret: { phrase } });
    await expect(recover(old)).rejects.toThrow("newest phrase");
    await recover(recoveryMnemonic);
    await enrollUnlockedVault();
    expect(await read(record.id)).toBe("older than the rotation");
  });

  it("makes the phrase work for vaults created before recovery existed", async () => {
    const { recoveryMnemonic } = await signIn(alice);
    const { blob, revision } = await downloadVault();
    const { recovery: _recovery, ...legacy } = blob;
    await uploadVaultBlob(legacy, revision);
    const recover = (secret: { phrase: string } | { oldPassword: string }) =>
      recoverVault({ userId: alice, newPassword: "second password", secret });
    await expect(recover({ phrase: recoveryMnemonic })).rejects.toThrow("before recovery phrases");
    await signIn(alice);
    await recover({ phrase: recoveryMnemonic });
    // The previous password also works, for someone who only reset their account password.
    await recoverVault({
      userId: alice,
      newPassword: "third password",
      secret: { oldPassword: "second password" },
    });
    await signIn(alice, "third password");
  });

  it("never sends the phrase, password or private keys to the API", async () => {
    const sent: string[] = [];
    intercept = (url, init) => {
      sent.push(url, typeof init?.body === "string" ? init.body : "");
      return undefined;
    };
    const contents = await signIn(alice);
    await upload("secret");
    const { recoveryMnemonic } = await rotate();
    const now = getVaultSession()!.contents;
    for (const secret of [
      PASSWORD,
      recoveryMnemonic,
      contents.recoveryMnemonic,
      contents.x25519PrivateKeyB64,
      now.x25519PrivateKeyB64,
      now.evmPrivateKeyHex,
    ])
      expect(sent.join("\n")).not.toContain(secret);
    const { blob } = await downloadVault();
    expect((await decryptVault(PASSWORD, alice, blob)).retiredKeys).toHaveLength(1);
  });
});

describe("trusting a rotated key", () => {
  it("rejects a forged, reordered or hidden rotation", async () => {
    await signIn(bob);
    await signIn(alice);
    const first = await upload("one");
    const second = await upload("two");
    await share(first.id, bob);
    await signIn(bob);
    await rotate();
    const { keyRotations, evmAddress } = getVaultSession()!.contents;
    const [rotation] = keyRotations!;
    for (const forged of [
      { ...rotation!, next_public_key: rotation!.previous_public_key },
      { ...rotation!, sequence: 2 },
    ])
      await expect(verifyRotations(bob, evmAddress, [forged])).rejects.toThrow("not valid");

    await signIn(alice);
    const users = await grantRequest<GrantUser[]>("/users", "");
    const user = users.find((item) => item.id === bob)!;
    // A server that hides the rotation cannot make the owner trust the unexplained new key.
    await expect(shareDocumentKey(second.id, { ...user, keyRotations: [] }, "")).rejects.toThrow(
      "identity changed",
    );
    await share(second.id, bob);
    // Nor can it offer the retired key once the new one is known.
    const retired = { ...user, x25519PublicKeyB64: rotation!.previous_public_key };
    await expect(shareDocumentKey(second.id, retired, "")).rejects.toThrow("newer encryption key");
    await expect(shareDocumentKey(second.id, { ...retired, keyRotations: [] }, "")).rejects.toThrow(
      "identity changed",
    );
  });

  it("matches on-chain grants made with the owner's earlier key", async () => {
    const before = (await signIn(alice)).x25519PublicKeyB64;
    await rotate();
    const { contents } = getVaultSession()!;
    const base = { grantee: `0x${"11".repeat(20)}`, resourceId: `0x${"22".repeat(32)}` } as const;
    const onChain = interimCommitment({ ...base, ownerX25519PublicKeyB64: before });
    const ownerKeys = [contents.x25519PublicKeyB64];
    expect(matchCommitment({ ...base, onChain, ownerKeys })).toBeNull();
    ownerKeys.push(contents.keyRotations![0]!.previous_public_key);
    expect(matchCommitment({ ...base, onChain, ownerKeys })).toBe(onChain);
    expect(privateKeyFor(contents, before)).toBeTruthy();
    expect(privateKeyFor(contents, "unknown")).toBeNull();
  });
});
