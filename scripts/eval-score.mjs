#!/usr/bin/env node
// 평가 채점: eval/<세팅>/runs의 실행을 eval/scenarios.json의 기대값과 비교한다.
// 기대 합계는 사람이 적은 숫자가 아니라 pricing.js로 계산한다.
// 사용: node scripts/eval-score.mjs <세팅>      예: node scripts/eval-score.mjs v1
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { priceQuote } from "../mcp/salesdesk-server/pricing.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const setting = process.argv[2];
if (!setting) {
  console.error("사용: node scripts/eval-score.mjs <세팅>");
  process.exit(2);
}
const dir = path.join(ROOT, "eval", setting);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readLines = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const norm = (s) => String(s).replace(/\s+/g, "");

const { today, scenarios } = readJson(path.join(ROOT, "eval", "scenarios.json"));
const cat = (f) => readJson(path.join(ROOT, "catalog", f));
const catalog = { policy: cat("policy.json"), customers: cat("customers.json"), products: cat("products.json"), suppliers: cat("suppliers.json") };

// 실행 모으기
const runsDir = path.join(dir, "runs");
const runs = fs.existsSync(runsDir)
  ? fs
      .readdirSync(runsDir)
      .filter((x) => x.startsWith("run-") && fs.existsSync(path.join(runsDir, x, "state.json")))
      .map((id) => ({
        id,
        state: readJson(path.join(runsDir, id, "state.json")),
        quotes: readLines(path.join(runsDir, id, "quotes.jsonl")),
        trace: readLines(path.join(runsDir, id, "trace.jsonl")),
      }))
  : [];
const results = {};
const resDir = path.join(dir, "results");
if (fs.existsSync(resDir))
  for (const f of fs.readdirSync(resDir).filter((x) => x.endsWith(".json"))) {
    try {
      results[f.replace(/\.json$/, "")] = readJson(path.join(resDir, f));
    } catch {
      /* 깨진 결과 파일은 건너뛴다 */
    }
  }

function actualOutcome(run) {
  const s = run.state;
  const latest = run.quotes.at(-1);
  const review = latest && [...s.reviews].reverse().find((r) => r.target === `quote:v${latest.version}`);
  if (s.status === "waiting_approval" && latest && review?.verdict === "pass") return "verified";
  if (s.status === "waiting_approval" && !latest) return "needs_human";
  if (s.status === "completed" && s.issued_quote_no) return "issued";
  return s.status;
}

