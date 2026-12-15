// The chain side of attendance badges: Spore clusters and spores (the standard DOB protocol on CKB,
// already deployed by the Spore team; Vowd deploys no contracts) built with @ckb-ccc/spore, which
// picks the Spore and cluster scripts of the client's network. Every transaction is built through
// the treasury's queue, so badges and wallet gifts never spend the same cells.
//
// Spores join their cluster in "lock proxy" mode: the treasury owns the cluster cell, and a
// treasury input and output in the same transaction prove it, so the cluster cell itself is only a
// cell dep. A treasury change output is placed first, before any spore, so the library never has to
// copy a whole treasury cell as that proof.
import { ccc } from "@ckb-ccc/core";
import { spore } from "@ckb-ccc/spore";
import type { Network } from "@/lib/shared/network";
import type { TreasuryChainAccess } from "./treasury";
import { BadBadgeAddressError, TREASURY_BUSY, type BadgeChain, type ChainTxStatus } from "../jobs/badges";

/** CKB node answers that mean "the pool already has this transaction". */
export function isAlreadyKnown(err: unknown): boolean {
  return /PoolRejectedDuplicatedTransaction|already exist|Duplicated/i.test(String(err));
}

export function createBadgeChain(opts: { treasury: TreasuryChainAccess; network: Network; feeRate?: number }): BadgeChain {
  const feeRate = opts.feeRate ?? 1000;
  const run = <T>(fn: (chain: { client: ccc.Client; signer: ccc.Signer }) => Promise<T>): Promise<T> => opts.treasury.exclusive(fn);

  /** Signs, records, then broadcasts. Nothing is broadcast if recording throws. */
  async function finish(
    client: ccc.Client,
    signer: ccc.Signer,
    tx: ccc.Transaction,
  ): Promise<{ signed: ccc.Transaction; txHash: string; rawTx: string; feeShannons: bigint; send: () => Promise<void> }> {
    await tx.completeFeeChangeToOutput(signer, 0, feeRate);
    const signed = await signer.signTransaction(tx);
    // Checked before anything is recorded: a transaction whose inputs are already spent could
    // never commit, and recording it would only cost the badge an attempt.
    for (const input of signed.inputs) {
      if (!(await client.getCellLive(input.previousOutput, false, true))) throw new Error(TREASURY_BUSY);
    }
    const feeShannons = (await signed.getInputsCapacity(client)) - signed.getOutputsCapacity();
    return {
      signed,
      txHash: signed.hash(),
      rawTx: ccc.hexFrom(signed.toBytes()),
      feeShannons,
      send: async () => {
        await client.sendTransaction(signed);
      },
    };
  }

  async function seeded(signer: ccc.Signer): Promise<ccc.Transaction> {
    const { script } = await signer.getRecommendedAddressObj();
    return ccc.Transaction.from({ outputs: [{ lock: script }], outputsData: ["0x"] });
  }

  return {
    network: opts.network,

    createClusters(specs, record) {
      return run(async ({ client, signer }) => {
        let tx = await seeded(signer);
        const ids: string[] = [];
        for (const spec of specs) {
          const res = await spore.createSporeCluster({ signer, tx, data: { name: spec.name, description: spec.description } });
          tx = res.tx;
          ids.push(res.id);
        }
        const done = await finish(client, signer, tx);
        const info = spore.getClusterScriptInfo(client);
        const clusters = ids.map((id) => {
          const index = done.signed.outputs.findIndex((o) => o.type?.args === id);
          return {
            id,
            typeHash: ccc.Script.from({ codeHash: info.codeHash, hashType: info.hashType, args: id }).hash(),
            capacity: index >= 0 ? done.signed.outputs[index]!.capacity : 0n,
          };
        });
        record({ txHash: done.txHash, rawTx: done.rawTx, feeShannons: done.feeShannons, clusters });
        await done.send();
      });
    },

    mintSpores(specs, record) {
      return run(async ({ client, signer }) => {
        // Every address is read first, so one that is not a valid address on this network fails
        // only its own badge, not the whole batch.
        const locks = new Map<string, ccc.Script>();
        const bad: string[] = [];
        for (const spec of specs) {
          try {
            locks.set(spec.key, (await ccc.Address.fromString(spec.toAddress, client)).script);
          } catch {
            bad.push(spec.key);
          }
        }
        if (bad.length > 0) throw new BadBadgeAddressError(bad);
        let tx = await seeded(signer);
        const ids: string[] = [];
        for (const spec of specs) {
          const to = locks.get(spec.key)!;
          const res = await spore.createSpore({
            signer,
            tx,
            to,
            clusterMode: "lockProxy",
            data: { contentType: spec.contentType, content: ccc.bytesFrom(spec.content, "utf8"), clusterId: spec.clusterId },
          });
          tx = res.tx;
          ids.push(res.id);
        }
        const done = await finish(client, signer, tx);
        const spores = ids.map((id) => {
          const index = done.signed.outputs.findIndex((o) => o.type?.args === id);
          return { id, capacity: index >= 0 ? done.signed.outputs[index]!.capacity : 0n };
        });
        record({ txHash: done.txHash, rawTx: done.rawTx, feeShannons: done.feeShannons, spores });
        await done.send();
      });
    },

    resend(rawTx) {
      return run(async ({ client }) => {
        try {
          await client.sendTransaction(ccc.Transaction.fromBytes(rawTx));
        } catch (err) {
          if (!isAlreadyKnown(err)) throw err;
        }
      });
    },

    async txStatus(txHash): Promise<ChainTxStatus> {
      return run(async ({ client }) => {
        const res = await client.getTransaction(txHash);
        const status = res?.status;
        if (status === "pending" || status === "proposed" || status === "committed" || status === "rejected") return status;
        return "unknown";
      });
    },

    inputsLive(rawTx) {
      return run(async ({ client }) => {
        const tx = ccc.Transaction.fromBytes(rawTx);
        for (const input of tx.inputs) {
          const cell = await client.getCellLive(input.previousOutput, false, true);
          if (!cell) return false;
        }
        return true;
      });
    },

    findSpore(sporeId) {
      return run(async ({ client }) => {
        const found = await spore.findSpore(client, sporeId);
        if (!found) return null;
        return { address: ccc.Address.fromScript(found.cell.cellOutput.lock, client).toString(), capacity: found.cell.cellOutput.capacity };
      });
    },

    findCluster(clusterId) {
      return run(async ({ client }) => (await spore.findCluster(client, clusterId)) !== undefined);
    },
  };
}
