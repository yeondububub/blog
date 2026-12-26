# MySQL 커버링 인덱스 원리와 성능 비교

앞선 글들에서 복합 인덱스의 컬럼 순서와 페이징 전략을 다뤘습니다. 다만 인덱스를 잘 타더라도 `SELECT` 절에 인덱스에 없는 컬럼이 포함되어 있으면, MySQL은 보조 인덱스에서 PK를 찾은 뒤 매 행마다 테이블 본문(클러스터드 인덱스)을 다시 찾아가야 합니다. **커버링 인덱스(Covering Index)**는 쿼리에 필요한 모든 컬럼을 인덱스 안에 포함시켜 이 테이블 접근 단계를 없애는 기법입니다.

이 글은 로컬 MySQL 9.7.1(InnoDB) 환경의 100만 건 `orders` 테이블에서 일반 복합 인덱스와 커버링 인덱스의 실행 계획, 조회 시간, 인덱스 크기를 비교한 내용을 정리합니다.

---

## 1. 커버링 인덱스란 무엇인가

InnoDB의 보조 인덱스(Secondary Index) 리프 노드에는 **인덱스 컬럼 값과 함께 PK(클러스터드 인덱스 키)**가 자동으로 저장됩니다. 쿼리가 참조하는 모든 컬럼(`SELECT`, `WHERE`, `ORDER BY`, `GROUP BY`)이 이 범위 안에 들어오면, MySQL은 테이블 본문을 읽지 않고 인덱스만으로 결과를 반환합니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="covering-idx-title covering-idx-desc" viewBox="0 0 960 220" xmlns="http://www.w3.org/2000/svg">
  <title id="covering-idx-title">일반 보조 인덱스와 커버링 인덱스 조회 경로 비교</title>
  <desc id="covering-idx-desc">일반 보조 인덱스는 PK를 읽은 뒤 클러스터드 인덱스를 다시 방문하지만 커버링 인덱스는 보조 인덱스 리프 노드에서 바로 결과를 반환하는 구조</desc>
  <defs>
    <marker id="arr-cov-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-cov-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="220" fill="#f5f5f5" rx="8"/>

  <!-- Top row: Non-covering -->
  <rect x="40" y="28" width="248" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="164" y="56" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">일반 보조 인덱스</text>
  <text x="164" y="78" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">(customer_id, order_date) + PK(id)</text>

  <line x1="288" y1="64" x2="348" y2="64" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-cov-muted)"/>

  <rect x="348" y="28" width="300" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="498" y="56" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">클러스터드 인덱스 랜덤 액세스</text>
  <text x="498" y="78" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">total_amount 조회를 위해 테이블 본문 방문</text>

  <line x1="648" y1="64" x2="708" y2="64" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-cov-muted)"/>

  <rect x="708" y="28" width="212" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="814" y="56" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">결과 반환</text>
  <text x="814" y="78" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Index lookup / range scan</text>

  <!-- Bottom row: Covering -->
  <rect x="40" y="122" width="340" height="72" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="210" y="150" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">커버링 인덱스</text>
  <text x="210" y="172" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">(customer_id, order_date, total_amount) + PK(id)</text>

  <line x1="380" y1="158" x2="708" y2="158" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-cov-accent)"/>
  <rect x="456" y="136" width="176" height="20" rx="2" fill="#f5f5f5"/>
  <text x="544" y="150" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">테이블 본문 접근 생략</text>

  <rect x="708" y="122" width="212" height="72" rx="6" fill="#ffffff" stroke="#bf4520" stroke-width="1.75"/>
  <text x="814" y="150" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">결과 반환</text>
  <text x="814" y="172" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#2d3142">Covering index lookup</text>
</svg>
</div>

### 언제 적용하면 효과가 큰가

- **조회 컬럼이 몇 개로 고정된 경우**: 목록 조회나 집계처럼 소수의 컬럼만 반복해서 읽을 때 테이블 본문 랜덤 액세스를 제거합니다.
- **읽은 행 수가 많을 때**: `LIMIT 10`처럼 10건만 읽을 때보다 수만~수십만 건을 집계(`SUM`, `COUNT`)하거나 `Deferred Join` 서브쿼리로 대량 `OFFSET`을 건너뛸 때 체감 차이가 큽니다.
- **조인 연산 비용을 줄여야 할 때**: 조인에 필요한 키와 필터 컬럼을 인덱스에 두면 내부 테이블 조회 비용을 줄일 수 있습니다.

---

