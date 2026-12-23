import { createFileRoute } from "@tanstack/react-router";
import { RecordViewList } from "@/components/RecordViewList";
import { SignedInPage } from "@/components/SignedInPage";

export const Route = createFileRoute("/views/")({
  head: () => ({ meta: [{ title: "Shared views — Medilink" }] }),
  component: () => (
    <SignedInPage
      eyebrow="Temporary access"
      title="Shared views"
      description="A view is a read-only copy of only the records a patient chose, for one recipient. MediLink deletes it when access ends."
    >
      {(account) => <RecordViewList account={account} />}
    </SignedInPage>
  ),
});
