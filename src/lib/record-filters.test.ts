import { describe, expect, it } from "vitest";
import { filterRecords, recordPage, type RecordFilters } from "./record-filters";

const defaults: RecordFilters = {
  ownership: "all",
  source: "all",
  kind: "all",
  query: "",
  sort: "newest",
};
const rows = [
  {
    id: "upload",
    name: "Annual Lab",
    kind: "Lab report",
    tags: ["annual"],
    owned: true,
    ownerName: "Patient",
    created_at: "2026-11-01",
  },
  {
    id: "snapshot",
    name: "Epic November",
    kind: "Epic import",
    tags: ["labs"],
    owned: true,
    ownerName: "Patient",
    created_at: "2026-11-08",
  },
  {
    id: "incoming",
    name: "Epic Shared",
    kind: "Epic import",
    tags: ["review"],
    owned: false,
    ownerName: "Sender Cedar",
    created_at: "2026-11-09",
  },
  {
    id: "undated",
    name: "Unknown date",
    kind: "Document",
    owned: false,
    ownerName: "Sender Birch",
    created_at: "invalid",
  },
];
const ids = (filters: Partial<RecordFilters>) =>
  filterRecords(rows, { ...defaults, ...filters }).map((r) => r.id);

describe("unified record filtering and paging", () => {
  it("combines ownership, source, record type and all search words", () => {
    expect(
      ids({ ownership: "owned", source: "epic", kind: "Epic import", query: "NOVEMBER labs" }),
    ).toEqual(["snapshot"]);
    expect(ids({ ownership: "shared", source: "epic" })).toEqual(["incoming"]);
    expect(ids({ ownership: "owned", source: "medilink", kind: "Epic import" })).toEqual([]);
  });
  it("searches names, tags, sender and IDs without reading document contents", () => {
    expect(ids({ query: "  ANNUAL  " })).toEqual(["upload"]);
    expect(ids({ query: "sender Cedar" })).toEqual(["incoming"]);
    expect(ids({ query: "snapshot" })).toEqual(["snapshot"]);
    expect(ids({ query: "secret clinical value" })).toEqual([]);
  });
  it("sorts dates in both directions with undated records last and keeps the input intact", () => {
    expect(ids({})).toEqual(["incoming", "snapshot", "upload", "undated"]);
    expect(ids({ sort: "oldest" })).toEqual(["upload", "snapshot", "incoming", "undated"]);
    expect(ids({ sort: "name" })).toEqual(["upload", "snapshot", "incoming", "undated"]);
    expect(rows.map((r) => r.id)).toEqual(["upload", "snapshot", "incoming", "undated"]);
  });
  it("paginates the filtered result without skipping or repeating records", () => {
    const matches = filterRecords(rows, defaults);
    expect(recordPage(matches, 1, 2).records.map((r) => r.id)).toEqual(["incoming", "snapshot"]);
    expect(recordPage(matches, 2, 2).records.map((r) => r.id)).toEqual(["upload", "undated"]);
    expect(recordPage(matches, 2, 2).pages).toBe(2);
  });
  it("clamps to a valid page after filtering or revoked records disappear", () => {
    const result = recordPage(rows.slice(0, 1), 9, 25);
    expect(result.page).toBe(1);
    expect(result.records).toEqual(rows.slice(0, 1));
    expect(recordPage([], 5, 25)).toEqual({ records: [], page: 1, pages: 1 });
  });
});

