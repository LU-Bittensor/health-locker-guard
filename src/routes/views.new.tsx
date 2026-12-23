import { createFileRoute } from "@tanstack/react-router";
import { RecordViewBuilder } from "@/components/RecordViewBuilder";
import { SignedInPage } from "@/components/SignedInPage";

export const Route = createFileRoute("/views/new")({
  head: () => ({ meta: [{ title: "Share records — Medilink" }] }),
  component: () => (
    <SignedInPage
      eyebrow="Temporary access"
      title="Share records"
      description="Choose exactly which records someone can see, and when their access ends. Everything is encrypted in your browser first."
      needsVault
    >
      {() => <RecordViewBuilder />}
    </SignedInPage>
  ),
});
