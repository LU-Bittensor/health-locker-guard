import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState, type FormEvent } from "react";

import { RecoveryPhraseModal } from "@/components/RecoveryPhraseModal";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { localGrantDemo } from "@/lib/grant-api";
import { VaultRecoveryForm } from "@/components/VaultRecoveryForm";
import { VaultLockedError } from "@/lib/vault-crypto";
import { finishRotation, unlockOrCreateVault } from "@/lib/vault-flow";
import { clearVaultSession, isVaultUnlocked } from "@/lib/vault-session";
import { fetchRole } from "@/lib/vault-data";
import { enrollUnlockedVault } from "@/lib/vault-enroll";

export const Route = createFileRoute("/signin")({
  validateSearch: (search: Record<string, unknown>): { returnTo?: "/external-import" } =>
    search["returnTo"] === "/external-import" ? { returnTo: "/external-import" } : {},
  head: () => ({
    meta: [
      { title: "Sign In — Medilink" },
      {
        name: "description",
        content:
          "Sign in to Medilink as a patient to manage your records and access, or as a care provider to view shared records.",
      },
      { property: "og:title", content: "Sign In — Medilink" },
      {
        property: "og:description",
        content:
          "Sign in to Medilink as a patient to manage your records and access, or as a care provider to view shared records.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: SignIn,
});

function SignIn() {
  const navigate = useNavigate();
  const { returnTo } = Route.useSearch();
  const [role, setRole] = useState<"patient" | "provider">("patient");
  const [mode, setMode] = useState<"signin" | "create">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [organization, setOrganization] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [recoveryMnemonic, setRecoveryMnemonic] = useState<string | null>(null);
  const [recoveryAddress, setRecoveryAddress] = useState("");
  const [pendingDestination, setPendingDestination] = useState<
    "/" | "/provider" | "/records" | "/external-import"
  >("/records");

  // Signed in, but the password does not open the vault (for example after a password reset).
  const [locked, setLocked] = useState<{
    userId: string;
    password: string;
    destination: "/" | "/provider" | "/records" | "/external-import";
  } | null>(null);
  const [resetting, setResetting] = useState(false);

  const isPatient = role === "patient";

  function destinationForRole(accountRole: string) {
    if (returnTo) return returnTo;
    return accountRole === "provider" ? "/provider" : "/records";
  }

  useEffect(() => {
    if (localGrantDemo) return;
    let cancelled = false;
    async function redirectSignedInUser() {
      const { data } = await supabase.auth.getUser();
      if (!data.user || cancelled) return;
      // Require an unlocked vault in this tab; otherwise stay on sign-in to re-enter password.
      if (!isVaultUnlocked(data.user.id)) return;
      const accountRole = await fetchRole();
      if (cancelled) return;
      navigate({ to: destinationForRole(accountRole), replace: true });
    }
    void redirectSignedInUser().catch((caught) => {
      if (!cancelled)
        setError(caught instanceof Error ? caught.message : "Could not load your account.");
    });
    return () => {
      cancelled = true;
    };
  }, [navigate, returnTo]);

  useEffect(() => {
    if (localGrantDemo) return;
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") setResetting(true);
    });
    return () => subscription.unsubscribe();
  }, []);

  async function sendResetLink() {
    setError("");
    setMessage("");
    if (!email.trim()) {
      setError("Enter your email first, then choose Forgot password.");
      return;
    }
    setSubmitting(true);
    try {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/signin`,
      });
      if (resetError) throw resetError;
      setMessage(
        "If that account exists, we sent a link to set a new password. Have your recovery phrase ready: you need it to open your vault afterwards.",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not send the reset link.");
    } finally {
      setSubmitting(false);
    }
  }

  async function finishWithVault(
    userId: string,
    pwd: string,
    destination: "/" | "/provider" | "/records" | "/external-import",
  ) {
    let result;
    try {
      result = await unlockOrCreateVault({ userId, password: pwd });
    } catch (caught) {
      if (!(caught instanceof VaultLockedError)) throw caught;
      setLocked({ userId, password: pwd, destination });
      setPassword("");
      return;
    }
    // Bind public vault EVM address server-side and request faucet drip when configured.
    try {
      await enrollUnlockedVault();
    } catch {
      // Vault unlock still succeeds if the wallet API is down; Access panel can retry enroll.
    }
    if (result.kind === "created") {
      setRecoveryMnemonic(result.recoveryMnemonic);
      setRecoveryAddress(result.contents.evmAddress);
      setPendingDestination(destination);
      setPassword("");
      return;
    }
    // Resume a key replacement that was interrupted. Files stay readable in the meantime.
    void finishRotation({ userId, password: pwd }).catch(() => undefined);
    setPassword("");
    navigate({ to: destination, replace: true });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setMessage("");

    if (localGrantDemo) {
      setError(
        "Account creation and sign-in are unavailable in this demo. Open the local demo to explore sample records.",
      );
      return;
    }

    if ((!resetting && !email.trim()) || !password) {
      setError("Enter your email and password.");
      return;
    }

    if (mode === "create" && !fullName.trim()) {
      setError("Enter your full name.");
      return;
    }

    if (mode === "create" && !isPatient && !organization.trim()) {
      setError("Enter your clinic or organization.");
      return;
    }

    setSubmitting(true);
    try {
      if (resetting) {
        const { data, error: updateError } = await supabase.auth.updateUser({ password });
        if (updateError) throw updateError;
        setResetting(false);
        const accountRole = await fetchRole();
        await finishWithVault(data.user.id, password, destinationForRole(accountRole));
        return;
      }

      if (mode === "create") {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
            emailRedirectTo: `${window.location.origin}/signin${returnTo ? "?returnTo=%2Fexternal-import" : ""}`,
            data: {
              role,
              full_name: fullName.trim(),
              organization: isPatient ? null : organization.trim(),
            },
          },
        });

        if (signUpError) throw signUpError;

        if (data.session && data.user) {
          await finishWithVault(
            data.user.id,
            password,
            returnTo ?? (isPatient ? "/records" : "/provider"),
          );
          return;
        }

        setMessage(
          "Check your email to confirm your account, then sign in to create your encrypted vault.",
        );
        setPassword("");
        setMode("signin");
        return;
      }

      const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (signInError) throw signInError;
      if (!signInData.user) throw new Error("Sign in succeeded but no user was returned.");

      const accountRole = await fetchRole();
      if (accountRole !== role) {
        clearVaultSession();
        await supabase.auth.signOut();
        setError(
          `This account is registered as a ${accountRole === "provider" ? "care provider" : "patient"}.`,
        );
        return;
      }

      await finishWithVault(signInData.user.id, password, destinationForRole(accountRole));
    } catch (caught) {
      clearVaultSession();
      setError(
        caught instanceof Error ? caught.message : "Something went wrong. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="relative grid min-h-screen place-items-center overflow-hidden bg-ink px-4 font-sans text-tx antialiased">
      <div className="pointer-events-none fixed inset-0 aurora-field" />

      {recoveryMnemonic && (
        <RecoveryPhraseModal
          mnemonic={recoveryMnemonic}
          evmAddress={recoveryAddress}
          onConfirm={() => {
            setRecoveryMnemonic(null);
            navigate({ to: pendingDestination, replace: true });
          }}
        />
      )}

      <div className="relative w-full max-w-[420px]">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <div className="grid size-6 place-items-center rounded-md gradient-aurora">
            <span className="size-2 rounded-full bg-ink/80" />
          </div>
          <span className="text-[15px] font-semibold tracking-tight">Medilink</span>
        </div>

        <div className="rounded-xl border border-line/70 bg-surface/70 p-5 backdrop-blur-xl">
          <h1 className="text-center text-[18px] font-semibold tracking-tight">
            {locked
              ? "Recover your vault"
              : resetting
                ? "Set a new password"
                : mode === "signin"
                  ? "Sign in to your vault"
                  : "Create your account"}
          </h1>
          {locked ? (
            <VaultRecoveryForm
              userId={locked.userId}
              newPassword={locked.password}
              onRecovered={() =>
                finishWithVault(locked.userId, locked.password, locked.destination)
              }
              onCancel={() => {
                setLocked(null);
                void supabase.auth.signOut({ scope: "local" });
              }}
            />
          ) : (
            <>
              <p className="mt-1 text-center text-[12px] text-mut">
                {resetting
                  ? "Next, your recovery phrase will open your vault"
                  : mode === "signin"
                    ? "Email and password unlock your encrypted key vault"
                    : "Your password encrypts keys stored on Hippius — never sent as key material"}
              </p>

              {!resetting && (
                <div className="mt-4 grid grid-cols-2 gap-1 rounded-lg border border-line/70 bg-surface2/40 p-1">
                  {(
                    [
                      ["patient", "Patient Sign In"],
                      ["provider", "Care Provider Sign In"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      type="button"
                      key={value}
                      onClick={() => setRole(value)}
                      aria-pressed={role === value}
                      className={`rounded-md px-2 py-2 text-[12px] font-medium transition-colors ${
                        role === value ? "bg-aurora/15 text-aurora" : "text-mut hover:text-tx"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}

              {localGrantDemo && (
                <Link
                  to="/records"
                  className="mt-4 block rounded-md border border-aurora/40 px-3 py-2 text-center text-sm text-aurora"
                >
                  Open local demo
                </Link>
              )}

              <form onSubmit={handleSubmit} className="mt-4 space-y-3">
                {mode === "create" && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="fullName"
                      className="block font-mono text-[10px] uppercase tracking-[0.12em] text-mut"
                    >
                      Full name
                    </label>
                    <input
                      id="fullName"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      placeholder={isPatient ? "Riley Mensah" : "Dr. Avery Chen"}
                      autoComplete="name"
                      required
                      className="w-full rounded-md border border-line bg-surface2/60 px-2.5 py-2 text-[13px] text-tx outline-none placeholder:text-mut/70 focus:border-aurora/60"
                    />
                  </div>
                )}

                {!resetting && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="email"
                      className="block font-mono text-[10px] uppercase tracking-[0.12em] text-mut"
                    >
                      {isPatient ? "Email" : "Work email"}
                    </label>
                    <input
                      id="email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder={isPatient ? "you@example.com" : "you@clinic.org"}
                      autoComplete="email"
                      required
                      className="w-full rounded-md border border-line bg-surface2/60 px-2.5 py-2 text-[13px] text-tx outline-none placeholder:text-mut/70 focus:border-aurora/60"
                    />
                  </div>
                )}
                {mode === "create" && !isPatient && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="organization"
                      className="block font-mono text-[10px] uppercase tracking-[0.12em] text-mut"
                    >
                      Clinic or organization
                    </label>
                    <input
                      id="organization"
                      value={organization}
                      onChange={(e) => setOrganization(e.target.value)}
                      placeholder="Northside Clinic"
                      autoComplete="organization"
                      required
                      className="w-full rounded-md border border-line bg-surface2/60 px-2.5 py-2 text-[13px] text-tx outline-none placeholder:text-mut/70 focus:border-aurora/60"
                    />
                  </div>
                )}
                <div className="space-y-1.5">
                  <label
                    htmlFor="password"
                    className="block font-mono text-[10px] uppercase tracking-[0.12em] text-mut"
                  >
                    {resetting ? "New password" : "Password"}
                  </label>
                  <input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    autoComplete={
                      mode === "create" || resetting ? "new-password" : "current-password"
                    }
                    required
                    minLength={mode === "create" || resetting ? 6 : undefined}
                    className="w-full rounded-md border border-line bg-surface2/60 px-2.5 py-2 text-[13px] text-tx outline-none placeholder:text-mut/70 focus:border-aurora/60"
                  />
                </div>

                {error && (
                  <p
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
                  >
                    {error}
                  </p>
                )}
                {message && (
                  <p
                    role="status"
                    className="rounded-md border border-aurora/40 bg-aurora/[0.06] px-3 py-2 text-[12px] text-aurora"
                  >
                    {message}
                  </p>
                )}

                <Button
                  type="submit"
                  disabled={submitting || Boolean(recoveryMnemonic)}
                  className="mt-1 w-full rounded-lg gradient-aurora py-2.5 text-[13px] font-semibold text-ink shadow-none transition-transform hover:opacity-95 active:scale-[0.99]"
                >
                  {submitting
                    ? mode === "signin"
                      ? "Unlocking vault…"
                      : "Creating vault…"
                    : mode === "signin"
                      ? resetting
                        ? "Set password and continue"
                        : isPatient
                          ? "Patient Sign In"
                          : "Care Provider Sign In"
                      : isPatient
                        ? "Create Patient Account"
                        : "Create Care Provider Account"}
                </Button>

                {mode === "signin" && !resetting && (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => void sendResetLink()}
                    className="w-full text-center text-[12px] text-aurora underline"
                  >
                    Forgot password?
                  </button>
                )}

                <p className="text-center text-[11px] text-mut">
                  {isPatient
                    ? "Patients can manage records, uploads, and who has access."
                    : "Care providers can view records patients shared with them and manage those grants."}
                </p>

                <button
                  type="button"
                  onClick={() => {
                    setMode((current) => (current === "signin" ? "create" : "signin"));
                    setError("");
                    setMessage("");
                  }}
                  className="w-full rounded-md border border-line px-2.5 py-2 text-[12px] font-medium text-mut transition-colors hover:border-aurora/50 hover:text-tx"
                >
                  {mode === "signin"
                    ? "Need an account? Create one"
                    : "Already have an account? Sign in"}
                </button>
              </form>

              <div className="mt-4 border-t border-line/70 pt-4">
                <Link
                  to="/external-import"
                  className="block w-full rounded-lg border border-aurora/40 px-3 py-2.5 text-center text-[13px] font-medium text-aurora transition-colors hover:bg-aurora/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-aurora"
                >
                  Import data from an existing provider
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
