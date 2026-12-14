# 도구 명세

자체 MCP 서버 `salesdesk` (`mcp/salesdesk-server/index.js`)가 도구 19개를 제공한다. 모든 도구는 설명, 입력 스키마, 출력 스키마(zod)를 가지며 `node mcp/salesdesk-server/test.js`로 50개 항목을 확인한다.

## 공통 규칙

- **입력 검증:** 스키마에 맞지 않는 입력은 서버가 실행 전에 거부한다.
- **실패 응답:** `isError: true`와 함께 "무엇이 틀렸고 무엇을 해야 하는지"를 문장으로 돌려준다. 예: `거부: quote:v2에 대한 사용자 승인 ② 기록이 없음. 사용자에게 견적을 보여주고 승인을 받을 것.`
- **재시도 규칙:** 조회 도구 실패는 같은 입력으로 1회 재시도. 같은 입력으로 2회 연속 실패하면 중단. **위험 도구가 거부되면 재시도하지 않고** 사유를 사용자에게 알린다.
- **기록:** `run_id`가 있는 모든 호출은 `runs/<run_id>/trace.jsonl`에 시각, 도구, 성공 여부, 소요 시간, 입력, 출력 요약으로 남는다. 입력 형식이 틀려 도구 함수에 들어오기 전에 거부된 호출도 `ok: false`, `rejected: "input_schema"`로 남는다.
- **한도:** 서브에이전트 10회, 되돌림 4회(견적 2 + 회신 2), 도구 호출 80회. 서버가 `update_run_state` 응답의 `limits_exceeded`로 알려준다. 환경 변수 `SALESDESK_LIMITS`(예: `{"subagent_calls":0}`)는 한도 초과로 멈추는 동작을 시험할 때만 쓴다.
- **저장 방식:** 추가만 한다. 초안은 버전이 쌓이고, 발행 기록은 수정·삭제 도구가 없다. 취소도 취소 기록을 추가하는 방식이다.
- **기준 정보(`catalog/`)는 읽기만 한다.** 가격·거래처·정책을 바꾸는 도구가 없다.

## 조회 도구 (읽기 전용)

| 도구 | 언제 쓰나 | 입력 | 출력 | 실패·빈 결과 |
|---|---|---|---|---|
| `get_policy` | 견적 작성·검증 전 | 없음 | `policy`(등급 할인, 물량 할인, 재량 할인 한도, 배송비, 부가세, 유효기간, 여신·신규 규칙), `today` | — |
| `find_customer` | 요청 해석의 첫 단계 | `query` (상호·별칭·담당자·이메일) | `matches[]`(id, 등급, 여신 한도, 미수금, 사용 가능 여신, 결제 조건), `count` | 0건 → 미등록 거래처로 처리. 여러 건 → 고르지 말고 질문으로 남김 |
| `search_products` | 요청의 품목마다 | `query` (품목 표현) | `matches[]`(sku, 품목명, 분류, 단위, 단가, 판매 단위, 가용 재고, 일치 점수), `count` | 0건 → 취급하지 않는 품목. 지어내지 않음 |
| `check_stock` | 품목 코드 확정 후 | `items[{sku, qty}]` | 품목별 가용 재고(예약분 제외), 부족 수량, 입고 예정, 가장 빠른 출고일, 판매 단위 준수 여부 | 없는 코드 → `found: false` |
| `price_quote` | 수량·대체안을 비교할 때 (저장 안 함) | `customer_id`(또는 null), `lines[{sku, qty, ship_date?, substitute_for?, note?}]`, `extra_discount_pct?` | `calc`: 줄별 금액, 할인 내역, 공급가액, 배송비, 부가세, 합계, 여신 현황, 경고, 재입고 제안, 유효기한 | 없는 거래처 ID → 오류 |
| `get_run_state` | 이어하기, 단계 전환 전 | `run_id` | `state` 전체 | 없는 실행 → 오류 |
| `get_quote_draft` | 검증, 회신 작성, 승인 ② | `run_id`, `version?` | 요청 원문, 해석, 견적 초안(계산 결과·비고·견적서 본문), 발행 번호 | 초안 없음 → 오류 |
| `get_reply_draft` | 회신 검증, 승인 ③ | `run_id`, `version?` | 요청 원문, 회신 초안, 발행된 견적 | 초안 없음 → 오류 |
| `list_issued` | 발행·저장 직후 실제 결과 확인 | `run_id?` | 발행 견적 목록, 발송함 목록 | — |

## 초안·기록 도구 (실행 폴더 안에만 씀)

