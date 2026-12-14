// MCP 서버 동작 확인: 임시 폴더에서 한 요청의 전체 흐름, 계산 규칙, 거부 규칙을 검사한다.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "salesdesk-test-"));
const client = new Client({ name: "salesdesk-test", version: "0.0.1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "index.js")],
    env: { ...process.env, SALESDESK_ROOT: tmp, SALESDESK_TODAY: "2026-12-14" },
  })
);

let passed = 0;
let failed = 0;
const check = (name, cond) => {
  cond ? passed++ : failed++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
};
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { error: r.isError ? r.content[0].text : null, data: r.structuredContent };
};

const tools = (await client.listTools()).tools;
check("도구 19개 등록", tools.length === 19);
check("모든 도구에 설명·입력 스키마·출력 스키마", tools.every((t) => t.description && t.inputSchema && t.outputSchema));

// --- 조회 ---
check("find_customer: 별칭으로 찾기", (await call("find_customer", { query: "한강 크로스핏" })).data.matches[0]?.id === "C001");
check("find_customer: 없는 거래처는 0건", (await call("find_customer", { query: "부산 헬스클럽" })).data.count === 0);
check("search_products: '로잉'으로 로잉머신", (await call("search_products", { query: "로잉" })).data.matches[0]?.sku === "RW-AIR");
check("search_products: 취급하지 않는 품목은 0건", (await call("search_products", { query: "러닝머신" })).data.count === 0);
const stock = (await call("check_stock", { items: [{ sku: "RW-AIR", qty: 5 }, { sku: "AB-FAN", qty: 1 }, { sku: "BB-M20", qty: 10 }] })).data.items;
check("check_stock: 입고 예정으로 채우면 입고일+준비일", stock[0].short_qty === 2 && stock[0].earliest_ship_date === "2026-12-28");
check("check_stock: 재고·입고 없으면 리드타임 적용", stock[1].earliest_ship_date === "2027-01-15");
check("check_stock: 재고 충분하면 준비일만", stock[2].earliest_ship_date === "2026-12-16");

// --- 계산 ---
const lines = [{ sku: "BB-M20", qty: 10 }, { sku: "BP-SET100", qty: 5 }, { sku: "RW-AIR", qty: 2 }];
const calc = (await call("price_quote", { customer_id: "C001", lines })).data.calc;
check("price_quote: 등급 10% + 물량 3% = 13%", calc.discount.total_pct === 13);
check("price_quote: 합계 8,230,200원", calc.total === 8230200 && calc.shipping_fee === 0 && calc.vat === 748200);
const small = (await call("price_quote", { customer_id: "C004", lines: [{ sku: "KB-12", qty: 4 }] })).data.calc;
check("price_quote: 300만원 미만은 배송비 5만원", small.shipping_fee === 50000 && small.total === 266200);
const credit = (await call("price_quote", { customer_id: "C002", lines: [{ sku: "RK-SQ", qty: 2 }] })).data.calc;
check("price_quote: 여신 한도 초과 경고", credit.flags.some((f) => f.code === "credit_exceeded" && f.severity === "ack"));
const mult = (await call("price_quote", { customer_id: "C003", lines: [{ sku: "MT-RUB20", qty: 25 }] })).data.calc;
check("price_quote: 판매 단위 위반은 block", mult.flags.some((f) => f.code === "order_multiple" && f.severity === "block"));
const split = (await call("price_quote", { customer_id: "C007", lines: [{ sku: "BB-W15", qty: 6, ship_date: "2026-12-16" }, { sku: "BB-W15", qty: 4, ship_date: "2026-12-16" }] })).data.calc;
check("price_quote: 같은 품목을 나눠 적어도 재고 부족·불가능한 출고일을 잡는다", split.flags.some((f) => f.code === "stock_short") && split.flags.some((f) => f.code === "ship_date_infeasible") && split.lines[1].earliest_ship_date === "2026-12-25");
const newc = (await call("price_quote", { customer_id: null, lines: [{ sku: "KB-08", qty: 2 }] })).data.calc;
check("price_quote: 미등록 거래처는 C등급 + 경고", newc.discount.grade_pct === 0 && newc.flags.some((f) => f.code === "new_customer"));

