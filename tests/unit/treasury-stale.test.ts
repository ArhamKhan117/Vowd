import { describe, expect, it } from "vitest";
import { isStaleCellError } from "@/lib/server/ckb/treasury";

describe("treasury stale cell detection", () => {
  it("recognises the chain's errors for inputs another process already spent", () => {
    // Seen on testnet when an operator script spent the worker's cached change cell.
    expect(isStaleCellError(new Error("Client request error TransactionFailedToResolve: Resolve failed Unknown(OutPoint(0x4bb48d32dd599774bb77bab7d83fb737e70e45a72e5d9fb0c1, 0x1))"))).toBe(true);
    expect(isStaleCellError(new Error("Client request error PoolRejectedRBF: RBF rejected: Tx's current fee is 464, expect it to >= 1624 to replace old txs"))).toBe(true);
    expect(isStaleCellError(new Error("Resolve failed Dead(OutPoint(0xab, 0x0))"))).toBe(true);
  });

  it("leaves other failures alone", () => {
    expect(isStaleCellError(new Error("Insufficient CKB, need 600 extra CKB"))).toBe(false);
    expect(isStaleCellError(new Error("fetch failed"))).toBe(false);
  });
});
