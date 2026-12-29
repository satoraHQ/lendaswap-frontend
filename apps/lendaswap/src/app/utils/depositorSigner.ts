import { createWalletClient, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arbitrum } from "viem/chains";
import { buildEvmSigner } from "./evmSigner";

/** An Arbitrum signer for a swap's own depositor key. */
export function buildDepositorSigner(privateKey: string, rpcUrl?: string) {
  const account = privateKeyToAccount(
    (privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`) as Hex,
  );
  const walletClient = createWalletClient({
    account,
    chain: arbitrum,
    transport: http(rpcUrl),
  });
  return buildEvmSigner(walletClient, arbitrum);
}
