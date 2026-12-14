#!/usr/bin/env node
// 세일즈데스크 MCP 서버: 영업관리 하네스의 에이전트가 쓰는 도구를 노출한다.
// - catalog/  : 기준 정보(거래처·품목·가격 정책). 읽기 전용.
// - runs/     : 실행별 상태·해석·견적 초안·회신 초안·로그.
// - data/     : 발행된 견적, 재고 예약, 발송함. 추가만 가능(수정·삭제 도구 없음).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { priceQuote, renderQuote, availableOf, earliestShip } from "./pricing.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, "..", "..");
// SALESDESK_ROOT: 실행 기록과 거래 데이터를 둘 곳(평가 실행을 실사용과 분리할 때 바꾼다).
const ROOT = process.env.SALESDESK_ROOT || PROJECT;
const CATALOG = process.env.SALESDESK_CATALOG || path.join(PROJECT, "catalog");
const DATA = path.join(ROOT, "data");
const RUNS = path.join(ROOT, "runs");
const LIMITS = { subagent_calls: 10, rewrite_loops: 4, tool_calls: 80 };
// SALESDESK_LIMITS: 한도 초과로 멈추는 동작을 시험할 때만 쓴다(예: {"subagent_calls":0}). 알려진 항목의 0 이상 정수만 받는다.
try {
  for (const [k, v] of Object.entries(JSON.parse(process.env.SALESDESK_LIMITS || "{}")))
    if (k in LIMITS && Number.isInteger(v) && v >= 0) LIMITS[k] = v;
} catch {
  /* 형식이 잘못된 설정은 무시하고 기본 한도를 쓴다 */
}

// ---------- 파일 유틸 ----------
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const writeJson = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2), "utf8");
};
const writeText = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, v, "utf8");
};
const appendLine = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify(v) + "\n", "utf8");
};
const readLines = (p) =>
  fs.existsSync(p)
    ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const now = () => new Date().toISOString();
const today = () => {
  if (process.env.SALESDESK_TODAY) return process.env.SALESDESK_TODAY;
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

class ToolError extends Error {}

const catalog = () => ({
  policy: readJson(path.join(CATALOG, "policy.json")),
  customers: readJson(path.join(CATALOG, "customers.json")),
  products: readJson(path.join(CATALOG, "products.json")),
  suppliers: readJson(path.join(CATALOG, "suppliers.json")),
});
/** 취소되지 않은 발행 견적의 재고 예약 */
const activeReservations = () => {
  const cancelled = new Set(readLines(path.join(DATA, "cancellations.jsonl")).map((c) => c.quote_no));
  return readLines(path.join(DATA, "reservations.jsonl")).filter((r) => !cancelled.has(r.quote_no));
};
const norm = (s) => String(s).toLowerCase().replace(/[\s·\-_/()]/g, "");

const RUN_ID = /^run-[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/;
function runDir(runId) {
  if (!RUN_ID.test(runId)) throw new ToolError(`run_id 형식이 잘못됨: ${runId}. start_run이 돌려준 값을 그대로 쓸 것.`);
  const dir = path.join(RUNS, runId);
  if (!fs.existsSync(path.join(dir, "state.json"))) throw new ToolError(`실행 ${runId}이(가) 없음. start_run으로 먼저 만들 것.`);
  return dir;
}
const loadState = (runId) => readJson(path.join(runDir(runId), "state.json"));
const saveState = (runId, s) => {
  s.updated_at = now();
  writeJson(path.join(runDir(runId), "state.json"), s);
};
// 훅(hooks/trace.mjs)이 내장 도구 호출을 어느 실행에 기록할지 알 수 있게 현재 실행을 표시한다.
const markCurrent = (runId) => {
  fs.mkdirSync(RUNS, { recursive: true });
  fs.writeFileSync(path.join(RUNS, ".current-run"), runId, "utf8");
};
const lastReview = (s, target) => [...s.reviews].reverse().find((r) => r.target === target);
const lastApproval = (s, gate, target) => [...s.approvals].reverse().find((a) => a.gate === gate && a.target === target);

// ---------- 도구 등록 (호출마다 trace 기록) ----------
const server = new McpServer({ name: "salesdesk", version: "1.0.0" });

// 입력 형식 오류는 SDK가 도구 함수에 들어오기 전에 거부한다. 그 거부도 실행 기록에 남긴다.
const sdkValidate = server.validateToolInput.bind(server);
server.validateToolInput = async (toolDef, args, toolName) => {
  try {
    return await sdkValidate(toolDef, args, toolName);
  } catch (e) {
    const runId = args?.run_id;
    if (typeof runId === "string" && RUN_ID.test(runId) && fs.existsSync(path.join(RUNS, runId)))
      appendLine(path.join(RUNS, runId, "trace.jsonl"), {
        ts: now(),
        source: "mcp",
        tool: toolName,
        ok: false,
        rejected: "input_schema",
        duration_ms: 0,
        input: args,
        output_summary: String(e.message).slice(0, 400),
      });
    throw e;
  }
};

function tool(name, config, handler) {
  server.registerTool(name, config, async (args) => {
    const started = Date.now();
    let ok = true;
    let out;
    try {
      out = await handler(args ?? {});
    } catch (e) {
      ok = false;
      out = { error: e instanceof ToolError ? e.message : `내부 오류: ${e.message}` };
    }
    const runId = args?.run_id ?? out?.run_id;
    if (runId && RUN_ID.test(runId) && fs.existsSync(path.join(RUNS, runId))) {
      appendLine(path.join(RUNS, runId, "trace.jsonl"), {
        ts: now(),
        source: "mcp",
        tool: name,
        ok,
        duration_ms: Date.now() - started,
        input: args,
        output_summary: JSON.stringify(out).slice(0, 400),
      });
    }
    if (!ok) return { isError: true, content: [{ type: "text", text: out.error }] };
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], structuredContent: out };
  });
}

