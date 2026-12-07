import { expect } from "chai";
import { ethers, network } from "hardhat";

import {
  BbsBls12381Verifier__factory,
  GreenCredit1155__factory,
  ProgramClaims__factory,
} from "../typechain-types";
import { generateIssuerKeys, publicKeyToEip2537 } from "../scripts/lib/bbsBound";
import {
  CreditClaims,
  MESSAGE_COUNT,
  classIdOf,
  issueCreditCredential,
  proveCreditMint,
  serialId,
} from "../scripts/lib/bbsCredit1155";
import { DEFAULT_HIDDEN, isolateChainState, latestTimestamp } from "./helpers/bbsBound";

const PROGRAM = 7; // e.g. a provincial compliance program
const PERIOD = 2026;
const CLASS = classIdOf(1, 48, 1, 202607); // registry 1, region 48, solar, July 2026
const OTHER_CLASS = classIdOf(1, 48, 2, 202607); // same registry, region and month, another fuel type
const ERC1155_INTERFACE_ID = "0xd9b67a26";

describe("GreenCredit1155 — ERC-1155 credits with bound BBS minting, retirement and claims", function () {
  isolateChainState();

  async function setup() {
    const [ra, holder, buyer, relayer, programAdmin, other] = await ethers.getSigners();
    const keys = await generateIssuerKeys();
    const verifier = await new BbsBls12381Verifier__factory(ra).deploy(MESSAGE_COUNT, publicKeyToEip2537(keys.publicKey));
    const credits = await new GreenCredit1155__factory(ra).deploy(await verifier.getAddress(), ra.address);
    const token = await credits.getAddress();
    const chainId = (await ethers.provider.getNetwork()).chainId;
    await credits.registerProgram(PROGRAM, programAdmin.address);
    const claimsContract = await new ProgramClaims__factory(ra).deploy(token, PROGRAM);
    const deadline = (await latestTimestamp()) + 3600n;

    async function credential(sn: string, qtyMWh = 5n, classId = CLASS) {
      const claims: CreditClaims = {
        classId,
        qtyMWh,
        sid: serialId(sn),
        expiry: (await latestTimestamp()) + 30n * 24n * 3600n,
      };
      return issueCreditCredential({ keys, chainId, token, hidden: DEFAULT_HIDDEN, claims });
    }
    async function prove(cred: Awaited<ReturnType<typeof credential>>, recipient: string) {
      return proveCreditMint({ keys, credential: cred, chainId, token, recipient, deadline });
    }
    return { ra, holder, buyer, relayer, programAdmin, other, keys, credits, claimsContract, chainId, token, deadline, credential, prove };
  }

  async function signWithdraw(signer: any, credits: any, receiptId: bigint, holder: string, deadline: bigint) {
    const domain = {
      name: "GreenCredit1155",
      version: "1",
      chainId: (await ethers.provider.getNetwork()).chainId,
      verifyingContract: await credits.getAddress(),
    };
    const types = { Withdraw: [{ name: "receiptId", type: "uint256" }, { name: "holder", type: "address" }, { name: "deadline", type: "uint256" }] };
    return signer.signTypedData(domain, types, { receiptId, holder, deadline });
  }

  it("mints one token per MWh in the class id, through a relayer, and records sid", async function () {
    const { holder, relayer, credits, credential, prove } = await setup();
    const cred = await credential("WREGIS-BATCH-0001", 5n);
    const { claims, deadline, proof } = await prove(cred, holder.address);
    await expect(credits.connect(relayer).mintBound(holder.address, claims, deadline, proof))
      .to.emit(credits, "Tokenized")
      .withArgs(claims.sid, CLASS, holder.address, 5n, relayer.address);
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(5n);
    expect(await credits.tokenized(claims.sid)).to.equal(true);
  });

  it("rejects a second mint of the same batch, even from a VC issued again", async function () {
    const { holder, credits, credential, prove } = await setup();
    const first = await prove(await credential("WREGIS-BATCH-0002"), holder.address);
    await credits.mintBound(holder.address, first.claims, first.deadline, first.proof);
    const again = await prove(await credential("WREGIS-BATCH-0002"), holder.address); // re-issued VC, same SN
    await expect(credits.mintBound(holder.address, again.claims, again.deadline, again.proof))
      .to.be.revertedWithCustomError(credits, "AlreadyTokenized");
  });

  it("does not let a copied request mint to another address", async function () {
    const { holder, other, credits, credential, prove } = await setup();
    const { claims, deadline, proof } = await prove(await credential("WREGIS-BATCH-0003"), holder.address);
    await expect(credits.connect(other).mintBound(other.address, claims, deadline, proof))
      .to.be.revertedWithCustomError(credits, "InvalidProof");
  });

  it("rejects a VC whose class or amount was changed", async function () {
    const { holder, credits, credential, prove } = await setup();
    const { claims, deadline, proof } = await prove(await credential("WREGIS-BATCH-0004"), holder.address);
    const otherClass = { ...claims, classId: classIdOf(1, 48, 2, 202607) };
    await expect(credits.mintBound(holder.address, otherClass, deadline, proof))
      .to.be.revertedWithCustomError(credits, "InvalidProof");
    const moreMWh = { ...claims, qtyMWh: claims.qtyMWh + 1n };
    await expect(credits.mintBound(holder.address, moreMWh, deadline, proof))
      .to.be.revertedWithCustomError(credits, "InvalidProof");
  });

  it("transfers credits like any ERC-1155 token", async function () {
    const { holder, buyer, credits, credential, prove } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0005", 5n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    await credits.connect(holder).safeTransferFrom(holder.address, buyer.address, CLASS, 3n, "0x");
    expect(await credits.balanceOf(buyer.address, CLASS)).to.equal(3n);
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(2n);
  });

  it("is semi-fungible: credits of one class are interchangeable, classes stay apart, receipts are unique", async function () {
    const { holder, buyer, credits, credential, prove } = await setup();
    expect(await credits.supportsInterface(ERC1155_INTERFACE_ID)).to.equal(true); // ERC-165

    // Two VCs of the same class end in one balance: their units are interchangeable.
    for (const [sn, qty] of [["WREGIS-BATCH-0013", 5n], ["WREGIS-BATCH-0014", 3n]] as const) {
      const m = await prove(await credential(sn, qty), holder.address);
      await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    }
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(8n);

    // A VC of another class gets another id and another balance: classes are not interchangeable.
    const w = await prove(await credential("WREGIS-BATCH-0015", 2n, OTHER_CLASS), holder.address);
    await credits.mintBound(holder.address, w.claims, w.deadline, w.proof);
    expect(await credits.balanceOf(holder.address, OTHER_CLASS)).to.equal(2n);
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(8n);

    // One call moves a part of each class.
    await credits.connect(holder).safeBatchTransferFrom(holder.address, buyer.address, [CLASS, OTHER_CLASS], [6n, 1n], "0x");
    expect(await credits.balanceOf(buyer.address, CLASS)).to.equal(6n);
    expect(await credits.balanceOf(buyer.address, OTHER_CLASS)).to.equal(1n);
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(2n);

    // A retirement turns fungible units into one unique receipt (its own id, supply 1).
    await credits.connect(buyer).retire(CLASS, 6n, PROGRAM, PERIOD, ethers.ZeroHash);
    const receiptId = (1n << 255n) | 1n;
    expect(await credits.isReceipt(receiptId)).to.equal(true);
    expect(await credits.balanceOf(buyer.address, receiptId)).to.equal(1n);
    expect(await credits.balanceOf(buyer.address, CLASS)).to.equal(0n);
  });

  it("lets the holder retire its own credits and gives a non-transferable receipt", async function () {
    const { holder, buyer, credits, credential, prove } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0006", 4n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    const commitment = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "bytes32"], [ethers.id("Univ"), ethers.id("salt")]));
    await expect(credits.connect(holder).retire(CLASS, 4n, PROGRAM, PERIOD, commitment)).to.emit(credits, "Retired");
    const receiptId = (1n << 255n) | 1n;
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(0n);
    expect(await credits.balanceOf(holder.address, receiptId)).to.equal(1n);
    const r = await credits.receipt(receiptId);
    expect(r.amount).to.equal(4n);
    expect(r.programId).to.equal(PROGRAM);
    await expect(credits.connect(holder).safeTransferFrom(holder.address, buyer.address, receiptId, 1n, "0x"))
      .to.be.revertedWithCustomError(credits, "ReceiptNotTransferable");
  });

  it("refuses retirement for an unknown program, or more than the holder has", async function () {
    const { holder, credits, credential, prove } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0007", 2n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    await expect(credits.connect(holder).retire(CLASS, 2n, 99, PERIOD, ethers.ZeroHash))
      .to.be.revertedWithCustomError(credits, "UnknownProgram");
    await expect(credits.connect(holder).retire(CLASS, 3n, PROGRAM, PERIOD, ethers.ZeroHash))
      .to.be.revertedWithCustomError(credits, "ERC1155InsufficientBalance");
  });

  it("accepts each receipt once in its program's claim contract, and only with the right opening", async function () {
    const { holder, credits, claimsContract, credential, prove } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0008", 1n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const beneficiary = ethers.id("Example University");
    const salt = ethers.id("random-salt");
    const commitment = ethers.keccak256(coder.encode(["bytes32", "bytes32"], [beneficiary, salt]));
    await credits.connect(holder).retire(CLASS, 1n, PROGRAM, PERIOD, commitment);
    const receiptId = (1n << 255n) | 1n;
    await expect(claimsContract.connect(holder).claim(receiptId, beneficiary, ethers.id("wrong")))
      .to.be.revertedWithCustomError(claimsContract, "BadOpening");
    await expect(claimsContract.connect(holder).claim(receiptId, beneficiary, salt)).to.emit(claimsContract, "Claimed");
    await expect(claimsContract.connect(holder).claim(receiptId, beneficiary, salt))
      .to.be.revertedWithCustomError(claimsContract, "AlreadyClaimed");
  });

  it("rejects a receipt in another program's claim contract", async function () {
    const { ra, holder, credits, credential, prove, programAdmin } = await setup();
    await credits.registerProgram(8, programAdmin.address);
    const otherProgram = await new ProgramClaims__factory(ra).deploy(await credits.getAddress(), 8);
    const m = await prove(await credential("WREGIS-BATCH-0009", 1n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    await credits.connect(holder).retire(CLASS, 1n, PROGRAM, PERIOD, ethers.ZeroHash);
    await expect(otherProgram.connect(holder).claim((1n << 255n) | 1n, ethers.ZeroHash, ethers.ZeroHash))
      .to.be.revertedWithCustomError(otherProgram, "WrongProgram");
  });

  it("withdraws a mistaken retirement only by the RA with the program's signature", async function () {
    const { ra, holder, other, programAdmin, credits, credential, prove, deadline } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0010", 3n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    await credits.connect(holder).retire(CLASS, 3n, PROGRAM, PERIOD, ethers.ZeroHash);
    const receiptId = (1n << 255n) | 1n;
    const badSig = await signWithdraw(other, credits, receiptId, holder.address, deadline);
    await expect(credits.connect(ra).withdrawRetirement(receiptId, holder.address, deadline, badSig))
      .to.be.revertedWithCustomError(credits, "BadProgramSignature");
    const sig = await signWithdraw(programAdmin, credits, receiptId, holder.address, deadline);
    await expect(credits.connect(holder).withdrawRetirement(receiptId, holder.address, deadline, sig))
      .to.be.revertedWithCustomError(credits, "AccessControlUnauthorizedAccount");
    await expect(credits.connect(ra).withdrawRetirement(receiptId, holder.address, deadline, sig)).to.emit(credits, "RetirementWithdrawn");
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(3n);
    expect(await credits.balanceOf(holder.address, receiptId)).to.equal(0n);
  });

  it("closes the withdrawal window after 12 months", async function () {
    const { ra, holder, programAdmin, credits, credential, prove } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0011", 1n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    await credits.connect(holder).retire(CLASS, 1n, PROGRAM, PERIOD, ethers.ZeroHash);
    await network.provider.send("evm_increaseTime", [366 * 24 * 3600]);
    await network.provider.send("evm_mine");
    const late = (await latestTimestamp()) + 3600n;
    const receiptId = (1n << 255n) | 1n;
    const sig = await signWithdraw(programAdmin, credits, receiptId, holder.address, late);
    await expect(credits.connect(ra).withdrawRetirement(receiptId, holder.address, late, sig))
      .to.be.revertedWithCustomError(credits, "WithdrawalWindowClosed");
  });

  it("allows forced retirement only for the RA", async function () {
    const { ra, holder, buyer, credits, credential, prove } = await setup();
    const m = await prove(await credential("WREGIS-BATCH-0012", 2n), holder.address);
    await credits.mintBound(holder.address, m.claims, m.deadline, m.proof);
    await expect(credits.connect(buyer).forceRetire(holder.address, CLASS, 1n, ethers.id("court order")))
      .to.be.revertedWithCustomError(credits, "AccessControlUnauthorizedAccount");
    await expect(credits.connect(ra).forceRetire(holder.address, CLASS, 1n, ethers.id("court order"))).to.emit(credits, "ForcedRetirement");
    expect(await credits.balanceOf(holder.address, CLASS)).to.equal(1n);
  });
});
