/* eslint-disable no-console */
import fs from "node:fs";
import path from "node:path";
import { ethers } from "hardhat";

import {
  BbsBls12381Verifier__factory,
  GTokenBbsPresentationBoundOnly__factory,
  GreenCredit1155__factory,
  ProgramClaims__factory,
} from "../typechain-types";
import { generateIssuerKeys, publicKeyToEip2537, randomSerial } from "./lib/bbsBound";
import {
  CreditClaims,
  MESSAGE_COUNT,
  classIdOf,
  issueCreditCredential,
  proveCreditMint,
  serialId,
} from "./lib/bbsCredit1155";
import { DEFAULT_HIDDEN, issueUnbound, proveMint } from "../test/helpers/bbsBound";

/**
 * Local gas benchmark for the ERC-1155 credit design (GreenCredit1155), with the ERC-20 bound mint as baseline.
 * Hardhat in-memory network (Prague, EIP-2537). Each measured mint and transfer pays a fresh address,
 * after one unmeasured warm-up mint, as in benchmark_bbs_bound_local.ts.
 * Output: docs/bench_credit1155_local.json
 */

const ETH_USD = 2071.03;
const L1_GWEI = [0.5, 2, 10];
const ARB_GWEI = 0.0313; // average effective price of the September 2026 Arbitrum Sepolia run (execution only)

type Row = { design: string; operation: string; gasUsed: string; calldataBytes?: number; notes?: string };

const calldataBytes = (data?: string) => Math.max(0, ((data ?? "0x").length - 2) / 2);
const usd = (gas: bigint, gwei: number) => Number(((Number(gas) * gwei) / 1e9) * ETH_USD);

async function gasOf(design: string, operation: string, txp: Promise<any>, notes?: string): Promise<Row> {
  const tx = await txp;
  const rc = await tx.wait();
  return { design, operation, gasUsed: rc.gasUsed.toString(), calldataBytes: calldataBytes(tx.data), notes };
}

async function now() {
  return BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
}

function fresh() {
  return ethers.Wallet.createRandom().address;
}

