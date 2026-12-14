# 세일즈데스크 — 영업관리 업무 에이전트 하네스

거래처의 견적·주문 요청 한 건을 받아 **요청 해석 → 재고·단가 확인 → 견적 작성 → 검증 → 견적 발행 → 회신 메일 → 발송함 저장**까지 처리하는 Claude Code 하네스입니다. 금액은 코드가 계산하고, 세 지점에서 사람이 승인합니다.

AIFFEL 메인 퀘스트 5 "내 도메인에서 사용할 에이전틱 워크플로 서비스 만들기" 제출물입니다. 예시 회사 "핏서플라이"와 거래처·품목 데이터는 모두 가상입니다.

- 기획: [docs/PRD.md](docs/PRD.md)
- 실행 기록 화면(배포): https://kwkworks.github.io/salesdesk-harness/viewer/
- 실제 실행 기록과 화면 캡처: [docs/04_run_record.md](docs/04_run_record.md) — 사람이 승인하며 끝까지 간 실행 2회(두 번째는 승인 질문에서 멈췄다가 새 세션에서 이어함)
- 평가 결과: [eval/results.md](eval/results.md) — 시나리오 10건의 세팅 3개 비교(6/10 → 9/10 → 10/10), 동작 시험 5건(검증 불합격 → 되돌림, 한도 초과 중단 → 이어하기)

## 구성

```
CLAUDE.md                        하네스 규칙 (역할 제한, 승인 지점, 종료 조건)
.claude/
  agents/                        서브에이전트 4개 (name, description, model, tools)
    request-analyst.md           요청 해석
    quote-builder.md             견적 초안
    quote-checker.md             검증 (읽기 전용)
    reply-writer.md              회신 메일 초안
  skills/salesdesk/SKILL.md      오케스트레이터 (/salesdesk)
  settings.json                  권한(allow / ask / deny), 실행 기록 훅
.mcp.json                        MCP 서버 등록
mcp/salesdesk-server/            자체 MCP 서버 (도구 19개)
  index.js                       도구 정의, 조건 검사, 호출 기록
  pricing.js                     가격·재고·납기 계산 (서버와 채점기가 함께 씀)
  test.js                        동작 확인 50항목
catalog/                         기준 정보: 거래처 8, 품목 22, 가격 정책 (읽기 전용)
hooks/trace.mjs                  서브에이전트·승인 질문 기록, 서브에이전트별 토큰
docs/                            PRD, 팀 구성표, 단계 매트릭스, 도구 명세, 모델 근거, 화면 캡처
eval/                            평가 세트 10건, 세팅별 실행 기록, 결과표
scripts/                         평가 실행·채점, 동작 시험, 세션 비용 집계, 뷰어 빌드
viewer/                          실행 기록 화면 (정적 페이지)
runs/, data/                     실행 상태, 발행 견적·발송함 (MCP 도구만 씀)
```

| 문서 | 내용 |
|---|---|
| [docs/00_team_table.md](docs/00_team_table.md) | 에이전트별 역할, 모델, 도구, 쓰기 권한 |
| [docs/01_phase_matrix.md](docs/01_phase_matrix.md) | 단계별 입력·도구·산출물·전환 조건, 상태, 한도 |
| [docs/02_tools.md](docs/02_tools.md) | 도구 19개의 입출력, 실패 규칙, 위험 도구 조건, 계산 규칙 |
| [docs/03_model_rationale.md](docs/03_model_rationale.md) | 에이전트별 모델 선택 이유 |

## 실행 방법

필요한 것: Node.js 20 이상, Claude Code.

```bash
git clone https://github.com/kwkworks/salesdesk-harness.git
cd salesdesk-harness
npm install --prefix mcp/salesdesk-server
node mcp/salesdesk-server/test.js        # 50 passed 확인
claude                                    # 이 폴더에서 Claude Code 시작, MCP 서버 salesdesk 허용
```

Claude Code 안에서:

```
/salesdesk 크로스핏 한강 박 대표입니다. 남성용 20kg 바벨 10개, 범퍼 플레이트 100kg 세트 5세트, 에어 로잉머신 2대 견적 부탁드립니다.
```

진행 중 세 번 질문이 뜹니다: ① 요청 해석 확인 ② 견적 발행 ③ 발송함 저장. 중간에 멈췄다면 `/salesdesk resume <실행ID>`로 이어갑니다.

실행 기록 보기:

```bash
node scripts/build-viewer.mjs
node scripts/serve-viewer.mjs             # http://localhost:4173
```

평가:

```bash
node scripts/eval-run.mjs v1              # 10건을 평가 모드로 실행 (발행하지 않음)
node scripts/eval-score.mjs v1            # 기대값과 비교해 채점
node scripts/eval-extra.mjs x1            # 동작 시험 5건: 틀린 견적 심기, 한도 초과 중단 후 이어하기
```

## 배포 범위

URL로 배포한 것은 실행 기록 화면입니다. 실행 목록, 실행별 단계·토큰·비용·승인·도구 호출 기록, 발행 견적과 발송함, 평가 결과를 누구나 볼 수 있습니다.

에이전트 자체는 Claude Code 하네스라서 URL에서 돌지 않습니다. 저장소를 받아 Claude Code에서 `/salesdesk`로 실행하고, 승인도 그 화면에서 합니다. 실행 기록 화면은 실시간이 아니라 실행이 끝난 뒤 `node scripts/build-viewer.mjs`로 만든 자료를 보여줍니다.

## 안전장치

- **금액은 서버가 계산합니다.** 견적 도구에는 금액을 입력할 자리가 없습니다.
- **역할별 최소 권한.** 서브에이전트는 자기 단계의 도구만 갖고, 검증 담당은 읽기 전용입니다.
- **위험 도구(`issue_quote`, `save_to_outbox`, `cancel_quote`)는 이중으로 막습니다.** 호출마다 사용자 확인 창이 뜨고, 서버도 검증 합격·승인·경고 확인 기록이 없으면 거부합니다.
- **실제 메일은 보내지 않습니다.** 발송함 파일에 넣는 것까지입니다.
- **한도:** 서브에이전트 10회, 도구 호출 80회, 되돌림 각 2회.