| 도구 | 언제 쓰나 | 입력 | 출력 | 서버가 거부하는 경우 |
|---|---|---|---|---|
| `start_run` | 새 요청을 받았을 때 한 번 | `request_text`(원문 그대로), `channel?`, `config_label?` | `run_id`, `phase`, `today` | 원문이 5자 미만 |
| `update_run_state` | 단계가 끝날 때마다 한 번 | `run_id`, `phase?`, `status?`, `counters_add?`, `note?` | 현재 단계·상태·횟수, **`limits_exceeded[]`** | 정의되지 않은 단계·상태 값 |
| `save_request_analysis` | 해석 확인을 마친 뒤 | `run_id`, `customer_id`(또는 null), `customer_note`, `lines[{requested_text, sku\|null, qty, confidence, reason}]`, `requested_delivery_date`, `other_requests[]`, `questions[]` | `saved`, `needs_human` | 카탈로그에 없는 거래처 ID·품목 코드 |
| `save_quote_draft` | 견적 초안을 만들 때 | `run_id`, `customer_id`, `lines[]`, `extra_discount_pct?`, `extra_discount_reason?`, `payment_note?`, `notes[]` | `version`, `target`, `calc`, **`blocking[]`**, **`needs_ack[]`** | 해석이 없음 / 해석과 다른 거래처 / 사유 없는 추가 할인 |
| `save_reply_draft` | 회신 초안을 만들 때 | `run_id`, `subject`, `body` | `version`, `target` | 견적이 아직 발행되지 않음 |
| `record_review` | 검증 응답을 받은 직후 | `run_id`, `target`(`quote:vN`\|`reply:vN`), `verdict`, `issues[]` | `recorded` | 지적이 있는데 `pass` |
| `record_approval` | 사용자의 답을 받은 직후 | `run_id`, `gate`, `decision`, `target?`, `acknowledged_flags[]?`, `user_words` | `recorded` | ②·③인데 `target`이 없음 |

금액 필드는 입력에 없다. `save_quote_draft`는 품목 코드와 수량만 받고 서버가 계산한 `calc`를 저장한다.

## 위험 도구 (사용자 확인 + 서버 조건)

`.claude/settings.json`의 `permissions.ask`에 등록돼 호출할 때마다 사용자에게 확인 창이 뜬다. 서브에이전트의 `tools`에는 없다.

| 도구 | 하는 일 | 서버가 요구하는 조건 (하나라도 빠지면 거부) |
|---|---|---|
| `issue_quote` | 견적 번호 부여(`Q-연도-일련번호`), 견적서 파일 생성, 재고 예약 | ① 그 버전에 검증 `pass` 기록 ② 그 버전에 대한 승인 ② 기록 ③ `block` 경고 없음 ④ `ack` 경고가 모두 승인 기록의 `acknowledged_flags`에 있음 ⑤ 발행 시점에 다시 계산한 합계가 승인한 금액과 같음 ⑥ 이 실행에서 아직 발행한 적 없음 |
| `save_to_outbox` | 회신 메일을 발송함(`data/outbox.jsonl`)에 저장. 실제 발송은 하지 않음 | ① 그 회신 버전에 검증 `pass` 기록 ② 승인 ③ 기록 ③ 이 실행에서 아직 저장한 적 없음. 수신 주소는 서버가 거래처 등록 메일에서 가져온다(모델이 입력하지 못함) |
| `cancel_quote` | 발행 견적 취소, 재고 예약 해제 (되돌리기) | 존재하는 견적 번호, 아직 취소되지 않음, 사유 필수 |

## 경고 코드

`price_quote`와 `save_quote_draft`가 계산 결과에 붙인다.

| 코드 | 심각도 | 뜻 | 처리 |
|---|---|---|---|
| `unknown_sku` | block | 카탈로그에 없는 품목 코드 | 고쳐야 저장·발행 가능 |
| `order_multiple` | block | 판매 단위(예: 10장 단위)에 맞지 않는 수량 | 수량 조정 |
| `ship_date_infeasible` | block | 출고일이 가장 빠른 출고 가능일보다 이름 | 출고일 조정 |
| `extra_discount_over` | block | 재량 할인이 한도(3%)를 넘음 | 할인율 조정 |
| `credit_exceeded` | ack | 미수금 + 이번 견적이 여신 한도를 넘음 | 사람이 확인하고 승인. 선입금 조건 안내 |
| `discount_over_policy` | ack | 총 할인율이 15%를 넘음 | 사람이 확인하고 승인 |
| `new_customer` | ack | 미등록 거래처 | 사람이 확인하고 승인. 사업자등록증·선입금 안내 |
| `stock_short` | info | 가용 재고 부족 | 비고에 분할 출고·대체 안내 |

## 계산 규칙 (`pricing.js`, `catalog/policy.json`)

- 할인율 = 등급 할인(A 10%, B 5%, C·미등록 0%) + 물량 할인(정가 합계 1,000만원 이상 5%, 500만원 이상 3%) + 재량 할인(최대 3%, 사유 필수)
- 공급가액 = 줄별 `반올림(정가 × (100 − 할인율) / 100)`의 합
- 배송비 = 공급가액 300만원 이상 무료, 미만 5만원
- 부가세 = `반올림((공급가액 + 배송비) × 10%)`
- 가장 빠른 출고일 = 재고가 있으면 오늘 + 2일, 입고 예정으로 채워지면 입고일 + 2일, 아니면 오늘 + 리드타임 + 2일
- 가용 재고 = 재고 − 취소되지 않은 발행 견적의 예약 수량
