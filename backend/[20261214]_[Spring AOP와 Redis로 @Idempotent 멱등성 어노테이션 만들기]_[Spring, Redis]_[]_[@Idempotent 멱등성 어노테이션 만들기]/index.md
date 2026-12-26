# Spring AOP와 Redis로 @Idempotent 멱등성 어노테이션 만들기

앞선 글에서 `@DistributedLock`으로 동시 요청을 직렬화하는 방법을 다뤘습니다. 다만 분산 락만으로는 모든 중복 요청 문제를 막지 못합니다. 사용자가 결제 버튼을 두 번 눌렀을 때 첫 번째 요청이 빠르게 끝나 락을 반납한 직후 두 번째 요청이 도착하면, 두 번째 요청도 정상적으로 락을 얻고 결제를 한 번 더 실행해 버립니다. 네트워크 타임아웃으로 클라이언트가 같은 요청을 자동 재시도할 때도 같은 문제가 생깁니다.

분산 락은 동시에 실행되지 않게 막을 뿐 이미 처리된 요청을 다시 실행하지 않게 막아주지 않습니다. 이를 해결하기 위해 HTTP 헤더의 `Idempotency-Key`와 Redis를 결합한 `@Idempotent` 어노테이션을 구현했습니다. 이 글은 처음 구현했을 때 마주한 실패 지점과 수정 전후 코드, 그리고 실제 Redis를 대상으로 동시 요청을 쏘아 테스트한 결과를 정리하였습니다.

---

## 1. 문제 상황과 테스트 환경

결제 도메인에서는 두 가지 중복 요청 시나리오를 분리해서 다뤄야 했습니다.

- **동시 경합 요청**: 서로 다른 요청이 같은 주문(`orderId`)의 잔액이나 상태를 동시에 변경하려는 상황입니다. 이 영역은 퍼사드 계층의 `@DistributedLock`이 임계 영역을 직렬화해 보호합니다.
- **순차 중복 및 재시도 요청**: 첫 번째 요청이 이미 처리 중이거나 락을 반납하고 끝난 뒤, 사용자의 더블 클릭이나 클라이언트의 자동 재시도로 동일한 요청이 다시 들어오는 상황입니다. 이 영역은 컨트롤러 진입 시점의 `@Idempotent`가 `Idempotency-Key` 헤더를 기준으로 차단합니다.

`@Idempotent`를 `@DistributedLock` 앞단에 배치하면 중복 재시도가 분산 락 대기열이나 DB 트랜잭션까지 내려가기 전에 걸러집니다. 이를 위해 AOP 실행 우선순위도 `IdempotencyAop`를 `Ordered.HIGHEST_PRECEDENCE`로, `DistributedLockAop`를 `Ordered.HIGHEST_PRECEDENCE + 1`로 고정했습니다.

### 테스트 환경

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS / Apple M1 Pro / 메모리 16GB |
| **런타임 및 프레임워크** | Kotlin 2.1.20, Spring Boot 3.4.5, OpenJDK 21.0.5 (Zulu) |
| **Redis / Redisson** | Redis 8.10.3 (로컬 단일 인스턴스), Redisson 3.45.1 |

---

## 2. 첫 번째 시도와 실패 기록

처음 작성한 `IdempotencyAop`는 Redis에서 현재 키의 상태를 `get()`으로 먼저 조회하고, 값이 없으면 `set("PROCESSING")`으로 기록한 뒤 비즈니스 로직을 실행하는 단순한 형태였습니다.

