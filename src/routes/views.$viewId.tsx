import { createFileRoute } from "@tanstack/react-router";
import { RecordViewReader } from "@/components/RecordViewReader";
import { SignedInPage } from "@/components/SignedInPage";

export const Route = createFileRoute("/views/$viewId")({
  head: () => ({ meta: [{ title: "Shared records — Medilink" }] }),
  component: SharedView,
});

function SharedView() {
  const { viewId } = Route.useParams();
  return (
    <SignedInPage
      eyebrow="Temporary access"
      title="Shared records"
      description="Read-only. Records are decrypted and searched in this browser, and MediLink cannot read them."
      needsVault
    >
      {() => <RecordViewReader key={viewId} viewId={viewId} />}
    </SignedInPage>
  );
}
