import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AccessGrant } from "./grant-api";
import { accessHistory, recordOrigins, UNNAMED_HOSPITAL } from "./record-locations";
import { snapshotRecords } from "./record-package";
import type { RecordView } from "./record-views";

const records = snapshotRecords(
  JSON.parse(readFileSync(new URL("./fixtures/epic-snapshot.json", import.meta.url), "utf8")),
);
const view: RecordView = {
  id: "view-1",
  owner_id: "me",
  owner_name: "Me",
  recipient_id: "clinic",
  recipient_name: "Example Clinic",
  status: "active",
  created_at: "2026-12-01T00:00:00+00:00",
  expires_at: "2026-12-30T00:00:00+00:00",
  ended_at: null,
  deleted_at: null,
};
const grant = {
  id: "grant-1",
  owner_id: "me",
  recipient_id: "doctor",
  recipient_name: "Example Doctor",
  record_ids: ["record-1"],
  record_name: "scan.pdf",
  status: "active",
} as AccessGrant;

describe("where records came from", () => {
  it("counts by hospital, once per record across repeated imports", () => {
    const origins = recordOrigins([...records, ...records]);
    expect(origins.map(({ hospital, total }) => [hospital, total])).toEqual([
      ["Lakeview Behavioral Health", 4],
      ["Northside General Hospital", 4],
      [UNNAMED_HOSPITAL, 1],
      ["Riverbend Lab", 1],
    ]);
  });
});

describe("who has or had access", () => {
  it("groups views and shares by recipient, with current access first", () => {
    const people = accessHistory(
      "me",
      [
        { ...view, status: "expired", ended_at: view.expires_at },
        { ...view, id: "view-2", status: "revoked", deleted_at: view.expires_at },
        { ...view, id: "not-mine", owner_id: "other" },
      ],
      [grant, { ...grant, id: "failed", record_ids: ["x"], status: "failed" }],
    );
    expect(people.map((person) => person.name)).toEqual(["Example Doctor", "Example Clinic"]);
    expect(people[1]!.items.map((item) => [item.active, item.copy])).toEqual([
      [false, "deleting"],
      [false, "deleted"],
    ]);
  });
  it("lists one entry when a share is known from two sources, keeping the live one", () => {
    const [person] = accessHistory("me", [], [{ ...grant, id: "old", status: "revoked" }, grant]);
    expect(person!.items).toMatchObject([{ id: "grant-1", active: true }]);
  });
});
