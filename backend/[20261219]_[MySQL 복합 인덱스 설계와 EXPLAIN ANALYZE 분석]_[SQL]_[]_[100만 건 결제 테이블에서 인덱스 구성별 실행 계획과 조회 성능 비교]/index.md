# MySQL 복합 인덱스 설계와 EXPLAIN ANALYZE 분석

결제 내역 조회 API처럼 `WHERE` 조건과 `ORDER BY ... LIMIT`이 함께 들어가는 쿼리는 데이터가 늘어날수록 응답 시간이 길어집니다. 같은 컬럼이라도 단일 인덱스로 두느냐, 복합 인덱스의 컬럼 순서를 어떻게 잡느냐에 따라 실행 계획과 스캔 행 수가 크게 달라집니다.

이 글은 로컬 MySQL 9.7.1(InnoDB) 환경에 100만 건의 결제 데이터를 넣고, 인덱스 구성 6가지를 바꿔가며 `EXPLAIN`과 `EXPLAIN ANALYZE` 결과를 비교한 내용을 정리합니다.

---

## 1. 대상 쿼리와 테스트 환경

비교에 사용한 쿼리는 특정 사용자(`user_id = 42`)의 승인 완료(`status = 'APPROVED'`) 결제 내역을 최신순(`created_at DESC`)으로 20건 조회하는 패턴입니다.

```sql
SELECT id, user_id, status, amount, created_at
FROM payments
WHERE user_id = 42 AND status = 'APPROVED'
ORDER BY created_at DESC
LIMIT 20;
```

### 테스트 환경

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS 26.7.3 / Apple M1 Pro / 메모리 16GB |
| **DB 엔진 및 버전** | MySQL 9.7.1 (Homebrew arm64, InnoDB) |
| **Buffer Pool 크기** | `innodb_buffer_pool_size = 256MB` (`268,435,456 bytes`) |
| **테스트 데이터** | `payments` 테이블 1,000,000건 (`user_id` 10,000명 분포, `status` 4종 분포, 조건 일치 22건) |

### 테이블 스키마 및 더미 데이터 생성

재현 가능한 분포를 만들기 위해 `WITH RECURSIVE` 교차 조인(`1,000 × 1,000`)과 고정 시드 `RAND()`를 사용해 100만 건을 생성했습니다. 적재 직후 `data_length`는 `53.59 MB`, 보조 인덱스 크기는 `0.00 MB`였습니다.

```sql
CREATE TABLE payments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    status VARCHAR(20) NOT NULL,
    amount INT NOT NULL,
    created_at DATETIME NOT NULL
) ENGINE=InnoDB;

SET SESSION cte_max_recursion_depth = 1000;

INSERT INTO payments (user_id, status, amount, created_at)
WITH RECURSIVE seq(n) AS (
    SELECT 1
    UNION ALL
    SELECT n + 1 FROM seq WHERE n < 1000
)
SELECT
    FLOOR(1 + RAND(100) * 10000) AS user_id,
    ELT(1 + FLOOR(RAND(200) * 4), 'READY', 'APPROVED', 'CANCELED', 'FAILED') AS status,
    FLOOR(1000 + RAND(300) * 100000) AS amount,
    TIMESTAMPADD(SECOND, FLOOR(RAND(400) * 31536000), '2026-01-01 00:00:00') AS created_at
FROM seq a
CROSS JOIN seq b;

ANALYZE TABLE payments;
```

---

## 2. 인덱스 구성별 실행 계획 비교

모든 단계는 인덱스 변경 직후 `ANALYZE TABLE payments;`로 통계 정보를 갱신한 뒤, Buffer Pool 워밍업 편차를 확인하기 위해 `EXPLAIN ANALYZE`를 2회 연속 실행했습니다.

### 2.1 한눈에 보는 비교 결과

| 인덱스 구성 | 실행 계획 핵심 연산 | 예측 `rows` | 실제 스캔 `rows` | 1회차 시간 | 2회차 시간 | 인덱스 크기 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| 없음 (PK만 존재) | `Table scan` + `Filter` + `Sort` | 996,426 | 1,000,000 | 224 ms | 224 ms | 0.00 MB |
| `(status)` | `Index lookup` + `Filter` + `Sort` | 498,803 | 249,935 | 217 ms | 216 ms | - |
| `(created_at, user_id, status)` | `Index scan (reverse)` + `Filter` | 20 | 865,600 | 1,406 ms | 1,382 ms | - |
| `(user_id)` | `Index lookup` + `Filter` + `Sort` | 88 | 88 | 0.204 ms | 0.093 ms | - |
| `(user_id, status, created_at DESC)` | `Index lookup` (`Sort` 제거) | 22 | 20 | 0.065 ms | 0.025 ms | 38.59 MB |
| `(user_id, status, created_at DESC, amount)` | `Covering index lookup` | 22 | 20 | 0.011 ms | 0.008 ms | 42.63 MB |

