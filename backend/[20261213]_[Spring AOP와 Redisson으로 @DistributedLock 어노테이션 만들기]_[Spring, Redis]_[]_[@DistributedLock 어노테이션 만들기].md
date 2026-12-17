# Spring AOP와 Redisson으로 @DistributedLock 어노테이션 만들기

결제 승인과 취소처럼 동시 요청이 겹치면 안 되는 API를 구현하면서 메서드마다 `RLock`을 꺼내고 `tryLock`과 `finally { unlock() }`을 반복 작성했습니다. 비즈니스 로직보다 락 제어 코드가 더 길어지면서 유지보수가 어려워졌고 이를 Kotlin과 Spring AOP, Redisson 기반의 `@DistributedLock` 어노테이션으로 분리하기로 결정했습니다.

이 글은 `@DistributedLock`을 처음 구현했을 때 마주한 실패 지점과 수정 전후 코드, 그리고 실제 Redis를 대상으로 동시 요청 100건을 쏘아 테스트한 결과를 정리하였습니다.

---

## 1. 문제 상황과 테스트 환경

단일 DB 인스턴스 환경이고 트랜잭션이 짧다면 `SELECT ... FOR UPDATE` 같은 DB 비관적 락으로도 동시성을 제어할 수 있습니다. 하지만 결제 도메인에서는 두 가지 구조적 한계가 드러났습니다.

- **DB 커넥션 점유 시간 증가**: 다중 서버 환경에서 동일 주문에 대한 중복 요청이 몰리면 트랜잭션이 시작된 뒤 락을 얻고 끝날 때까지 DB 커넥션을 쥐고 있게 됩니다. 대기 요청이 쌓이면 DB 커넥션 풀이 고갈됩니다.
- **외부 API 구간 보호 불가**: 결제 승인은 `출금 및 상태 변경(TX 1) -> PG사 승인 API 호출(트랜잭션 외부) -> 최종 상태 반영(TX 2)` 구조로 동작합니다. 단일 DB 트랜잭션에 묶인 비관적 락으로는 외부 API 호출 구간까지 포함한 전체 흐름을 보호할 수 없습니다.

애플리케이션 앞단의 Redis에서 먼저 요청을 걸러내면 DB까지 내려가는 경합을 줄일 수 있습니다. 클라이언트로는 Lettuce의 스핀 락 대신 Pub/Sub 방식으로 락 해제를 통지받는 Redisson을 선택해 불필요한 Redis 폴링 트래픽을 피했습니다.

### 테스트 환경

| 항목 | 사양 |
| :--- | :--- |
| **OS / CPU / 메모리** | macOS / Apple M1 Pro / 메모리 16GB |
| **런타임 및 프레임워크** | Kotlin 2.1.20, Spring Boot 3.4.5, OpenJDK 21.0.5 (Zulu) |
| **Redis / Redisson** | Redis 8.10.3 (로컬 단일 인스턴스), Redisson 3.45.1 |

---

## 2. 첫 번째 시도와 실패 기록

처음 작성한 AOP 코드는 어노테이션에서 키를 읽어 `tryLock`을 걸고 `finally`에서 `lock.unlock()`을 바로 호출하는 단순한 형태였습니다.

```kotlin
// 첫 번째 시도: @Order 미지정 및 unlock 조건 검사 누락
@Aspect
@Component
class DistributedLockAop(
    private val redissonClient: RedissonClient
) {
    @Around("@annotation(com.bank.system.common.DistributedLock)")
    fun lock(joinPoint: ProceedingJoinPoint): Any? {
        val lock = redissonClient.getLock(resolveLockName(joinPoint))
        return try {
            val available = lock.tryLock(5L, 10L, TimeUnit.SECONDS)
            if (!available) throw LockAcquisitionException()
            joinPoint.proceed()
        } finally {
            // 문제 1: 락 획득 실패 또는 leaseTime 만료 상태에서도 무조건 unlock 호출
            lock.unlock()
        }
    }
}
```

이 초기 구현은 두 가지 조건에서 바로 깨졌습니다.

### 실패 1. `leaseTime` 초과 또는 락 획득 실패 시 `IllegalMonitorStateException` 발생

`finally` 블록에서 소유 여부를 확인하지 않고 `lock.unlock()`을 호출하자, 락 획득에 실패해 `LockAcquisitionException`을 던진 뒤 `finally`로 진입한 경우와 작업 시간이 `leaseTime`을 넘겨 Redis에서 락이 이미 만료된 경우 모두 `IllegalMonitorStateException`이 발생해 원래 예외나 정상 응답을 덮어버렸습니다.

