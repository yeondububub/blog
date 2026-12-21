# MySQL Offset과 Cursor(No-Offset) 페이징 비교

이전 글에서 복합 인덱스로 `WHERE` 조건과 `ORDER BY` 정렬을 최적화하는 방법을 다뤘습니다. 다만 인덱스가 잘 걸려 있어도 `LIMIT ... OFFSET` 방식으로 뒤쪽 페이지를 조회하면 응답 시간이 다시 길어집니다. MySQL이 `OFFSET`만큼의 행을 실제로 읽고 버린 뒤에야 요청한 20건을 반환하기 때문입니다.

이 글은 로컬 MySQL 9.7.1(InnoDB) 환경의 100만 건 `payments` 테이블에서 `Offset` 페이징, `Deferred Join`(커버링 서브쿼리), `Cursor`(No-Offset) 페이징의 실행 계획과 조회 시간을 비교한 결과를 정리합니다.

---

## 1. 테스트 환경과 스키마

전체 100만 건 중 `status = 'APPROVED'` 데이터(약 25만 건)를 최신순(`created_at DESC, id DESC`)으로 20건씩 조회하는 상황을 기준으로 삼았습니다.

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS 26.7.3 / Apple M1 Pro / 메모리 16GB |
| **DB 엔진 및 버전** | MySQL 9.7.1 (Homebrew arm64, InnoDB) |
| **Buffer Pool 크기** | `innodb_buffer_pool_size = 256MB` (`268,435,456 bytes`) |
| **테스트 데이터** | `payments` 테이블 1,000,000건 (`APPROVED` 249,935건) |
| **테이블 / 인덱스 크기** | `data_length` `53.59 MB`, `index_length` `29.58 MB` |

```sql
CREATE TABLE payments (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    status VARCHAR(20) NOT NULL,
    amount INT NOT NULL,
    created_at DATETIME NOT NULL
) ENGINE=InnoDB;

CREATE INDEX idx_status_created_id
ON payments (status, created_at DESC, id DESC);
```

같은 `created_at` 값을 가진 결제 건이 겹칠 수 있으므로 정렬 기준과 커서 조건에는 유니크 키인 `id`를 함께 포함했습니다. 더미 데이터는 이전 글과 동일하게 `WITH RECURSIVE`(`1,000 × 1,000`) 교차 조인으로 생성했고, 각 쿼리는 Buffer Pool 워밍업 편차를 확인하기 위해 `EXPLAIN ANALYZE`를 2회 연속 실행했습니다.

---

## 2. 한눈에 보는 비교 결과 (2회차 기준)

| 방식 | 페이지 위치 (기준) | 실행 계획 핵심 연산 | 실제 스캔 행 수 | 1회차 시간 | 2회차 시간 |
| :--- | :--- | :--- | ---: | ---: | ---: |
| **Offset** | `OFFSET 0` | `Index lookup` | 20 | 2.02 ms | 1.25 ms |
| **Offset** | `OFFSET 1,000` | `Index lookup` | 1,020 | 1.29 ms | 1.43 ms |
| **Offset** | `OFFSET 100,000` | `Index lookup` | 100,020 | 161 ms | 157 ms |
| **Offset** | `OFFSET 200,000` | `Index lookup` | 200,020 | 389 ms | 423 ms |
| **Deferred Join** | `OFFSET 200,000` | `Covering index lookup` + PK 조인 20회 | 200,020 (인덱스만) | 42.3 ms | 45.7 ms |
| **Cursor (`OR` 조건)** | 1,000번째 이후 | `Index range scan` | 20 | 2.28 ms | 1.57 ms |
| **Cursor (`OR` 조건)** | 100,000번째 이후 | `Index range scan` | 20 | 2.23 ms | 1.45 ms |
| **Cursor (`OR` 조건)** | 200,000번째 이후 | `Index range scan` | 20 | 2.06 ms | 1.49 ms |
| **Cursor (튜플 비교)** | 200,000번째 이후 | `Index lookup` + `Filter` | 200,020 | 341 ms | 356 ms |