// --- 실행 흐름 ---
const run_id = (await call("start_run", { request_text: "한강 크로스핏입니다. 바벨 10개, 원판 세트 5개, 로잉 2대 견적 부탁드립니다.", channel: "이메일" })).data.run_id;
check("start_run: run_id 발급", /^run-/.test(run_id));
check("save_quote_draft: 요청 해석 없이 거부", (await call("save_quote_draft", { run_id, customer_id: "C001", lines, notes: [] })).error !== null);
check(
  "save_request_analysis: 카탈로그에 없는 품목 코드 거부",
  (await call("save_request_analysis", { run_id, customer_id: "C001", customer_note: "x", lines: [{ requested_text: "러닝머신", sku: "TM-01", qty: 1, confidence: "high", reason: "x" }], requested_delivery_date: null, other_requests: [], questions: [] })).error !== null
);
const analysis = await call("save_request_analysis", {
  run_id,
  customer_id: "C001",
  customer_note: "상호 '한강 크로스핏'이 별칭과 일치",
  lines: [
    { requested_text: "바벨 10개", sku: "BB-M20", qty: 10, confidence: "medium", reason: "남성용/여성용 미지정, 기본 20kg으로 가정" },
    { requested_text: "원판 세트 5개", sku: "BP-SET100", qty: 5, confidence: "high", reason: "별칭 일치" },
    { requested_text: "로잉 2대", sku: "RW-AIR", qty: 2, confidence: "high", reason: "별칭 일치" },
  ],
  requested_delivery_date: null,
  other_requests: [],
  questions: ["바벨은 남성용 20kg이 맞는지"],
});
check("save_request_analysis: 질문이 있으면 needs_human", analysis.data.needs_human === true);
check("save_quote_draft: 해석과 다른 거래처 거부", (await call("save_quote_draft", { run_id, customer_id: "C003", lines, notes: [] })).error !== null);
check("save_quote_draft: 사유 없는 추가 할인 거부", (await call("save_quote_draft", { run_id, customer_id: "C001", lines, extra_discount_pct: 2, notes: [] })).error !== null);
const bad = await call("save_quote_draft", { run_id, customer_id: "C001", lines: [{ sku: "AB-FAN", qty: 1, ship_date: "2026-12-18" }], notes: [] });
check("save_quote_draft: 불가능한 출고일은 block으로 표시", bad.data.blocking.includes("ship_date_infeasible"));
const draft = await call("save_quote_draft", { run_id, customer_id: "C001", lines, notes: ["전 품목 재고 보유"] });
const v = draft.data.version;
check("save_quote_draft: 서버가 계산한 합계 저장", v === 2 && draft.data.calc.total === 8230200);
check("견적서 파일 생성", fs.existsSync(path.join(tmp, "runs", run_id, `quote-v${v}.md`)));
check("get_quote_draft: 요청 원문·해석·초안 함께", (await call("get_quote_draft", { run_id })).data.draft.version === v);

check("issue_quote: 검증 없이 거부", (await call("issue_quote", { run_id, version: v })).error?.includes("검증"));
await call("record_review", { run_id, target: `quote:v${v}`, verdict: "pass", issues: [] });
check("issue_quote: 승인 없이 거부", (await call("issue_quote", { run_id, version: v })).error?.includes("승인"));
check("issue_quote: block 경고가 있는 버전 거부", (await call("issue_quote", { run_id, version: 1 })).error !== null);
check("save_reply_draft: 발행 전 거부", (await call("save_reply_draft", { run_id, subject: "견적 회신드립니다", body: "가".repeat(120) })).error !== null);
await call("record_approval", { run_id, gate: "2_quote", decision: "approved", target: `quote:v${v}`, user_words: "발행해줘" });
const issued = await call("issue_quote", { run_id, version: v });
check("issue_quote: 검증·승인 후 발행", issued.data?.quote_no === "Q-2026-0001" && issued.data.total === 8230200);
check("발행 견적서 파일 생성", fs.existsSync(path.join(tmp, "data", "issued", "Q-2026-0001.md")));
check("issue_quote: 같은 실행 중복 발행 거부", (await call("issue_quote", { run_id, version: v })).error !== null);
check("발행 후 재고 예약 반영 (로잉 3 → 1)", (await call("check_stock", { items: [{ sku: "RW-AIR", qty: 1 }] })).data.items[0].available === 1);

const reply = await call("save_reply_draft", { run_id, subject: "[핏서플라이] 견적서 Q-2026-0001 송부드립니다", body: "박 대표님, 요청하신 견적을 보내드립니다. 합계는 8,230,200원입니다. ".repeat(4) });
const rv = reply.data.version;
check("save_reply_draft: 버전 1 저장", rv === 1);
check("save_to_outbox: 검증 없이 거부", (await call("save_to_outbox", { run_id, reply_version: rv })).error?.includes("검증"));
await call("record_review", { run_id, target: `reply:v${rv}`, verdict: "pass", issues: [] });
check("save_to_outbox: 승인 없이 거부", (await call("save_to_outbox", { run_id, reply_version: rv })).error?.includes("승인"));
await call("record_approval", { run_id, gate: "3_reply", decision: "approved", target: `reply:v${rv}`, user_words: "보내도 돼" });
const out = await call("save_to_outbox", { run_id, reply_version: rv });
check("save_to_outbox: 발송함 저장, 수신 주소는 거래처 등록 메일", out.data?.outbox_id === "OUT-0001" && out.data.to === "owner@cf-hangang.example");
const listed = (await call("list_issued", { run_id })).data;
check("list_issued: 실제 저장된 견적 1건·발송함 1건", listed.quotes.length === 1 && listed.outbox.length === 1);

