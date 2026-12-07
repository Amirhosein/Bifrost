// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";

import {BbsHash} from "../bbs/BbsHash.sol";
import {IBbsBls12381Verifier} from "../interfaces/IBbsBls12381Verifier.sol";

/// @title GreenCredit1155
/// @notice Environmental credits (e.g. RECs) as ERC-1155 tokens, minted from a bound BBS proof.
/// @dev Two kinds of token ids live in one contract:
///      - Class ids (top bit 0): fungible credits. One unit = one credit (1 MWh for a REC). The id packs
///        the attributes programs check: registry (16 bits) | region (16) | fuel type (8) | vintage YYYYMM (24).
///      - Receipt ids (top bit 1): one non-transferable token (supply 1) per retirement. It records the
///        class, the amount, the program, the period and a commitment to the beneficiary.
///      Minting reuses the bound request of GTokenBbsBoundBase: the presentation header fixes
///      (chain, contract, recipient, amount, sid, deadline), the RA signs (chain, contract) into the VC,
///      and the VC's identifier sid = H(SN) is disclosed at a fixed index and can be used once.
///      Credential layout (L = 7): ownerID, meterID, siteID (hidden) | classId, qtyMWh, sid, expiry.
contract GreenCredit1155 is ERC1155, AccessControl, EIP712 {
    bytes32 public constant RA_ROLE = keccak256("RA_ROLE");
    bytes32 public constant LEDGER_TAG = keccak256("GCREDIT_BBS_LEDGER_V1");
    bytes32 public constant MINT_TAG = keccak256("GCREDIT_BBS_MINT_V1");
    bytes32 public constant WITHDRAW_TYPEHASH =
        keccak256("Withdraw(uint256 receiptId,address holder,uint256 deadline)");

    uint256 public constant RECEIPT_FLAG = 1 << 255;
    uint256 public constant MESSAGE_COUNT = 7;
    uint256 public constant WITHDRAWAL_WINDOW = 365 days;
    uint256 private constant FIRST_DISCLOSED = 3;
    uint256 private constant DISCLOSED_COUNT = 4;

    /// @notice Disclosed credential fields; each is signed as one 32-byte ABI word.
    struct CreditClaims {
        uint256 classId;
        uint256 qtyMWh;
        bytes32 sid;
        uint64 expiry;
    }

    /// @notice A retirement. Packed in two slots. programId 0 marks a forced retirement by the RA.
    struct Receipt {
        uint64 classId;
        uint64 amount;
        uint32 programId;
        uint32 period;
        uint32 retiredAt;
        bytes32 commitment; // H(beneficiary || salt), or the reason hash of a forced retirement
    }

    IBbsBls12381Verifier public immutable verifier;
    uint256 public immutable issuerDomain;

    mapping(bytes32 sid => bool) public tokenized;
    mapping(uint32 programId => address admin) public programAdmin;
    mapping(uint256 receiptId => Receipt) private _receipts;
    uint256 public receiptCount;

    error ZeroAddress();
    error ZeroAmount();
    error DeadlinePassed();
    error Expired();
    error NotAClass(uint256 id);
    error AlreadyTokenized(bytes32 sid);
    error InvalidProof();
    error UnknownProgram(uint32 programId);
    error UnknownReceipt(uint256 receiptId);
    error NotReceiptHolder(uint256 receiptId, address holder);
    error WithdrawalWindowClosed(uint256 receiptId);
    error BadProgramSignature();
    error ReceiptNotTransferable(uint256 receiptId);

    event Tokenized(bytes32 indexed sid, uint256 indexed classId, address indexed recipient, uint256 amount, address submitter);
    event ProgramRegistered(uint32 indexed programId, address admin);
    event Retired(
        uint256 indexed receiptId,
        address indexed holder,
        uint256 indexed classId,
        uint256 amount,
        uint32 programId,
        uint32 period,
        bytes32 commitment
    );
    event RetirementWithdrawn(uint256 indexed receiptId, address indexed holder, uint256 classId, uint256 amount);
    event ForcedRetirement(uint256 indexed receiptId, address indexed holder, uint256 indexed classId, uint256 amount, bytes32 reason);

    constructor(address verifier_, address ra_) ERC1155("") EIP712("GreenCredit1155", "1") {
        if (verifier_ == address(0) || ra_ == address(0)) revert ZeroAddress();
        IBbsBls12381Verifier v = IBbsBls12381Verifier(verifier_);
        require(v.messageCount() == MESSAGE_COUNT, "verifier L mismatch");
        verifier = v;
        issuerDomain = v.domainFor(designatedHeader());
        _grantRole(DEFAULT_ADMIN_ROLE, ra_);
        _grantRole(RA_ROLE, ra_);
    }

    // ------------------------------------------------------------------
    // Ids and headers
    // ------------------------------------------------------------------

    function classIdOf(uint16 registry, uint16 region, uint8 fuel, uint24 vintage) public pure returns (uint256) {
        return (uint256(registry) << 48) | (uint256(region) << 32) | (uint256(fuel) << 24) | uint256(vintage);
    }

    function isReceipt(uint256 id) public pure returns (bool) {
        return id & RECEIPT_FLAG != 0;
    }

    /// @notice BBS header the RA signs into credentials meant for this contract.
    function designatedHeader() public view returns (bytes memory) {
        return abi.encode(LEDGER_TAG, block.chainid, address(this));
    }

    /// @notice Presentation header the holder binds its proof to.
    function presentationHeader(address recipient, uint256 amount, bytes32 sid, uint64 deadline)
        public
        view
        returns (bytes memory)
    {
        return abi.encode(MINT_TAG, block.chainid, address(this), recipient, amount, sid, deadline);
    }

    function receipt(uint256 receiptId) external view returns (Receipt memory) {
        return _receipts[receiptId];
    }

    // ------------------------------------------------------------------
    // Mint (tokenize a VC)
    // ------------------------------------------------------------------

    /// @notice Mints `c.qtyMWh` credits of class `c.classId` to `recipient`. Anyone may submit (e.g. a relayer).
    function mintBound(
        address recipient,
        CreditClaims calldata c,
        uint64 deadline,
        IBbsBls12381Verifier.Proof calldata proof
    ) external {
        if (recipient == address(0)) revert ZeroAddress();
        if (block.timestamp > deadline) revert DeadlinePassed();
        if (block.timestamp > c.expiry) revert Expired();
        if (isReceipt(c.classId) || c.classId >> 64 != 0) revert NotAClass(c.classId);
        if (c.qtyMWh == 0) revert ZeroAmount();
        if (tokenized[c.sid]) revert AlreadyTokenized(c.sid);

        bool ok = verifier.verifyProof(
            issuerDomain,
            presentationHeader(recipient, c.qtyMWh, c.sid, deadline),
            _disclosedIndexes(),
            _disclosedScalars(c),
            proof
        );
        if (!ok) revert InvalidProof();

        tokenized[c.sid] = true; // effects before the ERC-1155 receiver hook
        emit Tokenized(c.sid, c.classId, recipient, c.qtyMWh, msg.sender);
        _mint(recipient, c.classId, c.qtyMWh, "");
    }

    // ------------------------------------------------------------------
    // Programs, retirement, withdrawal, forced retirement
    // ------------------------------------------------------------------

    function registerProgram(uint32 programId, address admin) external onlyRole(RA_ROLE) {
        if (programId == 0) revert UnknownProgram(0);
        if (admin == address(0)) revert ZeroAddress();
        programAdmin[programId] = admin;
        emit ProgramRegistered(programId, admin);
    }

    /// @notice The holder retires its own credits for one program and period, and receives a receipt.
    function retire(uint256 classId, uint256 amount, uint32 programId, uint32 period, bytes32 commitment)
        external
        returns (uint256 receiptId)
    {
        if (isReceipt(classId)) revert NotAClass(classId);
        if (amount == 0 || amount > type(uint64).max) revert ZeroAmount();
        if (programAdmin[programId] == address(0)) revert UnknownProgram(programId);

        _burn(msg.sender, classId, amount);
        receiptId = _newReceipt(classId, amount, programId, period, commitment);
        emit Retired(receiptId, msg.sender, classId, amount, programId, period, commitment);
        _mint(msg.sender, receiptId, 1, "");
    }

    /// @notice Undoes a mistaken retirement (WREGIS 15.2): the RA calls it with the program admin's signature.
    function withdrawRetirement(uint256 receiptId, address holder, uint256 deadline, bytes calldata programSig)
        external
        onlyRole(RA_ROLE)
    {
        Receipt memory r = _receipts[receiptId];
        if (r.amount == 0 || r.programId == 0) revert UnknownReceipt(receiptId);
        if (balanceOf(holder, receiptId) != 1) revert NotReceiptHolder(receiptId, holder);
        if (block.timestamp > deadline) revert DeadlinePassed();
        if (block.timestamp > uint256(r.retiredAt) + WITHDRAWAL_WINDOW) revert WithdrawalWindowClosed(receiptId);

        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(WITHDRAW_TYPEHASH, receiptId, holder, deadline)));
        if (!_isValidSignature(programAdmin[r.programId], digest, programSig)) {
            revert BadProgramSignature();
        }

        delete _receipts[receiptId];
        _burn(holder, receiptId, 1);
        emit RetirementWithdrawn(receiptId, holder, r.classId, r.amount);
        _mint(holder, r.classId, r.amount, "");
    }

    /// @notice RA-only correction or legal order. Policy: offset against later VCs first; use this only if that fails.
    function forceRetire(address holder, uint256 classId, uint256 amount, bytes32 reason)
        external
        onlyRole(RA_ROLE)
        returns (uint256 receiptId)
    {
        if (isReceipt(classId)) revert NotAClass(classId);
        if (amount == 0 || amount > type(uint64).max) revert ZeroAmount();
        _burn(holder, classId, amount);
        receiptId = _newReceipt(classId, amount, 0, 0, reason);
        emit ForcedRetirement(receiptId, holder, classId, amount, reason);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _newReceipt(uint256 classId, uint256 amount, uint32 programId, uint32 period, bytes32 commitment)
        private
        returns (uint256 receiptId)
    {
        receiptId = RECEIPT_FLAG | ++receiptCount;
        _receipts[receiptId] = Receipt({
            classId: uint64(classId),
            amount: uint64(amount),
            programId: programId,
            period: period,
            retiredAt: uint32(block.timestamp),
            commitment: commitment
        });
    }

    /// @dev EOA signatures via ECDSA; contract admins (e.g. a multisig) via ERC-1271.
    function _isValidSignature(address signer, bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (signer.code.length == 0) {
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, sig);
            return err == ECDSA.RecoverError.NoError && recovered == signer;
        }
        (bool ok, bytes memory ret) = signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, sig)));
        return ok && ret.length >= 32 && abi.decode(ret, (bytes4)) == IERC1271.isValidSignature.selector;
    }

    /// @dev Receipts can be minted and burned, never moved between holders.
    function _update(address from, address to, uint256[] memory ids, uint256[] memory values) internal override {
        if (from != address(0) && to != address(0)) {
            for (uint256 k = 0; k < ids.length; ++k) {
                if (isReceipt(ids[k])) revert ReceiptNotTransferable(ids[k]);
            }
        }
        super._update(from, to, ids, values);
    }

    function _disclosedIndexes() private pure returns (uint256[] memory idx) {
        idx = new uint256[](DISCLOSED_COUNT);
        for (uint256 k = 0; k < DISCLOSED_COUNT; ++k) {
            idx[k] = FIRST_DISCLOSED + k;
        }
    }

    function _disclosedScalars(CreditClaims calldata c) private pure returns (uint256[] memory s) {
        s = new uint256[](DISCLOSED_COUNT);
        s[0] = BbsHash.messageToScalar(abi.encode(c.classId));
        s[1] = BbsHash.messageToScalar(abi.encode(c.qtyMWh));
        s[2] = BbsHash.messageToScalar(abi.encode(c.sid));
        s[3] = BbsHash.messageToScalar(abi.encode(uint256(c.expiry)));
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC1155, AccessControl) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
