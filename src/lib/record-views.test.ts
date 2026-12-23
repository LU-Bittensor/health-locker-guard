/** Creating, opening, ending and re-keying views through the real client code.
 *
 * Uses an in-memory API by default. To run against the Python API, see backend/RECORD_VIEWS.md.
 */
import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { grantRequest, uploadDocument, type GrantUser } from "@/lib/grant-api";
import { buildPackage, snapshotRecords, type Snapshot } from "@/lib/record-package";
import {
  createRecordView,
  endRecordView,
  listRecordViews,
  listSnapshots,
  openRecordView,
  openSnapshot,
} from "@/lib/record-views";
import { grantRecordOnChain, revokeAccessOnChain } from "@/lib/registry-wallet";
import { generateRecoveryPhrase } from "@/lib/vault-crypto";
import { enrollUnlockedVault } from "@/lib/vault-enroll";
import { rotateVaultKey, unlockOrCreateVault } from "@/lib/vault-flow";
import { clearVaultSession } from "@/lib/vault-session";
import { createFakeApi } from "@/lib/fixtures/fake-grant-api";

const state = vi.hoisted(() => ({ userId: "", registry: false }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: { user: { id: state.userId }, access_token: state.userId } },
        error: null,
      }),
    },
  },
}));
vi.mock("hash-wasm", () => ({
  argon2id: async ({ password, salt }: { password: string; salt: Uint8Array }) =>
    bytesToHex(sha256(concatBytes(utf8ToBytes(password), salt))),
}));
vi.mock("@/lib/faucet", () => ({ ensureGas: vi.fn() }));
vi.mock("@/lib/registry-wallet", async (original) => ({
  ...(await original<typeof import("@/lib/registry-wallet")>()),
  registryConfigured: () => state.registry,
  grantRecordOnChain: vi.fn(async () => "0x1"),
  revokeAccessOnChain: vi.fn(async () => "0x2"),
}));

// Never a full URL: .env names a deployed API, which these tests must not write to.
const livePort = process.env["VAULT_LIVE_API_PORT"];
const realFetch = globalThis.fetch;
const text = readFileSync(new URL("./fixtures/epic-snapshot.json", import.meta.url), "utf8");
const snapshot = JSON.parse(text) as Snapshot;
const PASSWORD = "first password";
const signal = () => new AbortController().signal;
let patient: string, clinic: string, other: string;
let bodies: string[];
let chain: boolean;

async function signIn(userId: string) {
  clearVaultSession();
  state.userId = userId;
  await unlockOrCreateVault({ userId, password: PASSWORD });
  await enrollUnlockedVault();
}
async function share() {
  const users = await grantRequest<GrantUser[]>("/users", "");
  const labs = snapshotRecords(snapshot).filter((record) => record.category === "laboratory");
  return createRecordView({
    recipient: users.find((user) => user.id === clinic)!,
    content: buildPackage(snapshot, new Set(labs.map((record) => record.id))).content,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
}

beforeEach(async () => {
  [patient, clinic, other] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  bodies = [];
  chain = false;
  state.registry = false;
  vi.mocked(grantRecordOnChain).mockClear();
  vi.mocked(revokeAccessOnChain).mockClear();
  const fake = createFakeApi();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.body instanceof FormData)
      for (const value of init.body.values())
        bodies.push(typeof value === "string" ? value : await value.text());
    if (chain && url.endsWith("/health")) return Response.json({ chain: true });
    if (!livePort) return fake(url, init);
    const { pathname, search } = new URL(url);
    return realFetch(`http://127.0.0.1:${Number(livePort)}${pathname}${search}`, init);
  });
  const pins = new Map<string, string>();
  vi.stubGlobal("window", { confirm: () => true });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => pins.get(key) ?? null,
    setItem: (key: string, value: string) => pins.set(key, value),
  });
  await signIn(clinic);
  await signIn(other);
  await signIn(patient);
});
afterEach(() => {
  clearVaultSession();
  vi.unstubAllGlobals();
});

describe("temporary record views", () => {
  it("gives the recipient only the chosen records, and nobody else anything", async () => {
    const view = await share();
    const sent = bodies.join("\n");
    for (const secret of ["cholesterol", "Test Patient", "Riverbend"])
      expect(sent).not.toContain(secret);

    await signIn(clinic);
    const [received] = await listRecordViews();
    const opened = await openRecordView(received!, signal());
    expect(opened.records.map((record) => record.name).sort()).toEqual([
      "Hemoglobin A1c",
      "LDL cholesterol",
    ]);
    await signIn(other);
    expect(await listRecordViews()).toEqual([]);
    await expect(openRecordView(view, signal())).rejects.toThrow("access denied");
  });

  it("deletes the view when the patient ends it", async () => {
    const view = await share();
    const ended = await endRecordView(view, undefined);
    expect(ended.status).toBe("revoked");
    expect(ended.deleted_at).toBeTruthy();
    await signIn(clinic);
    await expect(openRecordView(view, signal())).rejects.toThrow("not found");
  });

  it("builds a view from the saved import, without changing it", async () => {
    const file = new File([text], "Epic-snapshot.txt", { type: "text/plain" });
    await uploadDocument(file, "", "", "Epic import");
    await share();
    if (livePort) {
      const [saved, ...rest] = await listSnapshots();
      expect(rest).toEqual([]);
      expect(await openSnapshot(saved!.id, signal())).toEqual(snapshot);
    }
    expect(await grantRequest<unknown[]>("/records", "")).toHaveLength(1);
  });

  it("still opens after the patient replaces their vault key", async () => {
    await share();
    const recoveryMnemonic = generateRecoveryPhrase();
    const result = await rotateVaultKey({ userId: patient, password: PASSWORD, recoveryMnemonic });
    expect(result).toMatchObject({ complete: true, total: 1, failed: [] });
    await signIn(clinic);
    const [received] = await listRecordViews();
    expect((await openRecordView(received!, signal())).records).toHaveLength(2);
  });

  it("adds a blockchain grant when the API requires one, and removes it afterwards", async () => {
    chain = true;
    await expect(share()).rejects.toThrow("not set up");
    expect(await listRecordViews()).toEqual([]);
    state.registry = true;
    const view = await share();
    expect(grantRecordOnChain).toHaveBeenCalledWith(expect.objectContaining({ recordId: view.id }));
    await endRecordView(view, "0x0000000000000000000000000000000000000001");
    expect(revokeAccessOnChain).toHaveBeenCalledOnce();
  });

  it("keeps nothing stored when the blockchain grant fails", async () => {
    chain = state.registry = true;
    vi.mocked(grantRecordOnChain).mockRejectedValueOnce(new Error("network"));
    await expect(share()).rejects.toThrow("nothing was shared");
    const active = (await listRecordViews()).filter((view) => view.status === "active");
    expect(active).toEqual([]);
  });
});
