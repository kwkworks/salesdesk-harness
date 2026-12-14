#!/usr/bin/env node
// 실행 기록(runs/, eval/*/runs/)과 발행 견적·발송함을 모아 viewer/data.js로 만든다.
// 사용: node scripts/build-viewer.mjs
// VIEWER_EXTRA_ROOT=<폴더>를 주면 그 폴더의 runs/·data/도 함께 모은다(확인용).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readLines = (p) =>
  fs.existsSync(p)
    ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      })
    : [];

// 실행 기록이 있는 곳: 실사용(루트)과 평가 세트(eval/<세팅>/)
const sources = [{ label: "실사용", root: ROOT }];
const evalDir = path.join(ROOT, "eval");
const scores = [];
if (fs.existsSync(evalDir))
  for (const name of fs.readdirSync(evalDir).sort()) {
    const dir = path.join(evalDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    if (fs.existsSync(path.join(dir, "runs"))) sources.push({ label: `평가 ${name}`, root: dir });
    const scoreFile = path.join(dir, "score.json");
    if (fs.existsSync(scoreFile)) {
      try {
        scores.push({ setting: name, ...readJson(scoreFile) });
      } catch {
        /* 점수 파일이 깨졌으면 건너뛴다 */
      }
    }
  }
if (process.env.VIEWER_EXTRA_ROOT) sources.push({ label: "확인용", root: path.resolve(process.env.VIEWER_EXTRA_ROOT) });

// 헤드리스 실행 결과(비용·시간)를 실행 ID로 연결한다.
function headlessResults(root) {
  const dir = path.join(root, "results");
  const map = {};
  if (!fs.existsSync(dir)) return map;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".json"))) {
    try {
      const r = readJson(path.join(dir, f));
      const id = /run-\d{8}-\d{6}-[a-z0-9]{4}/.exec(r.result ?? "")?.[0];
      if (id)
        map[id] = {
          scenario: f.replace(/\.json$/, ""),
          cost_usd: r.total_cost_usd ?? null,
          duration_ms: r.duration_ms ?? null,
          num_turns: r.num_turns ?? null,
          final_report: r.result ?? "",
        };
    } catch {
      /* 결과 파일이 깨졌으면 건너뛴다 */
    }
  }
  return map;
}

// 대화형 실행의 세션 전체 토큰·비용(scripts/session-usage.mjs가 만든 파일)
function sessionUsage(id) {
  const f = path.join(ROOT, "docs", "usage", `${id}.json`);
  try {
    return fs.existsSync(f) ? readJson(f) : null;
  } catch {
    return null;
  }
}

// 기록에 로컬 경로(사용자 홈 폴더)가 들어 있으면 화면 자료에서는 가린다.
const redact = (v) => JSON.parse(JSON.stringify(v).replace(/[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)[^\\\/"\s]+/g, "~"));

const STAGES = {
  find_customer: "1 요청 해석",
  search_products: "1 요청 해석",
  check_stock: "1 요청 해석",
  save_request_analysis: "1 요청 해석",
  get_policy: "2 견적 작성",
  price_quote: "2 견적 작성",
  save_quote_draft: "2 견적 작성",
  get_quote_draft: "3 검증",
  get_reply_draft: "3 검증",
  record_review: "3 검증",
  issue_quote: "4 발행",
  cancel_quote: "4 발행",
  list_issued: "4 발행",
  save_reply_draft: "5 회신",
  save_to_outbox: "5 회신",
  record_approval: "승인",
  AskUserQuestion: "승인",
  Agent: "서브에이전트",
  Task: "서브에이전트",
  SubagentStop: "서브에이전트",
};
const stageOf = (e) => STAGES[e.tool] ?? "오케스트레이션";

const runs = [];
let issued = [];
let outbox = [];
for (const src of sources) {
  const dataDir = path.join(src.root, "data");
  const cancelled = new Map(readLines(path.join(dataDir, "cancellations.jsonl")).map((c) => [c.quote_no, c]));
  const srcQuotes = readLines(path.join(dataDir, "quotes.jsonl")).map((q) => ({
    source: src.label,
    quote_no: q.quote_no,
    issued_at: q.issued_at,
    run_id: q.run_id,
    customer_label: q.customer_label,
    total: q.total,
    acknowledged_flags: q.acknowledged_flags ?? [],
    markdown: q.markdown ?? "",
    cancelled: cancelled.has(q.quote_no),
    cancel_reason: cancelled.get(q.quote_no)?.reason ?? null,
  }));
  const srcOutbox = readLines(path.join(dataDir, "outbox.jsonl")).map((o) => ({ ...o, source: src.label }));
  issued = issued.concat(srcQuotes);
  outbox = outbox.concat(srcOutbox);

  const runsDir = path.join(src.root, "runs");
  if (!fs.existsSync(runsDir)) continue;
  const extra = headlessResults(src.root);
  for (const id of fs.readdirSync(runsDir).filter((x) => x.startsWith("run-"))) {
    const dir = path.join(runsDir, id);
    if (!fs.existsSync(path.join(dir, "state.json"))) continue;
    let state;
    try {
      state = readJson(path.join(dir, "state.json"));
    } catch {
      continue;
    }
    if (state.kind !== "salesdesk") continue; // 이 하네스의 실행만 포함
    // 이름 없는 SubagentStop(하네스 내부 보조 호출)은 사용량 정보가 없어 화면에서 뺀다. 원본 trace.jsonl에는 남아 있다.
    const trace = readLines(path.join(dir, "trace.jsonl")).filter((e) => !(e.tool === "SubagentStop" && !e.agent)).map((e) => ({ ...redact(e), stage: stageOf(e) }));
    const ts = trace.map((e) => new Date(e.ts).getTime()).filter(Boolean);
    runs.push({
      source: src.label,
      run_id: id,
      state,
      quotes: readLines(path.join(dir, "quotes.jsonl")).map((q) => ({
        version: q.version,
        saved_at: q.saved_at,
        customer_id: q.customer_id ?? null,
        customer_label: q.customer_label ?? null,
        extra_discount_reason: q.extra_discount_reason ?? null,
        payment_note: q.payment_note ?? null,
        notes: q.notes ?? [],
        calc: q.calc,
        markdown: q.markdown ?? "",
      })),
      replies: readLines(path.join(dir, "replies.jsonl")),
      trace,
      issued: srcQuotes.find((q) => q.run_id === id) ?? null,
      outbox: srcOutbox.find((o) => o.run_id === id) ?? null,
      wall_ms: ts.length ? Math.max(...ts) - Math.min(...ts) : null,
      headless: extra[id] ?? null,
      usage: sessionUsage(id),
    });
  }
}
runs.sort((a, b) => (a.state.created_at < b.state.created_at ? 1 : -1));

const out = { generated_at: new Date().toISOString(), runs, issued, outbox, scores };
fs.mkdirSync(path.join(ROOT, "viewer"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "viewer", "data.js"), "window.SALESDESK_DATA = " + JSON.stringify(out) + ";\n", "utf8");
console.log(`viewer/data.js: 실행 ${runs.length}건, 발행 견적 ${issued.length}건, 발송함 ${outbox.length}건, 평가 점수 ${scores.length}건`);