<div class="diagram-container">
<svg role="img" aria-labelledby="paging-compare-title paging-compare-desc" viewBox="0 0 960 220" xmlns="http://www.w3.org/2000/svg">
  <title id="paging-compare-title">Offset 페이징과 Cursor 페이징의 탐색 범위 비교</title>
  <desc id="paging-compare-desc">OFFSET 200000은 앞에서부터 200020건을 읽어 버린 뒤 20건을 반환하고 Cursor 페이징은 B-Tree 인덱스에서 기준점 이후 20건만 즉시 조회하는 흐름</desc>
  <defs>
    <marker id="arr-pg-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-pg-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="220" fill="#f5f5f5" rx="8"/>

  <!-- Top row: OFFSET -->
  <rect x="40" y="28" width="184" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="132" y="58" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">OFFSET 200,000</text>
  <text x="132" y="78" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">LIMIT 20 OFFSET 200000</text>

  <line x1="224" y1="64" x2="276" y2="64" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-pg-muted)"/>

  <rect x="276" y="28" width="380" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="466" y="56" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">앞에서부터 200,000건 스캔 후 폐기</text>
  <text x="466" y="78" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">rows=200,020 (테이블 본문 랜덤 액세스 반복)</text>

  <line x1="656" y1="64" x2="708" y2="64" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-pg-muted)"/>

  <rect x="708" y="28" width="212" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="814" y="58" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">20건 반환</text>
  <text x="814" y="78" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">423 ms (2회차)</text>

  <!-- Bottom row: Cursor -->
  <rect x="40" y="122" width="184" height="72" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="132" y="152" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">Cursor (No-Offset)</text>
  <text x="132" y="172" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">(created_at, id) 기준점</text>

  <line x1="224" y1="158" x2="276" y2="158" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-pg-accent)"/>

  <rect x="276" y="122" width="380" height="72" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="466" y="150" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">B-Tree 인덱스에서 기준 위치로 즉시 이동</text>
  <text x="466" y="172" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">Index range scan -&gt; rows=20 (위치 무관 일정)</text>

  <line x1="656" y1="158" x2="708" y2="158" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-pg-accent)"/>

  <rect x="708" y="122" width="212" height="72" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="814" y="152" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">20건 반환</text>
  <text x="814" y="172" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">1.49 ms (2회차)</text>
</svg>
</div>

---

## 3. 방식별 실행 계획 상세

### 3.1 Offset 페이징

```sql
SELECT id, user_id, status, amount, created_at
FROM payments
WHERE status = 'APPROVED'
ORDER BY created_at DESC, id DESC
LIMIT 20 OFFSET 200000;
```

```text
-- OFFSET 0 (2회차)
-> Limit: 20 row(s)  (cost=52411 rows=20) (actual time=1.24..1.25 rows=20 loops=1)
    -> Index lookup on payments using idx_status_created_id (status = 'APPROVED')  (cost=52411 rows=498381) (actual time=1.24..1.24 rows=20 loops=1)

-- OFFSET 100000 (2회차)
-> Limit/Offset: 20/100000 row(s)  (cost=52411 rows=20) (actual time=157..157 rows=20 loops=1)
    -> Index lookup on payments using idx_status_created_id (status = 'APPROVED')  (cost=52411 rows=498381) (actual time=1.85..155 rows=100020 loops=1)

-- OFFSET 200000 (2회차)
-> Limit/Offset: 20/200000 row(s)  (cost=52411 rows=20) (actual time=423..423 rows=20 loops=1)
    -> Index lookup on payments using idx_status_created_id (status = 'APPROVED')  (cost=52411 rows=498381) (actual time=4.68..418 rows=200020 loops=1)
```

`OFFSET 0`에서는 20건만 읽고 끝나지만(1.25 ms), `OFFSET 200000`에서는 실제로 **200,020건**을 읽고 앞의 20만 건을 버립니다(423 ms). `SELECT` 절에 인덱스에 없는 컬럼(`user_id`, `amount`)이 포함되어 있기 때문에 버려지는 20만 건에 대해서도 매번 테이블 본문(클러스터드 인덱스) 랜덤 액세스가 발생합니다.

### 3.2 Deferred Join (페이지 번호 이동이 필요한 경우의 절충안)

관리자 화면처럼 임의의 페이지 번호(예: 10,001페이지)로 바로 점프해야 해서 Cursor 방식으로 바꾸기 어렵다면, 서브쿼리에서 커버링 인덱스로 `id` 20개만 먼저 고른 뒤 본 테이블과 조인하는 방식을 쓸 수 있습니다.

```sql
SELECT p.id, p.user_id, p.status, p.amount, p.created_at
FROM (
    SELECT id
    FROM payments
    WHERE status = 'APPROVED'
    ORDER BY created_at DESC, id DESC
    LIMIT 20 OFFSET 200000
) t
JOIN payments p ON p.id = t.id
ORDER BY p.created_at DESC, p.id DESC;
```

```text
-- OFFSET 200000 Deferred Join (2회차)
-> Sort: p.created_at DESC, p.id DESC  (actual time=45.7..45.7 rows=20 loops=1)
    -> Stream results  (cost=106080 rows=20) (actual time=45.6..45.6 rows=20 loops=1)
        -> Nested loop inner join  (cost=106080 rows=20) (actual time=45.6..45.6 rows=20 loops=1)
            -> Table scan on t  (cost=56071..56073 rows=20) (actual time=45.6..45.6 rows=20 loops=1)
                -> Materialize  (cost=56071..56071 rows=20) (actual time=45.6..45.6 rows=20 loops=1)
                    -> Limit/Offset: 20/200000 row(s)  (cost=56066 rows=20) (actual time=45.6..45.6 rows=20 loops=1)
                        -> Covering index lookup on payments using idx_status_created_id (status = 'APPROVED')  (cost=56066 rows=498381) (actual time=0.163..41.8 rows=200020 loops=1)
            -> Single-row index lookup on p using PRIMARY (id = t.id)  (cost=0.25 rows=1) (actual time=0.00276..0.00278 rows=1 loops=20)
```

