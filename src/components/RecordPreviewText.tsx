export function RecordPreviewText({ text }: { text: string }) {
  if (!text.trim()) return <p>This document contains no text to display.</p>;
  if (!text.startsWith("MediLink — Epic Sandbox saved import\n")) {
    return (
      <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-7">{text}</pre>
    );
  }
  // The formatter supplies headings. Keep every line, including coverage notes and values.
  const sections = text.split(
    /\n(?=(?:Vital signs|Lab results|Conditions|Medications|Encounters) \(\d+\)\n-+)/,
  );
  return (
    <div className="space-y-6">
      {sections.map((section, index) => {
        const [heading, ...lines] = section.split("\n");
        const body = lines
          .filter((line) => !/^-+$/.test(line))
          .join("\n")
          .trim();
        return (
          <section key={index} className="space-y-2">
            <h3 className="border-b border-slate-200 pb-2 text-base font-semibold">{heading}</h3>
            <div className="whitespace-pre-wrap break-words text-sm leading-7">{body}</div>
          </section>
        );
      })}
    </div>
  );
}