아래 테스트로 `leaseTime`(1초) 초과 상황을 재현했습니다.

```kotlin
@SpringBootTest
class DistributedLockFailureReproTest @Autowired constructor(
    private val redissonClient: RedissonClient
) {

    @Test
    @DisplayName("leaseTime(1초)을 초과한 뒤 isHeldByCurrentThread 확인 없이 unlock하면 IllegalMonitorStateException이 발생한다")
    fun unlockAfterLeaseTimeThrowsIllegalMonitorStateException() {
        val lock = redissonClient.getLock("LOCK:REPRO:LEASE-EXPIRED")
        val acquired = lock.tryLock(1L, 1L, TimeUnit.SECONDS)
        require(acquired) { "락 획득 실패" }

        try {
            // leaseTime(1초)을 의도적으로 초과하는 작업 시뮬레이션
            Thread.sleep(1500L)
        } finally {
            // 실패 재현: 현재 스레드 소유 여부 확인 없이 호출
            lock.unlock()
        }
    }
}
```

```text
java.lang.IllegalMonitorStateException: attempt to unlock lock, not locked by current thread by node id: 0c71b889-0ab8-4898-8ff8-addf430c932b thread-id: 1
	at org.redisson.RedissonBaseLock.lambda$unlockAsync0$2(RedissonBaseLock.java:172)
	at java.base/java.util.concurrent.CompletableFuture.uniHandle(CompletableFuture.java:934)
	at java.base/java.util.concurrent.CompletableFuture$UniHandle.tryFire(CompletableFuture.java:911)
	at java.base/java.util.concurrent.CompletableFuture.postComplete(CompletableFuture.java:510)
	at java.base/java.util.concurrent.CompletableFuture.complete(CompletableFuture.java:2179)
	at org.redisson.command.RedisExecutor.handleSuccess(RedisExecutor.java:677)
	at org.redisson.command.RedisExecutor.handleResult(RedisExecutor.java:653)
	at org.redisson.command.RedisExecutor.checkAttemptPromise(RedisExecutor.java:630)
```

### 실패 2. `@Order` 미지정으로 인한 트랜잭션 커밋 전 락 해제

`@Order`를 지정하지 않은 AOP는 기본 우선순위(`Ordered.LOWEST_PRECEDENCE`)를 가집니다. 이 상태에서는 `@Transactional` 프록시가 바깥에, `DistributedLockAop`가 안쪽에 감싸질 수 있습니다.

그 결과 `트랜잭션 시작 -> 락 획득 -> 비즈니스 로직 실행 -> 락 해제 -> 트랜잭션 커밋` 순서로 실행되면서 커밋이 완료되기 전에 대기하던 다른 스레드가 락을 획득해 커밋 전 데이터를 읽어버리는 정합성 문제가 발생했습니다.

---

## 3. 원인 분석과 수정 전후 대조

앞선 두 가지 실패를 해결하기 위해 실행 순서와 해제 조건, 키 공유 규칙을 다음과 같이 수정했습니다.

| 항목 | 첫 번째 시도 (Before) | 수정 후 (After) | 수정 이유 |
| :--- | :--- | :--- | :--- |
| **AOP 실행 순서** | `@Order` 미지정 | `@Order(Ordered.HIGHEST_PRECEDENCE + 1)` | `@Transactional`보다 바깥에서 실행해 커밋 완료 후 락 해제 보장 |
| **락 해제 조건** | `finally { lock.unlock() }` | `if (lock.isHeldByCurrentThread) lock.unlock()` | 획득 실패 및 `leaseTime` 만료 시 `IllegalMonitorStateException` 차단 |
| **락 키 범위** | 메서드별 고정 키 | `LOCK:{prefix or methodName}:{SpEL key}` | 결제 승인·취소처럼 서로 다른 메서드가 동일 주문 자원을 공유할 수 있게 분리 |
| **키 평가 실패** | null 문자열 변환 위험 | `?: throw IllegalArgumentException(...)` | 잘못된 `"LOCK:ORDER:null"` 전역 락 생성 방지 |

