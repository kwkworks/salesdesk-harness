#!/usr/bin/env node
// 헤드리스 실행 결과(JSON)에서 평가에 필요한 항목만 남긴다(세션 ID 등 제거).
// 사용: node scripts/trim-result.mjs eval/v2/results/s01.json
import fs from "node:fs";
const KEEP = ["result", "is_error", "total_cost_usd", "duration_ms", "duration_api_ms", "num_turns", "usage", "modelUsage", "subagent_stats", "permission_denials"];
for (const f of process.argv.slice(2)) {
  const d = JSON.parse(fs.readFileSync(f, "utf8"));
  fs.writeFileSync(f, JSON.stringify(Object.fromEntries(KEEP.filter((k) => k in d).map((k) => [k, d[k]])), null, 2) + "\n", "utf8");
  console.log("trimmed", f);
}
