import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { RecordQueryBar, recordDay } from "@/components/RecordQueryBar";
import { Button } from "@/components/ui/button";
import {
  CATEGORY_LABELS,
  EMPTY_QUERY,
  queryRecords,
  type RecordPackage,
} from "@/lib/record-package";
import { recordPage } from "@/lib/record-filters";
import { listRecordViews, openRecordView, type RecordView } from "@/lib/record-views";
import { getVaultSession } from "@/lib/vault-session";

const CHECK_EVERY = 60_000;
const ENDED = "Access to this view has ended.";

export function RecordViewReader({ viewId }: { viewId: string }) {
  const [view, setView] = useState<RecordView | null>(null);
  const [content, setContent] = useState<RecordPackage | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState(EMPTY_QUERY);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const controller = new AbortController();
    const close = (reason: string) => {
      controller.abort();
      setContent(null);
      setError(reason);
    };
    const find = async () => {
      const found = (await listRecordViews()).find((item) => item.id === viewId);
      if (!found) throw new Error("This view was not found for your account.");
      return found;
    };
    // Clear the screen when access ends, rather than leaving decrypted records open.
    const timer = setInterval(() => {
      if (!getVaultSession()) return close("Your vault was locked.");
      find()
        .then((found) => {
          if (!controller.signal.aborted && found.status !== "active") close(ENDED);
        })
        .catch(() => undefined); // A brief connection problem should not close the view.
    }, CHECK_EVERY);
    async function open() {
      const found = await find();
      if (found.status !== "active") throw new Error(ENDED);
      const opened = await openRecordView(found, controller.signal);
      if (controller.signal.aborted) return;
      setView(found);
      setContent(opened);
    }
    open().catch((cause: unknown) => {
      if (!controller.signal.aborted)
        close(cause instanceof Error ? cause.message : "Could not open this view.");
    });
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [viewId]);

  const shown = useMemo(
    () => (content ? queryRecords(content.records, query) : []),
    [content, query],
  );
  const paged = recordPage(shown, page, 25);

  if (error)
    return (
      <p role="alert">
        {error}{" "}
        <Link to="/views" className="text-aurora underline">
          Back to shared views
        </Link>
      </p>
    );
  if (!content || !view)
    return <p role="status">Checking access and decrypting in your browser…</p>;
  return (
    <>
      <section className="space-y-2 rounded-xl border border-line/70 bg-surface/70 p-5 text-sm">
        <h2 className="text-lg font-semibold">
          {content.patient.name ?? "Patient name not provided"}
        </h2>
        <p className="text-mut">
          Date of birth: {content.patient.birthDate ?? "not provided"} · Shared by {view.owner_name}{" "}
          on {new Date(view.created_at).toLocaleDateString()} · Access ends{" "}
          {new Date(view.expires_at).toLocaleString()}
        </p>
        <p className="rounded-lg border border-amber-300/50 p-3 text-amber-200">{content.notice}</p>
      </section>
      <section className="space-y-4 rounded-xl border border-line/70 bg-surface/70 p-5">
        <RecordQueryBar
          records={content.records}
          query={query}
          onChange={(next) => {
            setQuery(next);
            setPage(1);
          }}
        />
        <p role="status" className="text-sm text-mut">
          {shown.length} of {content.records.length} shared records
        </p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-mut">
              <tr>
                {["Date", "Record", "Value or details", "Type", "Status", "Hospital"].map(
                  (label) => (
                    <th key={label} scope="col" className="whitespace-nowrap py-2 pr-4 font-medium">
                      {label}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {paged.records.map((record) => (
                <tr key={record.id} className="border-t border-line align-top">
                  <td className="whitespace-nowrap py-2 pr-4">{recordDay(record.date)}</td>
                  <td className="py-2 pr-4 font-medium">{record.name}</td>
                  <td className="py-2 pr-4">
                    {record.value ?? "Not provided"} {record.value ? record.unit : ""}
                  </td>
                  <td className="whitespace-nowrap py-2 pr-4">
                    {CATEGORY_LABELS[record.category] ?? record.category}
                  </td>
                  <td className="py-2 pr-4">{record.status ?? "Not provided"}</td>
                  <td className="py-2 pr-4">{record.hospital ?? "Not named"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!shown.length && <p className="text-sm text-mut">No shared records match.</p>}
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
      </section>
    </>
  );
}
