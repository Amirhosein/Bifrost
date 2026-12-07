// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {GreenCredit1155} from "./GreenCredit1155.sol";

/// @title ProgramClaims
/// @notice Claim contract of one program on the public chain. It accepts each retirement receipt once.
/// @dev The receipt already fixes the program and the period, so a receipt cannot be claimed in another
///      program. This contract only adds the "once per receipt" rule and opens the beneficiary commitment.
///      An off-chain program performs the same checks with view calls.
contract ProgramClaims {
    GreenCredit1155 public immutable credits;
    uint32 public immutable programId;

    mapping(uint256 receiptId => bytes32 beneficiary) public claimedBy;

    error WrongProgram(uint256 receiptId);
    error NotHolder(uint256 receiptId);
    error AlreadyClaimed(uint256 receiptId);
    error BadOpening(uint256 receiptId);

    event Claimed(uint256 indexed receiptId, bytes32 indexed beneficiary, uint32 period, uint256 classId, uint256 amount);

    constructor(GreenCredit1155 credits_, uint32 programId_) {
        credits = credits_;
        programId = programId_;
    }

    /// @param beneficiary Identifier of the beneficiary (e.g. a hash of its legal name and registry id).
    /// @param salt The salt of the commitment made at retirement.
    function claim(uint256 receiptId, bytes32 beneficiary, bytes32 salt) external {
        GreenCredit1155.Receipt memory r = credits.receipt(receiptId);
        if (r.programId != programId) revert WrongProgram(receiptId);
        if (credits.balanceOf(msg.sender, receiptId) != 1) revert NotHolder(receiptId);
        if (claimedBy[receiptId] != bytes32(0)) revert AlreadyClaimed(receiptId);
        if (keccak256(abi.encode(beneficiary, salt)) != r.commitment) revert BadOpening(receiptId);

        claimedBy[receiptId] = beneficiary;
        emit Claimed(receiptId, beneficiary, r.period, r.classId, r.amount);
    }
}