// --- 경고 승인 규칙 ---
const run2 = (await call("start_run", { request_text: "마곡 피트니스입니다. 스쿼트 랙 2대 견적 주세요." })).data.run_id;
await call("save_request_analysis", { run_id: run2, customer_id: "C002", customer_note: "상호 일치", lines: [{ requested_text: "스쿼트 랙 2대", sku: "RK-SQ", qty: 2, confidence: "high", reason: "별칭 일치" }], requested_delivery_date: null, other_requests: [], questions: [] });
const d2 = await call("save_quote_draft", { run_id: run2, customer_id: "C002", lines: [{ sku: "RK-SQ", qty: 2 }], notes: [] });
check("save_quote_draft: 여신 초과는 needs_ack", d2.data.needs_ack.includes("credit_exceeded"));
await call("record_review", { run_id: run2, target: "quote:v1", verdict: "pass", issues: [] });
await call("record_approval", { run_id: run2, gate: "2_quote", decision: "approved", target: "quote:v1", user_words: "발행" });
check("issue_quote: 확인하지 않은 경고가 있으면 거부", (await call("issue_quote", { run_id: run2, version: 1 })).error?.includes("credit_exceeded"));
await call("record_approval", { run_id: run2, gate: "2_quote", decision: "approved", target: "quote:v1", acknowledged_flags: ["credit_exceeded"], user_words: "여신 초과 알고 있음. 선입금 조건으로 발행" });
check("issue_quote: 경고를 확인한 승인이면 발행", (await call("issue_quote", { run_id: run2, version: 1 })).data?.quote_no === "Q-2026-0002");
check("cancel_quote: 취소하면 재고 예약 해제 (랙 5 → 7)", (await call("cancel_quote", { quote_no: "Q-2026-0002", reason: "거래처 요청" })).data.cancelled && (await call("check_stock", { items: [{ sku: "RK-SQ", qty: 1 }] })).data.items[0].available === 7);

// --- 상태·로그 ---
const st = await call("update_run_state", { run_id, phase: "done", status: "completed", counters_add: { subagent_calls: 11 } });
check("update_run_state: 한도 초과 감지", st.data.limits_exceeded.length === 1);
check("get_run_state: 발행 번호·발송함 ID 유지(이어하기 가능)", (await call("get_run_state", { run_id })).data.state.outbox_id === "OUT-0001");
check("잘못된 run_id 거부", (await call("get_run_state", { run_id: "../x" })).error !== null);
check("trace.jsonl에 호출 기록", fs.readFileSync(path.join(tmp, "runs", run_id, "trace.jsonl"), "utf8").trim().split("\n").length >= 20);

// --- 입력 형식 오류도 기록에 남는다 ---
const traceOf = (id) => fs.readFileSync(path.join(tmp, "runs", id, "trace.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const badInput = await call("save_quote_draft", { run_id, customer_id: "C001", lines: [{ sku: "BB-M20", qty: "열 개" }], notes: [] });
check("형식이 틀린 입력은 거부", badInput.error !== null);
const lastTrace = traceOf(run_id).at(-1);
check("형식 오류 거부가 trace.jsonl에 남음", lastTrace.tool === "save_quote_draft" && lastTrace.ok === false && lastTrace.rejected === "input_schema");

// --- 시험용 한도 설정(SALESDESK_LIMITS) ---
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "salesdesk-test-"));
const client2 = new Client({ name: "salesdesk-test-limits", version: "0.0.1" });
await client2.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(here, "index.js")],
    env: { ...process.env, SALESDESK_ROOT: tmp2, SALESDESK_TODAY: "2026-12-14", SALESDESK_LIMITS: JSON.stringify({ subagent_calls: 0, unknown_key: 1 }) },
  })
);
const call2 = async (name, args = {}) => (await client2.callTool({ name, arguments: args })).structuredContent;
const lim = await call2("start_run", { request_text: "한도 시험" });
const lim1 = await call2("update_run_state", { run_id: lim.run_id, phase: "2_quote", counters_add: { subagent_calls: 1 } });
check("SALESDESK_LIMITS: 낮춘 한도에서 1회 만에 초과 감지", lim1.limits_exceeded.length === 1 && lim1.limits_exceeded[0].startsWith("subagent_calls 1/0"));
await client2.close();
fs.rmSync(tmp2, { recursive: true, force: true });

await client.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