<div class="diagram-container">
<svg role="img" aria-labelledby="distlock-order-title distlock-order-desc" viewBox="0 0 960 220" xmlns="http://www.w3.org/2000/svg">
  <title id="distlock-order-title">DistributedLockAop와 Transactional 실행 순서</title>
  <desc id="distlock-order-desc">DistributedLockAop가 tryLock으로 락을 먼저 획득한 뒤 Transactional 범위에서 비즈니스 로직과 커밋을 완료하고 마지막에 unlock으로 락을 해제하는 순서</desc>
  <defs>
    <marker id="arr-lock-muted" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#4f5d75"/>
    </marker>
    <marker id="arr-lock-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <rect width="960" height="220" fill="#f5f5f5" rx="8"/>

  <!-- Arrows -->
  <line x1="224" y1="112" x2="296" y2="112" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-lock-accent)"/>
  <line x1="624" y1="112" x2="696" y2="112" stroke="#4f5d75" stroke-width="1.5" marker-end="url(#arr-lock-muted)"/>

  <!-- Nodes -->
  <rect x="40" y="64" width="184" height="96" rx="6" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="132" y="98" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">1. 락 획득</text>
  <text x="132" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">lock.tryLock()</text>
  <text x="132" y="138" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#2d3142">@Order(HIGHEST + 1)</text>

  <rect x="296" y="56" width="328" height="112" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="460" y="92" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">2. 트랜잭션 및 비즈니스 로직</text>
  <text x="460" y="114" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">TX Begin -&gt; Business Logic -&gt; TX Commit</text>
  <text x="460" y="136" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#4f5d75">커밋 완료 전까지 락 점유 유지</text>

  <rect x="696" y="64" width="224" height="96" rx="6" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="808" y="98" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">3. 락 해제</text>
  <text x="808" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">isHeldByCurrentThread</text>
  <text x="808" y="138" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">finally { lock.unlock() }</text>
</svg>
</div>

### 3.1 `@DistributedLock` 어노테이션 정의

```kotlin
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class DistributedLock(
    val key: String,                         // SpEL 표현식 (예: "#orderId")
    val prefix: String = "",                 // 락 네임스페이스 (미지정 시 메서드명 사용)
    val waitTime: Long = 5L,                 // 락 획득 대기 시간 (기본 5초)
    val leaseTime: Long = 10L,               // 락 자동 만료 임대 시간 (기본 10초)
    val timeUnit: TimeUnit = TimeUnit.SECONDS
)
```

### 3.2 수정된 `DistributedLockAop` 구현

```kotlin
@Aspect
@Component
// @Idempotent(HIGHEST_PRECEDENCE) 다음이자 @Transactional보다 먼저 실행되도록 순서 고정
@Order(Ordered.HIGHEST_PRECEDENCE + 1)
class DistributedLockAop(
    private val redissonClient: RedissonClient
) {

    // 파서 인스턴스는 스레드 안전하므로 필드로 재사용
    private val parser = SpelExpressionParser()

    @Around("@annotation(com.bank.system.common.DistributedLock)")
    fun lock(joinPoint: ProceedingJoinPoint): Any? {
        val signature = joinPoint.signature as MethodSignature
        val method = signature.method
        val distributedLock = method.getAnnotation(DistributedLock::class.java)
            ?: throw IllegalStateException("DistributedLock annotation not found on method ${method.name}")

        // 1. 메서드 파라미터 이름과 인자를 SpEL 컨텍스트에 바인딩 (-parameters 컴파일 옵션 필요)
        val context = StandardEvaluationContext().apply {
            val parameterNames = signature.parameterNames
            val args = joinPoint.args
            for (i in parameterNames.indices) {
                setVariable(parameterNames[i], args[i])
            }
        }

        // 2. 평가 결과가 null이면 잘못된 공통 락 키 생성을 막기 위해 즉시 예외 발생
        val dynamicKey = parser.parseExpression(distributedLock.key).getValue(context)?.toString()
            ?: throw IllegalArgumentException("DistributedLock key evaluation returned null on method ${method.name}")

        // 3. prefix 지정 시 서로 다른 메서드 간 동일 리소스 락 공유
        val namespace = distributedLock.prefix.ifBlank { method.name }
        val lockName = "LOCK:$namespace:$dynamicKey"
        val lock = redissonClient.getLock(lockName)

        return try {
            val available: Boolean = lock.tryLock(
                distributedLock.waitTime,
                distributedLock.leaseTime,
                distributedLock.timeUnit
            )

            if (!available) {
                throw LockAcquisitionException()
            }

            joinPoint.proceed()
        } finally {
            // 4. 현재 스레드가 락을 실제로 점유 중인 경우에만 해제
            if (lock.isHeldByCurrentThread) {
                lock.unlock()
            }
        }
    }
}
```

### 3.3 실제 서비스 적용 (`PaymentFacade`)

