import { getVaultSession } from "@/lib/vault-session";
import {
  encryptDocument,
  decryptDocument,
  unwrapDocumentKey,
  wrapDocumentKey,
  confirmDocumentIdentity,
  rewrapEnvelopes,
  senderKey,
  bytes,
  type EncryptionInfo,
  type KeyEnvelope,
} from "@/lib/document-crypto";
import type { KeyRotation } from "@/lib/vault-keys";
import { supabase } from "@/integrations/supabase/client";

// Never include fixture authentication in a production build.
export const localGrantDemo = import.meta.env.DEV && import.meta.env["VITE_GRANT_DEMO"] === "true";
const apiBase = import.meta.env["VITE_GRANT_API_URL"] || "http://127.0.0.1:5001";

export type GrantUser = {
  id: string;
  name: string;
  wallet: string;
  x25519PublicKeyB64?: string | null;
  /** Wallet-signed history of encryption-key changes, oldest first. */
  keyRotations?: KeyRotation[];
};

export type GrantRecord = {
  client_encrypted?: boolean;
  id: string;
  name: string;
  kind: string;
  owner_id?: string;
  tags?: string[];
  mime_type?: string | null;
  size?: number | null;
  has_document?: boolean;
  created_at?: string;
  share_note?: string;
};

export type AccessGrant = {
  id: string;
  document?: GrantRecord | null;
  owner_id: string;
  owner_name: string;
  recipient_id: string;
  recipient_name: string;
  permission?: "preview" | "download";
  scope: string;
  record_name: string;
  contract_address: string | null;
  deploy_tx: string | null;
  resource_tx: string | null;
  resource_id: string;
  recipient_wallet: string;
  register_tx: string | null;
  revoke_tx: string | null;
  registry_revoked: boolean;
  chain_enabled: boolean;
  record_ids: string[];
  status: "pending" | "active" | "failed" | "revoking" | "revoked";
  tx_hash: string | null;
  error: string | null;
};

