import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildPackage,
  EMPTY_QUERY,
  parsePackage,
  queryRecords,
  snapshotRecords,
  type Snapshot,
} from "./record-package";

// Synthetic data, converted to rows by the API's own import code (epic_import.py).
const load = () =>
  JSON.parse(
    readFileSync(new URL("./fixtures/epic-snapshot.json", import.meta.url), "utf8"),
  ) as Snapshot;
const snapshot = load();
const all = snapshotRecords(snapshot);
const pick = (...names: string[]) => {
  const found = all.filter((record) => names.includes(record.name));
  expect(found).toHaveLength(names.length);
  return new Set(found.map((record) => record.id));
};
const names = (records: { name: string }[]) => records.map((record) => record.name);

describe("reading an Epic import", () => {
  it("joins every row to its FHIR resource, visit and hospital", () => {
    expect(all).toHaveLength(snapshot.records.length);
    const find = (name: string) => all.find((record) => record.name === name)!;
    expect(find("Blood pressure").hospital).toBe("Northside General Hospital");
    expect(find("Blood pressure").visit).toBe(find("Office visit").id);
    expect(find("Hemoglobin A1c").hospital).toBe("Riverbend Lab");
    // Linked to its visit with a full web address instead of a short reference.
    expect(find("lisinopril 10 mg tablet").visit).toBe(find("Office visit").id);
    expect(find("LDL cholesterol")).toMatchObject({ visit: null, hospital: null });
  });
  it("rejects anything that is not a readable import", () => {
    expect(() => snapshotRecords({ ...snapshot, format: "other" })).toThrow("cannot be read");
  });
});

describe("building a view", () => {
  it("contains only the chosen records and a minimal identity", () => {
    const { content } = buildPackage(snapshot, pick("Blood pressure", "LDL cholesterol"));
    expect(names(content.records).sort()).toEqual(["Blood pressure", "LDL cholesterol"]);
    expect(content.bundle.entry.map((entry) => entry.resource["resourceType"]).sort()).toEqual([
      "Observation",
      "Observation",
      "Patient",
    ]);
    expect(content.patient).toEqual({ name: "Test Patient", birthDate: "1980-02-03" });
    const text = JSON.stringify(content);
    for (const secret of ["MRN-SECRET-1", "555-0100", "Example Street", "Anxiety", "Therapy"])
      expect(text).not.toContain(secret);
    expect(content.notice).toContain("may be incomplete");
    expect(parsePackage(text)).toEqual(content);
  });

  it("masks links to records that were left out, and keeps links that stay valid", () => {
    const alone = buildPackage(snapshot, pick("lisinopril 10 mg tablet"));
    const text = JSON.stringify(alone.content);
    expect(text).not.toContain("High blood pressure");
    expect(text).not.toContain("Encounter/e1");
    expect(text).toContain("masked");
    expect(text).toContain("Example Doctor, MD"); // Who prescribed it is part of the record.
    expect(alone.removed).toBe(2);

    const together = buildPackage(
      snapshot,
      pick("lisinopril 10 mg tablet", "High blood pressure", "Office visit"),
    );
    const order = together.content.bundle.entry.find(
      (entry) => entry.resource["resourceType"] === "MedicationRequest",
    )!;
    expect(order.resource["reasonReference"]).toEqual([
      { reference: "Condition/c1", display: "High blood pressure" },
    ]);
  });

  it("removes notes, reasons, narrative and embedded records", () => {
    const { content } = buildPackage(snapshot, pick("Hemoglobin A1c", "Office visit"));
    expect(JSON.stringify(content).toLowerCase()).not.toContain("anxiety");
  });

  it("does not name a hospital that is known only from a visit left out", () => {
    const { content } = buildPackage(snapshot, pick("Heart rate"));
    expect(JSON.stringify(content)).not.toContain("Lakeview");
    expect(content.records[0]).toMatchObject({ hospital: null, visit: null });
    const withVisit = buildPackage(snapshot, pick("Heart rate", "Therapy session"));
    expect(withVisit.content.records.find((record) => record.name === "Heart rate")?.hospital).toBe(
      "Lakeview Behavioral Health",
    );
  });

  it("warns when a chosen record still names a condition that was left out", () => {
    const chosen = buildPackage(snapshot, pick("sertraline 50 mg tablet"));
    expect(chosen.mentions).toEqual([
      { record: "sertraline 50 mg tablet", withheld: "Anxiety disorder" },
    ]);
    expect(
      buildPackage(snapshot, pick("sertraline 50 mg tablet", "Anxiety disorder")).mentions,
    ).toEqual([]);
  });

  it("leaves the saved import unchanged", () => {
    buildPackage(snapshot, new Set(all.map((record) => record.id)));
    expect(snapshot).toEqual(load());
    expect(() => buildPackage(snapshot, new Set())).toThrow("at least one");
  });
});

describe("searching a view", () => {
  const { content } = buildPackage(snapshot, new Set(all.map((record) => record.id)));
  const search = (query: Partial<typeof EMPTY_QUERY>) =>
    names(queryRecords(content.records, { ...EMPTY_QUERY, ...query }));
  it("filters by type, visit, hospital, words and code", () => {
    expect(search({ category: "laboratory" })).toEqual(["LDL cholesterol", "Hemoglobin A1c"]);
    expect(search({ text: "85354-9" })).toEqual(["Blood pressure"]);
    expect(search({ text: "pressure high" })).toEqual(["High blood pressure"]);
    expect(search({ hospital: "Riverbend Lab" })).toEqual(["Hemoglobin A1c"]);
    const visit = content.records.find((record) => record.name === "Therapy session")!.id;
    expect(search({ visit }).sort()).toEqual([
      "Anxiety disorder",
      "Heart rate",
      "Therapy session",
      "sertraline 50 mg tablet",
    ]);
  });
  it("filters by date, including dates that are only a year", () => {
    expect(search({ from: "2025-04-01", to: "2025-05-10" }).sort()).toEqual([
      "Heart rate",
      "LDL cholesterol",
      "Therapy session",
      "sertraline 50 mg tablet",
    ]);
    expect(search({ to: "2023-12-31" })).toEqual(["High blood pressure"]);
  });
  it("rejects a file that is not a view", () => {
    expect(() => parsePackage("{}")).toThrow("cannot be read");
    expect(() => parsePackage("not json")).toThrow("cannot be read");
  });
});