결제 승인과 취소 오케스트레이션을 담당하는 `PaymentFacade`에서는 서로 다른 두 메서드에 동일한 `prefix = "ORDER"`와 `key = "#orderId"`를 지정했습니다. 두 메서드 모두 `LOCK:ORDER:{orderId}` 키를 공유하므로 같은 주문에 대해 승인이 진행 중일 때 취소 요청이 동시에 들어와도 직렬화됩니다.

```kotlin
@Service
class PaymentFacade(
    private val paymentTransactionService: PaymentTransactionService,
    private val pgPort: PgPort
) {

    @DistributedLock(prefix = "ORDER", key = "#orderId")
    fun approvePayment(
        orderId: String,
        requesterId: Long? = null,
        isAdmin: Boolean = false
    ): Payment {
        return executeApprovalFlow(...)
    }

    @DistributedLock(prefix = "ORDER", key = "#orderId")
    fun cancelPayment(
        orderId: String,
        requesterId: Long? = null,
        isAdmin: Boolean = false
    ): Payment {
        // 1단계: 취소 준비 (TX) -> 2단계: PG사 취소 요청 -> 3단계: 최종 반영 (TX)
        ...
    }
}
```

---

## 4. 파괴 테스트 검증

### 4.1 Mock 단위 테스트의 한계

초기에는 `AspectJProxyFactory`와 `MockK`를 조합한 단위 테스트(`DistributedLockAopTest`)로 프록시 동작, `prefix` 공유 키 생성, 락 획득 실패 시 `LockAcquisitionException` 발생과 `unlock()` 미호출을 검증했습니다.

```kotlin
class DistributedLockAopTest {

    private val redissonClient = mockk<RedissonClient>()
    private val rLock = mockk<RLock>(relaxed = true)
    private val proxyService: TestLockService

    init {
        val factory = AspectJProxyFactory(TestLockService())
        factory.addAspect(DistributedLockAop(redissonClient))
        proxyService = factory.getProxy()
    }

    @Test
    @DisplayName("동일한 prefix(ORDER)를 지정한 서로 다른 메서드는 동일한 리소스 락 키(LOCK:ORDER:orderId)를 공유한다")
    fun sharedPrefixMethodsUseIdenticalLockKey() {
        val orderId = "ORD-2026-001"
        val expectedSharedLockName = "LOCK:ORDER:$orderId"

        every { redissonClient.getLock(expectedSharedLockName) } returns rLock
        every { rLock.tryLock(5L, 10L, TimeUnit.SECONDS) } returns true
        every { rLock.isHeldByCurrentThread } returns true

        proxyService.approveOrder(orderId)
        proxyService.cancelOrder(orderId)

        verify(exactly = 2) { redissonClient.getLock(expectedSharedLockName) }
        verify(exactly = 2) { rLock.unlock() }
    }

    @Test
    @DisplayName("락 획득에 실패하면 LockAcquisitionException을 던진다")
    fun lockAcquisitionFailureThrowsLockAcquisitionException() {
        val orderId = "ORD-BUSY-001"
        val expectedLockName = "LOCK:ORDER:$orderId"

        every { redissonClient.getLock(expectedLockName) } returns rLock
        every { rLock.tryLock(5L, 10L, TimeUnit.SECONDS) } returns false
        every { rLock.isHeldByCurrentThread } returns false

        val ex = assertThrows<LockAcquisitionException> {
            proxyService.approveOrder(orderId)
        }

        assertEquals(ErrorCode.LOCK_ACQUISITION_FAILED, ex.errorCode)
        verify(exactly = 0) { rLock.unlock() }
    }
}
```

하지만 Mock 테스트는 실제 멀티스레드 경합과 Redis 네트워크 I/O를 거치지 않습니다. 실제 환경에서 락이 경합을 막는지 확인하기 위해 100스레드 동시 요청 통합 테스트를 추가했습니다.

### 4.2 동시 요청 100건 파괴 테스트 (`ExecutorService` + `CountDownLatch`)

32개 스레드 풀에서 `CountDownLatch`로 100개 요청을 동시에 출발시켜, 락이 없는 상태(Lost Update 발생)와 `@DistributedLock` 적용 상태를 같은 조건에서 대조했습니다.