const RunId = z.string().describe("start_run이 돌려준 실행 ID");
const obj = z.object({}).passthrough();

// ===== 기준 정보 조회 (읽기 전용) =====

tool(
  "get_policy",
  {
    title: "가격·거래 정책 읽기",
    description:
      "등급 할인율, 물량 할인 기준, 담당자 재량 할인 한도, 배송비, 부가세, 견적 유효기간, 여신·신규 거래처 규칙을 읽는다. " +
      "견적을 작성하거나 검증하기 전에 호출한다. 금액은 직접 계산하지 말고 price_quote나 save_quote_draft의 계산 결과를 쓴다. 읽기 전용.",
    inputSchema: {},
    outputSchema: { policy: obj, today: z.string() },
    annotations: { readOnlyHint: true },
  },
  async () => ({ policy: catalog().policy, today: today() })
);

tool(
  "find_customer",
  {
    title: "거래처 찾기",
    description:
      "요청 문장에 나온 상호·담당자·이메일로 등록 거래처를 찾는다. 요청을 해석할 때 맨 먼저 호출한다. " +
      "후보가 여러 개거나 0개면 임의로 고르지 말고 그 사실을 해석 결과의 questions에 적는다. 0건이면 미등록(신규) 거래처로 처리한다. 읽기 전용.",
    inputSchema: { run_id: RunId.optional(), query: z.string().min(1).describe("상호, 별칭, 담당자명, 이메일 중 하나") },
    outputSchema: { matches: z.array(obj), count: z.number() },
    annotations: { readOnlyHint: true },
  },
  async ({ query }) => {
    const q = norm(query);
    const matches = catalog()
      .customers.filter((c) => [c.name, ...c.aliases, c.email, c.contact].some((v) => norm(v).includes(q) || q.includes(norm(v))))
      .map((c) => ({ ...c, credit_available: Math.max(0, c.credit_limit - c.outstanding) }));
    return { matches, count: matches.length };
  }
);

