/** Builds the contents of a temporary record view from a decrypted Epic snapshot.
 *
 * Everything here runs in the patient's browser. Only the chosen records go into a view,
 * and links to records the patient left out are masked before anything is encrypted.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { z } from "zod";
import type { ClinicalRecord } from "@/lib/external-import";

export type Resource = { resourceType: string; id: string; [field: string]: unknown };
export type Snapshot = {
  format: string;
  imported_at: number;
  records: ClinicalRecord[];
  bundle: { entry: { resource: Resource }[] };
};
/** One record the patient can choose, joined to its original FHIR resource. */
export type SnapshotRecord = ClinicalRecord & {
  resource: Resource;
  /** ID of the visit this record belongs to, when Epic linked one. */
  visit: string | null;
  /** The hospital or organization named in the record or its visit. */
  hospital: string | null;
};

export const CATEGORY_LABELS: Record<string, string> = {
  "vital-signs": "Vital signs",
  laboratory: "Lab results",
  conditions: "Conditions",
  medications: "Medications",
  encounters: "Visits",
};
export const VIEW_NOTICE =
  "The patient chose these records. They may be incomplete, so do not rely on this list as a full history.";

const VIEW_FORMAT = "medilink-record-view-v1";
const viewRecordSchema = z.object({
  id: z.string(),
  category: z.string(),
  name: z.string(),
  value: z.string().nullable(),
  unit: z.string().nullable(),
  date: z.string().nullable(),
  status: z.string().nullable(),
  source: z.string(),
  visit: z.string().nullable(),
  hospital: z.string().nullable(),
  codes: z.array(z.string()),
});
const packageSchema = z.object({
  format: z.literal(VIEW_FORMAT),
  created_at: z.string(),
  notice: z.string(),
  patient: z.object({ name: z.string().nullable(), birthDate: z.string().nullable() }),
  records: z.array(viewRecordSchema),
  bundle: z.object({
    resourceType: z.literal("Bundle"),
    type: z.literal("collection"),
    entry: z.array(z.object({ resource: z.record(z.unknown()) })),
  }),
});
export type ViewRecord = z.infer<typeof viewRecordSchema>;
export type RecordPackage = z.infer<typeof packageSchema>;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : []);
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** "Condition/abc" from a relative or absolute FHIR reference. */
function referenceTarget(reference: unknown): string | null {
  const match =
    typeof reference === "string" &&
    reference.match(/(?:^|\/)([A-Z][A-Za-z]+\/[^/#?]+)(?:\/_history\/[^/]+)?$/);
  return match ? match[1]! : null;
}
const keyOf = (resource: Resource) => `${resource.resourceType}/${resource.id}`;
/** The same ID the import gives a record, so rows and FHIR resources can be matched. */
const recordId = (resource: Resource) =>
  bytesToHex(sha256(utf8ToBytes(`${resource.resourceType}:${resource.id}`))).slice(0, 24);

function encounterKey(resource: Json): string | null {
  const target = isObject(resource["encounter"])
    ? referenceTarget(resource["encounter"]["reference"])
    : null;
  return target?.startsWith("Encounter/") ? target : null;
}

/** The hospital that a record names itself, without looking at any other record. */
function namedHospital(resource: Json): string | null {
  const provider = resource["serviceProvider"];
  if (isObject(provider) && text(provider["display"])) return text(provider["display"]);
  const organization = objects(resource["performer"]).find(
    (performer) =>
      performer["type"] === "Organization" ||
      referenceTarget(performer["reference"])?.startsWith("Organization/"),
  );
  return text(organization?.["display"]);
}

export function snapshotRecords(snapshot: Snapshot): SnapshotRecord[] {
  if (
    snapshot?.format !== "medilink-epic-snapshot-v1" ||
    !Array.isArray(snapshot.records) ||
    !Array.isArray(snapshot.bundle?.entry)
  )
    throw new Error("This saved import cannot be read. Import your records again.");
  const resources = snapshot.bundle.entry.map((entry) => entry.resource);
  const byId = new Map(resources.map((resource) => [recordId(resource), resource]));
  const byKey = new Map(resources.map((resource) => [keyOf(resource), resource]));
  return snapshot.records.flatMap((record) => {
    const resource = byId.get(record.id);
    if (!resource) return [];
    const visit = byKey.get(encounterKey(resource) ?? "");
    return {
      ...record,
      resource,
      visit: visit ? recordId(visit) : null,
      hospital: namedHospital(resource) ?? (visit ? namedHospital(visit) : null),
    };
  });
}

// Who and where, rather than what is wrong with the patient. Links to these are kept.
const KEPT_TYPES = new Set([
  "Patient",
  "Practitioner",
  "PractitionerRole",
  "Organization",
  "Location",
  "Medication",
  "Specimen",
]);
const KEPT_FIELDS = new Set([
  "subject",
  "patient",
  "performer",
  "requester",
  "recorder",
  "asserter",
  "individual",
  "serviceProvider",
  "location",
  "medicationReference",
]);
const REFERENCE_FIELDS = new Set(["id", "extension", "reference", "type", "identifier", "display"]);
const CODING_FIELDS = new Set(["coding", "class", "tag", "security"]);
const MASKED = {
  extension: [
    {
      url: "http://hl7.org/fhir/StructureDefinition/data-absent-reason",
      valueCode: "masked",
    },
  ],
};

function isReference(field: string, value: Json) {
  if (typeof value["reference"] === "string") return true;
  return (
    !CODING_FIELDS.has(field) &&
    ("display" in value || "identifier" in value) &&
    Object.keys(value).every((key) => REFERENCE_FIELDS.has(key))
  );
}

/** Copy a resource without links, reasons or notes that could reveal a withheld record.
 * Notes and reasons are free text, so they are always left out rather than guessed at. */
function redact(resource: Resource, included: Set<string>) {
  let removed = 0;
  const contained = new Map(
    objects(resource["contained"]).map((item) => [`#${item["id"]}`, String(item["resourceType"])]),
  );
  const keepsLink = (field: string, link: Json) => {
    const target = referenceTarget(link["reference"]);
    if (target) return included.has(target) || KEPT_TYPES.has(target.split("/")[0]!);
    const type = contained.get(String(link["reference"])) ?? text(link["type"]);
    // A link we cannot identify is kept only in a field that names people or places.
    return type ? KEPT_TYPES.has(type) : KEPT_FIELDS.has(field);
  };
  const copy = (field: string, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((item) => copy(field, item));
    if (!isObject(value)) return value;
    if (isReference(field, value) && !keepsLink(field, value)) {
      removed += 1;
      return MASKED;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(key, item)]));
  };
  const clean = (item: Json): Json => {
    const kept: Json = {};
    for (const [field, value] of Object.entries(item)) {
      if (field === "text" || field === "note" || field === "reasonCode" || field === "reason") {
        // The narrative repeats other fields, so only notes and reasons count as removals.
        if (field !== "text") removed += 1;
      } else if (field === "contained") {
        const allowed = objects(value).filter((part) =>
          KEPT_TYPES.has(String(part["resourceType"])),
        );
        removed += objects(value).length - allowed.length;
        kept[field] = allowed.map(clean);
      } else kept[field] = copy(field, value);
    }
    return kept;
  };
  return { resource: clean(resource) as Resource, removed };
}

function codings(resource: Json): Json[] {
  return ["code", "medicationCodeableConcept", "vaccineCode"].flatMap((field) =>
    isObject(resource[field]) ? objects((resource[field] as Json)["coding"]) : [],
  );
}
function namesOf(record: SnapshotRecord): string[] {
  return [record.name, ...codings(record.resource).map((coding) => text(coding["display"]) ?? "")]
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 3 && !name.startsWith("unknown "));
}

