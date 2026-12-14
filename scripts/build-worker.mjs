// Builds dist/worker.js: one self-contained file to paste into the Cloudflare
// dashboard editor (the route without a command line).
//
//   npm run build:worker            -> no claim code inside; set the CLAIM_CODE
//                                      secret on the Worker in the dashboard
//   npm run build:worker -- <code>  -> bakes <code> in as the one-time claim code
//                                      (only for a file you keep to yourself)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const out = path.resolve("dist/.build"); // absolute: wrangler reads --outdir relative to the config file
rmSync(out, { recursive: true, force: true });
execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--minify", "-c", "scripts/wrangler.build.toml", "--outdir", out], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
});
const code = process.argv[2];
if (code && !/^[A-Za-z0-9_-]{12,}$/.test(code)) throw new Error("claim code: at least 12 letters, digits, - or _");
let js = readFileSync(`${out}/worker.js`, "utf8");
if (!js.includes("__CLAIM_CODE__")) throw new Error("claim placeholder not found");
if (code) js = js.replace("__CLAIM_CODE__", code);
js = js.replace(/\n\/\/# sourceMappingURL=.*$/, "\n");
mkdirSync("dist", { recursive: true });
writeFileSync("dist/worker.js", js);
rmSync(out, { recursive: true, force: true });
console.log(`dist/worker.js written (${js.length} bytes).` + (code ? " Claim code baked in." : " Set the CLAIM_CODE secret on the Worker."));