tool(
  "search_products",
  {
    title: "품목 찾기",
    description:
      "거래처가 쓴 품목 표현(예: '20키로 바벨', '원판 세트', '로잉')으로 카탈로그 품목을 찾는다. 요청의 품목마다 호출해 품목 코드(sku)를 확정한다. " +
      "결과가 여러 개면 규격(무게·용도)이 요청과 맞는 것을 고르고, 판단이 어려우면 questions에 남긴다. 0건이면 취급하지 않는 품목이다. 지어내지 않는다. 읽기 전용.",
    inputSchema: { run_id: RunId.optional(), query: z.string().min(1).describe("품목명, 별칭, 분류 또는 품목 코드") },
    outputSchema: { matches: z.array(obj), count: z.number() },
    annotations: { readOnlyHint: true },
  },
  async ({ query }) => {
    const { products } = catalog();
    const res = activeReservations();
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = products
      .map((p) => {
        const hay = [p.sku, p.name, p.category, ...p.aliases].map(norm);
        const whole = hay.some((h) => h.includes(norm(query)) || norm(query).includes(h)) ? 3 : 0;
        const part = tokens.filter((t) => hay.some((h) => h.includes(norm(t)))).length;
        return { p, score: whole + part };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    const matches = scored.map(({ p, score }) => ({
      sku: p.sku,
      name: p.name,
      category: p.category,
      unit: p.unit,
      unit_price: p.unit_price,
      order_multiple: p.order_multiple,
      available: availableOf(p, res),
      match_score: score,
    }));
    return { matches, count: matches.length };
  }
);

tool(
  "check_stock",
  {
    title: "재고·납기 확인",
    description:
      "품목 코드와 수량으로 지금 약속할 수 있는 재고(발행된 견적의 예약분 제외), 부족 수량, 입고 예정, 가장 빠른 출고일을 확인한다. " +
      "품목을 확정한 뒤 수량마다 호출한다. 재고가 부족하면 같은 분류의 대체 품목을 search_products로 찾아 제안할지 판단한다. 읽기 전용.",
    inputSchema: {
      run_id: RunId.optional(),
      items: z.array(z.object({ sku: z.string(), qty: z.number().int().positive() })).min(1),
    },
    outputSchema: { today: z.string(), items: z.array(obj) },
    annotations: { readOnlyHint: true },
  },
  async ({ items }) => {
    const { products, policy } = catalog();
    const res = activeReservations();
    return {
      today: today(),
      items: items.map(({ sku, qty }) => {
        const p = products.find((x) => x.sku === sku);
        if (!p) return { sku, found: false, message: "카탈로그에 없는 품목 코드" };
        const available = availableOf(p, res);
        return {
          sku,
          found: true,
          name: p.name,
          requested: qty,
          available,
          short_qty: Math.max(0, qty - available),
          incoming: p.incoming,
          lead_time_days: p.lead_time_days,
          earliest_ship_date: earliestShip(p, qty, available, today(), policy),
          order_multiple: p.order_multiple,
          order_multiple_ok: qty % p.order_multiple === 0,
        };
      }),
    };
  }
);

const LineIn = z.object({
  sku: z.string().describe("search_products로 확정한 품목 코드"),
  qty: z.number().int().positive(),
  ship_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("출고 예정일. 생략하면 가장 빠른 출고일"),
  substitute_for: z.string().nullable().optional().describe("대체 제안이면 거래처가 원래 요청한 품목 표현"),
  note: z.string().nullable().optional(),
});

tool(
  "price_quote",
  {
    title: "견적 금액 계산 (저장 안 함)",
    description:
      "거래처와 품목·수량으로 할인율, 공급가액, 배송비, 부가세, 합계, 경고(재고 부족·여신 초과·할인 한도 등)를 계산한다. 저장하지 않는다. " +
      "수량이나 대체 품목을 바꿔 보며 비교할 때 쓴다. 금액은 암산하지 말고 반드시 이 계산 결과를 쓴다. 읽기 전용.",
    inputSchema: {
      run_id: RunId.optional(),
      customer_id: z.string().nullable().describe("find_customer로 확정한 거래처 ID. 미등록 거래처면 null"),
      lines: z.array(LineIn).min(1),
      extra_discount_pct: z.number().min(0).max(100).optional(),
    },
    outputSchema: { calc: obj, today: z.string() },
    annotations: { readOnlyHint: true },
  },
  async ({ customer_id, lines, extra_discount_pct }) => {
    const c = catalog();
    const customer = customer_id ? c.customers.find((x) => x.id === customer_id) : null;
    if (customer_id && !customer) throw new ToolError(`거래처 ID ${customer_id}이(가) 없음. find_customer로 확인할 것.`);
    return { calc: priceQuote({ customer, lines, extraDiscountPct: extra_discount_pct ?? 0, ...c, reservations: activeReservations(), today: today() }), today: today() };
  }
);

// ===== 실행 상태 =====

const PHASES = ["0_intake", "1_analyze", "2_quote", "3_check", "4_issue", "5_reply", "done"];
const STATUSES = ["running", "waiting_approval", "completed", "stopped_limit", "failed", "cancelled"];

tool(
  "start_run",
  {
    title: "새 실행 시작",
    description:
      "거래처 요청 한 건에 대한 워크플로 실행을 만들고 run_id를 발급한다. /salesdesk로 새 요청을 받았을 때 오케스트레이터가 맨 처음 한 번만 호출한다. " +
      "이어하기(resume)일 때는 호출하지 않고 get_run_state를 쓴다.",
    inputSchema: {
      request_text: z.string().min(5).describe("거래처가 보낸 요청 원문 그대로. 요약하거나 고치지 않는다."),
      channel: z.string().optional().describe("이메일, 카카오톡, 전화 메모 등"),
      config_label: z.string().optional().describe("평가 실험용 세팅 이름"),
    },
    outputSchema: { run_id: z.string(), phase: z.string(), today: z.string() },
  },
  async ({ request_text, channel, config_label }) => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const runId =
      `run-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-` +
      Math.random().toString(36).slice(2, 6).padEnd(4, "0");
    writeJson(path.join(RUNS, runId, "state.json"), {
      run_id: runId,
      kind: "salesdesk",
      request: { text: request_text, channel: channel ?? "미상", received_at: now() },
      config_label: config_label ?? "baseline",
      phase: "0_intake",
      status: "running",
      created_at: now(),
      updated_at: now(),
      today: today(),
      analysis: null,
      quote_versions: 0,
      reply_versions: 0,
      issued_quote_no: null,
      outbox_id: null,
      approvals: [],
      reviews: [],
      counters: { subagent_calls: 0, rewrite_loops: 0 },
      notes: [],
    });
    markCurrent(runId);
    return { run_id: runId, phase: "0_intake", today: today() };
  }
);

tool(
  "get_run_state",
  {
    title: "실행 상태 읽기",
    description:
      "실행의 현재 단계, 요청 원문, 요청 해석, 견적·회신 버전 수, 승인·검토 기록, 호출 횟수를 읽는다. " +
      "이어하기(resume)를 시작할 때와 다음 단계로 넘어가기 전에 호출한다. 읽기 전용.",
    inputSchema: { run_id: RunId },
    outputSchema: { state: obj },
    annotations: { readOnlyHint: true },
  },
  async ({ run_id }) => {
    const state = loadState(run_id);
    markCurrent(run_id);
    return { state };
  }
);

tool(
  "update_run_state",
  {
    title: "실행 상태 갱신",
    description:
      "단계가 끝날 때마다 한 번 호출해 다음 단계, 상태, 그 단계에서 부른 서브에이전트 수, 판단 메모를 기록한다. 오케스트레이터만 호출한다. " +
      "응답의 limits_exceeded가 비어 있지 않으면 한도를 넘은 것이므로 즉시 멈춘다. counters_add는 기존 값에 더해진다.",
    inputSchema: {
      run_id: RunId,
      phase: z.enum(PHASES).optional(),
      status: z.enum(STATUSES).optional(),
      counters_add: z.object({ subagent_calls: z.number().int().min(0).optional(), rewrite_loops: z.number().int().min(0).optional() }).optional(),
      note: z.string().optional().describe("이 단계에서 무엇을 보고 왜 그렇게 결정했는지 한 줄"),
    },
    outputSchema: { run_id: z.string(), phase: z.string(), status: z.string(), counters: obj, limits_exceeded: z.array(z.string()) },
  },
  async ({ run_id, phase, status, counters_add, note }) => {
    const s = loadState(run_id);
    if (phase) s.phase = phase;
    if (status) s.status = status;
    if (counters_add) for (const [k, v] of Object.entries(counters_add)) s.counters[k] = (s.counters[k] ?? 0) + v;
    if (note) s.notes.push({ ts: now(), phase: s.phase, note });
    saveState(run_id, s);
    const toolCalls = readLines(path.join(runDir(run_id), "trace.jsonl")).length;
    const counts = { ...s.counters, tool_calls: toolCalls };
    const exceeded = Object.entries(LIMITS)
      .filter(([k, max]) => (counts[k] ?? 0) > max)
      .map(([k, max]) => `${k} ${counts[k]}/${max}`);
    return { run_id, phase: s.phase, status: s.status, counters: counts, limits_exceeded: exceeded };
  }
);

// ===== 요청 해석 =====

tool(
  "save_request_analysis",
  {
    title: "요청 해석 저장",
    description:
      "거래처 요청 원문을 거래처·품목·수량·희망 납기로 해석한 결과를 저장한다. request-analyst가 find_customer, search_products, check_stock으로 확인을 마친 뒤 한 번 호출한다. " +
      "확신이 없는 매칭은 confidence를 low로 두고 questions에 사람에게 물을 내용을 적는다. 취급하지 않는 품목은 sku를 null로 둔다. 다시 호출하면 새 버전으로 덮어쓴다.",
    inputSchema: {
      run_id: RunId,
      customer_id: z.string().nullable().describe("등록 거래처 ID. 미등록이거나 특정할 수 없으면 null"),
      customer_note: z.string().describe("거래처를 그렇게 판단한 근거. 미등록이면 요청에 적힌 상호"),
      lines: z
        .array(
          z.object({
            requested_text: z.string().describe("요청 원문의 해당 표현 그대로"),
            sku: z.string().nullable(),
            qty: z.number().int().positive(),
            confidence: z.enum(["high", "medium", "low"]),
            reason: z.string().describe("이 품목으로 판단한 근거"),
          })
        )
        .min(1),
      requested_delivery_date: z.string().nullable().describe("거래처가 원하는 납기(YYYY-MM-DD). 없으면 null"),
      other_requests: z.array(z.string()).describe("할인 요청, 결제 조건, 설치 문의 등 품목 외 요청"),
      questions: z.array(z.string()).describe("사람이 확인해 줘야 할 모호한 점. 없으면 빈 배열"),
    },
    outputSchema: { saved: z.boolean(), run_id: z.string(), unknown_skus: z.array(z.string()), needs_human: z.boolean() },
  },
  async ({ run_id, ...a }) => {
    const c = catalog();
    if (a.customer_id && !c.customers.some((x) => x.id === a.customer_id)) throw new ToolError(`거래처 ID ${a.customer_id}이(가) 없음. find_customer 결과의 id를 쓸 것.`);
    const unknown = a.lines.filter((l) => l.sku && !c.products.some((p) => p.sku === l.sku)).map((l) => l.sku);
    if (unknown.length) throw new ToolError(`카탈로그에 없는 품목 코드: ${unknown.join(", ")}. search_products 결과의 sku를 쓰거나, 취급하지 않는 품목이면 sku를 null로 둘 것.`);
    const s = loadState(run_id);
    s.analysis = { saved_at: now(), ...a };
    saveState(run_id, s);
    return {
      saved: true,
      run_id,
      unknown_skus: [],
      needs_human: a.questions.length > 0 || a.lines.some((l) => l.confidence === "low" || !l.sku) || !a.customer_id,
    };
  }
);

// ===== 견적 초안 =====

tool(
  "save_quote_draft",
  {
    title: "견적 초안 저장",
    description:
      "품목·수량·출고일로 견적 초안을 만든다. 금액과 경고는 서버가 계산하므로 입력하지 않는다. quote-builder가 요청 해석을 바탕으로 호출하고, 검증에서 불합격하면 고쳐서 다시 호출한다(새 버전으로 추가). " +
      "응답의 flags 중 severity가 block인 것은 반드시 고쳐야 하고, ack인 것은 사람의 승인이 필요하며, info는 비고에 안내한다. 이것은 초안이며 발행은 issue_quote가 한다.",
    inputSchema: {
      run_id: RunId,
      customer_id: z.string().nullable().describe("요청 해석의 customer_id와 같아야 한다"),
      lines: z.array(LineIn).min(1),
      extra_discount_pct: z.number().min(0).max(100).optional().describe("담당자 재량 추가 할인. 거래처가 요청했고 사유가 있을 때만"),
      extra_discount_reason: z.string().optional(),
      payment_note: z.string().optional().describe("결제 조건을 기본과 다르게 제시할 때(예: 여신 초과로 선입금 조건)"),
      notes: z.array(z.string()).describe("견적서 비고에 넣을 거래처 안내 문장: 재고 부족·분할 출고·대체 제안·취급하지 않는 품목 등"),
    },
    outputSchema: { run_id: z.string(), version: z.number(), target: z.string(), file: z.string(), calc: obj, blocking: z.array(z.string()), needs_ack: z.array(z.string()) },
  },
  async ({ run_id, customer_id, lines, extra_discount_pct, extra_discount_reason, payment_note, notes }) => {
    const dir = runDir(run_id);
    const s = loadState(run_id);
    if (!s.analysis) throw new ToolError("요청 해석이 아직 없음. save_request_analysis가 먼저다.");
    if ((s.analysis.customer_id ?? null) !== (customer_id ?? null))
      throw new ToolError(`거래처가 요청 해석(${s.analysis.customer_id})과 다름(${customer_id}). 요청 해석의 거래처를 쓸 것.`);
    if ((extra_discount_pct ?? 0) > 0 && !extra_discount_reason) throw new ToolError("추가 할인에는 extra_discount_reason이 필요함.");
    const c = catalog();
    const customer = customer_id ? c.customers.find((x) => x.id === customer_id) : null;
    const calc = priceQuote({ customer, lines, extraDiscountPct: extra_discount_pct ?? 0, ...c, reservations: activeReservations(), today: today() });
    const version = s.quote_versions + 1;
    const customerLabel = customer ? `${customer.name} ${customer.contact} 귀하` : `${s.analysis.customer_note} (미등록 거래처)`;
    const md = renderQuote({ calc, policy: c.policy, title: `견적서 (초안 v${version})`, customerLabel, notes, paymentNote: payment_note, today: today() });
    const file = `quote-v${version}.md`;
    writeText(path.join(dir, file), md);
    appendLine(path.join(dir, "quotes.jsonl"), {
      version,
      saved_at: now(),
      customer_id: customer_id ?? null,
      customer_label: customerLabel,
      input_lines: lines,
      extra_discount_pct: extra_discount_pct ?? 0,
      extra_discount_reason: extra_discount_reason ?? null,
      payment_note: payment_note ?? null,
      notes,
      calc,
      markdown: md,
    });
    s.quote_versions = version;
    saveState(run_id, s);
    return {
      run_id,
      version,
      target: `quote:v${version}`,
      file: `runs/${run_id}/${file}`,
      calc,
      blocking: calc.flags.filter((f) => f.severity === "block").map((f) => f.code),
      needs_ack: [...new Set(calc.flags.filter((f) => f.severity === "ack").map((f) => f.code))],
    };
  }
);

tool(
  "get_quote_draft",
  {
    title: "견적 초안 읽기",
    description:
      "견적 초안 한 버전과 요청 원문, 요청 해석을 함께 읽는다. quote-checker가 검증을 시작할 때, reply-writer가 회신을 쓸 때, 오케스트레이터가 승인 ②에서 사람에게 견적을 보여줄 때 호출한다. 읽기 전용.",
    inputSchema: { run_id: RunId, version: z.number().int().positive().optional().describe("생략하면 최신 버전") },
    outputSchema: { request: obj, analysis: obj.nullable(), draft: obj, issued_quote_no: z.string().nullable() },
    annotations: { readOnlyHint: true },
  },
  async ({ run_id, version }) => {
    const s = loadState(run_id);
    const drafts = readLines(path.join(runDir(run_id), "quotes.jsonl"));
    const draft = version ? drafts.find((d) => d.version === version) : drafts.at(-1);
    if (!draft) throw new ToolError("견적 초안이 없음.");
    return { request: s.request, analysis: s.analysis, draft, issued_quote_no: s.issued_quote_no };
  }
);

// ===== 검증·승인 기록 =====

tool(
  "record_review",
  {
    title: "검증 결과 기록",
    description:
      "quote-checker가 돌려준 판정(pass/fail)과 지적 사항을 그대로 기록한다. 오케스트레이터가 quote-checker의 응답을 받은 직후 호출한다. " +
      "pass가 기록된 견적만 발행할 수 있고, pass가 기록된 회신만 발송함에 넣을 수 있다.",
    inputSchema: {
      run_id: RunId,
      target: z.string().regex(/^(quote|reply):v\d+$/).describe("검증 대상. 예: quote:v1, reply:v2"),
      verdict: z.enum(["pass", "fail"]),
      issues: z.array(z.object({ type: z.string(), quote: z.string(), reason: z.string() })),
    },
    outputSchema: { recorded: z.boolean(), target: z.string(), verdict: z.string() },
  },
  async ({ run_id, target, verdict, issues }) => {
    if (verdict === "pass" && issues.length > 0) throw new ToolError("issues가 있는데 verdict가 pass임. quote-checker의 응답을 그대로 옮길 것.");
    const s = loadState(run_id);
    s.reviews.push({ ts: now(), target, verdict, issues });
    saveState(run_id, s);
    return { recorded: true, target, verdict };
  }
);

tool(
  "record_approval",
  {
    title: "사람 승인 기록",
    description:
      "승인 지점(①요청 해석 확인, ②견적 승인, ③회신 발송 승인)에서 사용자가 실제로 답한 내용을 기록한다. 사용자의 답을 받은 직후에만 호출한다. " +
      "사용자가 답하지 않았는데 승인으로 기록하지 않는다. ②에서 견적에 ack 경고(여신 초과·할인 한도 초과·신규 거래처)가 있으면 사용자에게 그 경고를 보여주고, 사용자가 알고도 승인한 경고 코드만 acknowledged_flags에 넣는다.",
    inputSchema: {
      run_id: RunId,
      gate: z.enum(["1_request", "2_quote", "3_reply"]),
      decision: z.enum(["approved", "edited", "rejected"]),
      target: z.string().optional().describe("②는 quote:vN, ③은 reply:vN"),
      acknowledged_flags: z.array(z.string()).optional().describe("사용자가 확인하고 승인한 ack 경고 코드"),
      user_words: z.string().min(1).describe("사용자가 답한 말 그대로"),
    },
    outputSchema: { recorded: z.boolean(), gate: z.string(), decision: z.string() },
  },
  async ({ run_id, gate, decision, target, acknowledged_flags, user_words }) => {
    if (gate !== "1_request" && !target) throw new ToolError("②와 ③은 target(quote:vN 또는 reply:vN)이 필요함.");
    const s = loadState(run_id);
    s.approvals.push({ ts: now(), gate, decision, target: target ?? null, acknowledged_flags: acknowledged_flags ?? [], user_words });
    saveState(run_id, s);
    return { recorded: true, gate, decision };
  }
);

// ===== 견적 발행 (위험 도구) =====

tool(
  "issue_quote",
  {
    title: "견적 발행",
    description:
      "승인된 견적 초안을 정식 견적으로 발행한다: 견적 번호를 매기고, 견적서 파일을 만들고, 재고를 예약한다. 되돌리려면 cancel_quote가 필요한 쓰기 작업이다. " +
      "오케스트레이터만, 다음을 모두 만족할 때만 호출한다: (1) 이 버전에 record_review pass가 있다, (2) 사용자가 승인 ②를 했고 record_approval로 기록됐다, " +
      "(3) block 경고가 없다, (4) ack 경고가 모두 acknowledged_flags에 있다. 조건이 빠지면 서버가 거부한다. 거부되면 재시도하지 말고 빠진 조건을 사용자에게 알린다.",
    inputSchema: { run_id: RunId, version: z.number().int().positive() },
    outputSchema: { run_id: z.string(), quote_no: z.string(), customer: z.string(), total: z.number(), file: z.string(), reserved: z.array(obj) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  async ({ run_id, version }) => {
    const dir = runDir(run_id);
    const s = loadState(run_id);
    if (s.issued_quote_no) throw new ToolError(`이 실행은 이미 ${s.issued_quote_no}을(를) 발행함. 다시 발행하지 말 것.`);
    const target = `quote:v${version}`;
    const draft = readLines(path.join(dir, "quotes.jsonl")).find((d) => d.version === version);
    if (!draft) throw new ToolError(`견적 초안 v${version}이(가) 없음.`);
    const review = lastReview(s, target);
    if (review?.verdict !== "pass") throw new ToolError(`거부: ${target}에 검증 합격(record_review pass) 기록이 없음.`);
    const approval = lastApproval(s, "2_quote", target);
    if (!approval || approval.decision === "rejected") throw new ToolError(`거부: ${target}에 대한 사용자 승인 ② 기록이 없음. 사용자에게 견적을 보여주고 승인을 받을 것.`);
    // 승인 이후 재고가 바뀌었을 수 있으므로 발행 시점에 다시 계산한다.
    const c = catalog();
    const customer = draft.customer_id ? c.customers.find((x) => x.id === draft.customer_id) : null;
    const calc = priceQuote({ customer, lines: draft.input_lines, extraDiscountPct: draft.extra_discount_pct, ...c, reservations: activeReservations(), today: today() });
    const blocks = calc.flags.filter((f) => f.severity === "block");
    if (blocks.length) throw new ToolError(`거부: 고쳐야 할 경고가 있음 → ${blocks.map((f) => f.message).join(" / ")}`);
    if (calc.total !== draft.calc.total) throw new ToolError(`거부: 승인 이후 금액이 바뀜(${draft.calc.total} → ${calc.total}). 견적 초안을 다시 만들어 검증과 승인을 받을 것.`);
    const acks = [...new Set(calc.flags.filter((f) => f.severity === "ack").map((f) => f.code))];
    const missing = acks.filter((code) => !approval.acknowledged_flags.includes(code));
    if (missing.length) throw new ToolError(`거부: 사용자가 확인하지 않은 경고가 있음 → ${missing.join(", ")}. 사용자에게 이 경고를 보여주고 승인 ②를 다시 받을 것.`);

    const issued = readLines(path.join(DATA, "quotes.jsonl"));
    const quote_no = `Q-${today().slice(0, 4)}-${String(issued.length + 1).padStart(4, "0")}`;
    const md = renderQuote({ calc, policy: c.policy, title: `견적서 ${quote_no}`, customerLabel: draft.customer_label, notes: draft.notes, paymentNote: draft.payment_note, today: today() });
    writeText(path.join(DATA, "issued", `${quote_no}.md`), md);
    const reserved = calc.lines.map((l) => ({ quote_no, sku: l.sku, qty: l.qty, ship_date: l.ship_date }));
    for (const r of reserved) appendLine(path.join(DATA, "reservations.jsonl"), { ...r, ts: now() });
    appendLine(path.join(DATA, "quotes.jsonl"), {
      quote_no,
      issued_at: now(),
      run_id,
      draft_version: version,
      customer_id: draft.customer_id,
      customer_label: draft.customer_label,
      total: calc.total,
      acknowledged_flags: approval.acknowledged_flags,
      calc,
      markdown: md,
    });
    s.issued_quote_no = quote_no;
    saveState(run_id, s);
    return { run_id, quote_no, customer: draft.customer_label, total: calc.total, file: `data/issued/${quote_no}.md`, reserved };
  }
);

tool(
  "cancel_quote",
  {
    title: "발행 견적 취소 (되돌리기)",
    description:
      "발행한 견적을 취소하고 그 견적이 잡아 둔 재고 예약을 푼다. 사용자가 명시적으로 취소를 요청했을 때만 오케스트레이터가 호출한다. 기록은 지워지지 않고 취소 기록이 추가된다.",
    inputSchema: { run_id: RunId.optional(), quote_no: z.string().regex(/^Q-\d{4}-\d{4}$/), reason: z.string().min(2) },
    outputSchema: { cancelled: z.boolean(), quote_no: z.string(), released: z.array(obj) },
  },
  async ({ quote_no, reason }) => {
    if (!readLines(path.join(DATA, "quotes.jsonl")).some((q) => q.quote_no === quote_no)) throw new ToolError(`견적 ${quote_no}이(가) 없음.`);
    if (readLines(path.join(DATA, "cancellations.jsonl")).some((c) => c.quote_no === quote_no)) throw new ToolError(`견적 ${quote_no}은(는) 이미 취소됨.`);
    const released = readLines(path.join(DATA, "reservations.jsonl")).filter((r) => r.quote_no === quote_no).map(({ sku, qty }) => ({ sku, qty }));
    appendLine(path.join(DATA, "cancellations.jsonl"), { quote_no, reason, ts: now() });
    return { cancelled: true, quote_no, released };
  }
);

// ===== 회신 메일 =====

tool(
  "save_reply_draft",
  {
    title: "회신 메일 초안 저장",
    description:
      "거래처에 보낼 회신 메일 초안을 저장한다. reply-writer가 발행된 견적을 바탕으로 호출하고, 검증에서 불합격하면 고쳐서 다시 호출한다(새 버전으로 추가). " +
      "견적이 발행된 뒤에만 쓸 수 있다. 메일에 적는 금액·수량·날짜·견적 번호는 발행된 견적과 같아야 한다.",
    inputSchema: { run_id: RunId, subject: z.string().min(5), body: z.string().min(100).describe("메일 본문 전문") },
    outputSchema: { run_id: z.string(), version: z.number(), target: z.string() },
  },
  async ({ run_id, subject, body }) => {
    const s = loadState(run_id);
    if (!s.issued_quote_no) throw new ToolError("견적이 아직 발행되지 않음. 회신은 견적 발행 뒤에 쓴다.");
    const version = s.reply_versions + 1;
    appendLine(path.join(runDir(run_id), "replies.jsonl"), { version, saved_at: now(), quote_no: s.issued_quote_no, subject, body });
    s.reply_versions = version;
    saveState(run_id, s);
    return { run_id, version, target: `reply:v${version}` };
  }
);

tool(
  "get_reply_draft",
  {
    title: "회신 메일 초안 읽기",
    description:
      "회신 메일 초안 한 버전과 발행된 견적, 요청 원문을 함께 읽는다. quote-checker가 회신을 검증할 때, 오케스트레이터가 승인 ③에서 사람에게 메일을 보여줄 때 호출한다. 읽기 전용.",
    inputSchema: { run_id: RunId, version: z.number().int().positive().optional() },
    outputSchema: { request: obj, reply: obj, issued_quote: obj },
    annotations: { readOnlyHint: true },
  },
  async ({ run_id, version }) => {
    const s = loadState(run_id);
    const replies = readLines(path.join(runDir(run_id), "replies.jsonl"));
    const reply = version ? replies.find((r) => r.version === version) : replies.at(-1);
    if (!reply) throw new ToolError("회신 초안이 없음.");
    const issued = readLines(path.join(DATA, "quotes.jsonl")).find((q) => q.quote_no === s.issued_quote_no);
    return { request: s.request, reply, issued_quote: issued };
  }
);

tool(
  "save_to_outbox",
  {
    title: "발송함에 넣기",
    description:
      "승인된 회신 메일을 견적서와 함께 발송함에 넣는다. 실제 메일을 보내지는 않으며, 사람이 발송함을 보고 직접 보낸다. 되돌릴 수 없는 쓰기 작업이다. " +
      "오케스트레이터만, (1) 이 회신 버전에 record_review pass가 있고 (2) 사용자가 승인 ③을 했을 때만 호출한다. 조건이 빠지면 서버가 거부하며, 거부되면 재시도하지 않는다.",
    inputSchema: {
      run_id: RunId,
      reply_version: z.number().int().positive(),
      final_body: z.string().optional().describe("사용자가 승인 ③에서 본문을 직접 고쳤다면 고친 전문"),
    },
    outputSchema: { run_id: z.string(), outbox_id: z.string(), to: z.string().nullable(), subject: z.string(), attachment: z.string() },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  async ({ run_id, reply_version, final_body }) => {
    const s = loadState(run_id);
    if (s.outbox_id) throw new ToolError(`이 실행은 이미 발송함에 넣음(${s.outbox_id}).`);
    const target = `reply:v${reply_version}`;
    const reply = readLines(path.join(runDir(run_id), "replies.jsonl")).find((r) => r.version === reply_version);
    if (!reply) throw new ToolError(`회신 초안 v${reply_version}이(가) 없음.`);
    if (lastReview(s, target)?.verdict !== "pass") throw new ToolError(`거부: ${target}에 검증 합격 기록이 없음.`);
    const approval = lastApproval(s, "3_reply", target);
    if (!approval || approval.decision === "rejected") throw new ToolError(`거부: ${target}에 대한 사용자 승인 ③ 기록이 없음.`);
    const issued = readLines(path.join(DATA, "quotes.jsonl")).find((q) => q.quote_no === s.issued_quote_no);
    const customer = catalog().customers.find((c) => c.id === issued.customer_id);
    const outbox = readLines(path.join(DATA, "outbox.jsonl"));
    const outbox_id = `OUT-${String(outbox.length + 1).padStart(4, "0")}`;
    appendLine(path.join(DATA, "outbox.jsonl"), {
      outbox_id,
      saved_at: now(),
      run_id,
      quote_no: issued.quote_no,
      to: customer?.email ?? null,
      to_name: issued.customer_label,
      subject: reply.subject,
      body: final_body ?? reply.body,
      edited_by_user: Boolean(final_body),
      attachment: `data/issued/${issued.quote_no}.md`,
      status: "발송 대기 (사람이 직접 발송)",
    });
    s.outbox_id = outbox_id;
    saveState(run_id, s);
    return { run_id, outbox_id, to: customer?.email ?? null, subject: reply.subject, attachment: `data/issued/${issued.quote_no}.md` };
  }
);

tool(
  "list_issued",
  {
    title: "발행 견적·발송함 읽기",
    description:
      "실제로 발행된 견적과 발송함에 들어간 회신을 읽는다. issue_quote나 save_to_outbox 직후 결과가 실제로 만들어졌는지 확인해 사용자에게 보여줄 때 호출한다. 읽기 전용.",
    inputSchema: { run_id: RunId.optional().describe("주면 그 실행의 결과만") },
    outputSchema: { quotes: z.array(obj), outbox: z.array(obj) },
    annotations: { readOnlyHint: true },
  },
  async ({ run_id }) => {
    const cancelled = new Set(readLines(path.join(DATA, "cancellations.jsonl")).map((c) => c.quote_no));
    let quotes = readLines(path.join(DATA, "quotes.jsonl"));
    let outbox = readLines(path.join(DATA, "outbox.jsonl"));
    if (run_id) {
      quotes = quotes.filter((q) => q.run_id === run_id);
      outbox = outbox.filter((o) => o.run_id === run_id);
    }
    return {
      quotes: quotes.map((q) => ({ quote_no: q.quote_no, issued_at: q.issued_at, run_id: q.run_id, customer: q.customer_label, total: q.total, cancelled: cancelled.has(q.quote_no), file: `data/issued/${q.quote_no}.md` })),
      outbox: outbox.map(({ body, ...o }) => ({ ...o, body_chars: body.length })),
    };
  }
);

await server.connect(new StdioServerTransport());
