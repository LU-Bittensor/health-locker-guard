import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { grantRequest, type AccessGrant, type GrantRecord } from "@/lib/grant-api";
import {
  accessHistory,
  recordOrigins,
  type AccessHistory,
  type AccessItem,
  type RecordOrigin,
} from "@/lib/record-locations";
import { snapshotRecords, type SnapshotRecord } from "@/lib/record-package";
import { listRecordViews, listSnapshots, openSnapshot } from "@/lib/record-views";

const section = "rounded-xl border border-line/70 bg-surface/70";
const COPY_TEXT: Record<AccessItem["copy"], string> = {
  stored: "MediLink stores a temporary encrypted copy for them",
  deleting: "Temporary copy is being deleted",
  deleted: "Temporary copy deleted",
  none: "Opens the copy in your vault",
};
type Loaded = {
  origins: RecordOrigin[];
  uploads: number;
  unread: number;
  people: AccessHistory[];
};

async function load(account: string, signal: AbortSignal): Promise<Loaded> {
  const [views, grants, records, imports] = await Promise.all([
    listRecordViews(),
    grantRequest<AccessGrant[]>("/grants", ""),
    grantRequest<GrantRecord[]>("/records", ""),
    listSnapshots(),
  ]);
  const found: SnapshotRecord[] = [];
  let unread = 0;
  // One at a time, so several large imports are not all held in memory at once.
  for (const item of imports) {
    try {
      found.push(...snapshotRecords(await openSnapshot(item.id, signal)));
    } catch (cause) {
      if (signal.aborted) throw cause;
      unread += 1;
    }
  }
  return {
    origins: recordOrigins(found),
    uploads: records.filter((record) => !record.kind.startsWith("Epic import")).length,
    unread: unread + records.filter((record) => record.kind === "Epic import (legacy)").length,
    people: accessHistory(account, views, grants),
  };
}

export function RecordLocations({ account }: { account: string }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    load(account, controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setData(loaded);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "Could not load this page.");
      });
    return () => controller.abort();
  }, [account]);

  if (error)
    return (
      <p role="alert" className="text-red-400">
        {error}
      </p>
    );
  if (!data) return <p role="status">Opening your records…</p>;
  return (
    <>
      <section className={section} aria-labelledby="record-origins">
        <div className="px-5 py-4">
          <h2 id="record-origins" className="text-lg font-semibold">
            Hospitals your records came from
          </h2>
          <p className="mt-1 text-sm text-mut">
            These hospitals created the records and normally keep their own originals. Your vault
            holds the only permanent copy in MediLink.
          </p>
        </div>
        <ul>
          {data.origins.map((origin) => (
            <li key={origin.hospital} className="border-t border-line px-5 py-4">
              <p className="font-medium">
                {origin.hospital} · {origin.total === 1 ? "1 record" : `${origin.total} records`}
              </p>
              <p className="mt-1 text-sm text-mut">
                {origin.categories.map(([label, count]) => `${label}: ${count}`).join(" · ")}
              </p>
            </li>
          ))}
          {data.uploads > 0 && (
            <li className="border-t border-line px-5 py-4">
              <p className="font-medium">
                Uploaded by you · {data.uploads === 1 ? "1 document" : `${data.uploads} documents`}
              </p>
            </li>
          )}
          {!data.origins.length && !data.uploads && (
            <li className="border-t border-line px-5 py-4 text-sm text-mut">
              No records yet.{" "}
              <Link to="/external-import" className="text-aurora underline">
                Import your records
              </Link>
            </li>
          )}
          {data.unread > 0 && (
            <li className="border-t border-line px-5 py-4 text-sm text-mut">
              {data.unread === 1 ? "1 import" : `${data.unread} imports`} could not be included
              here.
            </li>
          )}
        </ul>
      </section>
      <section className={section} aria-labelledby="record-access">
        <div className="px-5 py-4">
          <h2 id="record-access" className="text-lg font-semibold">
            Who has or had access through MediLink
          </h2>
          <p className="mt-1 text-sm text-mut">
            MediLink cannot see copies that someone saved, printed or added to their own system
            while they had access. Account names are chosen by their owners and are not verified.
          </p>
        </div>
        <ul>
          {data.people.map((person) => (
            <li key={person.recipientId} className="border-t border-line px-5 py-4">
              <p className="font-medium">
                {person.name} ·{" "}
                {person.items.some((item) => item.active) ? (
                  <span className="text-aurora">Has access now</span>
                ) : (
                  <span className="text-mut">No access now</span>
                )}
              </p>
              <ul className="mt-2 space-y-2 text-sm">
                {person.items.map((item) => (
                  <li key={item.id}>
                    <span className="break-words">{item.what}</span>
                    <span className="block text-mut">
                      {item.until}
                      {item.active || item.copy !== "none" ? ` · ${COPY_TEXT[item.copy]}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
          {!data.people.length && (
            <li className="border-t border-line px-5 py-4 text-sm text-mut">
              You have not shared any records.
            </li>
          )}
        </ul>
        <p className="border-t border-line px-5 py-4 text-sm">
          Change access in{" "}
          <Link to="/views" className="text-aurora underline">
            Shared views
          </Link>{" "}
          or the{" "}
          <Link to="/access" className="text-aurora underline">
            Access ledger
          </Link>
          .
        </p>
      </section>
    </>
  );
}
