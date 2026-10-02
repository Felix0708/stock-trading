# 🏛️ 증권사 Open API 공식 레퍼런스 및 가이드 정리

이 문서는 **한국투자증권 (KIS Developers)** 및 **키움증권 (Kiwoom REST API)**의 참고 링크와 현재 저장소의 API 사용 현황입니다. 2026-09-30 로컬 구현과 대조했습니다. 아래 표가 공식 최신 사양 전체의 검증이나 실제 계좌의 모든 API 지원을 증명하지는 않습니다.

- **한국투자증권 공식 GitHub**: [koreainvestment/open-trading-api](https://github.com/koreainvestment/open-trading-api)
- **한국투자증권 개발자 포털**: [apiportal.koreainvestment.com/intro](https://apiportal.koreainvestment.com/intro)
- **키움증권 REST API 개발자 가이드**: [openapi.kiwoom.com/guide/apiguide](https://openapi.kiwoom.com/guide/apiguide)

---

## 1. 한국투자증권 (KIS Developers)

### 1-1. 기본 환경 및 도메인
| 환경 | REST API 기본 URL | 포트 | 용도 |
|---|---|---|---|
| **실전투자 (Live)** | `https://openapi.koreainvestment.com:9443` | 9443 | 실계좌 주문 및 실제 자산 운용 |
| **모의투자 (Mock/VTS)** | `https://openapivts.koreainvestment.com:29443` | 29443 | 가상 모의투자 및 전략 테스트 |

### 1-2. 인증 및 토큰 관리
- **인증 방식**: OAuth 2.0 Client Credentials Flow
- **토큰 발급 엔드포인트**: `POST /oauth2/tokenP`
- **유효 기간**: 발급 시점부터 24시간
- **헤더 규격**:
  - `authorization`: `Bearer {access_token}`
  - `appkey`: 발급받은 App Key
  - `appsecret`: 발급받은 App Secret
  - `tr_id`: 거래 ID (Transaction ID)
  - `custtype`: 개인 `"P"`, 법인 `"B"`
  - `tr_cont`: 연속조회 키 (필요 시)

### 1-3. 주요 거래 ID (TR ID) 규격
KIS는 실전(`T`로 시작)과 모의(`V`로 시작)의 TR ID가 분리되어 있습니다.

#### [국내 주식]
| 기능 | 실전 TR ID | 모의 TR ID | 엔드포인트 |
|---|---|---|---|
| 현금 매수 주문 | `TTTC0012U` | `VTTC0012U` | `/uapi/domestic-stock/v1/trading/order-cash` |
| 현금 매도 주문 | `TTTC0011U` | `VTTC0011U` | `/uapi/domestic-stock/v1/trading/order-cash` |
| 국내 취소 | `TTTC0013U` | 현재 구현 미지원 | `/uapi/domestic-stock/v1/trading/order-rvsecncl` |
| 당일 체결/미체결 조회 | `TTTC0081R` | `VTTC0081R` | `/uapi/domestic-stock/v1/trading/inquire-daily-ccld` |
| 주식 잔고 조회 | `TTTC8434R` | `VTTC8434R` | `/uapi/domestic-stock/v1/trading/inquire-balance` |

#### [해외 주식 (미국)]
| 기능 | 실전 TR ID | 모의 TR ID | 엔드포인트 | 비고 |
|---|---|---|---|---|
| 해외주식 매수 주문 | `TTTT1002U` | `VTTT1002U` | `/uapi/overseas-stock/v1/trading/order` | 지정가 `00` |
| 해외주식 매도 주문 | `TTTT1006U` | `VTTT1006U` | `/uapi/overseas-stock/v1/trading/order` | 지정가 `00` |
| 해외주식 취소 주문 | `TTTT1004U` | `VTTT1004U` | `/uapi/overseas-stock/v1/trading/order-rvsecncl` | |
| **체결/미체결 내역 조회** | **`TTTS3035R`** | **`VTTS3035R`** | `/uapi/overseas-stock/v1/trading/inquire-ccnl` | 과거 및 당일 일별 체결 확인 |
| **현재 미체결 주문 조회** | **`TTTS3018R`** | **`VTTS3018R`** | `/uapi/overseas-stock/v1/trading/inquire-nccs` | 원장 상 미체결 잔량 확인 |
| 해외주식 잔고 조회 | `TTTS3012R` | `VTTS3012R` | `/uapi/overseas-stock/v1/trading/inquire-balance` | 보유 수량 및 평가액 |

### 1-4. 주요 운영 주의사항
1. **모의투자 서버 지연/타임아웃**:
   - 현재 클라이언트 기본 타임아웃은 모의 15초, 실계좌 5초이며 생성 시 재정의할 수 있습니다. 지연만으로 제공자의 자원 부족이나 주문 미접수를 단정하지 않습니다.
   - 조회의 제한적 재시도와 주문 접수 여부 불명 처리를 구별합니다. 주문 응답이 끊겼다고 무조건 재주문하지 않습니다.
2. **연속 조회 (`tr_cont`)**:
   - 응답 헤더 `tr_cont`가 `M/F`이면 응답 본문의 `ctx_area_fk100/200`, `ctx_area_nk100/200`과 요청 헤더 `tr_cont: N`을 사용해 계속 조회합니다. 연속키 누락·반복·페이지 한도 초과를 전체 조회 성공으로 처리하지 않습니다.

---

## 2. 키움증권 (Kiwoom REST API)

### 2-1. 기본 환경 및 인증
- **도메인**: `https://api.kiwoom.com`
- **인증 엔드포인트**: `POST /oauth2/token` (TR ID: `au10001`)
- **유효 기간**: 발급 시점부터 24시간
- **헤더 규격**:
  - `Authorization`: `Bearer {access_token}`
  - `api-id`: API 식별자 (`ka10076`, `ust21050` 등)
  - `Content-Type`: `application/json; charset=utf-8`

### 2-2. 주요 API ID 규격

#### [국내 주식]
| 기능 | API ID | 경로 | 비고 |
|---|---|---|---|
| 신규 주문 (매수/매도) | `kt10000` / `kt10001` | `/api/dostk/ordr` | |
| 주문 정정 / 취소 | `kt10002` / `kt10003` | `/api/dostk/ordr` | |
| 당일 체결/미체결 내역 | `ka10076` | `/api/dostk/acnt` | `stk_cd` 생략 시 전체 조회 가능 |
| 주식 계좌 잔고 | `kt00018` | `/api/dostk/acnt` | 현재 클라이언트 사용 API |

#### [해외 주식 (미국)]
| 기능 | API ID | 경로 | 비고 및 필수 파라미터 |
|---|---|---|---|
| 해외주식 매수 주문 | `ust20000` | `/api/us/ordr` | 거래소(`stex_tp`), 종목코드(`stk_cd`), 수량, 단가 |
| 해외주식 매도 주문 | `ust20001` | `/api/us/ordr` | 지정가 `00`, STOP 주문 `35` |
| 해외주식 취소 주문 | `ust20003` | `/api/us/ordr` | 원주문번호(`orig_ord_no`), 거래소, 종목코드 |
| **원장 미체결 내역 조회** | **`ust21050`** | `/api/us/acnt` | 현재 구현은 종목·거래소·날짜 생략도 허용. 날짜 생략은 당일 조회이며 과거 전체 미체결 부재의 증거가 아님 |
| **당일 주문체결 확인** | **`ust21510`** | `/api/us/acnt` | 당일 접수/체결/취소 상태 확인 |
| **일별 주문체결내역** | **`ust21150`** | `/api/us/acnt` | 날짜별(`ord_dt`) 과거 주문/체결 이력 확인 |
| 원장 잔고 확인 | `ust21070` | `/api/us/acnt` | 미국주식 보유 종목, 평가금액, 매입가 |
| 해외계좌 예수금 조회 | `ust21160` | `/api/us/acnt` | 결제예정 D+4 USD 예수금, 원화 예수금, 환율 |
| 미국주식 현재가 시세 | `usa20100` | `/api/us/mrkcond` | 실시간 현재가, 전일종가, 시/고/저가, 등락률 |

### 2-3. 주요 에러 코드 및 디버깅 가이드
- **`1517` (입력 값 오류)**:
  - *메시지*: `입력 값 형식이 올바르지 않습니다. 파라미터={param} 실패사유={reason}`
  - API별 실제 필드 오류를 확인합니다. 현재 `getUsOpenOrders`의 빈 종목 조회 경로와 실응답 사례가 있으므로 `ust21050`에 특정 종목이 무조건 필수라고 일반화하지 않습니다.
- **`429` (Too Many Requests)**:
  - 요청 제한 응답과 재시도 정책을 확인합니다. 고정된 1.1초 대기가 모든 제한을 해결한다고 가정하지 않습니다.
- **`500` (내부 서버 오류 / 통신 오류)**:
  - 상위 서비스 오류와 네트워크 전송 실패는 구별합니다. 상태 코드만으로 작업 시간이나 내부 원인을 단정하지 않습니다.

---

## 3. 우리 시스템 연동 매핑 현황

| 기능 모듈 | 구현 파일 | 연동 브로커 API | 안전 장치 및 정책 |
|---|---|---|---|
| **KIS 클라이언트** | [`kis-client.ts`](../src/brokers/kis-client.ts) | `tokenP`, `VTTS3035R`, `VTTS3018R`, `VTTT1002U` 등 | 모의 기본 15초 타임아웃, 토큰 로컬 캐싱, 요청 제한 대기 |
| **키움 클라이언트** | [`kiwoom-client.ts`](../src/brokers/kiwoom-client.ts) | `au10001`, `ust21050`, `ust21150`, `ust20000` 등 | API별 입력 검증, 모의 기본 10초 타임아웃, 명확한 빈 미체결 응답과 조회 실패 구별 |
| **주문 대조/복구** | [`account-executor.ts`](../src/executor/account-executor.ts) | `reconcilePendingBrokerOrders` | 증권사 증거 없이 취소·만료·체결로 단정하지 않음. 사용자 확인 종료는 별도 기록 |