## 2. 테스트 환경과 `orders` 스키마

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS 26.7.3 / Apple M1 Pro / 메모리 16GB |
| **DB 엔진 및 버전** | MySQL 9.7.1 (Homebrew arm64, InnoDB) |
| **Buffer Pool 크기** | `innodb_buffer_pool_size = 256MB` |
| **테스트 데이터** | `orders` 1,000,000건 (`customer_id` 5,000명, 고객당 평균 200건, `customer_id = 42`는 213건) |
| **테이블 크기** | `data_length` `35.56 MB` |

```sql
CREATE TABLE orders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    customer_id INT NOT NULL,
    order_date DATE NOT NULL,
    total_amount DECIMAL(10, 2) NOT NULL
) ENGINE=InnoDB;

SET SESSION cte_max_recursion_depth = 1000;

INSERT INTO orders (customer_id, order_date, total_amount)
WITH RECURSIVE seq(n) AS (
    SELECT 1
    UNION ALL
    SELECT n + 1 FROM seq WHERE n < 1000
)
SELECT
    FLOOR(1 + RAND(11) * 5000) AS customer_id,
    DATE_ADD('2022-01-01', INTERVAL FLOOR(RAND(22) * 1460) DAY) AS order_date,
    ROUND(1000 + RAND(33) * 99000, 2) AS total_amount
FROM seq a
CROSS JOIN seq b;

ANALYZE TABLE orders;
```

두 가지 인덱스를 차례로 만들어 비교했습니다.

```sql
-- 일반 복합 인덱스 (total_amount 미포함)
CREATE INDEX idx_customer_order_date ON orders (customer_id, order_date);

-- 커버링 인덱스 (id는 InnoDB 보조 인덱스 리프 노드에 자동 포함)
CREATE INDEX idx_covering ON orders (customer_id, order_date, total_amount);
```

| 인덱스 | `data_length` | `index_length` |
| :--- | ---: | ---: |
| 없음 (PK만 존재) | 35.56 MB | 0.00 MB |
| `(customer_id, order_date)` | 35.56 MB | 18.55 MB |
| `(customer_id, order_date, total_amount)` | 35.56 MB | 24.56 MB (+6.01 MB) |

---

## 3. 쿼리별 실행 계획과 성능 비교

각 쿼리는 Buffer Pool 워밍업 편차를 확인하기 위해 `EXPLAIN ANALYZE`를 2회 연속 실행했고, 아래 수치는 2회차 기준입니다.

### 한눈에 보는 비교 결과

| 쿼리 유형 | 보조 인덱스 없음 | 일반 복합 인덱스 | 커버링 인덱스 |
| :--- | ---: | ---: | ---: |
| **최근 주문 10건** (`LIMIT 10`) | 148 ms | 0.188 ms | **0.040 ms** |
| **고객 구간 합계** (`BETWEEN 1 AND 500`, 99,836건) | - | 124 ms | **20.7 ms** |
| **기간별 매출 합계** (`order_date >= '2025-01-01'`, 249,303건) | - | 214 ms | **61.8 ms** |

### 3.1 특정 고객의 최근 주문 10건 (`SELECT * ... LIMIT 10`)

```sql
SELECT *
FROM orders
WHERE customer_id = 42
ORDER BY order_date DESC
LIMIT 10;
```

```text
-- 1. 보조 인덱스 없음 (2회차)
-> Limit: 10 row(s)  (cost=100405 rows=10) (actual time=148..148 rows=10 loops=1)
    -> Sort: orders.order_date DESC, limit input to 10 row(s) per chunk  (cost=100405 rows=998360) (actual time=148..148 rows=10 loops=1)
        -> Filter: (orders.customer_id = 42)  (cost=100405 rows=998360) (actual time=0.742..148 rows=213 loops=1)
            -> Table scan on orders  (cost=100405 rows=998360) (actual time=0.644..127 rows=1e+6 loops=1)

-- 2. 일반 복합 인덱스 idx_customer_order_date (2회차)
-> Limit: 10 row(s)  (cost=74.5 rows=10) (actual time=0.187..0.188 rows=10 loops=1)
    -> Index lookup on orders using idx_customer_order_date (customer_id = 42) (reverse)  (cost=74.5 rows=213) (actual time=0.187..0.188 rows=10 loops=1)

-- 3. 커버링 인덱스 idx_covering (2회차)
-> Limit: 10 row(s)  (cost=22.7 rows=10) (actual time=0.0389..0.0402 rows=10 loops=1)
    -> Covering index lookup on orders using idx_covering (customer_id = 42) (reverse)  (cost=22.7 rows=213) (actual time=0.0387..0.0395 rows=10 loops=1)
```

