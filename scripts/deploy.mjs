// 命令行一键部署：在仓库根目录运行  npm install  然后  npm run setup
// 做的事：登录 Cloudflare → 找到或新建 D1 数据库 → 部署 Worker（含即时通知）
//        → 没有认领码就生成一个并设为密钥 → 打印设置页地址。
// 已经部署过（包括在网页上粘贴过 worker.js）也可以运行：会沿用原来的数据库，登录状态不丢。
// 可选参数：npm run setup -- <Worker 名> <D1 数据库名>
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

process.chdir(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const WORKER = process.argv[2] || "beeper-wechat-mcp";
const DB_NAME = process.argv[3] || "beeper-wechat-mcp";
const CONFIG = ".deploy.wrangler.toml";
const env = { ...process.env, WRANGLER_SEND_METRICS: "false" };
const win = process.platform === "win32";

const stop = (msg) => {
  console.error("\n✗ " + msg);
  process.exit(1);
};
const ask = async (q) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(q);
  rl.close();
  return a.trim();
};
function wrangler(args, { input } = {}) {
  const r = spawnSync("npx", ["wrangler", ...args], {
    stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
    input,
    encoding: "utf8",
    shell: win,
    env,
  });
  return { ok: r.status === 0, out: r.stdout || "", err: r.stderr || "" };
}
// Runs wrangler with its output shown live, and returns what it printed.
function wranglerLive(args) {
  return new Promise((resolve) => {
    const p = spawn("npx", ["wrangler", ...args], { stdio: ["inherit", "pipe", "pipe"], shell: win, env });
    let out = "";
    p.stdout.on("data", (d) => (process.stdout.write(d), (out += d)));
    p.stderr.on("data", (d) => (process.stderr.write(d), (out += d)));
    p.on("close", (code) => resolve({ ok: code === 0, out }));
  });
}
// wrangler may print warnings before its JSON: try each line that could start it.
const json = (text) => {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*[[{]/.test(lines[i])) continue;
    try {
      return JSON.parse(lines.slice(i).join("\n"));
    } catch {}
  }
  throw new Error("wrangler 的输出里没有 JSON：\n" + text.slice(0, 500));
};

if (Number(process.versions.node.split(".")[0]) < 20) stop(`Node.js 版本太旧（${process.versions.node}），请装 20 或更新的 LTS 版本。`);
if (!existsSync("node_modules/wrangler")) stop("还没装依赖：请先在这个文件夹里运行  npm install");

console.log("1/5 检查 Cloudflare 登录…");
if (!wrangler(["whoami"]).out.includes("associated with")) {
  console.log("   还没登录，马上会打开浏览器，请在 Cloudflare 页面上点“Allow”。");
  if (spawnSync("npx", ["wrangler", "login"], { stdio: "inherit", shell: win, env }).status !== 0) stop("Cloudflare 登录没有完成。");
}

console.log(`2/5 准备 D1 数据库 “${DB_NAME}”…`);
const listDbs = () => {
  const r = wrangler(["d1", "list", "--json"]);
  if (!r.ok) stop("读不到 D1 数据库列表：\n" + r.err);
  return json(r.out);
};
let db = listDbs().find((d) => d.name === DB_NAME);
if (!db) {
  console.log("   没有这个数据库，现在新建一个（免费）…");
  const c = await wranglerLive(["d1", "create", DB_NAME, "--no-update-config"]);
  if (!c.ok) stop("新建数据库失败，见上面的报错。");
  db = listDbs().find((d) => d.name === DB_NAME);
  if (!db) stop("数据库建好了却找不到，请再运行一次。");
} else {
  writeFileSync(".check.sql", "SELECT k FROM kv WHERE k IN ('session','setupPassword');");
  const check = wrangler(["d1", "execute", DB_NAME, "--remote", "--json", "--file", ".check.sql"]);
  rmSync(".check.sql", { force: true });
  let keys = [];
  try {
    keys = json(check.out)[0].results.map((r) => r.k);
  } catch {}
  if (keys.includes("session")) console.log("   沿用已有数据库：里面已有登录状态，部署后不用重新登录。");
  else console.log("   沿用已有数据库。");
}

console.log("3/5 生成部署配置…");
writeFileSync(
  CONFIG,
  readFileSync("wrangler.toml", "utf8")
    .replace(/^name = .*$/m, `name = "${WORKER}"\n# 保留在网页上设置的变量（密钥总是保留）\nkeep_vars = true`)
    .replace(/^database_name = .*$/m, `database_name = "${DB_NAME}"\ndatabase_id = "${db.uuid}"`),
);

console.log(`4/5 部署 Worker “${WORKER}”（如果问是否覆盖网页上的改动，输入 y）…`);
const dep = await wranglerLive(["deploy", "-c", CONFIG]);
if (!dep.ok) stop("部署失败。原来部署过的版本（如果有）还在照常运行。请把上面的报错和 README 的“常见问题”对照一下。");
const url = dep.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i)?.[0];

console.log("5/5 检查认领码…");
const secrets = wrangler(["secret", "list", "-c", CONFIG, "--format", "json"]);
let names = [];
try {
  names = json(secrets.out).map((s) => s.name);
} catch {}
let code = null;
if (!names.includes("CLAIM_CODE")) {
  code = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const put = wrangler(["secret", "put", "CLAIM_CODE", "-c", CONFIG], { input: code + "\n" });
  if (!put.ok) stop("设置认领码失败：\n" + put.err + "\n可以手动运行：npx wrangler secret put CLAIM_CODE -c " + CONFIG);
}

const setup = url ? `${url}/setup` : "https://<你的 Worker 地址>/setup";
console.log("\n✓ 部署完成。");
if (code) {
  console.log("打开下面这个地址完成第一次设置（链接里带着一次性认领码，只给你自己用）：");
  console.log(`   ${setup}?claim=${code}`);
} else {
  console.log(`设置页：${setup}`);
  console.log("   这个 Worker 已经有认领码了；如果已经设过设置密码，直接用设置密码登录即可。");
}
if (!url) console.log("（没从输出里找到 workers.dev 地址：在 Cloudflare 后台 Workers & Pages 里点开这个 Worker 就能看到。）");
if (process.argv.includes("--wait")) await ask("按回车退出");
