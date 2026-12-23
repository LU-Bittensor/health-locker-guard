import { CATEGORY_LABELS, type RecordQuery, type ViewRecord } from "@/lib/record-package";

const field =
  "w-full rounded-md border border-line bg-surface2 px-3 py-2 text-sm text-tx [color-scheme:dark]";

export function recordDay(date: string | null) {
  return date?.slice(0, 10) || "No date";
}

/** Filters that run in the browser, on records that are already decrypted. */
export function RecordQueryBar({
  records,
  query,
  onChange,
}: {
  records: Pick<ViewRecord, "id" | "category" | "name" | "date" | "hospital">[];
  query: RecordQuery;
  onChange: (query: RecordQuery) => void;
}) {
  const set = (change: Partial<RecordQuery>) => onChange({ ...query, ...change });
  const categories = Object.entries(CATEGORY_LABELS).filter(([id]) =>
    records.some((record) => record.category === id),
  );
  const visits = records
    .filter((record) => record.category === "encounters")
    .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
  const hospitals = [...new Set(records.flatMap((record) => record.hospital ?? []))].sort();
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <label className="space-y-1 text-xs text-mut">
        <span>Search</span>
        <input
          type="search"
          value={query.text}
          onChange={(event) => set({ text: event.target.value })}
          placeholder="Name, result or code"
          className={field}
        />
      </label>
      <label className="space-y-1 text-xs text-mut">
        <span>Type</span>
        <select
          value={query.category}
          onChange={(event) => set({ category: event.target.value })}
          className={field}
        >
          <option value="">All types</option>
          {categories.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1 text-xs text-mut">
        <span>Visit</span>
        <select
          value={query.visit}
          disabled={!visits.length}
          onChange={(event) => set({ visit: event.target.value })}
          className={field}
        >
          <option value="">{visits.length ? "All visits" : "No visits included"}</option>
          {visits.map((visit) => (
            <option key={visit.id} value={visit.id}>
              {recordDay(visit.date)} · {visit.name}
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1 text-xs text-mut">
        <span>From</span>
        <input
          type="date"
          value={query.from}
          onChange={(event) => set({ from: event.target.value })}
          className={field}
        />
      </label>
      <label className="space-y-1 text-xs text-mut">
        <span>To</span>
        <input
          type="date"
          value={query.to}
          onChange={(event) => set({ to: event.target.value })}
          className={field}
        />
      </label>
      <label className="space-y-1 text-xs text-mut">
        <span>Hospital</span>
        <select
          value={query.hospital}
          disabled={!hospitals.length}
          onChange={(event) => set({ hospital: event.target.value })}
          className={field}
        >
          <option value="">{hospitals.length ? "All hospitals" : "None named"}</option>
          {hospitals.map((hospital) => (
            <option key={hospital}>{hospital}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