```kotlin
// 첫 번째 시도: @Order 미지정, 비원자적 get/set, URI 미분리, 예외 시 키 미삭제
@Aspect
@Component
class IdempotencyAop(
    private val redissonClient: RedissonClient
) {
    @Around("@annotation(com.bank.system.common.Idempotent)")
    fun checkIdempotency(joinPoint: ProceedingJoinPoint): Any? {
        val requestAttributes = RequestContextHolder.getRequestAttributes() as? ServletRequestAttributes
        val request = requestAttributes?.request ?: return joinPoint.proceed()

        val idempotencyKey = request.getHeader("Idempotency-Key")
            ?: throw IllegalArgumentException("Idempotency-Key 헤더가 누락되었습니다.")

        val bucket = redissonClient.getBucket<String>("IDEMPOTENCY:$idempotencyKey")

        // 문제 1: get()과 set()이 원자적이지 않아 동시 요청이 모두 통과할 수 있음
        if (bucket.get() != null) {
            throw IdempotencyException("이미 처리 중이거나 완료된 요청입니다.")
        }
        bucket.set("PROCESSING", 86400L, TimeUnit.SECONDS)

        // 문제 2: 비즈니스 로직에서 예외가 발생하면 PROCESSING 키가 TTL 동안 잔류
        val result = joinPoint.proceed()
        bucket.set("DONE", 86400L, TimeUnit.SECONDS)
        return result
    }
}
```

이 초기 구현은 두 가지 조건에서 바로 문제가 발생했습니다.

### 실패 1. `get()` 후 `set()` 비원자적 선점으로 인한 동시 요청 중복 실행

동일한 `Idempotency-Key`를 담은 요청이 동시에 들어오면, 첫 번째 스레드가 `bucket.set("PROCESSING")`을 실행하기 전에 다른 스레드들도 `bucket.get() == null`을 읽고 분기를 통과합니다. 체크와 저장 사이에 틈이 생기는 전형적인 Check-Then-Act 경쟁 상태입니다.

아래 테스트로 100개 동시 요청에서 비원자적 `get()` + `set()` 방식이 깨지는 상황을 재현했습니다.

```kotlin
@SpringBootTest
class IdempotencyFailureReproTest @Autowired constructor(
    private val redissonClient: RedissonClient
) {

    @Test
    @DisplayName("get 후 set으로 멱등성 키를 선점하면 동시 요청 100건에서 중복 실행이 발생한다")
    fun nonAtomicGetThenSetAllowsDuplicateExecution() {
        val redisKey = "IDEMPOTENCY:/api/v1/payments:repro-race-key-1"
        redissonClient.getBucket<String>(redisKey).delete()

        val threadCount = 100
        val poolSize = 32
        val pool = Executors.newFixedThreadPool(poolSize)
        val ready = CountDownLatch(minOf(poolSize, threadCount))
        val start = CountDownLatch(1)
        val done = CountDownLatch(threadCount)
        val executedCount = AtomicInteger(0)

        repeat(threadCount) {
            pool.submit {
                ready.countDown()
                start.await()
                try {
                    val bucket = redissonClient.getBucket<String>(redisKey)
                    // 실패 재현: 조회(get)와 선점(set)이 분리된 상태
                    if (bucket.get() == null) {
                        bucket.set("PROCESSING", 60L, TimeUnit.SECONDS)
                        executedCount.incrementAndGet()
                        Thread.sleep(5L)
                        bucket.set("DONE", 60L, TimeUnit.SECONDS)
                    }
                } finally {
                    done.countDown()
                }
            }
        }

        ready.await()
        start.countDown()
        done.await()
        pool.shutdown()

        println("Non-Atomic get+set -> executedCount=${executedCount.get()} (expected=1)")
        assertThat(executedCount.get()).isGreaterThan(1)
    }
}
```

```text
Non-Atomic get+set -> executedCount=20 (expected=1)
```

단 1회만 실행되어야 하는 요청이 `get()`과 `set()` 사이의 경쟁 상태로 인해 20회나 중복 실행되었습니다.

### 실패 2. 예외 발생 시 `PROCESSING` 키 잔류로 인한 재시도 영구 차단

초기 구현에서는 `joinPoint.proceed()` 도중 일시적인 네트워크 타임아웃이나 유효성 검증 예외가 발생했을 때 `bucket.delete()`를 호출하지 않았습니다. 그 결과 `"PROCESSING"` 값이 TTL(24시간) 동안 Redis에 그대로 남았고, 클라이언트가 오류를 수정하거나 일시 장애가 복구된 뒤 같은 `Idempotency-Key`로 재시도해도 모든 요청이 `IdempotencyException`으로 거부되었습니다.

