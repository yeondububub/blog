# MySQL 다중 컬럼 인덱스 설계 전략과 Hashed 컬럼 인덱스 비교

앞선 글에서는 단일 조회 쿼리를 기준으로 복합 인덱스의 컬럼 순서와 `EXPLAIN ANALYZE` 판독 기준을 정리했습니다. 이번 글에서는 한 단계 더 나아가 **카디널리티를 확인하는 방법**(`innodb_index_stats`, 히스토그램), **여러 쿼리 패턴에 맞춘 복합 인덱스 구성**, 그리고 복합 인덱스의 컬럼 수가 많을 때 검토하는 **Hashed 생성 컬럼 인덱스**의 크기와 조회 성능을 비교합니다.

로컬 MySQL 9.7.1(InnoDB) 환경의 100만 건 `orders` 테이블에서 직접 실행한 결과를 기준으로 정리합니다.

---

## 1. 복합 인덱스 설계 전략

복합 인덱스(Multiple-column index)는 지정한 컬럼 순서대로 정렬됩니다. 예를 들어 `(name, vision)` 순서로 인덱스를 만들면 먼저 `name`으로 정렬되고, 같은 `name` 안에서 `vision`이 정렬됩니다. 따라서 `vision` 조건만으로 조회하면 선두 컬럼이 없어 원하는 범위로 바로 이동하지 못하고 인덱스 전체를 스캔하게 됩니다.

### 컬럼 순서 외에 함께 확인하는 기준

일반적으로 카디널리티(서로 다른 값의 개수)가 높은 컬럼을 선두에 두지만, 카디널리티만으로 순서를 정하면 다른 쿼리에서 인덱스를 못 쓰는 경우가 생깁니다.

- **자주 실행되는 쿼리의 조건**: 동등 조건(`=`)과 범위 조건(`>`, `<`, `BETWEEN`)이 함께 있다면 동등 조건 컬럼을 앞에 둡니다.
- **조인(JOIN) 조건 활용 여부**: 조인 키에 선두 컬럼이 포함되는지 확인합니다.
- **단독 조건 재사용성**: `(customer_id, status)` 인덱스는 `customer_id = ?` 단독 조회에도 쓰이지만 `status = ?` 단독 조회에는 쓰이지 않습니다.

### 카디널리티 확인 방법

이미 인덱스가 생성된 컬럼은 `mysql.innodb_index_stats` 테이블에서 확인할 수 있습니다.

```sql
SELECT database_name, table_name, index_name, stat_name, stat_value, stat_description
FROM mysql.innodb_index_stats
WHERE database_name = 'bench_db'
  AND table_name = 'orders'
  AND stat_name = 'n_diff_pfx01';
```

실제 100만 건 `orders` 테이블에서 조회한 결과는 다음과 같습니다.

| index_name | stat_name | stat_value | stat_description |
| :--- | :--- | ---: | :--- |
| `PRIMARY` | `n_diff_pfx01` | 997,665 | `order_id` |
| `idx_customer_date` | `n_diff_pfx01` | 4,958 | `customer_id` |
| `idx_customer_status` | `n_diff_pfx01` | 5,215 | `customer_id` |
| `idx_order_date` | `n_diff_pfx01` | 1,414 | `order_date` |

아직 인덱스를 만들지 않은 컬럼은 MySQL 8.0 이상에서 지원하는 히스토그램 통계로 분포를 확인할 수 있습니다.

```sql
ANALYZE TABLE orders UPDATE HISTOGRAM ON status WITH 100 BUCKETS;

SELECT COLUMN_NAME,
       JSON_EXTRACT(HISTOGRAM, '$."number-of-buckets-specified"') AS buckets,
       JSON_EXTRACT(HISTOGRAM, '$."histogram-type"') AS hist_type
FROM information_schema.COLUMN_STATISTICS
WHERE SCHEMA_NAME = 'bench_db'
  AND TABLE_NAME = 'orders'
  AND COLUMN_NAME = 'status';
```