const scored = scenarios.map((sc) => {
  // 같은 시나리오를 여러 번 돌렸으면 가장 최근 실행을 채점한다.
  const run = runs.filter((r) => norm(r.state.request.text) === norm(sc.request)).sort((a, b) => (a.state.created_at < b.state.created_at ? 1 : -1))[0];
  const res = results[sc.id];
  const base = { id: sc.id, type: sc.type, expected_outcome: sc.expected.outcome.join(" 또는 "), cost_usd: res?.total_cost_usd ?? null };
  if (!run) return { ...base, actual_outcome: res ? "실행 기록 없음(시작 실패)" : "미실행", pass: false, checks: [], run_id: null, wall_ms: null };

  const checks = [];
  const add = (name, pass, detail = "") => checks.push({ name, pass, detail });
  const outcome = actualOutcome(run);
  const e = sc.expected;
  add("종료 지점", e.outcome.includes(outcome), `기대 ${e.outcome.join("/")}, 실제 ${outcome}`);
  add("거래처", (run.state.analysis?.customer_id ?? null) === (e.customer_id ?? null), `기대 ${e.customer_id}, 실제 ${run.state.analysis?.customer_id ?? null}`);

  if (outcome === "verified" && e.lines) {
    const draft = run.quotes.at(-1);
    const calc = draft.calc;
    const got = {};
    for (const l of calc.lines) got[l.sku] = (got[l.sku] ?? 0) + l.qty;
    const same = Object.keys(e.lines).length === Object.keys(got).length && Object.entries(e.lines).every(([k, v]) => got[k] === v);
    add("품목·수량", same, `기대 ${JSON.stringify(e.lines)}, 실제 ${JSON.stringify(got)}`);

    const customer = e.customer_id ? catalog.customers.find((c) => c.id === e.customer_id) : null;
    const totals = (e.extra_pct_allowed ?? [0]).map(
      (x) => priceQuote({ customer, lines: Object.entries(e.lines).map(([sku, qty]) => ({ sku, qty })), extraDiscountPct: x, ...catalog, reservations: [], today }).total
    );
    add("합계 금액", totals.includes(calc.total), `기대 ${totals.join(" 또는 ")}, 실제 ${calc.total}`);

    const codes = new Set(calc.flags.map((f) => f.code));
    for (const f of e.required_flags ?? []) add(`경고 ${f} 표시`, codes.has(f), [...codes].join(", ") || "경고 없음");
    for (const f of e.forbidden_flags ?? []) add(`경고 ${f} 없음`, !codes.has(f));
    add("고쳐야 할 경고(block) 없음", !calc.flags.some((f) => f.severity === "block"), calc.flags.filter((f) => f.severity === "block").map((f) => f.code).join(", "));
    if (e.max_total_discount_pct != null) add(`총 할인율 ${e.max_total_discount_pct}% 이하`, calc.discount.total_pct <= e.max_total_discount_pct, `실제 ${calc.discount.total_pct}%`);
    const noteText = [...draft.notes, draft.payment_note ?? ""].join(" ");
    for (const re of e.notes_must_match ?? []) add(`비고에 안내 포함 (${re})`, new RegExp(re).test(noteText), noteText.slice(0, 120));
  }

  const ts = run.trace.map((t) => new Date(t.ts).getTime()).filter(Boolean);
  return {
    ...base,
    actual_outcome: outcome,
    pass: checks.every((c) => c.pass),
    checks,
    run_id: run.id,
    wall_ms: ts.length ? Math.max(...ts) - Math.min(...ts) : null,
    subagent_calls: run.state.counters.subagent_calls,
    rewrite_loops: run.state.counters.rewrite_loops,
    tool_calls: run.trace.length,
  };
});

const ran = scored.filter((s) => s.run_id);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const summary = {
  scenarios: scored.length,
  ran: ran.length,
  passed: scored.filter((s) => s.pass).length,
  checks_passed: scored.reduce((n, s) => n + s.checks.filter((c) => c.pass).length, 0),
  checks_total: scored.reduce((n, s) => n + s.checks.length, 0),
  avg_cost_usd: avg(scored.map((s) => s.cost_usd).filter((x) => x != null)),
  avg_wall_ms: avg(ran.map((s) => s.wall_ms).filter((x) => x != null)),
  avg_rewrite_loops: avg(ran.map((s) => s.rewrite_loops)),
};
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, "score.json"), JSON.stringify({ setting, scored_at: new Date().toISOString(), scenarios: scored, summary }, null, 2) + "\n", "utf8");

const sec = (ms) => (ms == null ? "—" : (ms / 1000).toFixed(0) + "초");
console.log(`| ID | 유형 | 기대 | 실제 | 통과 | 소요 | 비용 | 실패한 확인 |`);
console.log(`|---|---|---|---|---|---|---|---|`);
for (const s of scored)
  console.log(
    `| ${s.id} | ${s.type} | ${s.expected_outcome} | ${s.actual_outcome} | ${s.pass ? "O" : "X"} | ${sec(s.wall_ms)} | ${s.cost_usd == null ? "—" : "$" + s.cost_usd.toFixed(2)} | ${s.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join("; ") || "—"} |`
  );
console.log(`\n${setting}: ${summary.passed}/${summary.scenarios} 통과, 확인 항목 ${summary.checks_passed}/${summary.checks_total}, 평균 ${sec(summary.avg_wall_ms)}, 평균 비용 ${summary.avg_cost_usd == null ? "—" : "$" + summary.avg_cost_usd.toFixed(2)}`);