또한 Redis 키에 `requestURI`를 포함하지 않아 클라이언트가 서로 다른 엔드포인트(예: 결제 승인 API와 결제 취소 API)에 같은 키를 재사용하면 의도치 않은 키 충돌이 발생했습니다.

---

## 3. 원인 분석과 수정 전후 대조

앞선 실패를 해결하기 위해 키 선점 방식, 예외 복구, 키 범위, AOP 실행 순서를 다음과 같이 수정했습니다.

| 항목 | 첫 번째 시도 (Before) | 수정 후 (After) | 수정 이유 |
| :--- | :--- | :--- | :--- |
| **키 선점 방식** | `bucket.get()` 후 `bucket.set()` | `bucket.trySet("PROCESSING", ttl, SECONDS)` | Redis `SET NX EX`로 조회와 선점을 원자적으로 묶어 동시 통과 차단 |
| **예외 발생 시 처리** | `PROCESSING` 키 방치 | `catch` 블록에서 `bucket.delete()` 호출 | 일시적 오류 발생 후 동일 키로 정상 재시도 가능하도록 복구 |
| **Redis 키 범위** | `IDEMPOTENCY:{key}` | `IDEMPOTENCY:{requestURI}:{key}` | 서로 다른 API 엔드포인트 간 동일 키 충돌 방지 |
| **AOP 실행 순서** | `@Order` 미지정 | `@Order(Ordered.HIGHEST_PRECEDENCE)` | `@DistributedLock`(`HIGHEST + 1`)보다 먼저 실행해 불필요한 락 경합 차단 |

<div class="diagram-container">
<svg role="img" aria-labelledby="idempotent-flow-title idempotent-flow-desc" viewBox="0 0 960 220" xmlns="http://www.w3.org/2000/svg">
  <title id="idempotent-flow-title">IdempotencyAop와 DistributedLockAop 계층 실행 순서</title>
  <desc id="idempotent-flow-desc">HTTP 요청이 IdempotencyAop에서 Redis RBucket의 PROCESSING/DONE 상태를 먼저 검사한 뒤 DistributedLockAop를 거쳐 비즈니스 로직으로 진입하는 흐름</desc>
  <defs>
    <marker id="arr-idem-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-idem-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="220" fill="#f5f5f5" rx="8"/>

  <!-- Arrows -->
  <line x1="216" y1="112" x2="292" y2="112" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-idem-muted)"/>
  <line x1="540" y1="112" x2="616" y2="112" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-idem-accent)"/>
  <rect x="546" y="84" width="64" height="20" rx="2" fill="#f5f5f5"/>
  <text x="578" y="98" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">PASS</text>

  <!-- Nodes -->
  <rect x="40" y="68" width="176" height="88" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="128" y="102" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">HTTP 요청 진입</text>
  <text x="128" y="124" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Idempotency-Key 헤더</text>

  <rect x="292" y="56" width="248" height="112" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="416" y="90" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">IdempotencyAop</text>
  <text x="416" y="112" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">trySet("PROCESSING")</text>
  <text x="416" y="130" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#2d3142">@Order(HIGHEST)</text>
  <text x="416" y="148" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#4f5d75">성공 시 DONE / 예외 시 삭제</text>

  <rect x="616" y="68" width="304" height="88" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="768" y="100" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">DistributedLockAop</text>
  <text x="768" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">@Order(HIGHEST + 1)</text>
  <text x="768" y="138" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">PaymentFacade -&gt; DB Transaction</text>
</svg>
</div>

### 3.1 `@Idempotent` 어노테이션 정의

어노테이션에는 멱등성 키를 읽어올 HTTP 헤더 이름과 Redis에 상태를 보관할 TTL 두 가지 속성만 두었습니다.

```kotlin
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class Idempotent(
    val headerName: String = "Idempotency-Key", // 멱등성 키 HTTP 헤더 이름
    val ttlSeconds: Long = 86400L               // Redis 상태 유지 시간 (기본 24시간)
)
```