```text
+-------------+---------+-------------+
| COLUMN_NAME | buckets | hist_type   |
+-------------+---------+-------------+
| status      | 100     | "singleton" |
+-------------+---------+-------------+
```

`status`처럼 고유 값 개수가 적은 컬럼은 `singleton` 타입 히스토그램으로 각 값의 비율이 저장됩니다.

---

## 2. 테스트 환경과 `orders` 스키마

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS 26.7.3 / Apple M1 Pro / 메모리 16GB |
| **DB 엔진 및 버전** | MySQL 9.7.1 (Homebrew arm64, InnoDB) |
| **Buffer Pool 크기** | `innodb_buffer_pool_size = 256MB` |
| **테스트 데이터** | `orders` 1,000,000건 (`customer_id` 5,000명, `product_id` 1,000종, `status` 4종) |

```sql
CREATE TABLE orders (
    order_id INT AUTO_INCREMENT,
    customer_id INT,
    order_date DATE,
    product_id INT,
    quantity INT,
    status VARCHAR(50),
    PRIMARY KEY (order_id)
) ENGINE=InnoDB;

SET SESSION cte_max_recursion_depth = 1000;

INSERT INTO orders (customer_id, order_date, product_id, quantity, status)
WITH RECURSIVE seq(n) AS (
    SELECT 1
    UNION ALL
    SELECT n + 1 FROM seq WHERE n < 1000
)
SELECT
    FLOOR(1 + RAND(11) * 5000) AS customer_id,
    DATE_ADD('2021-01-01', INTERVAL FLOOR(RAND(22) * 1460) DAY) AS order_date,
    FLOOR(1 + RAND(33) * 1000) AS product_id,
    FLOOR(1 + RAND(44) * 5) AS quantity,
    ELT(1 + FLOOR(RAND(55) * 4), '결제 대기', '배송 준비', '배송 중', '배송 완료') AS status
FROM seq a
CROSS JOIN seq b;

ANALYZE TABLE orders;
```

---

## 3. 실습 1: 쿼리 패턴별 복합 인덱스 구성

온라인 쇼핑몰 `orders` 테이블에서 자주 발생하는 세 가지 조회 패턴에 맞춰 인덱스를 구성했습니다.

```sql
CREATE INDEX idx_customer_date ON orders (customer_id, order_date);
CREATE INDEX idx_customer_status ON orders (customer_id, status);
CREATE INDEX idx_order_date ON orders (order_date);
```

### 쿼리 1. 특정 고객의 최근 주문 조회

```sql
SELECT * FROM orders
WHERE customer_id = 4537 AND order_date > '2022-01-01'
ORDER BY order_date DESC
LIMIT 10;
```

```text
-> Limit: 10 row(s)  (cost=75.4 rows=10) (actual time=0.0882..0.0899 rows=10 loops=1)
    -> Index range scan on orders using idx_customer_date
       over (customer_id = 4537 AND '2022-01-01' < order_date) (reverse)
       (cost=75.4 rows=167) (actual time=0.0876..0.0888 rows=10 loops=1)
```

`customer_id` 동등 조건으로 범위를 좁힌 뒤 `order_date` 인덱스를 역방향(`reverse`)으로 읽어 별도 `Sort` 없이 10건만 반환합니다(`0.0899 ms`).

### 쿼리 2. 특정 고객의 특정 상태 주문 조회

```sql
SELECT * FROM orders
WHERE customer_id = 4537 AND status = '배송 완료';
```

```text
-> Index lookup on orders using idx_customer_status (customer_id = 4537, status = '배송 완료')
   (cost=17.9 rows=51) (actual time=0.0606..0.145 rows=51 loops=1)
```

`idx_customer_status`로 51건만 정확히 조회합니다(`0.145 ms`).

