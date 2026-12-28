# Hibernate 6에서 @Enumerated(STRING)이 MySQL ENUM 컬럼으로 생성되는 이유와 VARCHAR 유지 방법

Spring Boot 2(Hibernate 5)에서는 `@Enumerated(EnumType.STRING)`을 붙인 필드가 MySQL에서 `VARCHAR(255)` 컬럼으로 생성되었습니다. 그런데 Spring Boot 3(Hibernate 6)으로 넘어오면서 같은 엔티티 코드인데도 MySQL 전용 `ENUM(...)` 타입으로 DDL이 생성되기 시작했습니다.

이 글은 [bank-system](https://github.com/yeondububub/bank-system) 프로젝트의 결제 상태 컬럼 수정 커밋(`ca4ba37`)을 기준으로, Hibernate 6에서 바뀐 매핑 동작과 MySQL `ENUM` 타입의 주의점, 그리고 `VARCHAR` 컬럼을 유지하는 방법을 정리합니다.

https://github.com/yeondububub/bank-system

---

## 1. 실제 발생한 문제와 원인 (`bank-system`)

`bank-system`의 `PaymentJpaEntity`와 `PaymentHistoryJpaEntity`는 결제 상태(`PaymentStatus`)를 `@Enumerated(EnumType.STRING)`으로 매핑하고 있었습니다.

```kotlin
// PaymentJpaEntity.kt (수정 전)
@Enumerated(EnumType.STRING)
@Column(nullable = false)
var status: PaymentStatus
```

Hibernate 5(Spring Boot 2.x)와 Hibernate 6(Spring Boot 3.x)은 `MySQLDialect`에서 이 필드를 다음과 같이 다르게 생성합니다.

```sql
-- Hibernate 5 (Spring Boot 2.x)
status VARCHAR(255) NOT NULL

-- Hibernate 6 (Spring Boot 3.x)
status ENUM (...) NOT NULL
```

Hibernate 6가 DB 레벨의 타입 정합성을 높이기 위해 MySQL/MariaDB에서 `@Enumerated(EnumType.STRING)`의 기본 JDBC 타입을 `SqlTypes.ENUM`으로 매핑하도록 변경했기 때문입니다.

이 상태로 MySQL 테이블에 `ENUM` 컬럼이 만들어지면 두 가지 문제가 생깁니다.

1. **새로운 `PaymentStatus` 값 저장 시 ENUM 절삭(Truncation) 오류**: 코드에 새 결제 상태를 추가하더라도 기존 MySQL 테이블의 `ENUM(...)` 목록에 반영되어 있지 않으면 `INSERT`/`UPDATE` 시점에 값이 잘리거나 오류가 발생합니다.
2. **기존 `VARCHAR` 테이블과의 스키마 검증 충돌 (`ddl-auto: validate`)**: 이미 `VARCHAR`로 만들어진 테이블을 대상으로 Spring Boot 3을 기동하면 아래 검증 에러가 발생합니다.

```text
Schema-validation: wrong column type encountered in column [status] in table [payments];
found [varchar (Types#VARCHAR)], but expecting [enum (...) (Types#ENUM)]
```

---

## 2. MySQL `ENUM` vs `VARCHAR` 비교

| 항목 | MySQL `ENUM` | `VARCHAR` |
| :--- | :--- | :--- |
| **저장 공간** | 내부적으로 정수 인덱스(1~2바이트)로 저장되어 작음 | 문자열 길이만큼 저장 (예: `'APPROVED'` 8바이트 + 길이 1바이트) |
| **값 무결성** | DB 레벨에서 허용되지 않은 문자열 삽입 차단 | 별도 `CHECK` 제약이 없으면 임의 문자열 삽입 가능 |
| **상태값 추가·변경** | `ALTER TABLE`로 컬럼 정의 수정 필요 | 애플리케이션 코드만 수정해도 기존 컬럼 그대로 사용 가능 |
| **정렬 기준** | 알파벳 순이 아니라 **정의된 순서(인덱스 번호)**로 정렬 | 알파벳(Collation) 순으로 정렬 |
| **DB 이식성** | MySQL/MariaDB 전용 문법 | 대부분의 RDBMS에서 동일하게 동작 |

### MySQL `ENUM` 사용 시 주의점

1. **Enum 상수를 중간에 삽입하거나 순서를 바꾸는 경우**: MySQL은 `ENUM` 값을 정의된 위치의 정수 번호로 저장합니다. 목록 중간에 새 상태를 끼워 넣으면 기존 데이터의 의미가 어긋날 수 있으므로, `ENUM`을 쓸 때는 항상 **끝에만 추가**해야 합니다.
2. **스키마 변경 비용**: 새 결제 상태 하나만 추가해도 DB 테이블에 `ALTER TABLE ... MODIFY COLUMN`을 실행해야 합니다. 중간 삽입이나 값 삭제·변경 시에는 테이블 재구성이 발생할 수 있습니다.
3. **구버전 배포·롤백 시 호환성**: 새 상태값을 `ENUM`에 추가하고 저장한 뒤 이전 버전 애플리케이션으로 롤백하면 매핑되지 않는 값 때문에 조회 시 예외가 발생합니다.

---

## 3. `bank-system` 수정 내용 (`commit ca4ba37`)

https://github.com/yeondububub/bank-system/commit/ca4ba379160c72c3b87e4d4ec792bfafa71b659a

커밋 `ca4ba37`("fix: 결제 상태 컬럼을 VARCHAR(30)으로 명시해 ENUM 절삭 오류 방지")에서는 두 엔티티의 `PaymentStatus` 컬럼에 `columnDefinition = "VARCHAR(30)"`을 명시해 MySQL `ENUM` 생성을 막았습니다.

### `PaymentJpaEntity.kt`

```kotlin
// module-infra/src/main/kotlin/com/bank/system/infra/payment/PaymentJpaEntity.kt
    @Enumerated(EnumType.STRING)
-   @Column(nullable = false)
+   @Column(nullable = false, columnDefinition = "VARCHAR(30)")
    var status: PaymentStatus,
```

### `PaymentHistoryJpaEntity.kt`

```kotlin
// module-infra/src/main/kotlin/com/bank/system/infra/payment/PaymentHistoryJpaEntity.kt
    @Enumerated(EnumType.STRING)
+   @Column(columnDefinition = "VARCHAR(30)")
    val fromStatus: PaymentStatus?,
    @Enumerated(EnumType.STRING)
+   @Column(nullable = false, columnDefinition = "VARCHAR(30)")
    val toStatus: PaymentStatus,
```

`fromStatus`는 최초 상태 전이 시 `null`을 허용해야 하므로 `nullable = false` 없이 `columnDefinition = "VARCHAR(30)"`만 추가했고, `status`와 `toStatus`에는 `nullable = false, columnDefinition = "VARCHAR(30)"`을 함께 지정했습니다.

---

## 4. `VARCHAR` 컬럼을 유지하는 다른 방법과 비교

### 방법 1. `@JdbcTypeCode(SqlTypes.VARCHAR)` 지정 (이식성 측면에서 권장)

```kotlin
import jakarta.persistence.Column
import jakarta.persistence.EnumType
import jakarta.persistence.Enumerated
import org.hibernate.annotations.JdbcTypeCode
import org.hibernate.type.SqlTypes

@Enumerated(EnumType.STRING)
@JdbcTypeCode(SqlTypes.VARCHAR)
@Column(name = "status", length = 30, nullable = false)
var status: PaymentStatus
```

`columnDefinition`에 DDL 문자열을 직접 적는 대신 Hibernate에게 JDBC 타입이 `VARCHAR`임을 알려줍니다. H2 같은 다른 DB로 테스트를 돌릴 때도 타입 표현이 어긋나지 않고, DDL 생성(`create`)과 스키마 검증(`validate`) 모두에서 `VARCHAR(30)`으로 처리됩니다.

### 방법 2. `@Column(columnDefinition = "VARCHAR(30)")` (`bank-system` 적용 방식)

추가 임포트 없이 바로 적용할 수 있고 의도가 직관적입니다. 다만 MySQL DDL 문자열이 엔티티 코드에 고정되므로, 여러 DB 방언을 함께 쓰는 환경이라면 방법 1이 더 안전합니다.

### 방법 3. 전역 설정 `prefer_native_enum_types` 주의

Hibernate 6에는 `hibernate.type.prefer_native_enum_types` 설정이 있지만, 주로 PostgreSQL의 Named Enum(`CREATE TYPE ... AS ENUM`) 같은 전역 기본 동작을 제어하는 용도입니다. MySQL에서 `@Enumerated(EnumType.STRING)`의 `ENUM` 매핑을 끄기 위해 `false`로 주어도 기대처럼 `VARCHAR`로 바뀌지 않는 경우가 있으므로 필드 단위로 명시하는 편이 확실합니다.

---

## 5. 선택 기준 정리

- **MySQL `ENUM`이 맞는 경우**: 고정 코드처럼 값 목록이 거의 변하지 않고, 저장 공간 절약과 DB 레벨 제약이 우선일 때.
- **`VARCHAR`가 맞는 경우**: 주문·결제 상태처럼 비즈니스 요구에 따라 상태가 추가되거나, 이미 `VARCHAR`로 운영 중인 테이블을 Spring Boot 3(Hibernate 6)으로 마이그레이션할 때.

`bank-system`의 `PaymentJpaEntity`·`PaymentHistoryJpaEntity`처럼 도메인 상태값이 변경될 가능성이 있는 컬럼은 `VARCHAR(30)`으로 고정해 두는 편이 상태 추가·롤백 시의 운영 부담이 적습니다.
