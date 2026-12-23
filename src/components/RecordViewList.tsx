import { useCallback, useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { grantRequest, type GrantUser } from "@/lib/grant-api";
import { endRecordView, listRecordViews, type RecordView } from "@/lib/record-views";
import { fetchRole } from "@/lib/vault-data";
import { getVaultSession } from "@/lib/vault-session";

function statusText(view: RecordView) {
  if (view.status === "active") return `Access ends ${new Date(view.expires_at).toLocaleString()}`;
  const ended = new Date(view.ended_at ?? view.expires_at).toLocaleString();
  const file = view.deleted_at ? "Stored view deleted" : "Deleting the stored view";
  return `${view.status === "revoked" ? "Ended by the patient" : "Expired"} ${ended}. ${file}.`;
}

export function RecordViewList({ account }: { account: string }) {
  const [views, setViews] = useState<RecordView[] | null>(null);
  const [isPatient, setIsPatient] = useState(false);
  const [ending, setEnding] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(
    () =>
      listRecordViews()
        .then(setViews)
        .catch((cause: Error) => setError(cause.message)),
    [],
  );
  useEffect(() => {
    void load();
    fetchRole()
      .then((role) => setIsPatient(role === "patient"))
      .catch((cause: Error) => setError(cause.message));
  }, [load]);

  async function end(view: RecordView) {
    if (!getVaultSession()) {
      setError("Unlock your vault before ending access.");
      return;
    }
    setEnding(view.id);
    setError("");
    setMessage("");
    try {
      const users = await grantRequest<GrantUser[]>("/users", "");
      const wallet = users.find((user) => user.id === view.recipient_id)?.wallet;
      const ended = await endRecordView(view, wallet);
      setMessage(
        `${view.recipient_name} can no longer open this view. ` +
          (ended.deleted_at
            ? "The stored view was deleted."
            : "Deleting the stored view failed, and MediLink will keep trying.") +
          " They may still have anything they saved while they had access.",
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not end access. Please try again.");
    } finally {
      setEnding("");
    }
  }

  const sent = views?.filter((view) => view.owner_id === account) ?? [];
  const received = views?.filter((view) => view.recipient_id === account) ?? [];
  const row = (view: RecordView, incoming: boolean) => (
    <li
      key={view.id}
      className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-4"
    >
      <div className="min-w-0">
        <p className="break-words font-medium">
          {incoming ? `From ${view.owner_name}` : `For ${view.recipient_name}`}
        </p>
        <p className="mt-1 text-sm text-mut">{statusText(view)}</p>
      </div>
      {view.status === "active" && (
        <div className="flex gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to="/views/$viewId" params={{ viewId: view.id }}>
              {incoming ? "Open" : "See what is shared"}
            </Link>
          </Button>
          {!incoming && (
            <Button
              variant="outline"
              size="sm"
              disabled={!!ending}
              onClick={() => void end(view)}
              aria-label={`End access for ${view.recipient_name}`}
            >
              {ending === view.id ? "Ending…" : "End access"}
            </Button>
          )}
        </div>
      )}
    </li>
  );
  return (
    <>
      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="rounded-md border border-aurora/40 p-3 text-sm text-aurora">
          {message}
        </p>
      )}
      {!views && !error && <p role="status">Loading views…</p>}
      {views && received.length > 0 && (
        <section
          aria-labelledby="received-views"
          className="rounded-xl border border-line/70 bg-surface/70"
        >
          <h2 id="received-views" className="px-5 py-4 font-semibold">
            Shared with you
          </h2>
          <ul>{received.map((view) => row(view, true))}</ul>
        </section>
      )}
      {views && !isPatient && !received.length && (
        <p className="text-sm text-mut">No patient has shared a view with you yet.</p>
      )}
      {views && isPatient && (
        <section
          aria-labelledby="sent-views"
          className="rounded-xl border border-line/70 bg-surface/70"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <h2 id="sent-views" className="font-semibold">
              Shared by you
            </h2>
            <Link
              to="/views/new"
              className="rounded-lg gradient-aurora px-4 py-2 text-sm font-semibold text-ink"
            >
              Share records
            </Link>
          </div>
          {sent.length ? (
            <ul>{sent.map((view) => row(view, false))}</ul>
          ) : (
            <p className="border-t border-line px-5 py-4 text-sm text-mut">
              You have not shared any temporary views.
            </p>
          )}
        </section>
      )}
    </>
  );
}