### 쿼리 3. 특정 날짜 이전 주문 고객 목록 조회

```sql
SELECT customer_id FROM orders
WHERE order_date < '2022-01-01'
GROUP BY customer_id;
```

```text
-> Group (no aggregates)  (cost=215562 rows=4958) (actual time=0.805..163 rows=5000 loops=1)
    -> Filter: (orders.order_date < DATE'2022-01-01')  (cost=100624 rows=498832) (actual time=0.788..158 rows=250450 loops=1)
        -> Covering index scan on orders using idx_customer_date  (cost=100624 rows=997665) (actual time=0.787..132 rows=1e+6 loops=1)
```

`order_date` 단독 인덱스가 있어도 `SELECT customer_id ... GROUP BY customer_id` 형태에서는 옵티마이저가 `idx_customer_date`의 커버링 인덱스 스캔(`customer_id`, `order_date` 모두 포함)을 선택해 정렬 비용을 피했습니다. 인덱스 설계 시 단일 쿼리 조건뿐 아니라 커버링 여부와 그룹핑 방식에 따라 옵티마이저가 다른 인덱스를 선택할 수 있다는 점을 함께 확인해야 합니다.

---

## 4. 실습 2: 다중 컬럼 인덱스 vs Hashed 생성 컬럼 인덱스

복합 인덱스에 포함할 컬럼이 많아지거나 문자열 컬럼이 길어지면 인덱스 크기가 커집니다. 이때 여러 컬럼 값을 하나로 해싱한 **생성 컬럼(`STORED`)**을 두고 그 컬럼에만 인덱스를 거는 방법을 비교해 볼 수 있습니다.

> **MySQL 9.x 참고 사항**
> 기존 자료에서 자주 쓰이는 `MD5()`는 MySQL 9.7.1에서 생성 컬럼 표현식에 허용되지 않고(`ERROR 3763`), 일반 함수 호출에서도 제거되어 `FUNCTION bench_db.MD5 does not exist`(`ERROR 1305`)가 발생합니다. 이번 비교는 `SHA2(..., 256)`과 `CRC32()`로 진행했습니다.

### 4.1 비교 대상 쿼리

```sql
-- 다중 컬럼 인덱스 사용
SELECT * FROM orders
WHERE customer_id = 4537
  AND product_id = 412
  AND status = '배송 완료'
  AND order_date > '2022-01-01';

-- Hashed 컬럼 인덱스 사용 (해시 충돌 방지를 위해 원본 컬럼 조건도 함께 유지)
SELECT * FROM orders
WHERE order_product_status_hash = SHA2(CONCAT('4537', '-', '412', '-', '배송 완료'), 256)
  AND customer_id = 4537
  AND product_id = 412
  AND status = '배송 완료'
  AND order_date > '2022-01-01';
```

### 4.2 크기와 실행 시간 비교

| 방식 | 컬럼 정의 | `data_length` | `index_length` | 1회차 시간 | 2회차 시간 |
| :--- | :--- | ---: | ---: | ---: | ---: |
| **다중 컬럼 인덱스** | `(customer_id, product_id, status)` | **53.58 MB** | **35.59 MB** | 0.0103 ms | 0.0063 ms |
| **Hashed (`SHA2` 문자열)** | `CHAR(64) AS (SHA2(...)) STORED` | 120.64 MB | 83.88 MB | 0.0175 ms | 0.0082 ms |
| **Hashed (`SHA2` 바이너리)** | `BINARY(32) AS (UNHEX(SHA2(...))) STORED` | 86.61 MB | 47.64 MB | 0.0172 ms | 0.0058 ms |
| **Hashed (`CRC32` 정수)** | `INT UNSIGNED AS (CRC32(...)) STORED` | 57.58 MB | **16.55 MB** | 0.0103 ms | 0.0051 ms |

### 4.3 `EXPLAIN ANALYZE` 출력 (2회차)

