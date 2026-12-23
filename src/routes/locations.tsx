import { createFileRoute } from "@tanstack/react-router";
import { RecordLocations } from "@/components/RecordLocations";
import { SignedInPage } from "@/components/SignedInPage";

export const Route = createFileRoute("/locations")({
  head: () => ({ meta: [{ title: "Where your records are — Medilink" }] }),
  component: () => (
    <SignedInPage
      eyebrow="Your records"
      title="Where your records are"
      description="The hospitals your records came from, and everyone who has or had access to them through MediLink."
      needsVault
    >
      {(account) => <RecordLocations account={account} />}
    </SignedInPage>
  ),
});