### 3.2 수정된 `IdempotencyAop` 구현

```kotlin
@Aspect
@Component
// DistributedLockAop(HIGHEST_PRECEDENCE + 1)보다 먼저 실행되도록 최상위 우선순위 고정
@Order(Ordered.HIGHEST_PRECEDENCE)
class IdempotencyAop(
    private val redissonClient: RedissonClient
) {
    @Around("@annotation(com.bank.system.common.Idempotent)")
    fun checkIdempotency(joinPoint: ProceedingJoinPoint): Any? {
        val signature = joinPoint.signature as MethodSignature
        val method = signature.method
        val idempotent = method.getAnnotation(Idempotent::class.java)
            ?: throw IllegalStateException("Idempotent annotation not found on method ${method.name}")

        // 1. 컨트롤러 시그니처에 HttpServletRequest를 강제하지 않기 위해 RequestContextHolder에서 조회
        val requestAttributes = RequestContextHolder.getRequestAttributes() as? ServletRequestAttributes
        val request = requestAttributes?.request ?: return joinPoint.proceed()

        val idempotencyKey = request.getHeader(idempotent.headerName)
        if (idempotencyKey.isNullOrBlank()) {
            throw IllegalArgumentException("${idempotent.headerName} 헤더가 누락되었습니다.")
        }

        // 2. URI를 키에 포함해 서로 다른 API 간 동일 키 충돌 방지
        val redisKey = "IDEMPOTENCY:${request.requestURI}:$idempotencyKey"
        val bucket = redissonClient.getBucket<String>(redisKey)

        // 3. Redis SET NX EX(trySet)로 키가 없을 때만 원자적으로 PROCESSING 상태 선점
        val isFirstRequest = bucket.trySet("PROCESSING", idempotent.ttlSeconds, TimeUnit.SECONDS)
        if (!isFirstRequest) {
            val status = bucket.get()
            if (status == "PROCESSING") {
                throw IdempotencyException("요청이 이미 처리 중입니다. 잠시 후 다시 시도해주세요.")
            } else if (status == "DONE") {
                throw IdempotencyException("이미 성공적으로 처리 완료된 요청입니다.")
            } else {
                throw IdempotencyException("요청 처리 상태를 알 수 없습니다.")
            }
        }

        return try {
            val result = joinPoint.proceed()
            bucket.set("DONE", idempotent.ttlSeconds, TimeUnit.SECONDS)
            result
        } catch (ex: Exception) {
            // 4. 비즈니스 로직 실패 시 키를 삭제해 클라이언트가 동일 키로 재시도할 수 있게 복구
            bucket.delete()
            throw ex
        }
    }
}
```

- **`RequestContextHolder` 활용**: 배치나 내부 메서드 호출처럼 웹 요청 컨텍스트가 없는 환경에서는 `request`가 `null`이 되므로 검증 없이 그대로 메서드를 실행합니다.
- **상태 구분 응답**: `trySet` 선점에 실패한 중복 요청은 현재 Redis 값을 읽어 `PROCESSING`(처리 중)과 `DONE`(이미 완료됨)을 구분해 예외 메시지를 반환합니다.

### 3.3 실제 서비스 적용 (`PaymentController`)

결제 API에서는 조회(`GET`)를 제외한 상태 변경 엔드포인트(`POST`)에만 `@Idempotent`를 붙였습니다.

```kotlin
@RestController
@RequestMapping("/api/v1/payments")
class PaymentController(
    private val paymentFacade: PaymentFacade
) {

    @GetMapping("/{orderId}")
    fun getPayment(
        @PathVariable orderId: String
    ): ResponseEntity<Payment> {
        return ResponseEntity.ok(paymentFacade.getPayment(orderId))
    }

    @Idempotent
    @PostMapping("/{orderId}/approve")
    fun approvePayment(
        @PathVariable orderId: String
    ): ResponseEntity<Payment> {
        return ResponseEntity.ok(paymentFacade.approvePayment(orderId))
    }

    @Idempotent
    @PostMapping("/{orderId}/cancel")
    fun cancelPayment(
        @PathVariable orderId: String
    ): ResponseEntity<Payment> {
        return ResponseEntity.ok(paymentFacade.cancelPayment(orderId))
    }
}
```