### 2.2 보조 인덱스 없음

```text
-- 보조 인덱스 없음 (2회차)
-> Limit: 20 row(s)  (cost=100500 rows=20) (actual time=224..224 rows=20 loops=1)
    -> Sort: payments.created_at DESC, limit input to 20 row(s) per chunk  (cost=100500 rows=996426) (actual time=224..224 rows=20 loops=1)
        -> Filter: ((payments.`status` = 'APPROVED') and (payments.user_id = 42))  (cost=100500 rows=996426) (actual time=0.549..224 rows=22 loops=1)
            -> Table scan on payments  (cost=100500 rows=996426) (actual time=0.145..173 rows=1e+6 loops=1)
```

100만 건 전체를 읽는 풀 테이블 스캔(`Table scan on payments`)이 발생했고, 조건에 맞는 22건을 걸러내 정렬하는 데 224 ms가 걸렸습니다.

### 2.3 카디널리티가 낮은 단일 인덱스 (`status`)

```sql
CREATE INDEX idx_status ON payments (status);
ANALYZE TABLE payments;
```

```text
-- idx_status 적용 (2회차)
-> Limit: 20 row(s)  (cost=7561 rows=20) (actual time=216..216 rows=20 loops=1)
    -> Sort: payments.created_at DESC, limit input to 20 row(s) per chunk  (cost=7561 rows=498803) (actual time=216..216 rows=20 loops=1)
        -> Filter: (payments.user_id = 42)  (cost=7561 rows=498803) (actual time=1.02..215 rows=22 loops=1)
            -> Index lookup on payments using idx_status (status = 'APPROVED')  (cost=7561 rows=498803) (actual time=0.968..210 rows=249935 loops=1)
```

인덱스를 사용했지만 실행 시간은 216 ms로 풀 테이블 스캔(224 ms)과 큰 차이가 없었습니다. `status`는 4개 값만 가지므로 `APPROVED` 조건만으로 전체의 약 25%인 249,935건이 매칭됩니다. 보조 인덱스에서 PK를 읽고 매 건마다 테이블 본문을 랜덤 액세스해야 하므로 이득이 거의 없습니다.

### 2.4 정렬 컬럼을 선두에 둔 복합 인덱스 (`created_at, user_id, status`)

```sql
CREATE INDEX idx_created_user_status ON payments (created_at, user_id, status);
ANALYZE TABLE payments;
```

`EXPLAIN`(실행 전 예측치)만 보면 비용이 매우 낮게 나옵니다.

```text
-- EXPLAIN (예측치)
-> Limit: 20 row(s)  (cost=2 rows=0.2)
    -> Filter: ((payments.`status` = 'APPROVED') and (payments.user_id = 42))  (cost=2 rows=0.2)
        -> Index scan on payments using idx_created_user_status (reverse)  (cost=2 rows=20)
```

옵티마이저는 인덱스를 역순으로 읽다가 20건을 금방 찾을 것으로 예상해 `cost=2, rows=20`으로 계산했습니다. 하지만 `EXPLAIN ANALYZE` 결과는 다릅니다.

```text
-- idx_created_user_status 적용 (2회차)
-> Limit: 20 row(s)  (cost=2 rows=0.2) (actual time=32.1..1382 rows=20 loops=1)
    -> Filter: ((payments.`status` = 'APPROVED') and (payments.user_id = 42))  (cost=2 rows=0.2) (actual time=32.1..1382 rows=20 loops=1)
        -> Index scan on payments using idx_created_user_status (reverse)  (cost=2 rows=20) (actual time=0.0375..1335 rows=865600 loops=1)
```

`user_id = 42 AND status = 'APPROVED'`에 해당하는 20건을 모을 때까지 최신 시각부터 865,600건을 역방향 스캔했습니다. 실행 시간은 1,382 ms로 인덱스 없는 풀 테이블 스캔(224 ms)보다 6배 이상 느렸습니다. `EXPLAIN` 예측치와 실제 실행 결과가 크게 어긋날 수 있다는 점을 확인하기 좋은 사례입니다.

