import {
  createPublicClient,
  createWalletClient,
  http,
  type Hex,
  type Address,
  type Transport,
  keccak256,
  encodePacked,
  stringToBytes,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { accessRegistryAbi } from "@/lib/registry-abi";
import { getVaultSession } from "@/lib/vault-session";
import { ensureGas } from "@/lib/faucet";
import { grantRequest } from "@/lib/grant-api";

const chainId = Number(import.meta.env["VITE_EVM_CHAIN_ID"] || "31337");
const registryAddress = (import.meta.env["VITE_ACCESS_REGISTRY"] || "") as Address;

/**
 * Local Hardhat: direct RPC. Subtensor testnet: same-origin Vite proxy `/evm-rpc`
 * (see vite.config.ts) so the browser never talks to the public RPC directly.
 */
const rpcUrl =
  chainId === 945
    ? "/evm-rpc"
    : import.meta.env["VITE_EVM_RPC_URL"] || "http://127.0.0.1:8545";

const localChain = {
  ...hardhat,
  id: chainId,
  name: chainId === 945 ? "Subtensor EVM Testnet" : hardhat.name,
  rpcUrls: { default: { http: [rpcUrl] } },
} as const;

async function rpcFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const response = await fetch(input, init);
      if (response.status !== 429) return response;
      lastError = new Error("EVM RPC rate limited (429)");
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(20_000, 750 * 2 ** attempt)));
  }
  throw lastError instanceof Error ? lastError : new Error("EVM RPC unavailable");
}

function rpcTransport(): Transport {
  return http(rpcUrl, {
    timeout: 60_000,
    retryCount: 2,
    fetchFn: rpcFetch,
  });
}

export async function resolveRegistryAddress(): Promise<Address> {
  if (chainId === 31337) {
    const result = await grantRequest<{ address: string; chain_id: number }>(
      "/registry/resolve",
      "",
      { method: "POST", body: "{}" },
    );
    if (result.chain_id !== chainId || !/^0x[0-9a-fA-F]{40}$/.test(result.address)) {
      throw new Error("The API returned an incompatible AccessRegistry configuration.");
    }
    return result.address as Address;
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(registryAddress)) {
    throw new Error("Set VITE_ACCESS_REGISTRY to the deployed AccessRegistry address.");
  }
  return registryAddress;
}

function requireVaultAccount() {
  const session = getVaultSession();
  if (!session?.contents.evmPrivateKeyHex) {
    throw new Error("Unlock your vault before signing AccessRegistry transactions.");
  }
  const key = session.contents.evmPrivateKeyHex.startsWith("0x")
    ? (session.contents.evmPrivateKeyHex as Hex)
    : (`0x${session.contents.evmPrivateKeyHex}` as Hex);
  return privateKeyToAccount(key);
}

function clients() {
  const account = requireVaultAccount();
  const transport = rpcTransport();
  const publicClient = createPublicClient({ chain: localChain, transport });
  const walletClient = createWalletClient({
    account,
    chain: localChain,
    transport,
  });
  return { account, publicClient, walletClient };
}

/** Stable bytes32 resource id from project record id string. */
export function resourceIdFromRecord(recordId: string): Hex {
  return keccak256(stringToBytes(`medilink:record:${recordId}`));
}

export function dataHashFromCid(dataCid: string): Hex {
  return keccak256(stringToBytes(dataCid));
}

/**
 * ACL commitment for vault grants: binds owner X25519 pub + grantee + resource.
 * Document encryption uses X25519 key-wrap separately; classical DH on-chain is unused.
 */
export function interimCommitment(params: {
  ownerX25519PublicKeyB64: string;
  grantee: Address;
  resourceId: Hex;
}): Hex {
  return keccak256(
    encodePacked(
      ["string", "address", "bytes32"],
      [params.ownerX25519PublicKeyB64, params.grantee, params.resourceId],
    ),
  );
}

export function verifyResponse(commitment: Hex, nonce: Hex): Hex {
  return keccak256(encodePacked(["bytes32", "bytes32"], [commitment, nonce]));
}

async function withGas<T>(fn: () => Promise<T>): Promise<T> {
  await ensureGas();
  return fn();
}