---

## 4. 파괴 테스트 검증

### 4.1 단건 통합 테스트의 한계 (`IdempotencyAopTest`)

초기에는 `MockHttpServletRequest`를 `RequestContextHolder`에 바인딩해 최초 요청 성공(`DONE` 저장), 순차 중복 요청 차단, 헤더 누락 예외를 검증하는 단건 통합 테스트를 작성했습니다.

```kotlin
@SpringBootTest
class IdempotencyAopTest @Autowired constructor(
    private val testIdempotencyService: TestIdempotencyService,
    private val redissonClient: RedissonClient
) {
    @BeforeEach
    fun setUp() {
        val request = MockHttpServletRequest()
        request.requestURI = "/api/test"
        request.addHeader("Idempotency-Key", "test-idempotency-key-1")
        RequestContextHolder.setRequestAttributes(ServletRequestAttributes(request))
    }

    @AfterEach
    fun tearDown() {
        RequestContextHolder.resetRequestAttributes()
    }

    @Test
    @DisplayName("멱등성 키가 없는 최초 요청은 정상적으로 실행되고 Redis 상태가 DONE으로 변경된다")
    fun successOnFirstRequest() {
        val redisKey = "IDEMPOTENCY:/api/test:test-idempotency-key-1"
        redissonClient.getBucket<String>(redisKey).delete()

        val result = testIdempotencyService.executeIdempotent("DATA")

        assertThat(result).isEqualTo("SUCCESS:DATA")
        val status = redissonClient.getBucket<String>(redisKey).get()
        assertThat(status).isEqualTo("DONE")
    }

    @Test
    @DisplayName("이미 처리 완료된 멱등성 키로 다시 요청하면 IdempotencyException이 발생한다")
    fun failOnDuplicateRequest() {
        val redisKey = "IDEMPOTENCY:/api/test:test-idempotency-key-1"
        redissonClient.getBucket<String>(redisKey).delete()

        testIdempotencyService.executeIdempotent("DATA1")

        assertThatThrownBy {
            testIdempotencyService.executeIdempotent("DATA2")
        }.isInstanceOf(IdempotencyException::class.java)
            .hasMessageContaining("이미 성공적으로 처리 완료된 요청입니다.")
    }

    @Test
    @DisplayName("멱등성 헤더가 없으면 IllegalArgumentException이 발생한다")
    fun failOnMissingHeader() {
        val request = MockHttpServletRequest()
        request.requestURI = "/api/test"
        RequestContextHolder.setRequestAttributes(ServletRequestAttributes(request))

        assertThatThrownBy {
            testIdempotencyService.executeIdempotent("DATA")
        }.isInstanceOf(IllegalArgumentException::class.java)
            .hasMessageContaining("Idempotency-Key 헤더가 누락되었습니다.")
    }
}

@Component
class TestIdempotencyService {
    @Idempotent
    fun executeIdempotent(data: String): String {
        return "SUCCESS:$data"
    }
}
```

하지만 단건 테스트는 순차 호출만 검증하므로, 동일 키로 100건의 요청이 동시에 몰렸을 때 정확히 1건만 통과하는지와 예외 발생 후 재시도가 정상 복구되는지는 확인하지 못합니다. 이를 검증하기 위해 동시성 파괴 테스트와 예외 복구 테스트를 추가했습니다.

### 4.2 동시 요청 100건 파괴 테스트 및 예외 복구 검증 (`ExecutorService` + `CountDownLatch`)

`RequestContextHolder`는 `ThreadLocal` 기반이므로 멀티스레드 테스트에서는 각 워커 스레드 내부에서 `ServletRequestAttributes`를 바인딩하고 `finally`에서 `resetRequestAttributes()`로 정리해야 `@Idempotent`가 정상 동작합니다.

