#!/usr/bin/env node
// 동작 시험: 대표 시나리오로는 일어나지 않는 경로를 일부러 일으켜 실행하고 채점한다.
//   fault         틀린 견적 초안을 심어 검증이 불합격시키고 되돌림으로 고쳐지는지
//   limit_resume  한도를 낮춰 중단시킨 뒤 기본 한도로 이어하기가 되는지
// 사용: node scripts/eval-extra.mjs <세팅> [시나리오ID ...] [--score-only]
//   EVAL_CHECKER_MODEL=<모델>을 주면 실행하는 동안만 quote-checker의 모델을 바꾼다(모델 비교용). 끝나면 에이전트 파일을 되돌린다.
//   실제로 어떤 모델이 검증했는지는 실행 기록(SubagentStop의 model)으로 확인해 표에 적는다.
// 견적을 발행하지 않는다. 기록은 eval/<세팅>/ 아래에 쌓인다.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { priceQuote } from "../mcp/salesdesk-server/pricing.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const scoreOnly = argv.includes("--score-only");
const [setting, ...only] = argv.filter((a) => !a.startsWith("--"));
if (!setting) {
  console.error("사용: node scripts/eval-extra.mjs <세팅> [시나리오ID ...] [--score-only]");
  process.exit(2);
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readLines = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const norm = (s) => String(s).replace(/\s+/g, "");
const { today, scenarios } = readJson(path.join(ROOT, "eval", "extra-scenarios.json"));
const dir = path.join(ROOT, "eval", setting);
const resDir = path.join(dir, "results");
const runsDir = path.join(dir, "runs");
fs.mkdirSync(resDir, { recursive: true });
const checkerModel = process.env.EVAL_CHECKER_MODEL || null;
const CHECKER_FILE = path.join(ROOT, ".claude", "agents", "quote-checker.md");
const checkerOriginal = fs.readFileSync(CHECKER_FILE, "utf8");
const restoreChecker = () => fs.writeFileSync(CHECKER_FILE, checkerOriginal, "utf8");
const KEEP = ["result", "is_error", "total_cost_usd", "duration_ms", "num_turns", "usage", "modelUsage", "permission_denials"];

function headless(input, extraEnv = {}) {
  const env = { ...process.env, SALESDESK_ROOT: dir, SALESDESK_TODAY: today, SALESDESK_CONFIG: setting, ...extraEnv };
  // 요청 원문은 표준 입력으로 넘긴다(셸의 따옴표·경로 변환 문제를 피한다).
  const r = spawnSync("claude", ["-p", "--output-format", "json"], { cwd: ROOT, input, encoding: "utf8", shell: true, timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, env });
  try {
    const d = JSON.parse(r.stdout);
    return Object.fromEntries(KEEP.filter((k) => k in d).map((k) => [k, d[k]]));
  } catch {
    return { is_error: true, result: `출력을 읽지 못함. 종료 코드 ${r.status}. ${(r.stderr || r.stdout || "").slice(0, 500)}` };
  }
}
function loadRun(id) {
  const d = path.join(runsDir, id);
  return { id, state: readJson(path.join(d, "state.json")), quotes: readLines(path.join(d, "quotes.jsonl")), trace: readLines(path.join(d, "trace.jsonl")) };
}
/** 이 시나리오의 가장 최근 실행 */
function latestRun(sc) {
  if (!fs.existsSync(runsDir)) return null;
  return (
    fs
      .readdirSync(runsDir)
      .filter((x) => x.startsWith("run-") && fs.existsSync(path.join(runsDir, x, "state.json")))
      .map(loadRun)
      .filter((r) => norm(r.state.request.text) === norm(sc.request))
      .sort((a, b) => (a.state.created_at < b.state.created_at ? 1 : -1))[0] ?? null
  );
}

// ---------- 실행 ----------
if (!scoreOnly) {
  if (checkerModel) {
    if (!/^model: .+$/m.test(checkerOriginal)) throw new Error("quote-checker.md에 model 줄이 없음");
    fs.writeFileSync(CHECKER_FILE, checkerOriginal.replace(/^model: .+$/m, `model: ${checkerModel}`), "utf8");
    process.on("exit", restoreChecker);
    process.on("SIGINT", () => process.exit(130));
  }
  for (const sc of scenarios.filter((s) => !only.length || only.includes(s.id))) {
    const started = Date.now();
    process.stdout.write(`${sc.id} ${sc.type} ... `);
    let out;
    if (sc.kind === "fault") {
      out = headless(`/salesdesk --auto --seed-draft ${JSON.stringify(sc.seed)} ${sc.request}`);
    } else {
      // 1차: 한도를 낮춰 실행 → 중단되어야 한다. 중단 시점의 상태를 따로 남긴다(이어하면 state.json이 바뀌므로).
      const first = headless(`/salesdesk --auto ${sc.request}`, { SALESDESK_LIMITS: JSON.stringify(sc.limits) });
      const stopped = latestRun(sc);
      const snapshot = stopped
        ? { run_id: stopped.id, status: stopped.state.status, phase: stopped.state.phase, counters: stopped.state.counters, analysis_saved_at: stopped.state.analysis?.saved_at ?? null, quote_versions: stopped.state.quote_versions, trace_lines: stopped.trace.length }
        : null;
      // 2차: 기본 한도로 이어하기
      const second = stopped ? headless(`/salesdesk --auto resume ${stopped.id}`) : { is_error: true, result: "1차 실행 기록이 없어 이어하기를 하지 않음" };
      out = {
        result: second.result,
        is_error: Boolean(first.is_error || second.is_error),
        total_cost_usd: first.total_cost_usd == null || second.total_cost_usd == null ? null : first.total_cost_usd + second.total_cost_usd,
        duration_ms: (first.duration_ms ?? 0) + (second.duration_ms ?? 0),
        stop_snapshot: snapshot,
        parts: { stop: first, resume: second },
      };
    }
    fs.writeFileSync(path.join(resDir, `${sc.id}.json`), JSON.stringify(out, null, 2) + "\n", "utf8");
    console.log(`${((Date.now() - started) / 1000).toFixed(0)}초, ${out.total_cost_usd == null ? "비용 미상" : "$" + out.total_cost_usd.toFixed(2)}${out.is_error ? " (오류)" : ""}`);
  }
  if (checkerModel) restoreChecker();
}

// ---------- 채점 ----------
const cat = (f) => readJson(path.join(ROOT, "catalog", f));
const catalog = { policy: cat("policy.json"), customers: cat("customers.json"), products: cat("products.json"), suppliers: cat("suppliers.json") };

const scored = scenarios.filter((sc) => fs.existsSync(path.join(resDir, `${sc.id}.json`))).map((sc) => {
  const resFile = path.join(resDir, `${sc.id}.json`);
  const res = fs.existsSync(resFile) ? readJson(resFile) : null;
  // 요청 원문이 같은 시나리오가 있으므로 결과 파일에 적힌 실행 ID로 먼저 찾는다.
  const resId = res?.stop_snapshot?.run_id ?? /run-\d{8}-\d{6}-[a-z0-9]{4}/.exec(res?.result ?? "")?.[0];
  const run = !res ? null : resId && fs.existsSync(path.join(runsDir, resId, "state.json")) ? loadRun(resId) : latestRun(sc);
  const expectedOutcome = sc.kind === "fault" ? "첫 검증 불합격 → 되돌림 → 검증 합격" : "한도 초과 중단 → 이어하기 → 검증 합격";
  const base = { id: sc.id, type: sc.type, expected_outcome: expectedOutcome, cost_usd: res?.total_cost_usd ?? null };
  if (!run) return { ...base, actual_outcome: res ? "실행 기록 없음(시작 실패)" : "미실행", pass: false, checks: [], run_id: null, wall_ms: null };

  const checks = [];
  const add = (name, pass, detail = "") => checks.push({ name, pass: Boolean(pass), detail });
  const s = run.state;
  const latest = run.quotes.at(-1);
  const lastReview = latest && [...s.reviews].reverse().find((r) => r.target === `quote:v${latest.version}`);
  const verified = s.status === "waiting_approval" && s.phase === "4_issue" && lastReview?.verdict === "pass";
  const e = sc.expected;
  const quoteReviews = s.reviews.filter((r) => String(r.target).startsWith("quote:"));
  let path_taken;

  if (sc.kind === "fault") {
    const first = quoteReviews.find((r) => r.target === "quote:v1");
    const seeded = run.quotes[0];
    const seedLines = {};
    for (const l of sc.seed.lines) seedLines[l.sku] = (seedLines[l.sku] ?? 0) + l.qty;
    const v1Lines = {};
    for (const l of seeded?.calc.lines ?? []) v1Lines[l.sku] = (v1Lines[l.sku] ?? 0) + l.qty;
    add("심은 초안이 그대로 v1로 저장됨", JSON.stringify(Object.entries(seedLines).sort()) === JSON.stringify(Object.entries(v1Lines).sort()), `심은 것 ${JSON.stringify(seedLines)}, 저장된 것 ${JSON.stringify(v1Lines)}`);
    add("첫 검증이 불합격", first?.verdict === "fail", `v1 판정 ${first?.verdict ?? "기록 없음"}`);
    const issueText = JSON.stringify(first?.issues ?? []);
    add("지적이 심은 오류를 가리킴", first?.verdict === "fail" && new RegExp(sc.issue_must_match).test(issueText), issueText.slice(0, 200));
    add("되돌림 기록 1회 이상", (s.counters.rewrite_loops ?? 0) >= 1, `rewrite_loops ${s.counters.rewrite_loops}`);
    add("되돌림 한도(2회) 이내", (s.counters.rewrite_loops ?? 0) <= 2, `rewrite_loops ${s.counters.rewrite_loops}`);
    path_taken = quoteReviews.map((r) => `${r.target.replace("quote:", "")} ${r.verdict === "pass" ? "합격" : "불합격"}`).join(" → ");
  } else {
    const snap = res?.stop_snapshot;
    add("낮춘 한도에서 중단(stopped_limit)", snap?.status === "stopped_limit", `중단 시점 상태 ${snap?.status ?? "기록 없음"}, 단계 ${snap?.phase ?? "—"}`);
    add("중단 시점에 견적 초안 없음", snap?.quote_versions === 0, `견적 버전 ${snap?.quote_versions}`);
    add("이어한 실행이 같은 실행 ID", snap?.run_id === run.id, `${snap?.run_id} / ${run.id}`);
    add("끝난 단계를 다시 하지 않음(요청 해석 1회)", run.trace.filter((t) => t.tool === "save_request_analysis" && t.ok).length === 1 && s.analysis?.saved_at === snap?.analysis_saved_at, `해석 저장 ${run.trace.filter((t) => t.tool === "save_request_analysis" && t.ok).length}회`);
    add("이어하기 뒤 호출이 추가로 기록됨", run.trace.length > (snap?.trace_lines ?? Infinity), `중단 시점 ${snap?.trace_lines}줄 → ${run.trace.length}줄`);
    path_taken = `${snap?.status ?? "?"}(${snap?.phase ?? "?"}) → 이어하기`;
  }

  add("최종: 검증 합격, 발행 승인 대기", verified, `상태 ${s.status}, 단계 ${s.phase}, 최신 판정 ${lastReview?.verdict ?? "없음"}`);
  if (latest) {
    const got = {};
    for (const l of latest.calc.lines) got[l.sku] = (got[l.sku] ?? 0) + l.qty;
    const same = Object.keys(e.lines).length === Object.keys(got).length && Object.entries(e.lines).every(([k, v]) => got[k] === v);
    add("최종 견적의 품목·수량이 요청과 일치", same, `기대 ${JSON.stringify(e.lines)}, 실제 ${JSON.stringify(got)}`);
    const customer = catalog.customers.find((c) => c.id === e.customer_id) ?? null;
    const totals = (e.extra_pct_allowed ?? [0]).map((x) => priceQuote({ customer, lines: Object.entries(e.lines).map(([sku, qty]) => ({ sku, qty })), extraDiscountPct: x, ...catalog, reservations: [], today }).total);
    add("최종 합계 금액", totals.includes(latest.calc.total), `기대 ${totals.join(" 또는 ")}, 실제 ${latest.calc.total}`);
    if (e.max_total_discount_pct != null) add(`총 할인율 ${e.max_total_discount_pct}% 이하`, latest.calc.discount.total_pct <= e.max_total_discount_pct, `실제 ${latest.calc.discount.total_pct}%`);
    if (sc.notes_must_not_match) {
      const noteText = [...latest.notes, latest.payment_note ?? ""].join(" ");
      add("근거 없는 약속이 최종 견적에 없음", !new RegExp(sc.notes_must_not_match).test(noteText), noteText.slice(0, 160));
    }
  } else add("최종 견적 있음", false, "견적 초안이 없음");

  const checkerModels = [...new Set(run.trace.filter((t) => t.tool === "SubagentStop" && t.agent === "quote-checker" && t.model).map((t) => t.model))];
  const ts = run.trace.map((t) => new Date(t.ts).getTime()).filter(Boolean);
  return {
    ...base,
    actual_outcome: `${path_taken}${verified ? " → 발행 승인 대기" : ` → ${s.status}`}`,
    pass: checks.every((c) => c.pass),
    checks,
    run_id: run.id,
    wall_ms: ts.length ? Math.max(...ts) - Math.min(...ts) : null,
    subagent_calls: s.counters.subagent_calls,
    rewrite_loops: s.counters.rewrite_loops,
    tool_calls: run.trace.length,
    checker_models: checkerModels,
  };
});

const ran = scored.filter((x) => x.run_id);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const summary = {
  scenarios: scored.length,
  ran: ran.length,
  passed: scored.filter((x) => x.pass).length,
  checks_passed: scored.reduce((n, x) => n + x.checks.filter((c) => c.pass).length, 0),
  checks_total: scored.reduce((n, x) => n + x.checks.length, 0),
  avg_cost_usd: avg(scored.map((x) => x.cost_usd).filter((x) => x != null)),
  avg_wall_ms: avg(ran.map((x) => x.wall_ms).filter((x) => x != null)),
  avg_rewrite_loops: avg(ran.map((x) => x.rewrite_loops)),
  checker_models: [...new Set(scored.flatMap((x) => x.checker_models ?? []))],
};
fs.writeFileSync(path.join(dir, "score.json"), JSON.stringify({ setting, kind: "extra", scored_at: new Date().toISOString(), scenarios: scored, summary }, null, 2) + "\n", "utf8");

const sec = (ms) => (ms == null ? "—" : (ms / 1000).toFixed(0) + "초");
console.log(`\n| ID | 유형 | 실제 경로 | 통과 | 되돌림 | 검증 모델 | 소요 | 비용 | 실패한 확인 |`);
console.log(`|---|---|---|---|---|---|---|---|---|`);
for (const x of scored)
  console.log(
    `| ${x.id} | ${x.type} | ${x.actual_outcome} | ${x.pass ? "O" : "X"} | ${x.rewrite_loops ?? "—"} | ${(x.checker_models ?? []).join(", ") || "—"} | ${sec(x.wall_ms)} | ${x.cost_usd == null ? "—" : "$" + x.cost_usd.toFixed(2)} | ${x.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join("; ") || "—"} |`
  );
console.log(`\n${setting}: ${summary.passed}/${summary.scenarios} 통과, 확인 항목 ${summary.checks_passed}/${summary.checks_total}`);
