import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { RecordPreviewText } from "./RecordPreviewText";
import { epicPreview } from "@/lib/epic-preview";

describe("readable record preview", () => {
  it("renders clinical headings, zero values, coverage and missing data", () => {
    const text = epicPreview(
      JSON.stringify({
        format: "medilink-epic-snapshot-v1",
        coverage_note: "Synthetic coverage note",
        records: [{ category: "laboratory", name: "Synthetic lab", value: 0, unit: "mg" }],
      }),
    );
    const html = renderToStaticMarkup(createElement(RecordPreviewText, { text }));
    expect(html.match(/<h3 /g)).toHaveLength(6);
    expect(html).toContain("Lab results (1)</h3>");
    expect(html).toContain("Value / details: 0 mg");
    expect(html).toContain("Date from Epic: Not provided");
    expect(html).toContain("Synthetic coverage note");
    expect(html).toContain("No records returned in this category.");
    expect(html).not.toContain("--------------------------------");
  });
  it("escapes uploaded text and preserves its line breaks and separators", () => {
    const text = "Note\n---\n<script>example</script>\nValue: 0";
    const html = renderToStaticMarkup(createElement(RecordPreviewText, { text }));
    expect(html).toContain("Note\n---\n&lt;script&gt;example&lt;/script&gt;\nValue: 0");
    expect(html).not.toContain("<script>");
  });
  it("explains an empty text document", () => {
    expect(renderToStaticMarkup(createElement(RecordPreviewText, { text: "  \n" }))).toContain(
      "no text to display",
    );
  });
});