export async function registerResource(params: {
  recordId: string;
  dataCid: string;
}): Promise<Hex> {
  const registry = await resolveRegistryAddress();
  const { walletClient, publicClient, account } = clients();
  const resourceId = resourceIdFromRecord(params.recordId);
  const dataHash = dataHashFromCid(params.dataCid);
  return withGas(async () => {
    const hash = await walletClient.writeContract({
      address: registry,
      abi: accessRegistryAbi,
      functionName: "registerResource",
      args: [resourceId, dataHash, params.dataCid],
      account,
      chain: localChain,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  });
}

export async function grantAccessOnChain(params: {
  recordId: string;
  grantee: Address;
  commitment: Hex;
}): Promise<Hex> {
  const registry = await resolveRegistryAddress();
  const { walletClient, publicClient, account } = clients();
  const resourceId = resourceIdFromRecord(params.recordId);
  return withGas(async () => {
    const hash = await walletClient.writeContract({
      address: registry,
      abi: accessRegistryAbi,
      functionName: "grantAccess",
      args: [resourceId, params.grantee, params.commitment],
      account,
      chain: localChain,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  });
}

/** Register a record and grant one wallet access to it. Returns the grant transaction. */
export async function grantRecordOnChain(params: {
  recordId: string;
  grantee: Address;
  ownerX25519PublicKeyB64: string;
}): Promise<Hex> {
  const { recordId, grantee, ownerX25519PublicKeyB64 } = params;
  await registerResource({ recordId, dataCid: `medilink:record:${recordId}` });
  // Opaque ACL commitment from vault X25519; document key wrap stays off-chain.
  const commitment = interimCommitment({
    ownerX25519PublicKeyB64,
    grantee,
    resourceId: resourceIdFromRecord(recordId),
  });
  return grantAccessOnChain({ recordId, grantee, commitment });
}

export async function revokeAccessOnChain(params: {
  recordId: string;
  grantee: Address;
}): Promise<Hex> {
  const registry = await resolveRegistryAddress();
  const { walletClient, publicClient, account } = clients();
  const resourceId = resourceIdFromRecord(params.recordId);
  return withGas(async () => {
    const hash = await walletClient.writeContract({
      address: registry,
      abi: accessRegistryAbi,
      functionName: "revokeAccess",
      args: [resourceId, params.grantee],
      account,
      chain: localChain,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
  });
}

export async function proveAccessOnChain(params: {
  recordId: string;
  commitment: Hex;
}): Promise<{ challengeTx: Hex; verifyTx: Hex; granted: boolean }> {
  const registry = await resolveRegistryAddress();
  const { walletClient, publicClient, account } = clients();
  const resourceId = resourceIdFromRecord(params.recordId);
  return withGas(async () => {
    const challengeTx = await walletClient.writeContract({
      address: registry,
      abi: accessRegistryAbi,
      functionName: "requestChallenge",
      args: [resourceId],
      account,
      chain: localChain,
    });
    const challengeReceipt = await publicClient.waitForTransactionReceipt({ hash: challengeTx });
    // Read ChallengeIssued nonce from logs is ideal; for MVP re-call isn't possible.
    // Decode first log data if present; otherwise derive via eth_call simulation is unavailable.
    // Fallback: parse event from receipt logs (topic0 = ChallengeIssued).
    const challengeIssuedTopic = keccak256(
      stringToBytes("ChallengeIssued(bytes32,address,bytes32,uint256)"),
    );
    let nonce: Hex | null = null;
    for (const log of challengeReceipt.logs) {
      if (log.topics[0]?.toLowerCase() === challengeIssuedTopic.toLowerCase() && log.data) {
        // data = nonce (32) + expiry (32)
        nonce = `0x${log.data.slice(2, 66)}` as Hex;
        break;
      }
    }
    if (!nonce) {
      throw new Error("Could not read challenge nonce from ChallengeIssued log.");
    }
    const response = verifyResponse(params.commitment, nonce);
    const verifyTx = await walletClient.writeContract({
      address: registry,
      abi: accessRegistryAbi,
      functionName: "tryAccess",
      args: [resourceId, response],
      account,
      chain: localChain,
    });
    const verifyReceipt = await publicClient.waitForTransactionReceipt({ hash: verifyTx });
    const grantedTopic = keccak256(stringToBytes("AccessGranted(bytes32,address,bytes32,uint256)"));
    const deniedTopic = keccak256(stringToBytes("AccessDenied(bytes32,address,uint256)"));
    let granted = false;
    for (const log of verifyReceipt.logs) {
      const topic = log.topics[0]?.toLowerCase();
      if (topic === grantedTopic.toLowerCase()) {
        granted = true;
        break;
      }
      if (topic === deniedTopic.toLowerCase()) {
        granted = false;
        break;
      }
    }
    return { challengeTx, verifyTx, granted };
  });
}

/**
 * The commitment for this grant. It names the owner's encryption key at the time of the
 * grant, so after a key rotation the owner's earlier keys must be tried as well.
 */
export function matchCommitment(params: {
  ownerKeys: string[];
  grantee: Address;
  resourceId: Hex;
  onChain: Hex;
}): Hex | null {
  for (const ownerX25519PublicKeyB64 of params.ownerKeys) {
    const commitment = interimCommitment({ ...params, ownerX25519PublicKeyB64 });
    if (commitment.toLowerCase() === params.onChain.toLowerCase()) return commitment;
  }
  return null;
}

/**
 * Grantee prove path used when opening a shared file.
 * Builds the same interim commitment as grant time, then requestChallenge + tryAccess
 * so AccessRegistry always emits AccessGranted or AccessDenied.
 */
export async function proveSharedOpenAccess(params: {
  recordId: string;
  ownerX25519PublicKeyB64: string;
  /** Keys the owner has since replaced. Grants made before a rotation still use them. */
  ownerPreviousKeys?: string[];
  grantee?: Address;
}): Promise<{ challengeTx: Hex; verifyTx: Hex; granted: boolean }> {
  const session = getVaultSession();
  if (!session?.contents.evmAddress) {
    throw new Error("Unlock your vault to prove access when opening a shared file.");
  }
  const grantee = (params.grantee || (session.contents.evmAddress as Address)) as Address;
  const resourceId = resourceIdFromRecord(params.recordId);
  let commitment = interimCommitment({
    ownerX25519PublicKeyB64: params.ownerX25519PublicKeyB64,
    grantee,
    resourceId,
  });
  if (params.ownerPreviousKeys?.length) {
    const onChain = await publicClientOnly().readContract({
      address: await resolveRegistryAddress(),
      abi: accessRegistryAbi,
      functionName: "commitments",
      args: [resourceId, grantee],
    });
    const ownerKeys = [params.ownerX25519PublicKeyB64, ...params.ownerPreviousKeys];
    // With no match the proof below is denied on-chain, which keeps the attempt auditable.
    commitment = matchCommitment({ ownerKeys, grantee, resourceId, onChain }) ?? commitment;
  }
  return proveAccessOnChain({ recordId: params.recordId, commitment });
}

export function registryConfigured(): boolean {
  return chainId === 31337 || Boolean(registryAddress && registryAddress.startsWith("0x"));
}

export function vaultEvmAddress(): Address | null {
  const session = getVaultSession();
  return (session?.contents.evmAddress as Address) || null;
}

/** Encode a hex string without 0x for debugging. */
export function toBytes32Hex(value: string): Hex {
  return toHex(stringToBytes(value), { size: 32 });
}

export type SharedOnChainGrant = {
  resourceId: Hex;
  recordId: string | null;
  dataCid: string;
  dataHash: Hex;
  owner: Address;
  grantee: Address;
  active: boolean;
  grantTxHash: Hex | null;
  blockNumber: bigint | null;
};

const RECORD_CID_PREFIX = "medilink:record:";

export function recordIdFromDataCid(dataCid: string): string | null {
  if (!dataCid.startsWith(RECORD_CID_PREFIX)) return null;
  const id = dataCid.slice(RECORD_CID_PREFIX.length).trim();
  return id || null;
}

function publicClientOnly() {
  return createPublicClient({ chain: localChain, transport: rpcTransport() });
}

/**
 * MVP: discover records shared with this vault by scanning AccessGrantSet logs
 * for `grantee`, then confirming live state with hasGrant + resources().
 */
export async function listSharedGrantsForVault(
  grantee?: Address | null,
): Promise<SharedOnChainGrant[]> {
  if (!registryConfigured()) return [];
  const address = (grantee || vaultEvmAddress()) as Address | null;
  if (!address) {
    throw new Error("Unlock your vault to load on-chain shares.");
  }
  // Subtensor public RPC denies eth_getLogs. Shared UI uses dual-write /api/grants.
  if (chainId !== 31337) return [];

  const registry = await resolveRegistryAddress();
  const publicClient = publicClientOnly();
  let grantLogs: Awaited<ReturnType<typeof publicClient.getContractEvents>> = [];
  try {
    grantLogs = await publicClient.getContractEvents({
      address: registry,
      abi: accessRegistryAbi,
      eventName: "AccessGrantSet",
      args: { grantee: address },
      fromBlock: 0n,
      toBlock: "latest",
    });
  } catch (error) {
    console.warn("listSharedGrantsForVault skipped (RPC):", error);
    return [];
  }

  const latestByResource = new Map<
    string,
    { resourceId: Hex; dataHash: Hex; txHash: Hex | null; blockNumber: bigint | null }
  >();
  for (const log of grantLogs) {
    const resourceId = log.args.resourceId as Hex | undefined;
    if (!resourceId) continue;
    latestByResource.set(resourceId.toLowerCase(), {
      resourceId,
      dataHash: (log.args.dataHash as Hex) || ("0x" as Hex),
      txHash: (log.transactionHash as Hex) || null,
      blockNumber: log.blockNumber ?? null,
    });
  }

  const shared: SharedOnChainGrant[] = [];
  for (const entry of latestByResource.values()) {
    const active = Boolean(
      await publicClient.readContract({
        address: registry,
        abi: accessRegistryAbi,
        functionName: "hasGrant",
        args: [entry.resourceId, address],
      }),
    );
    if (!active) continue;

    const resource = await publicClient.readContract({
      address: registry,
      abi: accessRegistryAbi,
      functionName: "resources",
      args: [entry.resourceId],
    });
    const [owner, onChainHash, dataCid, exists] = resource as [Address, Hex, string, boolean];
    if (!exists) continue;

    shared.push({
      resourceId: entry.resourceId,
      recordId: recordIdFromDataCid(dataCid),
      dataCid,
      dataHash: onChainHash || entry.dataHash,
      owner,
      grantee: address,
      active: true,
      grantTxHash: entry.txHash,
      blockNumber: entry.blockNumber,
    });
  }

  shared.sort((a, b) => {
    const ba = a.blockNumber ?? 0n;
    const bb = b.blockNumber ?? 0n;
    if (ba === bb) return a.resourceId.localeCompare(b.resourceId);
    return ba < bb ? 1 : -1;
  });
  return shared;
}
