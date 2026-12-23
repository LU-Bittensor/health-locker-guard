import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { RecordQueryBar, recordDay } from "@/components/RecordQueryBar";
import { Button } from "@/components/ui/button";
import { grantRequest, type GrantRecord, type GrantUser } from "@/lib/grant-api";
import {
  buildPackage,
  CATEGORY_LABELS,
  EMPTY_QUERY,
  queryRecords,
  snapshotRecords,
  type Snapshot,
} from "@/lib/record-package";
import { recordPage } from "@/lib/record-filters";
import { createRecordView, listSnapshots, openSnapshot } from "@/lib/record-views";

const field = "w-full rounded-md border border-line bg-surface2 px-3 py-2 text-sm text-tx";
const section = "space-y-4 rounded-xl border border-line/70 bg-surface/70 p-5";
const DAY = 24 * 60 * 60 * 1000;
const LENGTHS: [number, string][] = [
  [1, "1 day"],
  [7, "7 days"],
  [30, "30 days"],
  [90, "90 days"],
];
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Something went wrong. Please try again.";

export function RecordViewBuilder() {
  const navigate = useNavigate();
  const [imports, setImports] = useState<GrantRecord[] | null>(null);
  const [importId, setImportId] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [users, setUsers] = useState<GrantUser[]>([]);
  const [recipientId, setRecipientId] = useState("");
  const [days, setDays] = useState(7);
  const [query, setQuery] = useState(EMPTY_QUERY);
  const [page, setPage] = useState(1);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [accepted, setAccepted] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    Promise.all([listSnapshots(), grantRequest<GrantUser[]>("/users", "")])
      .then(([saved, people]) => {
        setImports(saved);
        setImportId(saved[0]?.id ?? "");
        setUsers(people);
      })
      .catch((cause: unknown) => setError(errorText(cause)));
  }, []);
  useEffect(() => {
    if (!importId) return;
    const controller = new AbortController();
    setSnapshot(null);
    setChosen(new Set());
    setQuery(EMPTY_QUERY);
    setError("");
    openSnapshot(importId, controller.signal)
      .then((opened) => {
        snapshotRecords(opened); // Reject an unreadable import before showing it.
        if (!controller.signal.aborted) setSnapshot(opened);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(errorText(cause));
      });
    return () => controller.abort();
  }, [importId]);

  const records = useMemo(() => (snapshot ? snapshotRecords(snapshot) : []), [snapshot]);
  const shown = useMemo(() => queryRecords(records, query), [records, query]);
  const paged = recordPage(shown, page, 25);
  const built = useMemo(
    () => (snapshot && chosen.size ? buildPackage(snapshot, chosen) : null),
    [snapshot, chosen],
  );
  const recipient = users.find((user) => user.id === recipientId);
  // Tied to the exact warnings, so changing the selection asks again.
  const warnings = JSON.stringify(built?.mentions ?? []);
  const needsConsent = Boolean(built?.mentions.length) && accepted !== warnings;

  function choose(ids: string[], include: boolean) {
    setChosen((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (include) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function share() {
    if (!built || !recipient || busy) return;
    setBusy(true);
    setError("");
    try {
      await createRecordView({
        recipient,
        content: { ...built.content, created_at: new Date().toISOString() },
        expiresAt: new Date(Date.now() + days * DAY),
      });
      await navigate({ to: "/views" });
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  if (imports && !imports.length)
    return (
      <p>
        There is nothing to share yet.{" "}
        <Link to="/external-import" className="text-aurora underline">
          Import your records from Epic
        </Link>{" "}
        first.
      </p>
    );
  return (
    <>
      <section className={section} aria-labelledby="choose-records">
        <h2 id="choose-records" className="text-lg font-semibold">
          1. Choose records
        </h2>
        {imports && imports.length > 1 && (
          <label className="block space-y-1 text-xs text-mut">
            <span>Import</span>
            <select
              value={importId}
              disabled={busy}
              onChange={(event) => setImportId(event.target.value)}
              className={field}
            >
              {imports.map((item, index) => (
                <option key={item.id} value={item.id}>
                  {item.created_at ? new Date(item.created_at).toLocaleString() : item.name}
                  {index === 0 ? " (latest)" : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        {!snapshot ? (
          !error && <p role="status">Opening your records…</p>
        ) : (
          <>
            <RecordQueryBar
              records={records}
              query={query}
              onChange={(next) => {
                setQuery(next);
                setPage(1);
              }}
            />
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span role="status">
                {chosen.size} chosen · {shown.length} of {records.length} shown
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !shown.length}
                onClick={() =>
                  choose(
                    shown.map((record) => record.id),
                    true,
                  )
                }
              >
                Choose all {shown.length} shown
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !chosen.size}
                onClick={() => setChosen(new Set())}
              >
                Clear choices
              </Button>
            </div>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {paged.records.map((record) => (
                <li key={record.id}>
                  <label className="flex cursor-pointer items-start gap-3 px-4 py-3 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={chosen.has(record.id)}
                      disabled={busy}
                      onChange={(event) => choose([record.id], event.target.checked)}
                    />
                    <span className="min-w-0">
                      <span className="block break-words font-medium">
                        {record.name}
                        {record.value ? `: ${record.value} ${record.unit ?? ""}` : ""}
                      </span>
                      <span className="text-xs text-mut">
                        {CATEGORY_LABELS[record.category]} · {recordDay(record.date)}
                        {record.hospital ? ` · ${record.hospital}` : ""}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
              {!shown.length && <li className="px-4 py-3 text-sm text-mut">No records match.</li>}
            </ul>
            {paged.pages > 1 && (
              <div className="flex items-center gap-3 text-sm">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={paged.page === 1}
                  onClick={() => setPage(paged.page - 1)}
                >
                  Previous
                </Button>
                Page {paged.page} of {paged.pages}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={paged.page === paged.pages}
                  onClick={() => setPage(paged.page + 1)}
                >
                  Next
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      <section className={section} aria-labelledby="choose-recipient">
        <h2 id="choose-recipient" className="text-lg font-semibold">
          2. Choose who can see them, and for how long
        </h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-mut">
            <span>Share with</span>
            <select
              value={recipientId}
              disabled={busy}
              onChange={(event) => setRecipientId(event.target.value)}
              className={field}
            >
              <option value="">Select a MediLink account</option>
              {users.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name} ({user.id.slice(0, 8)})
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-xs text-mut">
            <span>Access lasts</span>
            <select
              value={days}
              disabled={busy}
              onChange={(event) => setDays(Number(event.target.value))}
              className={field}
            >
              {LENGTHS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="text-xs text-mut">
          MediLink does not check that an account belongs to a hospital or doctor. Confirm the
          account with them before you share.
        </p>
      </section>

      <section className={section} aria-labelledby="review-share">
        <h2 id="review-share" className="text-lg font-semibold">
          3. Review and share
        </h2>
        {!built ? (
          <p className="text-sm text-mut">Choose at least one record to continue.</p>
        ) : (
          <>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              <li>
                {chosen.size === 1 ? "1 record" : `${chosen.size} records`}, with your name, date of
                birth and sex so they can match you. Your address and phone number are left out.
              </li>
              <li>A notice says you chose these records and that they may be incomplete.</li>
              {built.removed > 0 && (
                <li>
                  {built.removed === 1
                    ? "1 link or note was removed"
                    : `${built.removed} links and notes were removed`}{" "}
                  because they could reveal something you left out.
                </li>
              )}
              <li>
                You can stop new access at any time. The recipient may keep what they have already
                viewed or saved.
              </li>
            </ul>
            {built.mentions.length > 0 && (
              <div role="alert" className="space-y-3 rounded-lg border border-amber-300/50 p-4">
                <p className="text-sm font-medium text-amber-200">
                  Some records you chose still mention something you left out:
                </p>
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {built.mentions.map((mention, index) => (
                    <li key={index}>
                      {mention.record} mentions {mention.withheld}
                    </li>
                  ))}
                </ul>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={!needsConsent}
                    disabled={busy}
                    onChange={(event) => setAccepted(event.target.checked ? warnings : "")}
                  />
                  Share them anyway
                </label>
              </div>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        )}
        <Button
          className="gradient-aurora text-ink"
          disabled={busy || !built || !recipient || needsConsent}
          onClick={() => void share()}
        >
          {busy ? "Encrypting and sharing…" : `Share${recipient ? ` with ${recipient.name}` : ""}`}
        </Button>
      </section>
    </>
  );
}