export type BuiltPackage = {
  content: RecordPackage;
  /** Links to records outside this view, and notes and reasons, that were removed. */
  removed: number;
  /** Chosen records that still name a condition or medication the patient left out. */
  mentions: { record: string; withheld: string }[];
};

export function buildPackage(
  snapshot: Snapshot,
  chosenIds: ReadonlySet<string>,
  createdAt = new Date(),
): BuiltPackage {
  const all = snapshotRecords(snapshot);
  const chosen = all.filter((record) => chosenIds.has(record.id));
  const withheld = all.filter((record) => !chosenIds.has(record.id));
  if (!chosen.length) throw new Error("Choose at least one record.");
  const included = new Set(chosen.map((record) => keyOf(record.resource)));
  const chosenVisits = new Map(
    chosen
      .filter((record) => record.category === "encounters")
      .map((record) => [record.id, record.resource]),
  );

  let removed = 0;
  const parts = chosen.map((record) => {
    // Even a complete selection is checked: Epic can link to records it did not send.
    const result = redact(record.resource, included);
    removed += result.removed;
    const { resource, visit, ...row } = record;
    const visitShared = visit && chosenVisits.get(visit);
    const shared: ViewRecord = {
      ...row,
      visit: visitShared ? visit : null,
      // Never name a hospital that is known only from a visit the patient left out.
      hospital: namedHospital(resource) ?? (visitShared ? namedHospital(visitShared) : null),
      codes: codings(resource).flatMap((coding) => text(coding["code"]) ?? []),
    };
    return { row: shared, resource: result.resource };
  });

  const chosenNames = new Set(chosen.flatMap(namesOf));
  const sensitive = withheld.filter((record) =>
    ["conditions", "medications"].includes(record.category),
  );
  const mentions = parts.flatMap(({ row, resource }) => {
    const content = JSON.stringify([row, resource]).toLowerCase();
    const found = sensitive.filter((record) =>
      namesOf(record).some(
        (name) => !chosenNames.has(name) && content.includes(JSON.stringify(name).slice(1, -1)),
      ),
    );
    return [...new Set(found.map((record) => record.name))].map((name) => ({
      record: row.name,
      withheld: name,
    }));
  });

  const patient = snapshot.bundle.entry
    .map((entry) => entry.resource)
    .find((resource) => resource.resourceType === "Patient");
  const name = objects(patient?.["name"])[0];
  const given = Array.isArray(name?.["given"]) ? name["given"].filter(text) : [];
  const identity = patient && {
    // Enough to match the right person. Address, phone and record numbers stay private.
    resourceType: "Patient",
    id: patient.id,
    ...(name ? { name: [name] } : {}),
    ...(patient["birthDate"] ? { birthDate: patient["birthDate"] } : {}),
    ...(patient["gender"] ? { gender: patient["gender"] } : {}),
  };
  return {
    content: {
      format: VIEW_FORMAT,
      created_at: createdAt.toISOString(),
      notice: VIEW_NOTICE,
      patient: {
        name: text(name?.["text"]) ?? text([...given, name?.["family"] ?? ""].join(" ")),
        birthDate: text(patient?.["birthDate"]),
      },
      records: parts.map((part) => part.row),
      bundle: {
        resourceType: "Bundle",
        type: "collection",
        entry: [...(identity ? [identity] : []), ...parts.map((part) => part.resource)].map(
          (resource) => ({ resource }),
        ),
      },
    },
    removed,
    mentions,
  };
}

