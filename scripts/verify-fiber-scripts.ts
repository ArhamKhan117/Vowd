// Verifies the on-chain code Vowd relies on. Vowd deploys no contracts of its own: every bond is a
// Fiber hold invoice, and the only on-chain code involved is Fiber's FundingLock, CommitmentLock and
// the auth library they load. This checks, against live CKB testnet (or mainnet with --network mainnet):
//   1. our fnn config, the fiber-js bundle and the official deployment record name the same scripts;
//   2. each type id resolves to exactly one live code cell, at the recorded out point;
//   3. the code in that cell hashes to the recorded data hash (blake2b) and, where the release is the
//      same, to the reproducible-build checksum (sha256) published with the source;
//   4. who can upgrade each script (the lock on its code cell);
//   5. the local fnn binary is byte-identical to the official v0.10.1 release asset.
//   npx tsx scripts/verify-fiber-scripts.ts [--network mainnet] [--config path/to/fnn/config.yml]
// On mainnet the fnn config defaults to the release's mainnet template (what Vowd's mainnet nodes
// are built from); pass --config to check a running node's own config instead.
import { ccc } from "@ckb-ccc/core";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { CKB_RPC_URL, FIBER_DIR, FNN_BIN, ROOT } from "./nodes/lib";

const FNN_VERSION = "v0.10.1";
const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const NETWORK = arg("--network") === "mainnet" ? "mainnet" : "testnet";
const MAINNET_CKB_RPC = process.env.MAINNET_CKB_RPC_URL ?? "https://mainnet.ckbapp.dev/";
const SCRIPTS_REPO = "nervosnetwork/fiber-scripts";
const TYPE_ID = "0x00000000000000000000000000000000000000000000000000545950455f4944";
// Well-known testnet lock code hashes (CKB genesis system scripts and the newer multisig).
const KNOWN_LOCKS: Record<string, string> = {
  "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8": "secp256k1 single key",
  "0x5c5069eb0857efc65e1bca0c07df34c31663b3622fd3876c876320fc9634e2a8": "secp256k1 multisig (legacy)",
  "0x36c971b8d41fbd94aabca77dc75e826729ac98447b46f91e00796155dddb0d29": "secp256k1 multisig",
};

let failures = 0;
function check(ok: boolean, what: string, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${detail ? ` - ${detail}` : ""}`);
}
function note(what: string): void {
  console.log(`NOTE  ${what}`);
}

async function github(pathname: string): Promise<unknown> {
  const res = await fetch(`https://api.github.com/repos/${pathname}`, { headers: { accept: "application/vnd.github+json", "user-agent": "vowd-verify" } });
  if (!res.ok) throw new Error(`GitHub ${pathname}: ${res.status}`);
  return res.json();
}
async function githubFile(repo: string, file: string): Promise<string> {
  const j = (await github(`${repo}/contents/${file}`)) as { content: string };
  return Buffer.from(j.content, "base64").toString("utf8");
}

type Recipe = { name: string; tx_hash: string; index: number; data_hash: string; type_id: string | null };
type ConfigScript = { name: string; script: { code_hash: string }; cell_deps: ({ type_id: { args: string } } | { cell_dep: { out_point: { tx_hash: string; index: string } } })[] };

