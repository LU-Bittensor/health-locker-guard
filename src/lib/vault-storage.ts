import { grantRequest } from "@/lib/grant-api";
import { isVaultBlob, type VaultBlob } from "@/lib/vault-crypto";

type PresignResponse = {
  url: string;
  method: "PUT" | "GET";
  object_key: string;
  backend: "hippius" | "local";
  headers?: Record<string, string>;
};

export type VaultStatus = {
  exists: boolean;
  user_id: string;
  object_key: string;
  backend: "hippius" | "local";
};

/** demoUser is ignored unless VITE_GRANT_DEMO is enabled. */
const DEMO_PLACEHOLDER = "patient";

export async function fetchVaultStatus(demoUser = DEMO_PLACEHOLDER): Promise<VaultStatus> {
  return grantRequest<VaultStatus>("/vault/status", demoUser);
}

async function sha256(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

/**
 * Save the vault only if the stored copy is still `replaces` (null: none exists yet).
 * Another device may have changed it, and overwriting that copy would lose its keys.
 * Returns the revision of the saved copy.
 */
export async function uploadVaultBlob(
  blob: VaultBlob,
  replaces: string | null,
  demoUser = DEMO_PLACEHOLDER,
): Promise<string> {
  const text = JSON.stringify(blob);
  const revision = await sha256(text);
  try {
    await putVault(text, replaces, demoUser);
  } catch (error) {
    // The save may have succeeded even though its response was lost.
    const stored = await downloadVault(demoUser).catch(() => null);
    if (stored?.revision !== revision) throw error;
  }
  return revision;
}

async function putVault(text: string, replaces: string | null, demoUser: string): Promise<void> {
  const presign = await grantRequest<PresignResponse>("/vault/presign-put", demoUser, {
    method: "POST",
    body: JSON.stringify({ expected_sha256: replaces }),
  });
  const response = await fetch(presign.url, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(presign.headers || {}),
    },
    body: text,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      (response.status === 409 && body.error) || "Failed to upload encrypted vault to storage.",
    );
  }
}

/** The stored vault and the revision to pass to `uploadVaultBlob` when replacing it. */
export async function downloadVault(
  demoUser = DEMO_PLACEHOLDER,
): Promise<{ blob: VaultBlob; revision: string }> {
  const status = await fetchVaultStatus(demoUser);
  if (!status.exists) {
    throw new Error("No vault keystore found for this account.");
  }
  const presign = await grantRequest<PresignResponse>("/vault/presign-get", demoUser, {
    method: "POST",
  });
  const response = await fetch(presign.url, { method: "GET" });
  if (response.status === 404) {
    throw new Error("No vault keystore found for this account.");
  }
  if (!response.ok) {
    throw new Error("Failed to download encrypted vault from storage.");
  }
  const text = await response.text();
  const body: unknown = JSON.parse(text);
  if (!isVaultBlob(body)) {
    throw new Error("Downloaded vault blob is invalid.");
  }
  return { blob: body, revision: await sha256(text) };
}
