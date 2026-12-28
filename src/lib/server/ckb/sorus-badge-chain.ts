// Attendance badges on Sorus (https://github.com/LusoCryptoLabs/sorus), testnet only: no CKB is
// locked for a badge or for an event. An event is a collection and a badge is a number in it, kept
// under the root of one shared cell. The badge stays with its owner: it can be burned, not given or
// sold. Its content on chain is the hash of the same JSON a Spore badge carries.
//
// The kind of a badge is read from its ids, `sorus:<collection>` and `sorus:<collection>:<number>`,
// so an event keeps the kind it started with when VOWD_BADGE_KIND changes. The CKB explorer has no
// page for these, so their type hash is empty and no explorer link is made from it.
import { ccc } from "@ckb-ccc/core";
import { raw, Sorus, type Built } from "ckb-sorus";
import type { Network } from "@/lib/shared/network";
import type { TreasuryChainAccess } from "./treasury";
import { isAlreadyKnown } from "./badge-chain";
import { BadBadgeAddressError, TREASURY_BUSY, type BadgeChain, type SporeSpec } from "../jobs/badges";

export const SORUS_PREFIX = "sorus:";
const MAX_BADGES = 100_000;

export const isSorusId = (id: string): boolean => id.startsWith(SORUS_PREFIX);

function parse(id: string): { collection: string; number: number } {
  const [collection = "", number] = id.slice(SORUS_PREFIX.length).split(":");
  return { collection, number: Number(number) };
}

/** Sorus refuses a name with characters nobody sees, such as the joiner inside some emoji. */
const visible = (name: string): string => name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();

export function createSorusBadgeChain(opts: {
  treasury: TreasuryChainAccess;
  network: Network;
  /** Mints for the events that already have a Spore cluster, and creates new ones when `createWith` says so. */
  spore: BadgeChain;
  /** What a new event gets. */
  createWith: "spore" | "sorus";
  /** Tests open another shared cell. */
  open?: (client: ccc.Client) => Sorus;
}): BadgeChain {
  if (opts.network !== "testnet") throw new Error("Sorus badges are on testnet only");
  const readers = new WeakMap<ccc.Client, Sorus>();
  const run = <T>(fn: (chain: { client: ccc.Client; signer: ccc.Signer; sorus: Sorus }) => Promise<T>): Promise<T> =>
    opts.treasury.exclusive(({ client, signer }) => {
      let sorus = readers.get(client);
      if (!sorus) readers.set(client, (sorus = (opts.open ?? Sorus.testnet)(client)));
      return fn({ client, signer, sorus });
    });

  /** Signs, and checks that no input is taken: by the treasury, or by somebody else on the shared cell. */
  async function finish(client: ccc.Client, signer: ccc.Signer, built: Built<object>) {
    const signed = await signer.signTransaction(built.tx);
    for (const input of signed.inputs) {
      if (!(await client.getCellLiveNoCache(input.previousOutput, false, true))) throw new Error(TREASURY_BUSY);
    }
    return { signed, tx: { txHash: signed.hash(), rawTx: ccc.hexFrom(signed.toBytes()), feeShannons: built.fee + built.toll } };
  }

  return {
    network: opts.network,

    // One collection per transaction; the other specs are not recorded and wait for the next run.
    createClusters(specs, record) {
      if (opts.createWith === "spore") return opts.spore.createClusters(specs, record);
      return run(async ({ client, signer, sorus }) => {
        const spec = specs[0];
        if (!spec) return;
        const built = await sorus
          .create(signer, { name: visible(spec.name), max: MAX_BADGES, bound: true, about: { description: spec.description }, salt: spec.key })
          .build();
        const { signed, tx } = await finish(client, signer, built);
        record({ ...tx, clusters: [{ id: `${SORUS_PREFIX}${built.collection}`, typeHash: "", capacity: 0n }] });
        await client.sendTransaction(signed);
      });
    },

    // One kind per transaction: the specs up to the first of the other kind. The rest wait for the next run.
    mintSpores(specs, record) {
      const sorusFirst = !!specs[0] && isSorusId(specs[0].clusterId);
      const end = specs.findIndex((s) => isSorusId(s.clusterId) !== sorusFirst);
      const batch = end < 0 ? specs : specs.slice(0, end);
      if (!sorusFirst) return opts.spore.mintSpores(batch, record);
      return run(async ({ client, signer, sorus }) => {
        const bad: string[] = [];
        for (const s of batch) await ccc.Address.fromString(s.toAddress, client).catch(() => bad.push(s.key));
        if (bad.length > 0) throw new BadBadgeAddressError(bad);
        const events = new Map<string, SporeSpec[]>();
        for (const s of batch) events.set(s.clusterId, [...(events.get(s.clusterId) ?? []), s]);
        const item = async (s: SporeSpec) => ({
          to: ccc.bytesFrom(await sorus.owner(s.toAddress)),
          content: ccc.bytesFrom(ccc.hashCkb(ccc.bytesFrom(s.content, "utf8"))),
        });
        const ids = new Map<string, string>();
        // One action per event; the numbers follow the ones the collection has already issued.
        const built = await sorus
          .act(signer, async (state) => {
            const acts = [];
            for (const [id, list] of events) {
              const collection = state.collection(parse(id).collection);
              list.forEach((s, i) => ids.set(s.key, `${id}:${collection.issued + 1 + i}`));
              acts.push(raw.act.issue(collection, await Promise.all(list.map(item))));
            }
            return { acts };
          })
          .build();
        const { signed, tx } = await finish(client, signer, built);
        record({ ...tx, spores: batch.map((s) => ({ id: ids.get(s.key)!, capacity: 0n })) });
        await client.sendTransaction(signed);
      });
    },

    // The next three serve both kinds. They skip the client's cache, which would go on showing as
    // sent a transaction that lost the shared cell to somebody else's.
    resend: (rawTx) =>
      run(async ({ client }) => {
        try {
          await client.sendTransaction(ccc.Transaction.fromBytes(rawTx));
        } catch (err) {
          if (!isAlreadyKnown(err)) throw err;
        }
      }),

    txStatus: (txHash) =>
      run(async ({ client }) => {
        const status = (await client.getTransactionNoCache(txHash))?.status;
        return status === "pending" || status === "proposed" || status === "committed" || status === "rejected" ? status : "unknown";
      }),

    inputsLive: (rawTx) =>
      run(async ({ client }) => {
        for (const input of ccc.Transaction.fromBytes(rawTx).inputs) {
          if (!(await client.getCellLiveNoCache(input.previousOutput, false, true))) return false;
        }
        return true;
      }),

    // The chain knows an owner by the hash of its lock, so that is what `address` says for Sorus.
    findSpore(id) {
      if (!isSorusId(id)) return opts.spore.findSpore(id);
      return run(async ({ sorus }) => {
        const { collection, number } = parse(id);
        const badge = await sorus.badge(collection, number);
        return badge?.state === "live" ? { address: badge.owner, capacity: 0n } : null;
      });
    },

    findCluster(id) {
      if (!isSorusId(id)) return opts.spore.findCluster(id);
      return run(async ({ sorus }) => (await sorus.collection(parse(id).collection)) !== null);
    },
  };
}