```text
-- 1. 다중 컬럼 인덱스 (customer_id, product_id, status)
-> Filter: (orders.order_date > DATE'2022-01-01')  (cost=0.283 rows=0.333) (actual time=0.00583..0.00629 rows=1 loops=1)
    -> Index lookup on orders using idx_customer_product_status (customer_id = (@cid), product_id = (@pid), status = (@st))  (cost=0.283 rows=1) (actual time=0.00554..0.006 rows=1 loops=1)

-- 2. Hashed SHA2 CHAR(64)
-> Filter: ((orders.`status` = <cache>((@st))) and (orders.product_id = <cache>((@pid))) and (orders.customer_id = <cache>((@cid))) and (orders.order_date > DATE'2022-01-01'))  (cost=0.255 rows=0.05) (actual time=0.00783..0.00821 rows=1 loops=1)
    -> Index lookup on orders using idx_order_product_status_hash (order_product_status_hash = sha2(concat((@cid),'-',(@pid),'-',(@st)),256))  (cost=0.255 rows=1) (actual time=0.007..0.00738 rows=1 loops=1)

-- 3. Hashed CRC32 INT UNSIGNED
-> Filter: ((orders.`status` = <cache>((@st))) and (orders.product_id = <cache>((@pid))) and (orders.customer_id = <cache>((@cid))) and (orders.order_date > DATE'2022-01-01'))  (cost=0.255 rows=0.05) (actual time=0.00479..0.00513 rows=1 loops=1)
    -> Index lookup on orders using idx_order_product_status_crc (order_product_status_crc = crc32(concat((@cid),'-',(@pid),'-',(@st))))  (cost=0.255 rows=1) (actual time=0.00379..0.00408 rows=1 loops=1)
```

조회 시간은 네 방식 모두 `0.005~0.008 ms` 수준으로 비슷했지만, 저장 공간 차이는 분명했습니다.

- **`SHA2` `CHAR(64)`**는 문자열 해시 64바이트(utf8mb4 기준 최대 256바이트 공간 차지 가능)를 별도 `STORED` 컬럼으로 저장하기 때문에, 3개 컬럼(`INT`, `INT`, `VARCHAR(50)`) 복합 인덱스보다 **테이블 크기(53.58 → 120.64 MB)와 인덱스 크기(35.59 → 83.88 MB)가 모두 두 배 이상 커졌습니다.**
- **`UNHEX(SHA2(...))` `BINARY(32)`**로 줄여도 3개 컬럼 복합 인덱스보다는 여전히 컸습니다(`index_length` 47.64 MB).
- **`CRC32()` `INT UNSIGNED`(4바이트)**를 썼을 때만 인덱스 크기가 **35.59 MB → 16.55 MB**로 절반 이하로 줄었습니다.

---

## 5. Hashed 컬럼 인덱스 사용 시 주의사항

- **동등 비교(`=`)에만 사용 가능**: 해시 값은 원본 순서가 보존되지 않으므로 범위 검색(`>`, `<`, `BETWEEN`), 정렬(`ORDER BY`), 선두 컬럼 일부 조회에는 사용할 수 없습니다.
- **원본 컬럼 조건 병행 필수**: 특히 `CRC32()` 같은 짧은 해시는 서로 다른 조합이 같은 해시 값을 갖는 충돌이 발생할 수 있습니다. `WHERE hash_col = ... AND customer_id = ? AND product_id = ? AND status = ?`처럼 원본 컬럼 비교를 반드시 함께 붙여야 합니다.
- **실제 크기 비교 후 도입**: 컬럼이 2~3개 수준이면 일반 복합 인덱스가 더 작고 활용 범위도 넓습니다. 긴 문자열 컬럼을 포함해 4~5개 이상을 동등 비교해야 하는 경우에만 `BINARY` 또는 `CRC32` 해시 컬럼 인덱스를 검토하는 편이 낫습니다.
