// compile.mjs — compile semua kontrak di contracts/ pakai solc-js.
// Output: build/<Contract>.json { abi, bytecode }. Jalan: node scripts/compile.mjs
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const contractsDir = join(root, "contracts");
const buildDir = join(root, "build");

export function compileAll() {
  const sources = {};
  for (const f of readdirSync(contractsDir)) {
    if (f.endsWith(".sol")) sources[f] = { content: readFileSync(join(contractsDir, f), "utf8") };
  }
  const input = {
    language: "Solidity",
    sources,
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  const warnings = (out.errors || []).filter((e) => e.severity === "warning");
  for (const w of warnings) console.log("[solc warning]", w.formattedMessage.trim());
  if (errors.length) {
    for (const e of errors) console.error("[solc error]", e.formattedMessage);
    throw new Error(`solc: ${errors.length} error(s)`);
  }
  mkdirSync(buildDir, { recursive: true });
  const artifacts = {};
  for (const [file, contracts] of Object.entries(out.contracts)) {
    for (const [name, c] of Object.entries(contracts)) {
      const art = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, source: file, solc: solc.version() };
      writeFileSync(join(buildDir, `${name}.json`), JSON.stringify(art, null, 2));
      artifacts[name] = art;
      console.log(`[compile] ${name} (${file}) bytecode ${c.evm.bytecode.object.length / 2} bytes, solc ${solc.version()}`);
    }
  }
  return artifacts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) compileAll();