async function main() {
  const [ra, holder, programAdmin] = await ethers.getSigners();
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const keys = await generateIssuerKeys();
  const rows: Row[] = [];

  // ---------------- ERC-1155 design ----------------
  const v7 = await new BbsBls12381Verifier__factory(ra).deploy(MESSAGE_COUNT, publicKeyToEip2537(keys.publicKey));
  rows.push({ design: "ERC-1155", operation: "deploy verifier (L = 7)", gasUsed: (await v7.deploymentTransaction()!.wait())!.gasUsed.toString() });
  const credits = await new GreenCredit1155__factory(ra).deploy(await v7.getAddress(), ra.address);
  rows.push({ design: "ERC-1155", operation: "deploy GreenCredit1155", gasUsed: (await credits.deploymentTransaction()!.wait())!.gasUsed.toString() });
  const token = await credits.getAddress();
  await credits.registerProgram(7, programAdmin.address);
  const claimsContract = await new ProgramClaims__factory(ra).deploy(token, 7);

  const CLASS_A = classIdOf(1, 48, 1, 202607);
  const CLASS_B = classIdOf(1, 48, 1, 202608);
  let batch = 0;
  async function mintTo(recipient: string, classId: bigint, qty: bigint) {
    const claims: CreditClaims = { classId, qtyMWh: qty, sid: serialId(`WREGIS-BATCH-${++batch}`), expiry: (await now()) + 30n * 86400n };
    const cred = await issueCreditCredential({ keys, chainId, token, hidden: DEFAULT_HIDDEN, claims });
    const deadline = (await now()) + 3600n;
    return proveCreditMint({ keys, credential: cred, chainId, token, recipient, deadline });
  }

  // warm-up
  {
    const m = await mintTo(holder.address, CLASS_A, 10n);
    await (await credits.mintBound(holder.address, m.claims, m.deadline, m.proof)).wait();
  }
  {
    const r = fresh();
    const m = await mintTo(r, CLASS_A, 10n);
    rows.push(await gasOf("ERC-1155", "mintBound to a fresh address (L = 7, 4 disclosed)", credits.mintBound(r, m.claims, m.deadline, m.proof)));
  }
  {
    const m = await mintTo(holder.address, CLASS_A, 10n);
    rows.push(await gasOf("ERC-1155", "mintBound to an address that already holds the class", credits.mintBound(holder.address, m.claims, m.deadline, m.proof)));
  }
  {
    const m = await mintTo(holder.address, CLASS_B, 10n);
    await (await credits.mintBound(holder.address, m.claims, m.deadline, m.proof)).wait();
  }
  rows.push(await gasOf("ERC-1155", "safeTransferFrom, 3 MWh to a fresh address", credits.connect(holder).safeTransferFrom(holder.address, fresh(), CLASS_A, 3n, "0x")));
  rows.push(await gasOf("ERC-1155", "safeBatchTransferFrom, two classes to a fresh address", credits.connect(holder).safeBatchTransferFrom(holder.address, fresh(), [CLASS_A, CLASS_B], [1n, 1n], "0x")));

  const coder = ethers.AbiCoder.defaultAbiCoder();
  const beneficiary = ethers.id("beneficiary");
  const salt = ethers.id("salt");
  const commitment = ethers.keccak256(coder.encode(["bytes32", "bytes32"], [beneficiary, salt]));
  rows.push(await gasOf("ERC-1155", "retire 2 MWh (burn + receipt NFT; first retirement)", credits.connect(holder).retire(CLASS_A, 2n, 7, 2026, commitment)));
  const receipt1 = (1n << 255n) | (await credits.receiptCount());
  rows.push(await gasOf("ERC-1155", "claim in the program's claim contract", claimsContract.connect(holder).claim(receipt1, beneficiary, salt)));

  rows.push(await gasOf("ERC-1155", "retire 1 MWh (a later retirement)", credits.connect(holder).retire(CLASS_A, 1n, 7, 2026, commitment)));
  const receipt2 = (1n << 255n) | (await credits.receiptCount());
  const deadline = (await now()) + 3600n;
  const sig = await programAdmin.signTypedData(
    { name: "GreenCredit1155", version: "1", chainId, verifyingContract: token },
    { Withdraw: [{ name: "receiptId", type: "uint256" }, { name: "holder", type: "address" }, { name: "deadline", type: "uint256" }] },
    { receiptId: receipt2, holder: holder.address, deadline }
  );
  rows.push(await gasOf("ERC-1155", "withdrawRetirement (RA, with the program's signature)", credits.connect(ra).withdrawRetirement(receipt2, holder.address, deadline, sig)));
  rows.push(await gasOf("ERC-1155", "forceRetire 1 MWh (RA)", credits.connect(ra).forceRetire(holder.address, CLASS_A, 1n, ethers.id("correction"))));

  // ---------------- ERC-20 baseline (same bound request, L = 8) ----------------
  const v8 = await new BbsBls12381Verifier__factory(ra).deploy(8, publicKeyToEip2537(keys.publicKey));
  const erc20 = await new GTokenBbsPresentationBoundOnly__factory(ra).deploy(await v8.getAddress());
  const erc20Addr = await erc20.getAddress();
  async function mint20(recipient: string) {
    const claims = { reTypeCode: 1, qtyKWh: 10n, readingTimestamp: 1_739_620_800n, serial: randomSerial(), expiry: (await now()) + 30n * 86400n };
    const cred = await issueUnbound(keys, claims);
    return proveMint({ keys, credential: cred, token: erc20Addr, recipient, deadline: (await now()) + 3600n });
  }
  {
    const m = await mint20(holder.address);
    await (await erc20.mintBound(holder.address, m.claims, m.deadline, m.proof)).wait();
  }
  {
    const r = fresh();
    const m = await mint20(r);
    rows.push(await gasOf("ERC-20 baseline", "mintBound to a fresh address (L = 8, 5 disclosed)", erc20.mintBound(r, m.claims, m.deadline, m.proof)));
  }
  rows.push(await gasOf("ERC-20 baseline", "transfer to a fresh address", erc20.connect(holder).transfer(fresh(), 3n)));

  const out = rows.map((r) => {
    const g = BigInt(r.gasUsed);
    const fees: Record<string, number> = {};
    for (const p of L1_GWEI) fees[`usdEthereum@${p}gwei`] = Number(usd(g, p).toFixed(4));
    fees.usdArbitrumExecution = Number(usd(g, ARB_GWEI).toFixed(5));
    return { ...r, ...fees };
  });

  console.table(out.map((r) => ({ design: r.design, operation: r.operation, gas: r.gasUsed, "ETH@2gwei $": r["usdEthereum@2gwei"], "Arb $": r.usdArbitrumExecution })));
  const file = path.join(__dirname, "..", "docs", "bench_credit1155_local.json");
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        network: "hardhat (prague, EIP-2537)",
        assumptions: { ethUsd: ETH_USD, l1Gwei: L1_GWEI, arbitrumEffectiveGwei: ARB_GWEI, note: "Arbitrum column is execution gas only; it excludes the L1 data component." },
        rows: out,
      },
      null,
      2
    )
  );
  console.log(`wrote ${file}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
