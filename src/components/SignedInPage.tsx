import { useEffect, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { VaultLayout } from "@/components/VaultLayout";
import { supabase } from "@/integrations/supabase/client";
import { localGrantDemo } from "@/lib/grant-api";
import { isVaultUnlocked } from "@/lib/vault-session";

/** Page frame for screens that need a signed-in account and, usually, an unlocked vault. */
export function SignedInPage({
  eyebrow,
  title,
  description,
  needsVault = false,
  children,
}: {
  eyebrow: string;
  title: string;
  description: string;
  needsVault?: boolean;
  children: (account: string) => ReactNode;
}) {
  const [account, setAccount] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setAccount(session?.user.id ?? null);
      setChecking(false);
    });
    return () => subscription.unsubscribe();
  }, []);
  return (
    <VaultLayout>
      <div className="mx-auto max-w-4xl space-y-6">
        <div>
          <p className="mb-2 text-xs uppercase tracking-widest text-aurora">{eyebrow}</p>
          <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-2 max-w-2xl text-sm text-mut">{description}</p>
        </div>
        {localGrantDemo ? (
          <p>This page needs a real MediLink account. It is not part of the local demo.</p>
        ) : checking ? (
          <p role="status">Checking your account…</p>
        ) : !account ? (
          <Link to="/signin" className="text-aurora underline">
            Sign in to continue
          </Link>
        ) : needsVault && !isVaultUnlocked(account) ? (
          <p>
            Your vault is locked.{" "}
            <Link to="/signin" className="text-aurora underline">
              Unlock your vault
            </Link>{" "}
            to continue.
          </p>
        ) : (
          <div key={account} className="space-y-6">
            {children(account)}
          </div>
        )}
      </div>
    </VaultLayout>
  );
}