export function parsePackage(content: string): RecordPackage {
  try {
    return packageSchema.parse(JSON.parse(content));
  } catch {
    throw new Error("This view cannot be read. Ask the patient to share it again.");
  }
}

export type RecordQuery = {
  category: string;
  from: string;
  to: string;
  visit: string;
  hospital: string;
  text: string;
};
export const EMPTY_QUERY: RecordQuery = {
  category: "",
  from: "",
  to: "",
  visit: "",
  hospital: "",
  text: "",
};
type Queryable = ClinicalRecord & {
  visit: string | null;
  hospital: string | null;
  codes?: string[];
};

/** Search decrypted records in memory. A date range leaves out records without a date. */
export function queryRecords<T extends Queryable>(records: T[], query: RecordQuery): T[] {
  const words = query.text.toLowerCase().split(/\s+/).filter(Boolean);
  return records
    .filter((record) => {
      const day = record.date?.slice(0, 10) ?? "";
      if (query.category && record.category !== query.category) return false;
      if ((query.from || query.to) && !day) return false;
      // FHIR dates can be just a year or month, so compare only the part that is known.
      if (query.from && day < query.from.slice(0, day.length)) return false;
      if (query.to && day > query.to.slice(0, day.length)) return false;
      if (query.visit && record.visit !== query.visit && record.id !== query.visit) return false;
      if (query.hospital && record.hospital !== query.hospital) return false;
      const searchable = [
        record.name,
        record.value,
        record.unit,
        record.status,
        record.hospital,
        CATEGORY_LABELS[record.category],
        ...(record.codes ?? []),
      ]
        .join(" ")
        .toLowerCase();
      return words.every((word) => searchable.includes(word));
    })
    .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "") || a.name.localeCompare(b.name));
}
