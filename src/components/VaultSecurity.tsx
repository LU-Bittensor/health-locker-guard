import { useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { RecoveryPhraseModal } from "@/components/RecoveryPhraseModal";
import { Button } from "@/components/ui/button";
import { localGrantDemo } from "@/lib/grant-api";
import { generateRecoveryPhrase } from "@/lib/vault-crypto";
import {
  checkVaultPassword,
  finishRotation,
  rotateVaultKey,
  type RotationResult,
} from "@/lib/vault-flow";
import { getVaultSession } from "@/lib/vault-session";

/** Replace the vault's encryption key and recovery phrase, keeping all files and shares. */
export function VaultSecurity({ onKeyChanged }: { onKeyChanged: () => void }) {
  const queryClient = useQueryClient();
  const session = getVaultSession();
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  if (localGrantDemo || !session) return null;
  const { userId } = session;
  const unfinished = Boolean(session.contents.rewrapPending);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
      setProgress("");
    }
  }

  function showResult(result: RotationResult) {
    void queryClient.invalidateQueries();
    onKeyChanged();
    if (result.complete) {
      setPassword("");
      setMessage("Your vault key was replaced. Your files and shares still work.");
    } else if (result.failed.length) {
      setError(
        `Your new key is saved and your files still open, but ${result.failed.length} of ${result.total} could not be moved to it: ${result.failed.join(", ")}. Try again to finish.`,
      );
    } else {
      setError("Your new key is saved and your files still open. Try again to finish the update.");
    }
  }

  const onProgress = (done: number, total: number) =>
    setProgress(total ? `Updating file keys: ${done} of ${total}` : "");

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      await checkVaultPassword(userId, password);
      if (unfinished) showResult(await finishRotation({ userId, password, onProgress }));
      else setPhrase(generateRecoveryPhrase());
    });
  }

  function rotate(recoveryMnemonic: string) {
    setPhrase(null);
    void run(async () => {
      try {
        showResult(await rotateVaultKey({ userId, password, recoveryMnemonic, onProgress }));
      } catch (cause) {
        throw new Error(
          `${cause instanceof Error ? cause.message : "Could not save the new vault."} Your key was not replaced, so keep using your previous recovery phrase.`,
        );
      }
    });
  }

  return (
    <section
      aria-labelledby="vault-security-heading"
      className="rounded-xl border border-line/70 bg-surface/80 p-4 text-tx sm:p-6"
    >
      {phrase && (
        <RecoveryPhraseModal
          mnemonic={phrase}
          evmAddress={session.contents.evmAddress}
          title="Save your new recovery phrase"
          description="This phrase replaces your old one, which will stop working. Store it offline. You need it to open your vault if you forget your password, and Medilink cannot recover it for you."
          confirmLabel="Replace my vault key"
          onConfirm={() => rotate(phrase)}
          onCancel={() => setPhrase(null)}
        />
      )}
      <h2 id="vault-security-heading" className="text-lg font-semibold">
        {unfinished ? "Finish replacing your vault key" : "Replace your vault key"}
      </h2>
      <p className="mt-2 text-sm text-mut">
        {unfinished
          ? "Your new key is saved, but some files have not been moved to it yet. They still open."
          : "Do this if someone may have seen your password or recovery phrase. You get a new key and a new phrase. Your files and shares keep working, but anyone who already copied a file keeps that copy."}
      </p>
      {!unfinished && (
        <p className="mt-2 text-sm text-mut">
          If your password was exposed, change it first with Forgot password on the sign-in page.
          Replacing the key does not change your password or your wallet.
        </p>
      )}
      <form onSubmit={handleSubmit} className="mt-4 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <label htmlFor="vault-security-password" className="block text-xs text-mut">
            Your password
          </label>
          <input
            id="vault-security-password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
            className="w-full rounded-md border border-line bg-surface2 px-2.5 py-2 text-sm text-tx"
          />
        </div>
        <Button type="submit" variant="outline" disabled={busy || !password}>
          {busy ? "Working…" : unfinished ? "Finish" : "Continue"}
        </Button>
      </form>
      {progress && (
        <p role="status" className="mt-3 text-sm text-mut">
          {progress}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 break-words text-sm text-red-400">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="mt-3 text-sm text-aurora">
          {message}
        </p>
      )}
    </section>
  );
}
