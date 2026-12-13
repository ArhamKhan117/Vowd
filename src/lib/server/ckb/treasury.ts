// Treasury: one CKB key that sponsors each new guest wallet and funds Vowd's own nodes. Each
// network has its own key (test CKB on testnet; on mainnet a small, capped budget of real CKB).
// The key is read from a file and never logged.
import { ccc } from "@ckb-ccc/core";
import { readFileSync } from "node:fs";
import type { UdtInfo } from "@/lib/shared/assets";

export const SHANNONS_PER_CKB = 100_000_000n;

/** A signed transaction about to be broadcast: its hash and its bytes, to rebroadcast unchanged. */
export interface SignedTx {
  txHash: string;
  rawTx: string;
}

/**
 * Called with each signed transaction before it is broadcast; if it throws, nothing is broadcast.
 * A caller that records the transaction can then always rebroadcast the same bytes (which can
 * only ever land once) instead of building a second payment from other cells.
 */
export type RecordTx = (signed: SignedTx) => void;

export interface Treasury {
  address(): Promise<string>;
  balance(): Promise<bigint>;
  /** Sends `amount` shannons to a CKB address on the treasury's network; returns the transaction hash. */
  send(toAddress: string, amount: bigint, record?: RecordTx): Promise<string>;
  /** Returns the transaction status as reported by the CKB node. */
  txStatus(txHash: string): Promise<"pending" | "proposed" | "committed" | "rejected" | "unknown">;
  /**
   * One transaction to a guest wallet: a plain CKB cell of `ckbAmount` shannons and, when `udt` is
   * given, a stablecoin cell of `udt.amount` base units (its own small CKB capacity on top).
   */
  sendGift(toAddress: string, ckbAmount: bigint, udt?: TreasuryUdt, record?: RecordTx): Promise<string>;
  /** Broadcasts recorded bytes again; a transaction the pool already has counts as sent. */
  resend(rawTx: string): Promise<void>;
  /** True while every input of the recorded transaction is unspent (the pool included). */
  inputsLive(rawTx: string): Promise<boolean>;
  /** The treasury's balance of a UDT, in base units. */
  udtBalance(udt: UdtInfo): Promise<bigint>;
}

export interface TreasuryUdt {
  udt: UdtInfo;
  amount: bigint;
}

export function readPrivateKey(file: string): string {
  const raw = readFileSync(file, "utf8").trim().split(/\s+/)[0] ?? "";
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) throw new Error("Treasury key file is not a 32-byte hex key");
  return raw.startsWith("0x") ? raw : `0x${raw}`;
}

/**
 * The chain no longer has an input this process expected (another process with the same key spent
 * it, such as an operator script), or a conflicting transaction holds it: the client's cached view
 * of its own cells is stale and must be dropped.
 */
