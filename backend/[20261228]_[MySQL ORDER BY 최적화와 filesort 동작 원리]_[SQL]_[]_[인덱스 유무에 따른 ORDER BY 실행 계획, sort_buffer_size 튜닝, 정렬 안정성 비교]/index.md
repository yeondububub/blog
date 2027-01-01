# MySQL ORDER BY 최적화와 filesort 동작 원리

`ORDER BY` 절은 정렬에 사용할 수 있는 인덱스가 있으면 이미 정렬된 순서대로 결과를 읽어 바로 반환합니다. 인덱스가 없으면 MySQL은 `filesort`를 사용해 별도의 정렬 버퍼와 필요 시 임시 디스크 파일로 데이터를 정렬합니다.

이 글은 `ORDER BY`의 기본 동작과 `filesort` 최적화 옵션을 정리하고, 로컬 MySQL 9.7.1(InnoDB) 환경의 100만 건 `product` 테이블에서 인덱스 유무와 `sort_buffer_size` 변경에 따른 `EXPLAIN ANALYZE`·`Sort_merge_passes` 변화를 비교합니다.

---

## 1. `ORDER BY`의 두 가지 실행 경로

`EXPLAIN`을 실행했을 때 정렬이 어떻게 처리되는지는 실행 계획에서 바로 확인할 수 있습니다.

- **인덱스 정렬**: `key` 컬럼에 인덱스가 표시되고 `Extra`에 `Using filesort`가 없습니다. 트리 형태의 `EXPLAIN ANALYZE`에서는 `Sort` 노드 없이 `Index scan` / `Index lookup`으로 바로 `Limit`에 연결됩니다.
- **`filesort` 정렬**: `Extra`에 `Using filesort`가 표시되고, `EXPLAIN ANALYZE`에서는 `Table scan` 위에 `Sort:` 노드가 나타납니다.

특히 `ORDER BY ... LIMIT` 조합에서 차이가 큽니다. 인덱스가 있으면 필요한 `LIMIT` 건수만 읽고 즉시 탐색을 멈추지만, 인덱스가 없으면 대상 행 전체를 읽어 정렬한 뒤 상위 `LIMIT` 건수만 반환합니다.

### `filesort`를 피하기 어려울 때 살펴보는 튜닝 요소

1. **`sort_buffer_size` 조정**
   - `filesort`는 정렬 버퍼(`Sort Buffer`) 안에서 데이터를 정렬합니다.
   - 정렬 대상이 버퍼 크기보다 크면 데이터를 여러 조각으로 나눠 디스크 임시 파일에 쓴 뒤 병합(Merge)합니다.
   - `SHOW STATUS LIKE 'Sort_merge_passes'`로 병합 패스 횟수가 늘어나는지 확인해 디스크 정렬 여부를 판단할 수 있습니다.
2. **Single-Pass vs Two-Pass 정렬**
   - **Single-Pass**: 정렬 키와 조회할 컬럼을 모두 버퍼에 담아 한 번에 정렬합니다. 일반적으로 더 빠르지만 행 크기가 클수록 버퍼가 빨리 찹니다.
   - **Two-Pass**: 정렬 키와 PK만 버퍼에 넣어 정렬한 뒤, 정렬이 끝나면 PK로 나머지 컬럼을 다시 읽어 옵니다. 메모리 사용량이 적습니다.
   - MySQL 8.0.20 미만에서는 `max_length_for_sort_data` 값으로 전환 기준을 조절했습니다.
3. **문자열 정렬 길이 (`max_sort_length`)**
   - 문자열이나 `TEXT`/`BLOB` 정렬 시 전체 길이 대신 `max_sort_length`(기본값 `1024`바이트)까지만 사용해 정렬 키를 만듭니다. 앞부분만으로 정렬 순서가 충분히 구분된다면 이 값을 줄여 정렬 버퍼 사용량을 낮출 수 있습니다.

---

