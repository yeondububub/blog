# Spring AOP와 Redisson으로 @DistributedLock 어노테이션 만들기

결제 승인이나 취소처럼 동시 요청이 들어오면 안 되는 비즈니스 로직을 다루다 보면 분산 락을 코드 곳곳에 직접 작성하게 됩니다. 메서드마다 `RLock`을 가져오고 `tryLock`과 `finally { unlock() }`을 반복하다 보면 핵심 로직보다 락 제어 코드가 더 눈에 띄기 시작합니다.

이 글에서는 Kotlin과 Spring AOP, Redisson을 사용해 선언적으로 락을 걸 수 있는 `@DistributedLock` 어노테이션의 설계와 구현 과정을 정리합니다.

---

## DB 비관적 락 대신 Redis 분산 락을 선택한 이유

처음부터 분산 락을 도입할 필요는 없습니다. 단일 DB 인스턴스 환경이고 트랜잭션이 짧다면 `SELECT ... FOR UPDATE` 같은 비관적 락으로도 충분합니다.

다중 서버 환경에서 동일 주문에 대한 중복 요청이 몰리면 상황이 달라집니다. DB 비관적 락은 트랜잭션이 시작된 뒤 락을 얻고 끝날 때까지 DB 커넥션을 점유합니다. 락을 기다리는 요청이 많아지면 DB 커넥션 풀이 고갈되기 쉽습니다. 애플리케이션 앞단의 Redis에서 먼저 요청을 걸러내면 DB까지 내려가는 경합을 줄일 수 있습니다.

하나의 비즈니스 흐름이 여러 개의 짧은 트랜잭션과 외부 API 호출로 나뉘는 경우도 마찬가지입니다. 예를 들어 결제 승인은 출금 및 상태 변경(TX 1) -> PG사 승인 API 호출(트랜잭션 외부) -> 최종 상태 반영(TX 2) 구조로 동작합니다. 단일 DB 트랜잭션에 묶인 비관적 락으로는 외부 API 호출 구간까지 포함한 전체 흐름을 보호할 수 없습니다.

Redisson은 Lettuce처럼 스핀 락으로 계속 Redis에 요청을 보내지 않고 Pub/Sub 방식으로 락 해제를 통지받기 때문에 네트워크 트래픽과 Redis CPU 부하를 줄이는 데도 유리합니다.

---

## 1. `@DistributedLock` 어노테이션 정의

어노테이션에는 락 키를 동적으로 만들기 위한 `key`, 여러 메서드가 같은 락을 공유할 때 쓰는 `prefix`, 그리고 대기 시간과 점유 시간 설정을 담았습니다.

```kotlin
@Target(AnnotationTarget.FUNCTION)
@Retention(AnnotationRetention.RUNTIME)
annotation class DistributedLock(
    val key: String,
    val prefix: String = "",
    val waitTime: Long = 5L,
    val leaseTime: Long = 10L,
    val timeUnit: TimeUnit = TimeUnit.SECONDS
)
```

- `key`: SpEL 표현식으로 메서드 파라미터에서 값을 꺼낼 때 사용합니다. (예: `"#orderId"`)
- `prefix`: 락 키의 네임스페이스입니다. 비워 두면 AOP에서 메서드 이름을 대신 사용합니다.
- `waitTime`: 락을 얻기 위해 대기하는 최대 시간입니다. 기본값은 5초입니다.
- `leaseTime`: 락을 획득한 뒤 자동으로 해제되기까지의 임대 시간입니다. 기본값은 10초입니다.

---

## 2. AOP 구현 (`DistributedLockAop`)

어노테이션이 붙은 메서드를 가로채서 락 키를 조립하고 락을 획득한 뒤 메서드를 실행하는 AOP 클래스입니다.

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

```kotlin
@Aspect
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 1)
class DistributedLockAop(
    private val redissonClient: RedissonClient
) {

    private val parser = SpelExpressionParser()

    @Around("@annotation(com.bank.system.common.DistributedLock)")
    fun lock(joinPoint: ProceedingJoinPoint): Any? {
        val signature = joinPoint.signature as MethodSignature
        val method = signature.method
        val distributedLock = method.getAnnotation(DistributedLock::class.java)
            ?: throw IllegalStateException("DistributedLock annotation not found on method ${method.name}")

        val context = StandardEvaluationContext().apply {
            val parameterNames = signature.parameterNames
            val args = joinPoint.args
            for (i in parameterNames.indices) {
                setVariable(parameterNames[i], args[i])
            }
        }

        val dynamicKey = parser.parseExpression(distributedLock.key).getValue(context)?.toString()
            ?: throw IllegalArgumentException("DistributedLock key evaluation returned null on method ${method.name}")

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
            if (lock.isHeldByCurrentThread) {
                lock.unlock()
            }
        }
    }
}
```

