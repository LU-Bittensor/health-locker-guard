/** Where a patient's records came from, and who has or had access through MediLink. */
import type { AccessGrant } from "@/lib/grant-api";
import { CATEGORY_LABELS, type SnapshotRecord } from "@/lib/record-package";
import type { RecordView } from "@/lib/record-views";

export const UNNAMED_HOSPITAL = "Hospital not named in the record";

export type RecordOrigin = { hospital: string; total: number; categories: [string, number][] };

/** Count each record once, even when several imports contain it. */
export function recordOrigins(records: SnapshotRecord[]): RecordOrigin[] {
  const hospitals = new Map<string, Map<string, number>>();
  for (const record of new Map(records.map((item) => [item.id, item])).values()) {
    const hospital = record.hospital ?? UNNAMED_HOSPITAL;
    const label = CATEGORY_LABELS[record.category] ?? "Other";
    const counts = hospitals.get(hospital) ?? new Map<string, number>();
    counts.set(label, (counts.get(label) ?? 0) + 1);
    hospitals.set(hospital, counts);
  }
  return [...hospitals]
    .map(([hospital, counts]) => ({
      hospital,
      total: [...counts.values()].reduce((sum, count) => sum + count, 0),
      categories: [...counts].sort((a, b) => b[1] - a[1]),
    }))
    .sort((a, b) => b.total - a.total || a.hospital.localeCompare(b.hospital));
}

export type AccessItem = {
  id: string;
  what: string;
  active: boolean;
  /** Plain description of when access ends or ended. */
  until: string;
  /** Whether MediLink still stores a separate copy made for this recipient. */
  copy: "stored" | "deleting" | "deleted" | "none";
};
export type AccessHistory = { recipientId: string; name: string; items: AccessItem[] };

const day = (value: string) => new Date(value).toLocaleDateString();

export function accessHistory(
  owner: string,
  views: RecordView[],
  grants: AccessGrant[],
): AccessHistory[] {
  const people = new Map<string, AccessHistory>();
  const add = (recipientId: string, name: string, item: AccessItem) => {
    const person = people.get(recipientId) ?? { recipientId, name, items: [] };
    person.items.push(item);
    people.set(recipientId, person);
  };
  for (const view of views) {
    if (view.owner_id !== owner) continue;
    const active = view.status === "active";
    const verb = view.status === "revoked" ? "You ended it" : "Expired";
    add(view.recipient_id, view.recipient_name, {
      id: view.id,
      what: `Temporary view shared ${day(view.created_at)}`,
      active,
      until: active
        ? `Until ${new Date(view.expires_at).toLocaleString()}`
        : `${verb} ${day(view.ended_at ?? view.expires_at)}`,
      copy: view.deleted_at ? "deleted" : active ? "stored" : "deleting",
    });
  }
  // The same share can be listed by both the API and the blockchain.
  const seen = new Set<string>();
  const live = (grant: AccessGrant) => Number(grant.status === "active");
  for (const grant of [...grants].sort((a, b) => live(b) - live(a))) {
    const key = `${grant.recipient_id}:${grant.record_ids.join()}`;
    if (grant.owner_id !== owner || seen.has(key)) continue;
    if (!["active", "revoked", "revoking"].includes(grant.status)) continue;
    seen.add(key);
    const active = grant.status === "active";
    add(grant.recipient_id, grant.recipient_name, {
      id: grant.id,
      what: grant.record_name,
      active,
      until: active ? "No end date" : "You ended it",
      copy: "none",
    });
  }
  return [...people.values()].sort(
    (a, b) =>
      Number(b.items.some((item) => item.active)) - Number(a.items.some((item) => item.active)) ||
      a.name.localeCompare(b.name),
  );
}