여전히 인덱스에서 200,020건을 읽지만, `Covering index lookup`으로 동작해 버려지는 20만 건에 대한 테이블 랜덤 액세스가 사라집니다. 본 테이블 조회는 최종 20건(`loops=20`)으로 줄어들어 `OFFSET 200000` 시간이 **423 ms → 45.7 ms**로 줄었습니다.

### 3.3 Cursor (No-Offset) 페이징

이전 페이지 마지막 행의 `(created_at, id)` 값을 커서로 받아 `WHERE` 절에서 그 다음 위치부터 바로 조회합니다. (비교 시 200,000번째 위치의 기준점은 `2026-03-15 07:53:50`, `id = 877438`이었습니다.)

```sql
SELECT id, user_id, status, amount, created_at
FROM payments
WHERE status = 'APPROVED'
  AND (created_at < @c3_dt OR (created_at = @c3_dt AND id < @c3_id))
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

```text
-- Cursor at OFFSET 200000 위치 (2회차)
-> Limit: 20 row(s)  (cost=42971 rows=20) (actual time=1.49..1.49 rows=20 loops=1)
    -> Index range scan on payments using idx_status_created_id
       over (status = 'APPROVED' AND created_at = '2026-03-15 07:53:50' AND 877438 < id)
         OR (status = 'APPROVED' AND '2026-03-15 07:53:50' < created_at)
       (cost=42971 rows=95491) (actual time=1.49..1.49 rows=20 loops=1)
```

1,000번째(1.57 ms), 100,000번째(1.45 ms), 200,000번째(1.49 ms) 어디에서 조회하든 `Index range scan`으로 정확히 20건만 읽고 끝납니다.

### 3.4 주의: 튜플 비교 문법 `(created_at, id) < (?, ?)`가 인덱스를 못 탄 경우

Cursor 조건을 짧게 쓰려고 아래와 같이 튜플 비교로 작성했더니 MySQL 9.7.1에서 실행 계획이 완전히 달라졌습니다.

```sql
SELECT id, user_id, status, amount, created_at
FROM payments
WHERE status = 'APPROVED'
  AND (created_at, id) < (@c3_dt, @c3_id)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

```text
-- Cursor 튜플 비교 at OFFSET 200000 위치 (2회차)
-> Limit: 20 row(s)  (cost=52411 rows=20) (actual time=356..356 rows=20 loops=1)
    -> Filter: ((payments.created_at,payments.id) < (<cache>((@c3_dt)),<cache>((@c3_id))))  (cost=52411 rows=498381) (actual time=356..356 rows=20 loops=1)
        -> Index lookup on payments using idx_status_created_id (status = 'APPROVED')  (cost=52411 rows=498381) (actual time=1.63..336 rows=200020 loops=1)
```

명시적 `OR` 조건에서는 `Index range scan`으로 **20건(1.49 ms)**만 읽었지만, `(created_at, id) < (...)` 튜플 비교에서는 `status = 'APPROVED'` 조건만 인덱스로 타고 나머지는 `Filter`로 밀려나 **200,020건(356 ms)**을 스캔했습니다. Cursor 쿼리를 작성할 때는 MySQL 버전과 인덱스 방향(`DESC`)에 따라 실행 계획이 의도한 대로 `Index range scan`으로 잡히는지 `EXPLAIN ANALYZE`로 직접 확인해야 합니다.

---

## 4. 방식 선택 기준과 운영 시 고려사항

- **페이지 점프 vs 무한 스크롤**: Cursor 페이징은 `OFFSET`을 없애 응답 시간을 일정하게 유지하지만, "15페이지로 바로 이동" 같은 임의 페이지 점프는 지원하지 못합니다. 무한 스크롤이나 "더보기" UI에는 Cursor 페이징을 쓰고, 번호형 페이지네이션이 꼭 필요한 관리자 화면에는 **최대 조회 페이지 제한 + Deferred Join**을 조합하는 편이 현실적입니다.
- **동시 삽입 시 중복·누락**: `Offset` 페이징은 1페이지를 읽은 직후 새 행이 앞에 삽입되면, 2페이지 조회 시 1페이지 마지막 행이 한 번 더 나타나는 중복이 발생합니다. Cursor 페이징은 마지막 `(created_at, id)`를 기준으로 다음 행을 찾으므로 앞쪽에 새 데이터가 들어와도 중복이나 누락이 생기지 않습니다.
- **정렬 컬럼과 유니크 키 조합**: `created_at`만 커서로 쓰면 같은 초에 저장된 결제 건들이 경계에 걸릴 때 행이 빠질 수 있습니다. `idx_status_created_id`처럼 정렬 컬럼 뒤에 PK(`id`)를 함께 두고 커서 조건에도 두 값을 같이 넘겨야 합니다.
- **전체 건수(`COUNT(*)`) 조회 비용**: 번호형 페이지네이션에서는 목록 쿼리를 개선해도 페이지 개수를 계산하는 `SELECT COUNT(*)`가 별도 병목이 되기 쉽습니다. Cursor 페이징에서는 `LIMIT size + 1`로 다음 페이지 존재 여부(`hasNext`)만 확인해 `COUNT(*)` 자체를 없앨 수 있습니다.
