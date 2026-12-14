// 견적 계산 규칙. 모델이 아니라 코드가 계산한다(금액·할인·납기·경고).
// 서버(index.js)와 평가 채점(scripts/eval-score.mjs)이 같은 함수를 쓴다.

export const addDays = (iso, n) => {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** 발행된 견적의 예약 수량을 뺀, 지금 약속할 수 있는 재고 */
export function availableOf(product, reservations) {
  const reserved = reservations.filter((r) => r.sku === product.sku).reduce((s, r) => s + r.qty, 0);
  return Math.max(0, product.stock - reserved);
}

/** 이 수량을 가장 빨리 출고할 수 있는 날 */
export function earliestShip(product, qty, available, today, policy) {
  const prep = policy.ship_prep_days;
  if (qty <= available) return addDays(today, prep);
  const inc = product.incoming;
  if (inc && qty <= available + inc.qty) return addDays(today, inc.days_from_now + prep);
  return addDays(today, product.lead_time_days + prep);
}

/**
 * @param customer 거래처 객체 또는 null(미등록 거래처)
 * @param lines [{ sku, qty, ship_date?, substitute_for?, note? }]
 */
export function priceQuote({ customer, lines, extraDiscountPct = 0, products, suppliers = [], policy, reservations = [], today }) {
  const flags = [];
  const restock = [];
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const grade = customer?.grade ?? "C";

  // 같은 품목이 여러 줄(분할 출고)이면 앞줄이 쓴 재고를 빼고 계산한다.
  const usedBySku = new Map();
  const priced = lines.map((l) => {
    const p = bySku.get(l.sku);
    if (!p) {
      flags.push({ code: "unknown_sku", severity: "block", sku: l.sku, message: `품목 코드 ${l.sku}은(는) 카탈로그에 없다. search_products로 다시 찾을 것.` });
      return { sku: l.sku, name: null, qty: l.qty, unit_price: 0, list_amount: 0 };
    }
    const stockNow = availableOf(p, reservations);
    const used = usedBySku.get(p.sku) ?? 0;
    usedBySku.set(p.sku, used + l.qty);
    const available = Math.max(0, stockNow - used);
    const earliest = earliestShip(p, used + l.qty, stockNow, today, policy);
    const short = Math.max(0, l.qty - available);
    if (l.qty % p.order_multiple !== 0)
      flags.push({ code: "order_multiple", severity: "block", sku: p.sku, message: `${p.name}은(는) ${p.order_multiple}${p.unit} 단위로만 판매한다 (요청 ${l.qty}).` });
    if (short > 0) {
      flags.push({ code: "stock_short", severity: "info", sku: p.sku, message: `${p.name} 재고 부족: 가용 ${available}, 요청 ${l.qty}, 부족 ${short}. 가장 빠른 출고일 ${earliest}.` });
      restock.push({
        sku: p.sku,
        name: p.name,
        short_qty: short,
        supplier: suppliers.find((s) => s.id === p.supplier)?.name ?? p.supplier,
        covered_by_incoming: Boolean(p.incoming && used + l.qty <= stockNow + p.incoming.qty),
        lead_time_days: p.lead_time_days,
      });
    }
    if (l.ship_date && l.ship_date < earliest)
      flags.push({ code: "ship_date_infeasible", severity: "block", sku: p.sku, message: `${p.name} 출고일 ${l.ship_date}은(는) 불가능하다. 가장 빠른 출고일은 ${earliest}.` });
    return {
      sku: p.sku,
      name: p.name,
      unit: p.unit,
      qty: l.qty,
      unit_price: p.unit_price,
      list_amount: p.unit_price * l.qty,
      available,
      short_qty: short,
      earliest_ship_date: earliest,
      ship_date: l.ship_date ?? earliest,
      substitute_for: l.substitute_for ?? null,
      note: l.note ?? null,
    };
  });

  const listSubtotal = priced.reduce((s, l) => s + l.list_amount, 0);
  const gradePct = policy.grade_discount_pct[grade] ?? 0;
  const volumePct = policy.volume_discount.find((v) => listSubtotal >= v.min_list_subtotal)?.pct ?? 0;
  const totalPct = gradePct + volumePct + extraDiscountPct;
  if (extraDiscountPct > policy.extra_discount.max_pct)
    flags.push({ code: "extra_discount_over", severity: "block", message: `추가 할인 ${extraDiscountPct}%는 담당자 재량 한도 ${policy.extra_discount.max_pct}%를 넘는다.` });
  if (totalPct > policy.max_total_discount_pct_without_manager)
    flags.push({ code: "discount_over_policy", severity: "ack", message: `총 할인율 ${totalPct}%가 ${policy.max_total_discount_pct_without_manager}%를 넘어 관리자 승인이 필요하다.` });

  for (const l of priced) {
    l.discount_pct = totalPct;
    l.amount = Math.round((l.list_amount * (100 - totalPct)) / 100);
  }
  const supply = priced.reduce((s, l) => s + l.amount, 0);
  const shipping = supply >= policy.shipping.free_from_supply_amount || supply === 0 ? 0 : policy.shipping.fee;
  const vat = Math.round(((supply + shipping) * policy.vat_pct) / 100);
  const total = supply + shipping + vat;

  let credit = null;
  if (!customer) {
    flags.push({ code: "new_customer", severity: "ack", message: "미등록 거래처다. C등급 단가, 선입금 조건, 사업자등록증 확인이 필요하다." });
  } else {
    credit = { limit: customer.credit_limit, outstanding: customer.outstanding, after_this_quote: customer.outstanding + total, payment_terms: customer.payment_terms };
    if (customer.payment_terms !== "선입금" && credit.after_this_quote > customer.credit_limit)
      flags.push({
        code: "credit_exceeded",
        severity: "ack",
        message: `여신 한도 초과: 미수금 ${customer.outstanding.toLocaleString("ko-KR")}원 + 이번 견적 ${total.toLocaleString("ko-KR")}원 = ${credit.after_this_quote.toLocaleString("ko-KR")}원 > 한도 ${customer.credit_limit.toLocaleString("ko-KR")}원. 선입금 조건 또는 관리자 승인이 필요하다.`,
      });
  }

  return {
    customer: customer ? { id: customer.id, name: customer.name, grade: customer.grade } : { id: null, name: null, grade: "C" },
    lines: priced,
    list_subtotal: listSubtotal,
    discount: { grade_pct: gradePct, volume_pct: volumePct, extra_pct: extraDiscountPct, total_pct: totalPct },
    supply_amount: supply,
    shipping_fee: shipping,
    vat,
    total,
    credit,
    flags,
    restock_suggestions: restock,
    valid_until: addDays(today, policy.quote_valid_days),
  };
}

const won = (n) => n.toLocaleString("ko-KR") + "원";

/** 견적서 문서(마크다운) */
export function renderQuote({ calc, policy, title, customerLabel, notes = [], paymentNote, today }) {
  const rows = calc.lines
    .map(
      (l, i) =>
        `| ${i + 1} | ${l.sku} | ${l.name ?? "?"}${l.substitute_for ? ` (대체 제안: ${l.substitute_for})` : ""} | ${l.qty}${l.unit ?? ""} | ${won(l.unit_price)} | ${won(l.amount ?? 0)} | ${l.ship_date ?? "-"} |`
    )
    .join("\n");
  const d = calc.discount;
  return `# ${title}

- 공급자: ${policy.company}
- 수신: ${customerLabel}
- 작성일: ${today}
- 유효기간: ${calc.valid_until}까지

| No | 품목 코드 | 품목 | 수량 | 정가 단가 | 공급가액 | 출고 예정일 |
|---|---|---|---|---|---|---|
${rows}

| 항목 | 금액 |
|---|---|
| 정가 합계 | ${won(calc.list_subtotal)} |
| 할인율 | ${d.total_pct}% (등급 ${d.grade_pct}% + 물량 ${d.volume_pct}% + 추가 ${d.extra_pct}%) |
| 공급가액 | ${won(calc.supply_amount)} |
| 배송비 | ${won(calc.shipping_fee)} |
| 부가세 | ${won(calc.vat)} |
| **합계** | **${won(calc.total)}** |

결제 조건: ${paymentNote ?? calc.credit?.payment_terms ?? "선입금"}
${notes.length ? "\n비고\n" + notes.map((n) => `- ${n}`).join("\n") + "\n" : ""}`;
}
