#!/usr/bin/env node
// 평가 세트를 평가 모드(--auto)로 차례로 실행한다. 견적을 발행하지 않는다.
// 사용: node scripts/eval-run.mjs <세팅> [시나리오ID ...]     예: node scripts/eval-run.mjs v1 s01 s06
// 실행 기록은 eval/<세팅>/ 아래에 쌓이며 실사용 기록(runs/, data/)과 섞이지 않는다.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [setting, ...only] = process.argv.slice(2);
if (!setting) {
  console.error("사용: node scripts/eval-run.mjs <세팅> [시나리오ID ...]");
  process.exit(2);
}
const { today, scenarios } = JSON.parse(fs.readFileSync(path.join(ROOT, "eval", "scenarios.json"), "utf8"));
const dir = path.join(ROOT, "eval", setting);
fs.mkdirSync(path.join(dir, "results"), { recursive: true });
const KEEP = ["result", "is_error", "total_cost_usd", "duration_ms", "num_turns", "usage", "modelUsage", "permission_denials"];

for (const sc of scenarios.filter((s) => !only.length || only.includes(s.id))) {
  const started = Date.now();
  process.stdout.write(`${sc.id} ${sc.type} ... `);
  // 요청 원문은 표준 입력으로 넘긴다(셸의 따옴표·경로 변환 문제를 피한다).
  const r = spawnSync("claude", ["-p", "--output-format", "json"], {
    cwd: ROOT,
    input: `/salesdesk --auto ${sc.request}`,
    encoding: "utf8",
    shell: true,
    timeout: 15 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, SALESDESK_ROOT: dir, SALESDESK_TODAY: today, SALESDESK_CONFIG: setting },
  });
  let out;
  try {
    const d = JSON.parse(r.stdout);
    out = Object.fromEntries(KEEP.filter((k) => k in d).map((k) => [k, d[k]]));
  } catch {
    out = { is_error: true, result: `출력을 읽지 못함. 종료 코드 ${r.status}. ${(r.stderr || r.stdout || "").slice(0, 500)}` };
  }
  fs.writeFileSync(path.join(dir, "results", `${sc.id}.json`), JSON.stringify(out, null, 2) + "\n", "utf8");
  console.log(`${((Date.now() - started) / 1000).toFixed(0)}초, ${out.total_cost_usd == null ? "비용 미상" : "$" + out.total_cost_usd.toFixed(2)}${out.is_error ? " (오류)" : ""}`);
}
console.log(`\n채점: node scripts/eval-score.mjs ${setting}`);