## 2. 테스트 환경과 `product` 스키마

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS 26.7.3 / Apple M1 Pro / 메모리 16GB |
| **DB 엔진 및 버전** | MySQL 9.7.1 (Homebrew arm64, InnoDB) |
| **Buffer Pool 크기** | `innodb_buffer_pool_size = 256MB` |
| **기본 `sort_buffer_size`** | `262144` bytes (256 KB) |
| **기본 `max_sort_length`** | `1024` bytes |
| **테스트 데이터** | `product` 1,000,000건 (`data_length` `67.59 MB`) |

```sql
CREATE TABLE product (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100),
    price DECIMAL(10, 2),
    created_at DATETIME
) ENGINE=InnoDB;

SET SESSION cte_max_recursion_depth = 1000;

INSERT INTO product (name, price, created_at)
WITH RECURSIVE seq(n) AS (
    SELECT 1
    UNION ALL
    SELECT n + 1 FROM seq WHERE n < 1000
)
SELECT
    CONCAT('PRD-', LPAD(FLOOR(RAND(11) * 999999), 6, '0'), '-', REPEAT('A', 20)) AS name,
    ROUND(1000 + RAND(22) * 99000, 2) AS price,
    TIMESTAMPADD(SECOND, FLOOR(RAND(33) * 31536000), '2026-01-01 00:00:00') AS created_at
FROM seq a
CROSS JOIN seq b;

ANALYZE TABLE product;
```

---

## 3. 실습 1: 인덱스 유무에 따른 `ORDER BY` 비교

최근 등록된 상품 중 가격이 낮은 상위 10건을 조회하는 쿼리를 기준으로 비교했습니다.

```sql
SELECT * FROM product
ORDER BY created_at DESC, price ASC
LIMIT 10;
```

| 상태 | 실행 계획 핵심 연산 | 실제 스캔 행 수 | 1회차 시간 | 2회차 시간 | 인덱스 크기 |
| :--- | :--- | ---: | ---: | ---: | ---: |
| **인덱스 없음** | `Table scan` + `Sort` | 1,000,000 | 270 ms | 275 ms | 0.00 MB |
| **`(created_at DESC, price ASC)`** | `Index scan` (`Sort` 제거) | 10 | 0.0495 ms | 0.0168 ms | 23.55 MB |

### 3.1 인덱스 없음 (`filesort`)

```text
-- EXPLAIN ANALYZE (2회차)
-> Limit: 10 row(s)  (cost=100666 rows=10) (actual time=275..275 rows=10 loops=1)
    -> Sort: product.created_at DESC, product.price, limit input to 10 row(s) per chunk
       (cost=100666 rows=995841) (actual time=275..275 rows=10 loops=1)
        -> Table scan on product  (cost=100666 rows=995841) (actual time=0.044..156 rows=1e+6 loops=1)
```

100만 건 전체를 읽은 뒤 `Sort`를 거쳐 상위 10건만 반환하므로 **275 ms**가 걸렸습니다.

### 3.2 정렬 방향을 맞춘 복합 인덱스 추가

MySQL 8.0 이상에서는 `(created_at DESC, price ASC)`처럼 혼합 정렬 방향 인덱스를 직접 생성할 수 있습니다.

```sql
CREATE INDEX idx_created_at_price ON product (created_at DESC, price ASC);
ANALYZE TABLE product;
```

```text
-- EXPLAIN ANALYZE (2회차)
-> Limit: 10 row(s)  (cost=0.0109 rows=10) (actual time=0.0156..0.0168 rows=10 loops=1)
    -> Index scan on product using idx_created_at_price  (cost=0.0109 rows=10) (actual time=0.0155..0.0164 rows=10 loops=1)
```

`Sort` 단계가 사라지고 정확히 **10건**만 읽은 뒤 탐색을 끝내 **0.0168 ms**로 줄었습니다.

---

## 4. 실습 2: `sort_buffer_size`와 `Sort_merge_passes` 확인