### 2.5 카디널리티가 높은 단일 인덱스 (`user_id`)

```sql
CREATE INDEX idx_user_id ON payments (user_id);
ANALYZE TABLE payments;
```

```text
-- idx_user_id 적용 (2회차)
-> Limit: 20 row(s)  (cost=22.9 rows=20) (actual time=0.0917..0.0933 rows=20 loops=1)
    -> Sort: payments.created_at DESC, limit input to 20 row(s) per chunk  (cost=22.9 rows=88) (actual time=0.0917..0.0923 rows=20 loops=1)
        -> Filter: (payments.`status` = 'APPROVED')  (cost=22.9 rows=88) (actual time=0.0373..0.0879 rows=22 loops=1)
            -> Index lookup on payments using idx_user_id (user_id = 42)  (cost=22.9 rows=88) (actual time=0.0369..0.0832 rows=88 loops=1)
```

`user_id = 42`에 해당하는 88건만 읽으므로 실행 시간이 0.093 ms로 줄었습니다. 다만 `status = 'APPROVED'` 필터링과 `Sort` 단계는 남아 있습니다. 현재 데이터에서는 유저당 평균 100건이라 부담이 작지만, 결제 건수가 수만 건 이상 쌓이는 계정이 있으면 매 조회마다 그 건수를 읽고 정렬해야 합니다.

### 2.6 동등 조건 선두 + 정렬 컬럼 후미 (`user_id, status, created_at DESC`)

```sql
CREATE INDEX idx_user_status_created ON payments (user_id, status, created_at DESC);
ANALYZE TABLE payments;
```

```text
-- idx_user_status_created 적용 (2회차)
-> Limit: 20 row(s)  (cost=7.7 rows=20) (actual time=0.0227..0.0247 rows=20 loops=1)
    -> Index lookup on payments using idx_user_status_created (user_id = 42, status = 'APPROVED')  (cost=7.7 rows=22) (actual time=0.0226..0.0238 rows=20 loops=1)
```

실행 계획에서 `Filter`와 `Sort` 노드가 사라졌습니다. 일치하는 전체 22건을 다 읽지 않고 인덱스 순서대로 상위 20건만 읽고 탐색을 끝냅니다. `user_id`를 `status`보다 앞에 두었기 때문에 `WHERE user_id = ?` 단독 조회에서도 같은 인덱스를 재사용할 수 있습니다.

### 2.7 커버링 인덱스 (`user_id, status, created_at DESC, amount`)

대상 쿼리의 `SELECT` 절은 `id, user_id, status, amount, created_at` 5개 컬럼입니다. InnoDB 보조 인덱스의 리프 노드에는 PK(`id`)가 자동으로 포함되므로, `amount` 컬럼 하나만 인덱스 끝에 추가하면 테이블 본문에 접근하지 않고 인덱스만으로 결과를 반환할 수 있습니다.

```sql
CREATE INDEX idx_user_status_created_amount ON payments (user_id, status, created_at DESC, amount);
ANALYZE TABLE payments;
```

```text
-- idx_user_status_created_amount 적용 (2회차)
-> Limit: 20 row(s)  (cost=3.47 rows=20) (actual time=0.00642..0.00833 rows=20 loops=1)
    -> Covering index lookup on payments using idx_user_status_created_amount (user_id = 42, status = 'APPROVED')  (cost=3.47 rows=22) (actual time=0.00633..0.00762 rows=20 loops=1)
```

`Index lookup`이 `Covering index lookup`으로 바뀌고 테이블 랜덤 액세스가 제거되면서 실행 시간은 0.008 ms가 되었습니다.

---

## 3. 복합 인덱스 컬럼 순서 정리