### 2.1 `@Order`로 트랜잭션보다 바깥에서 실행하기
락 획득 -> 트랜잭션 시작 -> 비즈니스 로직 및 커밋 -> 락 해제 순서가 반드시 지켜져야 합니다. 이를 위해 `@Order(Ordered.HIGHEST_PRECEDENCE + 1)`을 붙여 `@Transactional`보다 먼저 실행되고 더 늦게 끝나도록 순서를 잡았습니다. 트랜잭션이 커밋되기 전에 분산 락이 먼저 풀리면 대기하던 다른 요청이 아직 커밋되지 않은 이전 데이터를 읽는 정합성 문제가 생깁니다.

### 2.2 SpEL 기반 동적 키 바인딩
`MethodSignature`에서 파라미터 이름과 인자 배열을 꺼내 `StandardEvaluationContext`에 넣어두고 `SpelExpressionParser`로 `key` 표현식을 평가합니다. Kotlin 프로젝트라면 컴파일 옵션에 `-parameters`가 켜져 있어 파라미터 이름이 추출되는지 확인해 두는 편이 좋습니다. Spring Boot Gradle 플러그인을 쓰면 이 옵션이 기본으로 포함됩니다. 평가 결과가 `null`이면 잘못된 락 키가 만들어지지 않도록 바로 예외를 던집니다.

### 2.3 `prefix`를 통한 메서드 간 락 공유
서로 다른 메서드가 같은 자원을 건드릴 때는 `prefix`를 맞춰 주어야 합니다. 코드에서는 `namespace`를 정할 때 `distributedLock.prefix.ifBlank { method.name }`을 사용합니다. 기본값으로 메서드명을 쓰면 메서드마다 독립적인 락이 걸립니다.

### 2.4 `isHeldByCurrentThread` 확인 후 해제
`finally` 블록에서 무작정 `lock.unlock()`을 호출하면 두 가지 상황에서 예외가 납니다. 락 획득에 실패해 `LockAcquisitionException`을 던지고 `finally`로 들어온 경우와 메서드 실행 시간이 `leaseTime`을 넘겨 이미 락이 만료된 경우입니다. `lock.isHeldByCurrentThread`로 현재 스레드가 실제로 락을 쥐고 있는지 먼저 확인한 뒤 해제하면 `IllegalMonitorStateException`을 막을 수 있습니다.

---

## 3. 실제 서비스에서의 활용 (`PaymentFacade`)

결제 승인과 취소 오케스트레이션을 담당하는 `PaymentFacade`에서는 다음처럼 사용합니다.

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

`approvePayment`와 `cancelPayment`는 서로 다른 메서드이지만 둘 다 `prefix = "ORDER"`와 `key = "#orderId"`를 지정했습니다. 두 메서드 모두 `LOCK:ORDER:{orderId}`라는 동일한 키를 사용하므로 같은 주문에 대해 결제 승인이 진행 중일 때 취소 요청이 동시에 들어와도 락으로 직렬화됩니다.

---

## 4. 테스트 작성하기 (`DistributedLockAopTest`)

실제 Redis를 띄우지 않고도 AOP가 의도대로 프록시를 감싸고 락을 획득·해제하는지 검증할 수 있습니다. `AspectJProxyFactory`와 `MockK`를 조합하면 가벼운 단위 테스트만으로 핵심 동작을 빠르게 확인합니다.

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
    @DisplayName("prefix 미지정 시 메서드명을 네임스페이스로 사용하여 락을 획득하고 종료 시 해제한다")
    fun lockAcquireAndReleaseWithMethodNameNamespace() {
        val lockKey = "LOCK-TEST-001"
        val expectedLockName = "LOCK:executeWithLock:$lockKey"

        every { redissonClient.getLock(expectedLockName) } returns rLock
        every { rLock.tryLock(1L, 10L, TimeUnit.SECONDS) } returns true
        every { rLock.isHeldByCurrentThread } returns true

        val result = proxyService.executeWithLock(lockKey)

        assertThat(result).isEqualTo("SUCCESS")
        verify(exactly = 1) { rLock.tryLock(1L, 10L, TimeUnit.SECONDS) }
        verify(exactly = 1) { rLock.unlock() }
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

---

## 5. 도입 시 고려해야 할 점

- **`leaseTime`과 외부 API 타임아웃**: 결제처럼 외부 PG사를 호출하는 구간에 락을 걸 때는 외부 통신 타임아웃 합산 시간보다 `leaseTime`을 넉넉히 잡아야 합니다. 작업이 끝나기 전에 락이 만료되면 다른 요청이 동시에 진입할 수 있습니다.
- **프록시 Self-Invocation 주의**: Spring AOP 기반이므로 같은 클래스 내부에서 `this.method()` 형태로 메서드를 호출하면 `@DistributedLock`이 동작하지 않습니다. 외부에서 빈을 통해 호출하는 구조로 분리해야 합니다. 이 프로젝트에서는 `PaymentFacade`가 `PaymentTransactionService`를 호출하는 퍼사드 구조로 분리되어 있습니다.
- **Redis 가용성**: 운영 환경에서는 단일 인스턴스가 아닌 Sentinel이나 Cluster 구성을 고려해야 합니다. 모든 동시성 제어가 Redis에 의존하기 때문입니다.
