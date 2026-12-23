import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { recoverVault } from "@/lib/vault-flow";

type Props = {
  userId: string;
  /** The account's current password. The vault is saved under it once opened. */
  newPassword: string;
  onRecovered: () => Promise<void>;
  onCancel: () => void;
};

/** Opens a vault whose password no longer matches the account's password. */
export function VaultRecoveryForm({ userId, newPassword, onRecovered, onCancel }: Props) {
  const [method, setMethod] = useState<"phrase" | "oldPassword">("phrase");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field =
    "w-full rounded-md border border-line bg-surface2/60 px-2.5 py-2 text-[13px] text-tx outline-none focus:border-aurora/60";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await recoverVault({
        userId,
        newPassword,
        secret: method === "phrase" ? { phrase: secret } : { oldPassword: secret },
      });
      setSecret("");
      await onRecovered();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not open your vault.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-4 space-y-3">
      <p className="text-[12px] leading-relaxed text-mut">
        You are signed in, but this password does not open your vault. This happens after a password
        reset. Your files are safe. Open the vault once with your recovery phrase, and it will use
        your current password from now on.
      </p>
      <div className="space-y-1.5">
        <label htmlFor="vault-secret" className="block text-[12px] text-mut">
          {method === "phrase" ? "Recovery phrase (12 words)" : "Previous password"}
        </label>
        {method === "phrase" ? (
          <textarea
            id="vault-secret"
            rows={3}
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            className={`${field} font-mono`}
          />
        ) : (
          <input
            id="vault-secret"
            type="password"
            required
            autoComplete="off"
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
            className={field}
          />
        )}
      </div>
      {error && (
        <p
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
        >
          {error}
        </p>
      )}
      <Button
        type="submit"
        disabled={busy || !secret.trim()}
        className="w-full rounded-lg gradient-aurora py-2.5 text-[13px] font-semibold text-ink"
      >
        {busy ? "Opening vault…" : "Open my vault"}
      </Button>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setMethod((current) => (current === "phrase" ? "oldPassword" : "phrase"));
          setSecret("");
          setError("");
        }}
        className="w-full text-[12px] text-aurora underline"
      >
        {method === "phrase"
          ? "Use my previous password instead"
          : "Use my recovery phrase instead"}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={onCancel}
        className="w-full text-[12px] text-mut underline"
      >
        Back to sign in
      </button>
    </form>
  );
}