async function authenticatedRequest(
  path: string,
  demoUser: string,
  init: RequestInit = {},
): Promise<Response> {
  let token: string | undefined;
  if (localGrantDemo) {
    if (!["localhost", "127.0.0.1"].includes(window.location.hostname)) {
      throw new Error("The grant demo is available only on localhost.");
    }
    token = `demo-${demoUser}`;
  } else {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    token = data.session?.access_token;
    if (!token) throw new Error("Sign in to manage access.");
  }
  // Let the browser set multipart boundaries; never force JSON on FormData.
  const isFormData = typeof FormData !== "undefined" && init.body instanceof FormData;
  const response = await fetch(`${apiBase}/api${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...init.headers,
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error || "Request failed. Please try again.");
  }
  return response;
}

export async function grantRequest<T>(
  path: string,
  demoUser: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await authenticatedRequest(path, demoUser, init);
  return response.json() as Promise<T>;
}

export async function documentVault() {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  const session = getVaultSession();
  if (!session || session.userId !== data.session?.user.id)
    throw new Error("Unlock the vault for the signed-in account to encrypt or open documents.");
  return session;
}

function documentMime(file: File, content: Uint8Array): string {
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (extension === "pdf" && new TextDecoder().decode(content.slice(0, 5)) === "%PDF-")
    return "application/pdf";
  if (extension === "png" && [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => content[i] === v))
    return "image/png";
  if (
    ["jpg", "jpeg"].includes(extension || "") &&
    content[0] === 255 &&
    content[1] === 216 &&
    content[2] === 255
  )
    return "image/jpeg";
  if (extension === "txt" && !content.includes(0)) {
    new TextDecoder("utf-8", { fatal: true }).decode(content);
    return "text/plain";
  }
  throw new Error("Choose a PDF, PNG, JPEG or UTF-8 text file matching its extension.");
}

export async function uploadDocument(
  file: File,
  tags: string,
  demoUser: string,
  kind?: string,
  recordId?: string,
  expectedUser?: string,
) {
  const body = new FormData();
  if (localGrantDemo) {
    body.append("file", file);
  } else {
    const session = await documentVault();
    if (expectedUser && session.userId !== expectedUser)
      throw new Error("Account changed during import.");
    if (!file.size || file.size > 10 * 1024 * 1024)
      throw new Error("Choose a non-empty document up to 10 MB.");
    const { enrollUnlockedVault } = await import("@/lib/vault-enroll");
    await enrollUnlockedVault(demoUser);
    const original = new Uint8Array(await file.arrayBuffer());
    const mime = documentMime(file, original);
    const encrypted = await encryptDocument(original, mime, session, recordId);
    original.fill(0);
    body.append(
      "file",
      new Blob([bytes(encrypted.ciphertext)], { type: "application/octet-stream" }),
      file.name,
    );
    body.append("client_info", JSON.stringify(encrypted.info));
  }
  body.append("tags", tags);
  if (kind?.trim()) body.append("kind", kind.trim());
  return grantRequest<GrantRecord>("/records", demoUser, { method: "POST", body });
}

export async function shareDocumentKey(recordId: string, recipient: GrantUser, demoUser: string) {
  const info = await grantRequest<EncryptionInfo & { client_encrypted: boolean }>(
    `/records/${encodeURIComponent(recordId)}/encryption`,
    demoUser,
  );
  if (!info.client_encrypted) return; // Existing files retain their legacy access path.
  const session = await documentVault();
  if (info.manifest.record_id !== recordId || info.manifest.owner_id !== session.userId)
    throw new Error("Document owner mismatch.");
  if (!recipient.x25519PublicKeyB64)
    throw new Error("Recipient must unlock and enroll their vault.");
  await confirmDocumentIdentity(
    session.userId,
    recipient.id,
    recipient.wallet,
    recipient.x25519PublicKeyB64,
    recipient.keyRotations,
  );
  const key = await unwrapDocumentKey(info, session);
  try {
    const envelope = await wrapDocumentKey(
      key,
      info.manifest,
      session,
      recipient.id,
      recipient.x25519PublicKeyB64,
    );
    await grantRequest(`/records/${encodeURIComponent(recordId)}/encryption`, demoUser, {
      method: "POST",
      body: JSON.stringify({ recipient_id: recipient.id, envelope }),
    });
  } finally {
    key.fill(0);
  }
}

/** Move every owned document key, and each share of it, to the vault's current key.
 * Safe to repeat: documents that are already done are skipped. Files are not re-uploaded. */
export async function rewrapOwnedDocuments(
  demoUser = "patient",
  onProgress?: (done: number, total: number) => void,
): Promise<{ total: number; failed: string[] }> {
  const session = await documentVault();
  const current = session.contents.x25519PublicKeyB64;
  const views = await grantRequest<
    { id: string; owner_id: string; recipient_name: string; status: string }[]
  >("/views", demoUser);
  const records = [
    ...(await listOwnedRecords(demoUser)).filter((record) => record.client_encrypted),
    ...views
      .filter((view) => view.owner_id === session.userId && view.status === "active")
      .map((view) => ({ id: view.id, name: `Record view for ${view.recipient_name}` })),
  ];
  const failed: string[] = [];
  for (const [index, record] of records.entries()) {
    onProgress?.(index, records.length);
    const path = `/records/${encodeURIComponent(record.id)}/envelopes`;
    try {
      const saved = await grantRequest<EncryptionInfo & { shares: KeyEnvelope[] }>(path, demoUser);
      if (saved.manifest.record_id !== record.id) throw new Error("Document identity mismatch.");
      const isCurrent = (envelope: KeyEnvelope) => senderKey(saved.manifest, envelope) === current;
      if (isCurrent(saved.envelope) && saved.shares.every(isCurrent)) continue;
      const next = await rewrapEnvelopes(saved, saved.shares, session);
      await grantRequest(path, demoUser, { method: "POST", body: JSON.stringify(next) });
    } catch {
      failed.push(record.name);
    }
  }
  onProgress?.(records.length, records.length);
  return { total: records.length, failed };
}

/** Keys the owner has replaced, which older on-chain grants may still name. */
export function previousKeys(user: GrantUser | undefined): string[] {
  return (user?.keyRotations ?? []).map((rotation) => rotation.previous_public_key);
}

export async function viewDocument(
  id: string,
  demoUser: string,
  signal: AbortSignal,
  opts: boolean | { download?: boolean; ownerId?: string } = false,
) {
  const download = typeof opts === "boolean" ? opts : Boolean(opts.download);
  const ownerIdOpt = typeof opts === "boolean" ? undefined : opts.ownerId;
  const { registryConfigured, proveSharedOpenAccess } = await import("@/lib/registry-wallet");
  let users: GrantUser[] | null = null;

  // Grantee opens: prove on-chain BEFORE fetching encryption/bytes. Never load a
  // shared file without AccessGranted (requestChallenge + verifyAccess).
  if (registryConfigured()) {
    const session = await documentVault();
    // Prefer caller-provided ownerId (from grant/ledger row) so we do not hit
    // ACL-gated metadata before the on-chain proof completes.
    let ownerId = ownerIdOpt;
    if (!ownerId) {
      const meta = await fetchRecordMetadata(id, demoUser);
      ownerId = meta.owner_id;
    }
    if (ownerId && ownerId !== session.userId) {
      users = await grantRequest<GrantUser[]>("/users", demoUser, { signal });
      const owner = users.find((user) => user.id === ownerId);
      const ownerX25519 = owner?.x25519PublicKeyB64;
      if (!ownerX25519) {
        throw new Error(
          "Owner encryption public key is unknown; cannot prove access when opening this shared file.",
        );
      }
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const result = await proveSharedOpenAccess({
        recordId: id,
        ownerX25519PublicKeyB64: ownerX25519,
        ownerPreviousKeys: previousKeys(owner),
      });
      if (!result.granted) {
        throw new Error("On-chain access proof failed — no active grant for this shared file.");
      }
    }
  }

  const info = await grantRequest<EncryptionInfo & { client_encrypted: boolean }>(
    `/records/${encodeURIComponent(id)}/encryption`,
    demoUser,
    { signal },
  );
  const session = info.client_encrypted || registryConfigured() ? await documentVault() : null;
  if (session && info.client_encrypted) {
    if (info.manifest.record_id !== id) throw new Error("Document identity mismatch.");
    if (info.manifest.owner_id !== session.userId) {
      users ??= await grantRequest<GrantUser[]>("/users", demoUser, { signal });
      await confirmDocumentIdentity(
        session.userId,
        info.manifest.owner_id,
        info.manifest.owner_wallet,
        senderKey(info.manifest, info.envelope),
        users.find((user) => user.id === info.manifest.owner_id)?.keyRotations,
        "open",
      );
    }
  }

  const response = await authenticatedRequest(
    `/records/${encodeURIComponent(id)}/${download ? "download" : "document"}`,
    demoUser,
    { method: "POST", signal },
  );
  if (!session || !info.client_encrypted) return response.blob();
  const original = await decryptDocument(
    new Uint8Array(await response.arrayBuffer()),
    info,
    session,
  );
  if (getVaultSession() !== session)
    throw new Error("Vault was locked while opening the document.");
  return new Blob([bytes(original)], { type: info.manifest.mime });
}

/** List documents owned by the signed-in user (grant API → Supabase records). */
export async function listOwnedRecords(demoUser = "patient"): Promise<GrantRecord[]> {
  return grantRequest<GrantRecord[]>("/records", demoUser);
}

/** Metadata for a record the caller owns or is authorized to view (API or on-chain grant). */
export async function fetchRecordMetadata(
  recordId: string,
  demoUser = "patient",
): Promise<GrantRecord> {
  return grantRequest<GrantRecord>(`/records/${encodeURIComponent(recordId)}`, demoUser);
}

/** Encrypt a new document in the browser and upload ciphertext through the API. */
export async function uploadOwnedRecord(
  input: { file: File; tags?: string; kind?: string },
  demoUser = "patient",
): Promise<GrantRecord> {
  return uploadDocument(input.file, input.tags?.trim() || "", demoUser, input.kind);
}
