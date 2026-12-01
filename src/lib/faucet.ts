import { grantRequest, localGrantDemo } from "@/lib/grant-api";

export type FaucetEnsureResult = {
  address: string;
  balance: number;
  dripped: boolean;
  txHash: string | null;
};

export type FaucetStatus = {
  address: string;
  dripAmount: number;
  minBalance: number;
  cooldown: number;
  operator: string;
  balance: number;
  chainId: number;
  rpcUrl: string;
};

/** Ask the MediLink API to drip gas to the enrolled vault address if low. */
export async function ensureGas(demoUser = "patient"): Promise<FaucetEnsureResult | null> {
  try {
    return await grantRequest<FaucetEnsureResult>("/faucet/ensure", demoUser, { method: "POST" });
  } catch (error) {
    // Faucet may be unset in pure off-chain demos.
    if (localGrantDemo) return null;
    const message = error instanceof Error ? error.message : String(error);
    // Public Subtensor RPC 429 / connect flakes must not block prove-on-open when
    // the vault already has gas; the signed tx will still fail if balance is empty.
    if (
      /Cannot connect to EVM RPC|temporarily unavailable|Too Many Requests|429|Faucet unavailable/i.test(
        message,
      )
    ) {
      console.warn("ensureGas skipped (RPC/faucet unavailable):", message);
      return null;
    }
    throw error;
  }
}

export async function fetchFaucetStatus(demoUser = "patient"): Promise<FaucetStatus> {
  return grantRequest<FaucetStatus>("/faucet/status", demoUser);
}