32개 스레드 풀에서 `CountDownLatch`로 32개 워커 스레드를 동시에 출발시켜 동일한 `Idempotency-Key`를 가진 요청 100건을 실행하고, `trySet` 기반 `@Idempotent`가 정확히 1건만 실행하고 나머지 99건을 `IdempotencyException`으로 차단하는지 검증했습니다.

```kotlin
@SpringBootTest
class IdempotencyConcurrencyTest @Autowired constructor(
    private val concurrencyTargetService: IdempotencyConcurrencyTargetService,
    private val redissonClient: RedissonClient
) {

    @Test
    @DisplayName("동일 Idempotency-Key로 동시 요청 100건이 들어와도 비즈니스 로직은 정확히 1회만 실행된다")
    fun concurrent100RequestsExecuteExactlyOnce() {
        val threadCount = 100
        val poolSize = 32
        val uri = "/api/v1/payments/approve"
        val idempotencyKey = "idem-concurrent-key-1"
        val redisKey = "IDEMPOTENCY:$uri:$idempotencyKey"
        redissonClient.getBucket<String>(redisKey).delete()
        concurrencyTargetService.reset()

        val pool = Executors.newFixedThreadPool(poolSize)
        val ready = CountDownLatch(minOf(poolSize, threadCount))
        val start = CountDownLatch(1)
        val done = CountDownLatch(threadCount)

        val successCount = AtomicInteger(0)
        val rejectedCount = AtomicInteger(0)
        val unexpectedErrorCount = AtomicInteger(0)

        val startTime = System.currentTimeMillis()
        repeat(threadCount) {
            pool.submit {
                ready.countDown()
                start.await()
                val request = MockHttpServletRequest().apply {
                    requestURI = uri
                    addHeader("Idempotency-Key", idempotencyKey)
                }
                RequestContextHolder.setRequestAttributes(ServletRequestAttributes(request))
                try {
                    concurrencyTargetService.approveWithIdempotent("ORD-CONCURRENT-1")
                    successCount.incrementAndGet()
                } catch (e: IdempotencyException) {
                    rejectedCount.incrementAndGet()
                } catch (e: Exception) {
                    unexpectedErrorCount.incrementAndGet()
                } finally {
                    RequestContextHolder.resetRequestAttributes()
                    done.countDown()
                }
            }
        }

        ready.await()
        start.countDown()
        done.await()
        val elapsed = System.currentTimeMillis() - startTime
        pool.shutdown()

        val executedCount = concurrencyTargetService.executedCount.get()
        val finalStatus = redissonClient.getBucket<String>(redisKey).get()

        println("=== Idempotency Concurrency Test Result ===")
        println("With @Idempotent -> executedCount=$executedCount (expected=1), success=${successCount.get()}, rejected=${rejectedCount.get()}, unexpectedError=${unexpectedErrorCount.get()}, status=$finalStatus, elapsed=${elapsed}ms")

        assertThat(executedCount).isEqualTo(1)
        assertThat(successCount.get()).isEqualTo(1)
        assertThat(rejectedCount.get()).isEqualTo(threadCount - 1)
        assertThat(unexpectedErrorCount.get()).isEqualTo(0)
        assertThat(finalStatus).isEqualTo("DONE")
    }

    @Test
    @DisplayName("비즈니스 로직에서 예외가 발생하면 Redis 키가 삭제되어 동일 키로 재시도할 수 있다")
    fun retrySucceedsAfterTransientException() {
        val uri = "/api/v1/payments/approve"
        val idempotencyKey = "idem-retry-key-1"
        val redisKey = "IDEMPOTENCY:$uri:$idempotencyKey"
        redissonClient.getBucket<String>(redisKey).delete()

        val request = MockHttpServletRequest().apply {
            requestURI = uri
            addHeader("Idempotency-Key", idempotencyKey)
        }
        RequestContextHolder.setRequestAttributes(ServletRequestAttributes(request))

        try {
            // 1차 요청: 일시 오류 발생 -> bucket.delete()로 키 삭제
            assertThatThrownBy {
                concurrencyTargetService.approveWithFailureToggle(shouldFail = true)
            }.isInstanceOf(RuntimeException::class.java)

            assertThat(redissonClient.getBucket<String>(redisKey).get()).isNull()

            // 2차 재시도: 동일 키로 정상 처리 후 DONE 저장
            val result = concurrencyTargetService.approveWithFailureToggle(shouldFail = false)
            assertThat(result).isEqualTo("APPROVED")
            assertThat(redissonClient.getBucket<String>(redisKey).get()).isEqualTo("DONE")
        } finally {
            RequestContextHolder.resetRequestAttributes()
        }
    }
}

@Component
class IdempotencyConcurrencyTargetService {
    val executedCount = AtomicInteger(0)

    fun reset() {
        executedCount.set(0)
    }

    @Idempotent
    fun approveWithIdempotent(orderId: String): String {
        executedCount.incrementAndGet()
        Thread.sleep(50L) // PROCESSING 상태 경합 구간 재현
        return "APPROVED:$orderId"
    }

    @Idempotent
    fun approveWithFailureToggle(shouldFail: Boolean): String {
        if (shouldFail) {
            throw RuntimeException("일시적인 PG 통신 오류")
        }
        return "APPROVED"
    }
}
```