export function isStaleCellError(err: unknown): boolean {
  return /TransactionFailedToResolve|Unknown\(OutPoint|OutPointAlreadySpent|RBF|PoolRejectedDuplicatedTransaction|Dead\(OutPoint/i.test(String(err));
}

/** The CKB node already has this very transaction: broadcasting it again changes nothing. */
export function isAlreadyKnownTx(err: unknown): boolean {
  return /PoolRejectedDuplicatedTransaction|already exist|Duplicated/i.test(String(err));
}

/**
 * Signs `tx`, hands it to `record`, then broadcasts it. A broadcast the node answers with "already
 * known" is sent. Any other broadcast error is rethrown: the transaction may or may not have reached
 * the node, so the caller rebroadcasts the recorded bytes rather than building a new one.
 */
async function signRecordSend(client: ccc.Client, signer: ccc.Signer, tx: ccc.Transaction, record: RecordTx | undefined): Promise<string> {
  const signed = await signer.signTransaction(tx);
  const txHash = signed.hash();
  record?.({ txHash, rawTx: ccc.hexFrom(signed.toBytes()) });
  try {
    await client.sendTransaction(signed);
  } catch (err) {
    if (!isAlreadyKnownTx(err)) throw err;
  }
  return txHash;
}

export type TreasuryNetwork = "testnet" | "mainnet";

/** A ccc client for the network; an address of the other network fails to parse against it. */
export function ckbClient(network: TreasuryNetwork | undefined, url: string): ccc.Client {
  return network === "mainnet" ? new ccc.ClientPublicMainnet({ url }) : new ccc.ClientPublicTestnet({ url });
}

/**
 * Direct use of the treasury's client and signer for transactions other than plain sends (the
 * attendance badge minter), queued with every other treasury transaction of this process so two
 * never pick the same input cells. A stale-cell error drops the cached view, then is rethrown.
 */
export interface TreasuryChainAccess {
  exclusive<T>(fn: (chain: { client: ccc.Client; signer: ccc.Signer }) => Promise<T>): Promise<T>;
}

export function createTreasury(opts: { keyFile: string; ckbRpcUrl: string; feeRate?: number; network?: TreasuryNetwork }): Treasury & TreasuryChainAccess {
  const key = readPrivateKey(opts.keyFile);
  // A fresh client has an empty cell cache; it is replaced whenever that cache turns out stale.
  const fresh = () => {
    const client = ckbClient(opts.network, opts.ckbRpcUrl);
    return { client, signer: new ccc.SignerCkbPrivateKey(client, key) };
  };
  let { client, signer } = fresh();
  const feeRate = opts.feeRate ?? 1000;
  // Serialise sends so two transfers never pick the same input cells.
  let queue: Promise<unknown> = Promise.resolve();

  return {
    address: () => signer.getRecommendedAddress(),
    async balance() {
      return BigInt(await signer.getBalance());
    },
    send(toAddress, amount, record) {
      const attempt = async () => {
        const { script: lock } = await ccc.Address.fromString(toAddress, client);
        const tx = ccc.Transaction.from({ outputs: [{ lock, capacity: amount }] });
        await tx.completeInputsByCapacity(signer);
        await tx.completeFeeBy(signer, feeRate);
        // A stale-cell refusal below means the node rejected these bytes outright (an input is
        // spent or unknown), so building a new transaction from fresh cells cannot double-pay.
        return signRecordSend(client, signer, tx, record);
      };
      const run = async () => {
        try {
          return await attempt();
        } catch (err) {
          if (!isStaleCellError(err)) throw err;
          ({ client, signer } = fresh());
          return attempt();
        }
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
    sendGift(toAddress, ckbAmount, udt, record) {
      const attempt = () => buildAndSendGift(client, signer, toAddress, ckbAmount, udt, feeRate, record);
      // A cell this process (or another one with the same key) spent in a transaction that is not
      // committed yet still looks live to the indexer: drop the cache and give it a few seconds.
      const run = async () => {
        for (let i = 1; ; i++) {
          try {
            return await attempt();
          } catch (err) {
            if (!isStaleCellError(err) || i >= 3) throw err;
            ({ client, signer } = fresh());
            await new Promise((r) => setTimeout(r, 8000 * i));
          }
        }
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
    exclusive(fn) {
      const run = async () => {
        try {
          return await fn({ client, signer });
        } catch (err) {
          if (isStaleCellError(err)) ({ client, signer } = fresh());
          throw err;
        }
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
    resend(rawTx) {
      const run = async () => {
        try {
          await client.sendTransaction(ccc.Transaction.fromBytes(rawTx));
        } catch (err) {
          if (!isAlreadyKnownTx(err)) throw err;
        }
      };
      const next = queue.then(run, run);
      queue = next.catch(() => undefined);
      return next;
    },
    async inputsLive(rawTx) {
      for (const input of ccc.Transaction.fromBytes(rawTx).inputs) {
        if (!(await client.getCellLive(input.previousOutput, false, true))) return false;
      }
      return true;
    },
    async udtBalance(udt) {
      return udtBalanceOf(client, (await signer.getAddressObjSecp256k1()).script, udt);
    },
    async txStatus(txHash) {
      const res = await client.getTransaction(txHash);
      const status = res?.status;
      if (status === "pending" || status === "proposed" || status === "committed" || status === "rejected") return status;
      return "unknown";
    },
  };
}

/**
 * Sends `count` separate cells of `each` shannons to one address in a single transaction. A node
 * that funds many channels at once (the hub adds its share to every new guest channel) needs many
 * spendable cells: with one large cell, a second funding waits for the first to confirm and fails.
 */
export async function sendCells(
  opts: { keyFile: string; ckbRpcUrl: string; feeRate?: number; network?: TreasuryNetwork },
  toAddress: string,
  count: number,
  each: bigint,
): Promise<string> {
  if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error("count must be 1-200");
  const client = ckbClient(opts.network, opts.ckbRpcUrl);
  const signer = new ccc.SignerCkbPrivateKey(client, readPrivateKey(opts.keyFile));
  const { script: lock } = await ccc.Address.fromString(toAddress, client);
  const tx = ccc.Transaction.from({ outputs: Array.from({ length: count }, () => ({ lock, capacity: each })) });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, opts.feeRate ?? 1000);
  return signer.sendTransaction(tx);
}

/** Cell deps for a UDT, resolving type-id deps to the live code cell (follows upgrades). */
export async function udtCellDeps(client: ccc.Client, udt: UdtInfo): Promise<ccc.CellDep[]> {
  const deps: ccc.CellDep[] = [];
  for (const d of udt.cellDeps) {
    if ("type_id" in d) {
      const cell = await client.findSingletonCellByType({ codeHash: d.type_id.code_hash, hashType: d.type_id.hash_type as ccc.HashType, args: d.type_id.args });
      if (!cell) throw new Error(`UDT code cell not found for type id ${d.type_id.args}`);
      deps.push(ccc.CellDep.from({ outPoint: cell.outPoint, depType: "code" }));
    } else {
      deps.push(ccc.CellDep.from({ outPoint: { txHash: d.cell_dep.out_point.tx_hash, index: d.cell_dep.out_point.index }, depType: d.cell_dep.dep_type === "dep_group" ? "depGroup" : "code" }));
    }
  }
  return deps;
}

export function udtTypeOf(udt: UdtInfo): ccc.Script {
  return ccc.Script.from({ codeHash: udt.script.codeHash, hashType: udt.script.hashType, args: udt.script.args });
}

/** The UDT balance held by a lock script, in base units. */
export async function udtBalanceOf(client: ccc.Client, lock: ccc.ScriptLike, udt: UdtInfo): Promise<bigint> {
  let total = 0n;
  for await (const cell of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { script: udtTypeOf(udt) } })) {
    total += ccc.udtBalanceFrom(cell.outputData);
  }
  return total;
}

/** A UDT cell for `lock` holding `amount`, with exactly its occupied capacity. */
export function udtOutput(lock: ccc.ScriptLike, udt: UdtInfo, amount: bigint): { output: ccc.CellOutput; data: string } {
  const data = ccc.hexFrom(ccc.numLeToBytes(amount, 16));
  return { output: ccc.CellOutput.from({ lock, type: udtTypeOf(udt) }, data), data };
}

async function buildAndSendGift(
  client: ccc.Client,
  signer: ccc.SignerCkbPrivateKey,
  toAddress: string,
  ckbAmount: bigint,
  udt: TreasuryUdt | undefined,
  feeRate: number,
  record: RecordTx | undefined,
): Promise<string> {
  const { script: lock } = await ccc.Address.fromString(toAddress, client);
  const tx = ccc.Transaction.from({ outputs: ckbAmount > 0n ? [{ lock, capacity: ckbAmount }] : [], outputsData: ckbAmount > 0n ? ["0x"] : [] });
  if (udt && udt.amount > 0n) {
    const out = udtOutput(lock, udt.udt, udt.amount);
    tx.addOutput(out.output, out.data);
    tx.addCellDeps(...(await udtCellDeps(client, udt.udt)));
    const type = udtTypeOf(udt.udt);
    await tx.completeInputsByUdt(signer, type);
    const change = (await tx.getInputsUdtBalance(client, type)) - tx.getOutputsUdtBalance(type);
    if (change < 0n) throw new Error("treasury has too little of the stablecoin for this gift");
    if (change > 0n) {
      const own = (await signer.getAddressObjSecp256k1()).script;
      const c = udtOutput(own, udt.udt, change);
      tx.addOutput(c.output, c.data);
    }
  }
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);
  return signRecordSend(client, signer, tx, record);
}
