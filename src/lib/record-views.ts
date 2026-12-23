/** Temporary, read-only views of chosen records for one recipient. */
import type { Address } from "viem";
import {
  bytes,
  confirmDocumentIdentity,
  encryptDocument,
  unwrapDocumentKey,
  wrapDocumentKey,
} from "@/lib/document-crypto";
import {
  documentVault,
  grantRequest,
  viewDocument,
  type GrantRecord,
  type GrantUser,
} from "@/lib/grant-api";
import { parsePackage, type RecordPackage, type Snapshot } from "@/lib/record-package";
import { grantRecordOnChain, registryConfigured, revokeAccessOnChain } from "@/lib/registry-wallet";
import { enrollUnlockedVault } from "@/lib/vault-enroll";

export type RecordView = {
  id: string;
  owner_id: string;
  owner_name: string;
  recipient_id: string;
  recipient_name: string;
  status: "active" | "expired" | "revoked";
  created_at: string;
  expires_at: string;
  ended_at: string | null;
  /** Set once storage confirms that the encrypted file is gone. */
  deleted_at: string | null;
};

export const listRecordViews = () => grantRequest<RecordView[]>("/views", "");

/** Saved Epic imports that this vault can open, newest first. */
export async function listSnapshots(): Promise<GrantRecord[]> {
  const records = await grantRequest<GrantRecord[]>("/records", "");
  return records
    .filter((record) => record.client_encrypted && record.kind === "Epic import")
    .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
}
export async function openSnapshot(id: string, signal: AbortSignal): Promise<Snapshot> {
  return JSON.parse(await (await viewDocument(id, "", signal)).text()) as Snapshot;
}

async function chainEnabled() {
  const { chain } = await grantRequest<{ chain: boolean }>("/health", "");
  if (chain && !registryConfigured())
    throw new Error("Blockchain access is not set up on this site, so records cannot be shared.");
  return chain;
}

export async function createRecordView(input: {
  recipient: GrantUser;
  content: RecordPackage;
  expiresAt: Date;
}): Promise<RecordView> {
  const { recipient, content, expiresAt } = input;
  const session = await documentVault();
  if (!recipient.x25519PublicKeyB64)
    throw new Error("The recipient must sign in and unlock their vault first.");
  const chain = await chainEnabled();
  await enrollUnlockedVault("");
  await confirmDocumentIdentity(
    session.userId,
    recipient.id,
    recipient.wallet,
    recipient.x25519PublicKeyB64,
    recipient.keyRotations,
  );
  const original = new TextEncoder().encode(JSON.stringify(content));
  if (original.length > 10 * 1024 * 1024)
    throw new Error("This view is larger than 10 MB. Choose fewer records.");
  // Every view has its own random key, so it can never open the vault copy or another view.
  const { ciphertext, info } = await encryptDocument(original, "text/plain", session);
  original.fill(0);
  const key = await unwrapDocumentKey(info, session);
  const envelope = await wrapDocumentKey(
    key,
    info.manifest,
    session,
    recipient.id,
    recipient.x25519PublicKeyB64,
  ).finally(() => key.fill(0));
  const body = new FormData();
  body.append("file", new Blob([bytes(ciphertext)], { type: "application/octet-stream" }), "view");
  body.append(
    "view",
    JSON.stringify({
      recipient_id: recipient.id,
      expires_at: expiresAt.toISOString(),
      client_info: info,
      envelope,
    }),
  );
  const view = await grantRequest<RecordView>("/views", "", { method: "POST", body });
  if (chain) {
    try {
      await grantRecordOnChain({
        recordId: view.id,
        grantee: recipient.wallet as Address,
        ownerX25519PublicKeyB64: session.contents.x25519PublicKeyB64,
      });
    } catch (cause) {
      // The recipient cannot open a view without the grant, so do not leave a stored copy.
      await grantRequest(`/views/${view.id}/end`, "", { method: "POST", body: "{}" });
      throw new Error("Access could not be recorded, so nothing was shared. Please try again.", {
        cause,
      });
    }
  }
  return view;
}

/** Stops access and deletes the stored view. The blockchain entry is tidied up afterwards. */
export async function endRecordView(
  view: RecordView,
  recipientWallet: string | undefined,
): Promise<RecordView> {
  const ended = await grantRequest<RecordView>(`/views/${view.id}/end`, "", {
    method: "POST",
    body: "{}",
  });
  try {
    if (recipientWallet && (await chainEnabled()))
      await revokeAccessOnChain({ recordId: view.id, grantee: recipientWallet as Address });
  } catch (cause) {
    // Access is already blocked and the file is deleted; the old entry points to nothing.
    console.warn("The ended view's blockchain grant was not removed:", cause);
  }
  return ended;
}

export async function openRecordView(
  view: RecordView,
  signal: AbortSignal,
): Promise<RecordPackage> {
  const file = await viewDocument(view.id, "", signal, { ownerId: view.owner_id });
  return parsePackage(await file.text());
}