InnoDB의 B-Tree 복합 인덱스는 선두 컬럼부터 순차적으로 정렬됩니다. 그래서 일반적으로 `WHERE`의 동등 조건(`=`) 컬럼을 앞에 두고, 정렬(`ORDER BY`)이나 범위 조건 컬럼을 뒤에 배치합니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="mysql-index-order-title mysql-index-order-desc" viewBox="0 0 960 240" xmlns="http://www.w3.org/2000/svg">
  <title id="mysql-index-order-title">MySQL 복합 인덱스 컬럼 순서에 따른 탐색 범위 비교</title>
  <desc id="mysql-index-order-desc">created_at 선두 인덱스는 865600건을 역방향 스캔하지만 user_id와 status를 선두에 둔 복합 인덱스는 정렬 없이 20건만 즉시 조회하고 커버링 인덱스는 테이블 랜덤 액세스까지 제거하는 구조</desc>
  <defs>
    <marker id="arr-idx-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-idx-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="240" fill="#f5f5f5" rx="8"/>

  <!-- Top Row: Wrong Order -->
  <rect x="40" y="28" width="248" height="76" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="164" y="58" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">정렬 컬럼 선두</text>
  <text x="164" y="80" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">(created_at, user_id, status)</text>

  <line x1="288" y1="66" x2="360" y2="66" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-idx-muted)"/>

  <rect x="360" y="28" width="560" height="76" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="640" y="56" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">최신 시각부터 조건 일치 20건까지 역방향 스캔</text>
  <text x="640" y="80" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Index scan (reverse) -&gt; 865,600 rows scanned -&gt; 1,382 ms</text>

  <!-- Bottom Row: Optimal Order + Covering -->
  <rect x="40" y="132" width="248" height="80" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="164" y="160" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">동등 조건 선두 -&gt; 정렬</text>
  <text x="164" y="180" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">(user_id, status, created_at DESC)</text>
  <text x="164" y="198" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#2d3142">+ amount (Covering)</text>

  <line x1="288" y1="172" x2="360" y2="172" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-idx-accent)"/>

  <rect x="360" y="132" width="256" height="80" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="488" y="160" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">B-Tree 즉시 위치 탐색</text>
  <text x="488" y="182" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">user_id=42, status=APPROVED</text>
  <text x="488" y="200" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#2d3142">정렬 없이 20행만 읽고 중단</text>

  <line x1="616" y1="172" x2="672" y2="172" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-idx-accent)"/>

  <rect x="672" y="132" width="248" height="80" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="796" y="160" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">2회차 실행 시간</text>
  <text x="796" y="182" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">복합 인덱스: 0.025 ms (20 rows)</text>
  <text x="796" y="200" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">커버링 인덱스: 0.008 ms (0 table lookup)</text>
</svg>
</div>

`EXPLAIN ANALYZE`를 읽을 때 확인한 기준은 두 가지입니다.

- **예측치(`cost`, `rows`)와 실제값(`actual time`, `rows`) 구분**: `(created_at, user_id, status)` 사례처럼 `EXPLAIN`은 `cost=2, rows=20`으로 보이지만 실제로는 865,600건을 읽는 경우가 있습니다. 느린 쿼리는 `EXPLAIN ANALYZE`로 실제 스캔 행 수를 확인해야 합니다.
- **가장 안쪽 노드부터 읽기**: 트리 출력에서 가장 깊게 들여쓰기된 노드가 스토리지 엔진에서 데이터를 꺼내는 출발점입니다. 여기서 `Table scan`이나 과도한 `rows`가 보이면 상위 노드가 가벼워도 전체 시간은 줄지 않습니다.

---

## 4. 트레이드오프와 운영 시 고려사항

- **인덱스 저장 공간과 Buffer Pool 점유**: `payments` 데이터 본문은 `53.59 MB`인데, `(user_id, status, created_at DESC)` 하나만 추가해도 `index_length`가 `38.59 MB`가 됩니다. 커버링 인덱스(`amount` 포함)는 `42.63 MB`로 본문 크기의 약 80%입니다. 보조 인덱스를 무분별하게 추가하면 디스크와 Buffer Pool 메모리를 함께 소비합니다.
- **쓰기(`INSERT`/`UPDATE`) 비용 증가**: `amount`처럼 값이 바뀔 수 있는 컬럼을 인덱스에 넣으면 갱신할 때마다 인덱스 수정 비용이 따라옵니다. 커버링 인덱스는 호출 빈도가 높은 핵심 조회 쿼리에만 선별적으로 쓰는 편이 낫습니다.
- **선두 컬럼 재사용성**: `(user_id, status, created_at DESC)` 인덱스는 `WHERE user_id = ?`나 `WHERE user_id = ? AND status = ?` 조건에도 사용할 수 있지만, `WHERE status = ?` 단독 조회에는 사용할 수 없습니다.
- **메모리 상주 조건**: 이번 비교는 `256 MB` Buffer Pool 안에 100만 건 테이블(`53.59 MB`)과 인덱스가 모두 올라가는 조건에서 실행했습니다. 데이터가 Buffer Pool보다 커져 디스크 I/O가 섞이면 풀 스캔이나 랜덤 액세스의 지연 폭은 더 커집니다.