`total_amount` 하나가 인덱스에 추가되면서 `Index lookup`이 `Covering index lookup`으로 바뀌고, 10건에 대한 테이블 본문 접근이 사라져 `0.188 ms → 0.040 ms`로 줄었습니다.

### 3.2 대량 범위 집계 (`customer_id BETWEEN 1 AND 500`)

읽어야 하는 행 수가 커지면 테이블 랜덤 액세스 유무의 차이가 훨씬 크게 벌어집니다.

```sql
SELECT customer_id, SUM(total_amount)
FROM orders
WHERE customer_id BETWEEN 1 AND 500
GROUP BY customer_id;
```

```text
-- 일반 복합 인덱스 idx_customer_order_date (2회차)
-> Group aggregate: sum(orders.total_amount)  (cost=140043 rows=4983) (actual time=9.94..124 rows=500 loops=1)
    -> Index range scan on orders using idx_customer_order_date over (1 <= customer_id <= 500)
       (cost=92619 rows=205820) (actual time=9.92..120 rows=99836 loops=1)

-- 커버링 인덱스 idx_covering (2회차)
-> Group aggregate: sum(orders.total_amount)  (cost=87509 rows=4902) (actual time=0.608..20.7 rows=500 loops=1)
    -> Filter: (orders.customer_id between 1 and 500)  (cost=40874 rows=202394) (actual time=0.581..16.6 rows=99836 loops=1)
        -> Covering index range scan on orders using idx_covering over (1 <= customer_id <= 500)
           (cost=40874 rows=202394) (actual time=0.581..12.7 rows=99836 loops=1)
```

99,836건을 읽고 집계할 때 일반 복합 인덱스는 `total_amount`를 얻기 위해 약 10만 번 테이블 본문을 조회해야 하므로 **124 ms**가 걸렸습니다. 반면 커버링 인덱스는 인덱스 안에서 바로 값을 꺼내므로 **20.7 ms**(약 6배 단축)로 끝났습니다.

### 3.3 선두 컬럼이 조건에 없는 기간 집계

```sql
SELECT SUM(total_amount)
FROM orders
WHERE order_date >= '2025-01-01';
```

```text
-- 일반 복합 인덱스만 있을 때 (2회차) -> Table scan
-> Aggregate: sum(orders.total_amount)  (cost=177076 rows=1) (actual time=214..214 rows=1 loops=1)
    -> Filter: (orders.order_date >= DATE'2025-01-01')  (cost=100405 rows=332753) (actual time=0.471..197 rows=249303 loops=1)
        -> Table scan on orders  (cost=100405 rows=998360) (actual time=0.47..163 rows=1e+6 loops=1)

-- 커버링 인덱스 idx_covering (2회차) -> Covering index skip scan
-> Aggregate: sum(orders.total_amount)  (cost=170315 rows=1) (actual time=61.8..61.8 rows=1 loops=1)
    -> Filter: (orders.order_date >= DATE'2025-01-01')  (cost=93644 rows=332753) (actual time=0.00912..52.8 rows=249303 loops=1)
        -> Covering index skip scan on orders using idx_covering over '2025-01-01' <= order_date
           (cost=93644 rows=332753) (actual time=0.00892..43.5 rows=249303 loops=1)
```

선두 컬럼(`customer_id`)이 `WHERE` 절에 없어도 옵티마이저가 `Covering index skip scan`을 선택해 100만 건 테이블 스캔(**214 ms**) 대신 필요한 범위만 읽어 **61.8 ms**로 줄였습니다.

---

## 4. 적용 시 고려사항

- **인덱스 크기 증가**: 이번 예제에서는 `total_amount`(`DECIMAL(10, 2)`) 하나를 추가하자 `index_length`가 `18.55 MB → 24.56 MB`로 늘었습니다. `VARCHAR(255)`나 `TEXT`처럼 큰 컬럼을 넣으면 인덱스 페이지 하나에 들어가는 행 수가 크게 줄어 디스크와 Buffer Pool 메모리를 함께 소비합니다.
- **쓰기(`INSERT`/`UPDATE`) 비용**: 인덱스에 포함된 컬럼이 자주 수정되면 B-Tree 갱신 비용이 추가됩니다. 금액이나 상태처럼 변경이 잦은 컬럼은 읽기 이득이 확실한 핵심 쿼리에만 선별적으로 포함해야 합니다.
- **`SELECT *` 습관 주의**: 테이블에 컬럼이 하나만 추가되어도 `SELECT *` 쿼리는 즉시 커버링 인덱스 조건에서 벗어납니다. 커버링 인덱스를 의도한 쿼리는 필요한 컬럼만 명시적으로 나열하는 편이 안전합니다.