### 4.3 실측 결과

```text
=== Idempotency Concurrency Test Result ===
With @Idempotent -> executedCount=1 (expected=1), success=1, rejected=99, unexpectedError=0, status=DONE, elapsed=59ms
```

비원자적 `get()` + `set()` 방식에서는 100건 중 20건이 중복 실행되었지만, `trySet` 기반 `@Idempotent`를 적용한 결과 100건 중 정확히 1건만 실행되고 나머지 99건은 `IdempotencyException`으로 즉시 차단되었습니다. 전체 처리 시간도 59ms에 그쳐 중복 요청이 뒤단 락 대기열로 번지지 않았습니다.

---

## 5. 남은 트레이드오프와 운영 시 고려사항

현재 구현은 중복 요청이 들어왔을 때 `IdempotencyException`(409 Conflict)을 반환해 재실행을 차단하는 방식입니다. 실제 운영 환경에 적용할 때는 네 가지 트레이드오프를 함께 검토해야 합니다.

- **`PROCESSING` 상태 중 프로세스 비정상 종료 대응**: 현재 코드는 `PROCESSING`과 `DONE`에 동일한 `ttlSeconds`(24시간)를 적용합니다. 비즈니스 로직을 처리하던 중 OOM이나 `SIGKILL`로 JVM이 강제 종료되어 `catch` 블록의 `bucket.delete()`가 실행되지 못하면 키가 24시간 동안 `PROCESSING` 상태로 남습니다. 운영 환경에서는 `PROCESSING` 선점 시 짧은 TTL(외부 API 타임아웃 합산 시간 + 여유분)을 두고, 완료 후 `DONE`으로 갱신할 때 24시간 TTL을 부여하는 방식으로 분리해야 합니다.
- **응답 본문 재전송(Response Replay) 필요 여부**: 클라이언트가 첫 번째 요청의 응답을 네트워크 단절로 받지 못했을 때 409 예외 대신 첫 번째 응답 본문을 그대로 돌려주어야 한다면, `DONE` 상태를 저장할 때 직렬화된 응답 JSON을 함께 캐싱하도록 확장해야 합니다.
- **요청 페이로드 불일치 검증**: 현재는 `URI + Idempotency-Key`만으로 중복을 판별합니다. 클라이언트가 같은 키에 다른 결제 금액이나 다른 본문을 담아 보내는 실수까지 차단하려면 요청 바디의 해시값을 함께 저장해 비교하는 로직을 추가해야 합니다.
- **Redis 장애 시 정책**: 모든 상태 변경 API 앞단에 Redis가 놓이므로 Redis 장애 시 요청을 모두 실패시킬지(Fail-Close) 통과시킬지(Fail-Open) 정책을 정해두어야 합니다. 금융·결제 API에서는 중복 결제 방지가 우선이므로 Fail-Close를 기본으로 두고 Redis Sentinel 또는 Cluster 구성을 전제로 운영해야 합니다.
