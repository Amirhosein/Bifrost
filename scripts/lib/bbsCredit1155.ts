import { AbiCoder, getBytes, keccak256, sha256, toUtf8Bytes } from "ethers";

import {
  BoundCredential,
  HiddenFields,
  IssuerKeys,
  deriveProof,
  proofToSolidity,
} from "./bbsBound";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const bbs = require("@digitalbazaar/bbs-signatures");

/**
 * Credential tooling for GreenCredit1155 (ERC-1155 credits).
 *
 * Layout (L = 7): ownerID, meterID, siteID (hidden) | classId, qtyMWh, sid, expiry (disclosed 3..6).
 * The class (registry, region, fuel type, vintage) is one packed word, so it costs one signed message.
 * sid = H(SN): the hash of the REC batch serial number, computed by the RA.
 */
export const CIPHERSUITE = "BLS12-381-SHA-256";
export const LEDGER_TAG = keccak256(toUtf8Bytes("GCREDIT_BBS_LEDGER_V1"));
export const MINT_TAG = keccak256(toUtf8Bytes("GCREDIT_BBS_MINT_V1"));
export const MESSAGE_COUNT = 7;
export const DISCLOSED_INDEXES = [3, 4, 5, 6];

const coder = AbiCoder.defaultAbiCoder();

export type CreditClaims = {
  classId: bigint;
  qtyMWh: bigint;
  sid: string; // bytes32
  expiry: bigint;
};

/** Same packing as GreenCredit1155.classIdOf: registry(16) | region(16) | fuel(8) | vintage YYYYMM(24). */
export function classIdOf(registry: number, region: number, fuel: number, vintage: number): bigint {
  return (BigInt(registry) << 48n) | (BigInt(region) << 32n) | (BigInt(fuel) << 24n) | BigInt(vintage);
}

/** sid = SHA-256 of the batch serial number (any collision-resistant hash works; the contract only checks reuse). */
export function serialId(serialNumber: string): string {
  return sha256(toUtf8Bytes(serialNumber));
}

export function disclosedMessages(c: CreditClaims): Uint8Array[] {
  return [
    getBytes(coder.encode(["uint256"], [c.classId])),
    getBytes(coder.encode(["uint256"], [c.qtyMWh])),
    getBytes(coder.encode(["bytes32"], [c.sid])),
    getBytes(coder.encode(["uint256"], [c.expiry])),
  ];
}

export function ledgerHeader(chainId: bigint, token: string): Uint8Array {
  return getBytes(coder.encode(["bytes32", "uint256", "address"], [LEDGER_TAG, chainId, token]));
}

export function mintPresentationHeader(p: {
  chainId: bigint;
  token: string;
  recipient: string;
  amount: bigint;
  sid: string;
  deadline: bigint;
}): Uint8Array {
  return getBytes(
    coder.encode(
      ["bytes32", "uint256", "address", "address", "uint256", "bytes32", "uint64"],
      [MINT_TAG, p.chainId, p.token, p.recipient, p.amount, p.sid, p.deadline]
    )
  );
}

export type CreditCredential = BoundCredential & { creditClaims: CreditClaims };

/** RA side: sign a credit credential designated for (chainId, token). */
export async function issueCreditCredential(p: {
  keys: IssuerKeys;
  chainId: bigint;
  token: string;
  hidden: HiddenFields;
  claims: CreditClaims;
}): Promise<CreditCredential> {
  const header = ledgerHeader(p.chainId, p.token);
  const messages = [
    toUtf8Bytes(p.hidden.ownerID),
    toUtf8Bytes(p.hidden.meterID),
    toUtf8Bytes(p.hidden.siteID),
    ...disclosedMessages(p.claims),
  ];
  const signature: Uint8Array = await bbs.sign({
    secretKey: p.keys.secretKey,
    publicKey: p.keys.publicKey,
    header,
    messages,
    ciphersuite: CIPHERSUITE,
  });
  // `claims` is unused by deriveProof; it only needs header, messages and signature.
  return { header, messages, signature, claims: undefined as any, creditClaims: p.claims };
}

/** Holder side: derive a proof bound to one mint and shape the contract arguments. */
export async function proveCreditMint(p: {
  keys: IssuerKeys;
  credential: CreditCredential;
  chainId: bigint;
  token: string;
  recipient: string;
  deadline: bigint;
}) {
  const c = p.credential.creditClaims;
  const ph = mintPresentationHeader({
    chainId: p.chainId,
    token: p.token,
    recipient: p.recipient,
    amount: c.qtyMWh,
    sid: c.sid,
    deadline: p.deadline,
  });
  const raw = await deriveProof({
    publicKey: p.keys.publicKey,
    credential: p.credential,
    presentationHeader: ph,
    disclosedIndexes: DISCLOSED_INDEXES,
  });
  return { claims: c, deadline: p.deadline, proof: proofToSolidity(raw) };
}