const groupedRows = [
  {
    id: "x-lab",
    ownerId: "x",
    ownerName: "Alex",
    owned: false,
    kind: "Document",
    name: "Lab",
    tags: ["labs"],
  },
  {
    id: "x-vital",
    ownerId: "x",
    ownerName: "Alex",
    owned: false,
    kind: "Document",
    name: "Vitals",
    tags: ["Vitals and measurements"],
  },
  {
    id: "x-both",
    ownerId: "x",
    ownerName: "Alex",
    owned: false,
    kind: "Epic import",
    name: "Snapshot",
    tags: ["Lab results", "vital signs"],
  },
  {
    id: "y-lab",
    ownerId: "y",
    ownerName: "Alex",
    owned: false,
    kind: "Document",
    name: "Other owner",
    tags: ["Lab results"],
  },
  {
    id: "mine",
    ownerId: "me",
    ownerName: "Me",
    owned: true,
    kind: "Document",
    name: "My lab",
    tags: ["Lab results"],
  },
  {
    id: "untagged",
    ownerId: "x",
    ownerName: "Alex",
    owned: false,
    kind: "Document",
    name: "Untagged",
    tags: [],
  },
];
const groupedIds = (filters: Partial<RecordFilters>) =>
  filterRecords(groupedRows, { ...defaults, sort: "name", ...filters }).map((r) => r.id);

describe("grouped categories and person conditions", () => {
  it("finds Labs AND Shared by X using stable IDs even when owners share a name", () => {
    expect(groupedIds({ categories: ["Lab results"], sharedById: "x" })).toEqual([
      "x-lab",
      "x-both",
    ]);
  });
  it("applies owner to both branches of (Vitals OR Labs) AND Owned by X", () => {
    expect(
      groupedIds({
        categories: ["Vitals and measurements", "Lab results"],
        categoryMatch: "any",
        ownerId: "x",
      }),
    ).toEqual(["x-lab", "x-both", "x-vital"]);
  });
  it("requires all categories in AND mode and keeps other conditions mandatory", () => {
    const filters = {
      categories: ["Vitals and measurements", "Lab results"],
      categoryMatch: "all",
      ownerId: "x",
    } as const;
    expect(groupedIds({ ...filters, categories: [...filters.categories] })).toEqual(["x-both"]);
    expect(
      groupedIds({ ...filters, categories: [...filters.categories], source: "medilink" }),
    ).toEqual([]);
    expect(
      groupedIds({
        ...filters,
        categories: [...filters.categories],
        query: "snapshot",
        source: "epic",
      }),
    ).toEqual(["x-both"]);
  });
  it("does not treat owned records as incoming shares or ignore conflicting person filters", () => {
    expect(groupedIds({ sharedById: "me" })).toEqual([]);
    expect(groupedIds({ ownerId: "x", sharedById: "y" })).toEqual([]);
    expect(groupedIds({ ownerId: "missing" })).toEqual([]);
    expect(groupedIds({ ownership: "owned", sharedById: "x" })).toEqual([]);
  });
  it("handles zero selections in both modes, legacy aliases and custom tags", () => {
    for (const categoryMatch of ["any", "all"] as const) {
      expect(groupedIds({ categoryMatch })).toHaveLength(groupedRows.length);
      expect(groupedIds({ categories: ["bloodwork"], categoryMatch, ownerId: "x" })).toEqual([
        "x-lab",
        "x-both",
      ]);
    }
    expect(groupedIds({ categories: ["Lab results", "custom"], categoryMatch: "all" })).toEqual([]);
    expect(
      groupedIds({ categories: ["Lab results", "custom"], categoryMatch: "any", ownerId: "x" }),
    ).toEqual(["x-lab", "x-both"]);
  });
  it("filters only the supplied accessible rows and preserves their data", () => {
    const original = JSON.stringify(groupedRows);
    const accessible = groupedRows.filter((r) => r.ownerId === "me");
    expect(
      filterRecords(accessible, {
        ...defaults,
        categoryMatch: "any",
        ownerId: "x",
        categories: ["Lab results"],
      }),
    ).toEqual([]);
    groupedIds({ categories: ["Labs"], categoryMatch: "all" });
    expect(JSON.stringify(groupedRows)).toBe(original);
    const filtered = filterRecords(groupedRows, {
      ...defaults,
      categories: ["Lab results"],
      ownerId: "x",
    });
    expect(recordPage(filtered, 99, 1).page).toBe(2);
  });
});