async function main(): Promise<void> {
  const client = NETWORK === "mainnet" ? new ccc.ClientPublicMainnet({ url: MAINNET_CKB_RPC }) : new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const configPath =
    arg("--config") ?? (NETWORK === "mainnet" ? path.join(FIBER_DIR, "bin", "config", "mainnet", "config.yml") : path.join(FIBER_DIR, "hub", "config.yml"));

  // 1. What each party says the scripts are.
  const config = parse(readFileSync(configPath, "utf8"), { schema: "failsafe" }) as { fiber: { scripts: ConfigScript[] } };
  const migrations = (await github(`${SCRIPTS_REPO}/contents/deployment/${NETWORK}/migrations`)) as { name: string }[];
  const latest = migrations.map((m) => m.name).sort().at(-1)!;
  const recipes = (JSON.parse(await githubFile(SCRIPTS_REPO, `deployment/${NETWORK}/migrations/${latest}`)) as { cell_recipes: Recipe[] }).cell_recipes;
  const checksums = Object.fromEntries(
    (await githubFile(SCRIPTS_REPO, "checksums.txt"))
      .split("\n")
      .filter(Boolean)
      .map((l) => l.trim().split(/\s+/))
      .map(([sum, file]) => [path.basename(file!), `0x${sum}`]),
  );
  const fiberJs = readFileSync(path.join(ROOT, "node_modules", "@nervosnetwork", "fiber-js", "dist", "index.js"), "utf8");
  console.log(`Official ${NETWORK} deployment record: ${SCRIPTS_REPO} deployment/${NETWORK}/migrations/${latest}`);
  console.log(`fnn config checked: ${path.relative(ROOT, configPath)}\n`);

  for (const [configName, recipeName] of [
    ["FundingLock", "funding-lock"],
    ["CommitmentLock", "commitment-lock"],
  ] as const) {
    const cs = config.fiber.scripts.find((s) => s.name === configName)!;
    const recipe = recipes.find((r) => r.name === recipeName)!;
    const typeIdArgs = cs.cell_deps.flatMap((d) => ("type_id" in d ? [d.type_id.args] : []))[0]!;
    const codeHash = cs.script.code_hash;
    console.log(`${configName} (${recipeName})`);
    check(codeHash === recipe.type_id, "fnn config code hash equals the official record", codeHash);
    check(fiberJs.includes(codeHash.slice(2)) && fiberJs.includes(typeIdArgs.slice(2)), "fiber-js (guest browser node) uses the same script and type id");

    // 2. The type id resolves to one live code cell at the recorded out point.
    const typeScript = ccc.Script.from({ codeHash: TYPE_ID, hashType: "type", args: typeIdArgs });
    check(typeScript.hash() === codeHash, "hash of the type id script equals the code hash", `type id args ${typeIdArgs.slice(0, 18)}...`);
    const cells: ccc.Cell[] = [];
    for await (const cell of client.findCells({ script: typeScript, scriptType: "type", scriptSearchMode: "exact" })) cells.push(cell);
    check(cells.length === 1, "exactly one live cell carries this type id", `${cells.length} found`);
    const cell = cells[0];
    if (!cell) continue;
    const at = `${cell.outPoint.txHash}:${Number(cell.outPoint.index)}`;
    check(cell.outPoint.txHash === recipe.tx_hash && Number(cell.outPoint.index) === recipe.index, "live code cell is the recorded deployment", at);

    // 3. The code itself.
    const code = ccc.bytesFrom(cell.outputData);
    const dataHash = ccc.hashCkb(code);
    const sha = `0x${createHash("sha256").update(code).digest("hex")}`;
    check(dataHash === recipe.data_hash, "on-chain code blake2b equals the recorded data hash", `${dataHash.slice(0, 18)}... (${code.length.toLocaleString()} bytes)`);
    const built = checksums[recipeName];
    if (built === sha) check(true, "on-chain code sha256 equals the reproducible-build checksum in the source repo", sha.slice(0, 18) + "...");
    else note(`on-chain sha256 ${sha.slice(0, 18)}... differs from the repo's current checksums.txt (${built?.slice(0, 18)}...): the source has moved on since this deployment; rebuild at the deployment's commit to compare.`);

    // 4. Upgrade authority: hash_type "type" means whoever can spend this cell can replace the code.
    const lock = cell.cellOutput.lock;
    const kind = KNOWN_LOCKS[lock.codeHash] ?? "another lock";
    note(`upgradable by the owner of the code cell: ${kind} (lock ${lock.codeHash.slice(0, 10)}..., args ${lock.args.slice(0, 18)}...)`);
    console.log("");
  }

  // The auth library both locks load.
  const auth = recipes.find((r) => r.name === "auth")!;
  const authTx = await client.getTransaction(auth.tx_hash);
  const authData = authTx?.transaction.outputsData[auth.index];
  const authLive = await client.getCellLive({ txHash: auth.tx_hash, index: auth.index }, false);
  console.log("auth (loaded by both locks)");
  check(!!authLive, "auth code cell is live", `${auth.tx_hash}:${auth.index}`);
  check(!!authData && ccc.hashCkb(authData) === auth.data_hash, "auth code blake2b equals the recorded data hash");
  check(config.fiber.scripts.every((s) => s.cell_deps.some((d) => "cell_dep" in d && d.cell_dep.out_point.tx_hash === auth.tx_hash && Number(d.cell_dep.out_point.index) === auth.index)), "fnn config loads auth from the recorded out point");
  console.log("");

  // 5. The fnn binary we run is the official release.
  const arch = os.arch() === "arm64" ? "aarch64" : "x86_64";
  const asset = `fnn_${FNN_VERSION}-${arch}-${os.platform() === "darwin" ? "darwin" : "linux"}-portable.tar.gz`;
  const release = (await github(`nervosnetwork/fiber/releases/tags/${FNN_VERSION}`)) as { assets: { name: string; digest?: string; browser_download_url: string }[] };
  const a = release.assets.find((x) => x.name === asset);
  console.log(`fnn ${FNN_VERSION} (${asset})`);
  if (!a?.digest) {
    check(false, "release asset digest published by GitHub", "missing");
  } else {
    const tarball = Buffer.from(await (await fetch(a.browser_download_url)).arrayBuffer());
    const tarSha = `sha256:${createHash("sha256").update(tarball).digest("hex")}`;
    check(tarSha === a.digest, "downloaded release asset matches GitHub's published digest", a.digest.slice(0, 22) + "...");
    const work = mkdtempSync(path.join(os.tmpdir(), "vowd-fnn-"));
    try {
      writeFileSync(path.join(work, asset), tarball);
      execFileSync("tar", ["xzf", asset], { cwd: work });
      const found = execFileSync("find", [work, "-type", "f", "-name", "fnn"], { encoding: "utf8" }).trim().split("\n")[0]!;
      const want = createHash("sha256").update(readFileSync(found)).digest("hex");
      const have = createHash("sha256").update(readFileSync(FNN_BIN)).digest("hex");
      check(want === have, "local .fiber/bin/fnn is byte-identical to the release binary", have.slice(0, 16) + "...");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  console.log(`\n${failures === 0 ? "All checks passed." : `${failures} check(s) failed.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
