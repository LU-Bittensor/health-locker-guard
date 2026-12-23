/** Test-only stand-in for the parts of the Python grant API used by vault rotation.
 * The Python tests check the real server's rules, including signature validation. */
import type { EncryptionInfo, KeyEnvelope } from "@/lib/document-crypto";
import { senderKey } from "@/lib/document-crypto";
import type { KeyRotation } from "@/lib/vault-keys";

type User = { id: string; name: string; wallet: string; key: string; rotations: KeyRotation[] };
type Doc = {
  owner: string;
  name: string;
  info: EncryptionInfo;
  data: ArrayBuffer;
  shares: Map<string, KeyEnvelope>;
  granted: Set<string>;
  view?: { recipient_id: string; created_at: string; expires_at: string };
};
const STALE =
  "This vault key was replaced on another device. Sign out, then unlock your vault again.";

async function sha256(text: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

export function createFakeApi() {
  const users = new Map<string, User>();
  const vaults = new Map<string, string>();
  const docs = new Map<string, Doc>();
  const fail = (error: string, status: number) => Response.json({ error }, { status });
  const describeView = (id: string, doc: Doc) => ({
    id,
    owner_id: doc.owner,
    owner_name: doc.owner,
    recipient_name: doc.view!.recipient_id,
    ...doc.view,
    status: "active",
    ended_at: null,
    deleted_at: null,
  });

  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const path = url.pathname.replace("/api", "");
    const post = init.method === "POST";
    if (path === "/vault/local-object") {
      const user = url.searchParams.get("user")!;
      if (init.method !== "PUT") return new Response(vaults.get(user));
      const stored = vaults.get(user);
      if (url.searchParams.get("expected") !== String(stored ? await sha256(stored) : null))
        return fail("Your vault was changed on another device.", 409);
      vaults.set(user, String(init.body));
      return Response.json({ ok: true });
    }
    const uid = new Headers(init.headers).get("Authorization")!.replace("Bearer ", "");
    const me = users.get(uid);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    const vaultUrl = `${url.origin}/api/vault/local-object?user=${uid}`;
    if (path === "/vault/status") return Response.json({ exists: vaults.has(uid) });
    if (path === "/vault/presign-get") return Response.json({ url: vaultUrl });
    if (path === "/vault/presign-put")
      return Response.json({ url: `${vaultUrl}&expected=${body.expected_sha256}` });
    if (path === "/enroll") {
      const rotations: KeyRotation[] = body.keyRotations ?? [];
      if (rotations.length < (me?.rotations.length ?? 0)) return fail(STALE, 409);
      const user = { id: uid, name: uid, wallet: body.evmAddress, key: body.x25519PublicKeyB64 };
      users.set(uid, { ...user, rotations });
      return Response.json(user);
    }
    if (path === "/users")
      return Response.json(
        [...users.values()]
          .filter((user) => user.id !== uid)
          .map(({ key, rotations, ...user }) => ({
            ...user,
            x25519PublicKeyB64: key,
            keyRotations: rotations,
          })),
      );
    if (path === "/grants") {
      for (const id of body.record_ids) docs.get(id)!.granted.add(body.recipient_id);
      return Response.json({ grants: [] });
    }
    if (path === "/health") return Response.json({ chain: false });
    if (path === "/views" && post) {
      const form = init.body as FormData;
      const view = JSON.parse(String(form.get("view")));
      const info = view.client_info as EncryptionInfo;
      const { recipient_id, expires_at } = view;
      const doc: Doc = {
        owner: uid,
        name: "record-view.txt",
        info,
        data: await (form.get("file") as File).arrayBuffer(),
        shares: new Map([[recipient_id, view.envelope]]),
        granted: new Set([recipient_id]),
        view: { recipient_id, expires_at, created_at: new Date().toISOString() },
      };
      docs.set(info.manifest.record_id, doc);
      return Response.json(describeView(info.manifest.record_id, doc));
    }
    if (path === "/views")
      return Response.json(
        [...docs]
          .filter(([, doc]) => doc.view && [doc.owner, doc.view.recipient_id].includes(uid))
          .map(([id, doc]) => describeView(id, doc)),
      );
    const ending = path.match(/^\/views\/([^/]+)\/end$/);
    if (ending) {
      const doc = docs.get(ending[1]!);
      if (doc?.owner !== uid) return fail("View not found", 404);
      docs.delete(ending[1]!);
      const now = new Date().toISOString();
      return Response.json({
        ...describeView(ending[1]!, doc),
        status: "revoked",
        ended_at: now,
        deleted_at: now,
      });
    }
    if (path === "/records" && post) {
      const form = init.body as FormData;
      const info = JSON.parse(String(form.get("client_info"))) as EncryptionInfo;
      const file = form.get("file") as File;
      const id = info.manifest.record_id;
      const data = await file.arrayBuffer();
      docs.set(id, {
        owner: uid,
        name: file.name,
        info,
        data,
        shares: new Map(),
        granted: new Set(),
      });
      return Response.json({ id, name: file.name });
    }
    if (path === "/records")
      return Response.json(
        [...docs]
          .filter(([, doc]) => doc.owner === uid && !doc.view)
          .map(([id, doc]) => ({ id, name: doc.name, client_encrypted: true })),
      );
    const [, id, action] = path.match(/^\/records\/([^/]+)\/(\w+)$/)!;
    const doc = docs.get(id!);
    if (!doc) return fail("Record not found", 404);
    const { manifest } = doc.info;
    if (doc.owner !== uid && ((post && action !== "document") || !doc.granted.has(uid)))
      return fail("Record not found or access denied", 403);
    if (action === "document") return new Response(doc.data);
    if (action === "envelopes") {
      if (!post) return Response.json({ ...doc.info, shares: [...doc.shares.values()] });
      if (senderKey(manifest, body.envelope) !== me!.key) return fail(STALE, 409);
      for (const share of body.shares) doc.shares.set(share.recipient_id, share);
      doc.info = { manifest, envelope: body.envelope };
      return Response.json({ saved: true });
    }
    if (post) {
      if (senderKey(manifest, body.envelope) !== me!.key) return fail(STALE, 409);
      doc.shares.set(body.recipient_id, body.envelope);
      return Response.json({ saved: true });
    }
    const envelope = doc.owner === uid ? doc.info.envelope : doc.shares.get(uid);
    return Response.json({ client_encrypted: true, manifest, envelope });
  };
}