인덱스가 없는 `name` 컬럼으로 정렬할 때, 기본 버퍼 크기(`256 KB`)에서 디스크 정렬(병합 패스)이 얼마나 발생하는지 확인했습니다.

```sql
SHOW VARIABLES LIKE 'sort_buffer_size';  -- 262144 (256 KB)
FLUSH STATUS;

EXPLAIN ANALYZE
SELECT * FROM product
ORDER BY name
LIMIT 1000;

SHOW STATUS LIKE 'Sort_merge_passes';
```

```text
-> Limit: 1000 row(s)  (cost=100666 rows=1000) (actual time=398..398 rows=1000 loops=1)
    -> Sort: product.`name`, limit input to 1000 row(s) per chunk
       (cost=100666 rows=995841) (actual time=398..398 rows=1000 loops=1)
        -> Table scan on product  (cost=100666 rows=995841) (actual time=0.0385..155 rows=1e+6 loops=1)
```

1,000건을 정렬해 반환하는 데 **398 ms**가 걸렸고, `Sort_merge_passes`는 **83**으로 증가했습니다.

세션 단위로 `sort_buffer_size`를 단계별로 키우며 `ORDER BY name LIMIT 100000`을 실행했을 때 `Sort_merge_passes` 변화는 다음과 같습니다.

```sql
SET SESSION sort_buffer_size = 2 * 1024 * 1024;  -- 2 MB
FLUSH STATUS;
SELECT COUNT(*) FROM (SELECT * FROM product ORDER BY name LIMIT 100000) t;
SHOW STATUS LIKE 'Sort_merge_passes';
```

| `sort_buffer_size` | 바이트 값 | `Sort_rows` | `Sort_merge_passes` |
| :--- | ---: | ---: | ---: |
| **256 KB (기본값)** | `262144` | 100,000 | **83** |
| **2 MB** | `2097152` | 100,000 | **10** |
| **8 MB** | `8388608` | 100,000 | **3** |
| **16 MB** | `16777216` | 100,000 | **1** |

버퍼를 키울수록 임시 디스크 병합 횟수가 `83 → 10 → 3 → 1`로 크게 줄어듭니다.

> **주의**: `sort_buffer_size`는 DB 전체가 공유하는 값이 아니라 **정렬을 수행하는 세션(커넥션)마다 개별 할당**됩니다. 전역(`GLOBAL`) 값을 무작정 크게 올리면 동시 요청이 몰릴 때 메모리 사용량이 급증할 수 있으므로, 특정 대용량 배치 쿼리에만 `SESSION` 단위로 올리거나 먼저 인덱스로 `filesort` 자체를 제거하는 편이 안전합니다.

---

## 5. `ORDER BY` 결과 순서가 항상 같아야 하는 경우

`ORDER BY category`처럼 중복 값이 있는 컬럼으로만 정렬하면, `LIMIT`을 붙였을 때 같은 `category` 내부 행의 순서가 달라질 수 있습니다.

```sql
-- category 값이 같은 행(id 3, 4, 6)의 순서가 보장되지 않음
SELECT * FROM ratings ORDER BY category LIMIT 5;
+----+----------+--------+
| id | category | rating |
+----+----------+--------+
|  1 |        1 |    4.5 |
|  5 |        1 |    3.2 |
|  4 |        2 |    3.5 |
|  3 |        2 |    3.7 |
|  6 |        2 |    3.5 |
+----+----------+--------+
```

페이징이나 테스트처럼 매번 같은 순서가 필요하다면, PK 같은 고유한 컬럼을 정렬 조건 끝에 함께 명시해야 합니다.

```sql
SELECT * FROM ratings ORDER BY category, id LIMIT 5;
+----+----------+--------+
| id | category | rating |
+----+----------+--------+
|  1 |        1 |    4.5 |
|  5 |        1 |    3.2 |
|  3 |        2 |    3.7 |
|  4 |        2 |    3.5 |
|  6 |        2 |    3.5 |
+----+----------+--------+
```