```kotlin
@SpringBootTest
class DistributedLockConcurrencyTest @Autowired constructor(
    private val concurrencyTargetService: ConcurrencyTargetService
) {

    @Test
    @DisplayName("동시 요청 100건에서 락이 없으면 카운트 유실이 발생하고 @DistributedLock 적용 시 100건이 정확히 반영된다")
    fun concurrent100RequestsWithAndWithoutDistributedLock() {
        val threadCount = 100
        val pool = Executors.newFixedThreadPool(32)

        // 1. 락 없는 상태 (경합 유실 대조군)
        concurrencyTargetService.reset()
        val noLockStart = System.currentTimeMillis()
        runConcurrently(pool, threadCount) {
            concurrencyTargetService.decreaseWithoutLock("ORD-CONCURRENT-1")
        }
        val noLockElapsed = System.currentTimeMillis() - noLockStart
        val noLockCount = concurrencyTargetService.count

        // 2. @DistributedLock 적용 상태 (검증 대상)
        concurrencyTargetService.reset()
        val lockSuccess = AtomicInteger(0)
        val lockFail = AtomicInteger(0)
        val withLockStart = System.currentTimeMillis()
        runConcurrently(pool, threadCount) {
            try {
                concurrencyTargetService.decreaseWithLock("ORD-CONCURRENT-1")
                lockSuccess.incrementAndGet()
            } catch (e: Exception) {
                lockFail.incrementAndGet()
            }
        }
        val withLockElapsed = System.currentTimeMillis() - withLockStart
        val withLockCount = concurrencyTargetService.count

        pool.shutdown()

        println("=== Concurrency Test Result ===")
        println("Without Lock -> finalCount=$noLockCount (expected=100), elapsed=${noLockElapsed}ms")
        println("With Lock    -> finalCount=$withLockCount (expected=100), success=${lockSuccess.get()}, fail=${lockFail.get()}, elapsed=${withLockElapsed}ms")

        assertThat(withLockCount).isEqualTo(threadCount)
    }

    private fun runConcurrently(
        pool: ExecutorService,
        count: Int,
        task: () -> Unit
    ) {
        val ready = CountDownLatch(count)
        val start = CountDownLatch(1)
        val done = CountDownLatch(count)

        repeat(count) {
            pool.submit {
                ready.countDown()
                start.await()
                try {
                    task()
                } finally {
                    done.countDown()
                }
            }
        }
        ready.await()
        start.countDown()
        done.await()
    }
}

@Component
class ConcurrencyTargetService {
    var count: Int = 0
        private set

    fun reset() {
        count = 0
    }

    fun decreaseWithoutLock(orderId: String) {
        val current = count
        Thread.sleep(5L) // DB 조회-계산-저장 간 경합 구간 재현
        count = current + 1
    }

    @DistributedLock(prefix = "TEST_ORDER", key = "#orderId", waitTime = 10L, leaseTime = 5L)
    fun decreaseWithLock(orderId: String) {
        val current = count
        Thread.sleep(5L)
        count = current + 1
    }
}
```

### 4.3 실측 결과

```text
=== Concurrency Test Result ===
Without Lock -> finalCount=4 (expected=100), elapsed=29ms
With Lock    -> finalCount=100 (expected=100), success=100, fail=0, elapsed=769ms
```

---

## 5. 남은 트레이드오프와 운영 시 고려사항

- **`leaseTime`과 외부 PG 타임아웃 설정**: 외부 PG사를 호출하는 구간에 락을 걸 때는 외부 통신 타임아웃 합산 시간보다 `leaseTime`을 넉넉히 잡아야 합니다. 작업이 끝나기 전에 락이 만료되면 다른 요청이 동시에 진입할 수 있습니다.
- **프록시 Self-Invocation 제약**: Spring AOP 프록시 기반이므로 같은 클래스 내부에서 `this.method()`로 호출하면 `@DistributedLock`이 동작하지 않습니다. 이 프로젝트에서는 `PaymentFacade`가 `PaymentTransactionService`를 호출하는 퍼사드 구조로 빈을 분리해 우회했습니다.
- **Redis 단일 장애점 대응**: 모든 동시성 제어가 Redis에 의존하게 되므로 운영 환경에서는 단일 인스턴스가 아닌 Sentinel 또는 Cluster 구성을 전제로 해야 합니다.
- **순차 중복 요청 한계**: `@DistributedLock`은 동시에 들어온 요청만 직렬화합니다. 첫 번째 요청이 빠르게 끝나 락을 반납한 직후 사용자가 버튼을 한 번 더 누르거나 클라이언트가 재시도한 요청은 막지 못합니다. 이 문제는 앞단에 배치한 `@Idempotent` 멱등성 어노테이션으로 분리해 해결했습니다.
