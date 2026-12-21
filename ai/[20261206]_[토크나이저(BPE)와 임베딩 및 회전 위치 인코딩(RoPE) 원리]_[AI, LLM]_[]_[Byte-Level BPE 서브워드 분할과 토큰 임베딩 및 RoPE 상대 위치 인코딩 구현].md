# 토크나이저(BPE)와 임베딩 및 회전 위치 인코딩(RoPE) 원리

거대 언어 모델(LLM)은 사람이 읽는 문자열을 그대로 입력받지 못합니다. 행렬 곱 연산으로 동작하는 신경망에 텍스트를 전달하려면 먼저 문자열을 정수 인덱스 시퀀스로 분할하고, 각 정수를 고정 차원의 연속 실수 벡터로 사상(Mapping)해야 합니다. 나아가 모든 토큰을 병렬로 처리하는 Transformer 구조에서는 토큰들이 문장 안에서 몇 번째 위치에 놓여 있는지도 벡터에 함께 반영해야 합니다.

이 과정은 **토크나이저(BPE)**, **토큰 임베딩(Token Embedding)**, **위치 인코딩(RoPE, Rotary Position Embedding)** 세 단계로 구성됩니다. 본 문서에서는 기존 텍스트 표현 방식의 한계를 짚어보고, 현대 LLM(GPT, LLaMA, Qwen 계열)이 채택하고 있는 Byte-Level BPE와 RoPE의 동작 원리 및 PyTorch 기반 구현을 분석합니다.

---

## 1. 기술적 배경 및 문제 제기 (기존 방식의 한계점)

문자열을 모델 입력으로 변환하는 초기 기법들은 어휘 크기, 미등록 단어(OOV), 순서 정보 손실 측면에서 다음과 같은 한계를 가집니다.

### 1.1 단어 단위와 문자 단위 토큰화의 양극단
- **단어 단위(Word-level) 토큰화**: 공백이나 형태소 기준으로 어휘 사전(Vocabulary)을 만들면 신조어나 오타, 활용형이 등장할 때마다 사전에 없는 `<UNK>`(Unknown) 토큰으로 뭉개져 정보가 손실됩니다. 모든 굴절어와 파생어를 사전에 넣으면 어휘 크기 $V$가 수백만 개로 커져 임베딩 행렬($V \times d$)의 메모리와 소프트맥스 연산 비용이 과도해집니다.
- **문자 단위(Character-level) 토큰화**: ASCII나 유니코드 문자 단위로 쪼개면 `<UNK>`는 사라지지만, 한 문장이 수백~수천 개의 토큰으로 길어집니다. 시퀀스 길이 $L$이 늘어나면 Self-Attention의 연산량 $O(L^2)$이 급증하고 개별 문자는 독자적인 의미를 담기 어렵습니다.

### 1.2 원-핫 인코딩의 의미 단절과 차원의 저주
토큰 ID를 어휘 크기 $V$ 차원의 원-핫(One-Hot) 벡터로 표현하면 모든 토큰 쌍의 내적이 $0$이 되어 직교합니다. 따라서 의미가 유사한 단어(`"고양이"`와 `"강아지"`) 사이의 거리 정보나 의미적 유사도를 표현할 수 없습니다.

### 1.3 절대 위치 인코딩(Absolute Positional Encoding)의 길이 외삽 한계
초기 Transformer는 각 위치 인덱스 $m$에 고정된 사인·코사인 벡터나 학습된 절대 위치 벡터 $p_m$을 토큰 임베딩에 더하는(`x_m + p_m`) 방식을 사용했습니다. 그러나 이 방식은 위치 정보가 단어 의미 벡터와 덧셈으로 섞여 버리며, 학습 시 본 최대 문맥 길이(예: 2,048 토큰)를 초과하는 긴 입력이 들어오면 학습되지 않은 위치 벡터 구간에서 추론 정확도가 급격히 떨어집니다.

---

## 2. 핵심 개념 설명

텍스트가 입력되어 Transformer의 Attention 연산 직전 벡터로 변환되는 전체 파이프라인은 다음과 같습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="bpe-emb-rope-title bpe-emb-rope-desc" viewBox="0 0 960 300" xmlns="http://www.w3.org/2000/svg">
  <title id="bpe-emb-rope-title">토크나이저, 토큰 임베딩 및 RoPE 위치 인코딩 파이프라인</title>
  <desc id="bpe-emb-rope-desc">원문 문자열이 Byte-Level BPE를 통해 서브워드 토큰 ID로 변환되고 nn.Embedding 룩업 테이블을 거쳐 밀집 벡터가 된 뒤 Query와 Key에 RoPE 회전 변환이 적용되는 흐름</desc>
  <defs>
    <marker id="arr-bpe-ink" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#2d3142"/>
    </marker>
    <marker id="arr-bpe-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <!-- Canvas Background -->
  <rect width="960" height="300" fill="#f5f5f5" rx="8"/>

  <!-- Outer Zone -->
  <rect x="24" y="20" width="912" height="260" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="44" y="44" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">LLM 입력 표현 파이프라인 (텍스트에서 상대 위치가 반영된 Query / Key 벡터까지)</text>

  <!-- 1. ARROWS (drawn before boxes) -->
  <line x1="204" y1="108" x2="256" y2="108" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-bpe-ink)"/>
  <line x1="444" y1="108" x2="496" y2="108" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-bpe-ink)"/>
  <line x1="684" y1="108" x2="736" y2="108" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-bpe-accent)"/>

  <!-- RoPE to Attention Note Arrow -->
  <path d="M 824 144 L 824 188 Q 824 196 816 196 L 692 196" fill="none" stroke="#bf4520" stroke-width="1.5" stroke-dasharray="5 3" marker-end="url(#arr-bpe-accent)"/>

  <!-- 2. NODES -->
  <rect x="44" y="72" width="160" height="72" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="124" y="100" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">1. 원문 입력 텍스트</text>
  <text x="124" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">"tokenization"</text>

  <rect x="256" y="72" width="188" height="72" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="350" y="100" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">2. Byte-Level BPE</text>
  <text x="350" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">[30001, 2065] (Subword ID)</text>

  <rect x="496" y="72" width="188" height="72" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="590" y="100" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">3. Token Embedding</text>
  <text x="590" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">nn.Embedding(V, d_model)</text>

  <rect x="736" y="72" width="176" height="72" rx="4" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="824" y="100" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">4. RoPE 회전 변환</text>
  <text x="824" y="120" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">Q, K 벡터에 각도 m*theta 적용</text>

  <!-- Bottom Box: Relative Distance Property -->
  <rect x="404" y="168" width="288" height="84" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="548" y="196" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">5. 내적(Dot Product)에서 상대 거리 보존</text>
  <text x="548" y="216" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">&lt;R(m)q, R(n)k&gt; = &lt;q, R(n - m)k&gt;</text>
  <text x="548" y="234" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Value(V)에는 위치 회전 미적용</text>

  <!-- Left Summary Box -->
  <rect x="44" y="168" width="320" height="84" rx="4" fill="#ffffff" stroke="#bfc0c0" stroke-width="1"/>
  <text x="64" y="196" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">역할 분리 원칙</text>
  <text x="64" y="216" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="500" fill="#5a6580">임베딩은 단어의 의미 벡터만 학습</text>
  <text x="64" y="236" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="500" fill="#5a6580">RoPE는 Attention 내적 시 상대 거리만 부여</text>
</svg>
</div>

### 2.1 BPE(Byte Pair Encoding)와 Byte-Level BPE
BPE는 원래 데이터 압축 알고리즘에서 유래한 서브워드(Subword) 병합 기법입니다.
1. 초기 어휘 사전을 최소 단위 심볼로 초기화합니다.
2. 학습 말뭉치 전체에서 **가장 자주 인접해 등장하는 두 토큰 쌍(Pair)**을 찾아 하나의 새로운 토큰으로 병합(Merge)하고 어휘 사전에 추가합니다.
3. 목표 어휘 크기(예: 32,000 ~ 128,000)에 도달할 때까지 2단계를 반복합니다.

이 방식은 자주 쓰이는 단어(`"system"`)는 통째로 하나의 토큰으로 유지해 시퀀스 길이를 줄이고, 희귀 단어나 복합어(`"tokenization"`)는 의미 있는 부분 단어(`"token"`, `"ization"`)로 분해해 처리합니다. 특히 **Byte-Level BPE**는 초기 기본 단위를 문자가 아닌 **UTF-8 바이트 256개(`0x00` ~ `0xFF`)**로 시작하므로, 어떤 다국어나 이모지가 입력되더라도 256개 기본 바이트 조합으로 분해되어 `<UNK>` 토큰이 원천적으로 발생하지 않습니다.

### 2.2 토큰 임베딩(Token Embedding)
토크나이저가 출력한 정수 ID $i \in [0, V-1]$은 `nn.Embedding(V, d_model)` 행렬 $E \in \mathbb{R}^{V \times d}$에서 $i$번째 행 벡터를 그대로 꺼내오는(Lookup) 연산을 통해 밀집 벡터로 변환됩니다. 이 행렬의 가중치는 역전파 과정에서 학습되며, 문맥상 유사한 역할을 수행하는 토큰들은 벡터 공간에서 가까운 방향을 갖게 됩니다.

### 2.3 회전 위치 인코딩(RoPE, Rotary Position Embedding)
RoPE는 임베딩 벡터에 위치 벡터를 더하지 않고, 각 Transformer 블록 내부에서 어텐션의 **Query($q$)와 Key($k$) 벡터를 토큰의 위치 $m$에 비례하는 각도 $m\theta_i$만큼 회전**시키는 방식입니다.

임베딩 차원 $d$를 2차원 쌍 $(x_{2i}, x_{2i+1})$으로 묶어 2D 회전 행렬을 적용하면 다음과 같습니다.

$$\begin{pmatrix} x'_{2i} \\ x'_{2i+1} \end{pmatrix} = \begin{pmatrix} \cos(m\theta_i) & -\sin(m\theta_i) \\ \sin(m\theta_i) & \cos(m\theta_i) \end{pmatrix} \begin{pmatrix} x_{2i} \\ x_{2i+1} \end{pmatrix}, \quad \theta_i = \text{base}^{-2i / d}$$

이 회전 변환의 핵심 성질은 두 위치 $m$과 $n$에 있는 Query와 Key의 내적(Dot Product)을 계산할 때 나타납니다.

$$\langle R_m q, R_n k \rangle = q^T R_m^T R_n k = q^T R_{n - m} k$$

즉, 내적 결과는 절대 위치 $m, n$이 아니라 **두 토큰 사이의 상대적 거리 $(n - m)$**에만 의존하게 됩니다. 또한 벡터의 크기(Norm)를 보존하므로 긴 시퀀스에서도 수치적으로 안정적입니다.

---

## 3. 코드 구현 및 라인별 상세 분석

실제 동작 구조를 이해하기 위해 Byte-Level BPE의 학습·인코딩 로직과 PyTorch 기반 `nn.Embedding` 및 RoPE 회전 연산을 직접 구현합니다.

### 3.1 Byte-Level BPE 병합 학습 및 인코딩 (`simple_bpe.py`)

```python
from collections import Counter


class ByteLevelBPE:
    """UTF-8 바이트 256개를 기본 어휘로 사용하는 최소 Byte-Level BPE 구현"""

    def __init__(self) -> None:
        # 병합 규칙: (token_a, token_b) -> merged_token_id
        self.merges: dict[tuple[int, int], int] = {}
        # 토큰 ID -> 실제 바이트 시퀀스 매핑 (0~255는 단일 바이트로 초기화)
        self.vocab: dict[int, bytes] = {i: bytes([i]) for i in range(256)}

    def _get_pair_counts(self, ids: list[int]) -> Counter[tuple[int, int]]:
        """인접한 두 토큰 쌍의 등장 빈도를 집계합니다."""
        return Counter(zip(ids, ids[1:]))

    def _merge_pair(
        self, ids: list[int], pair: tuple[int, int], new_id: int
    ) -> list[int]:
        """시퀀스 내에서 지정된 pair를 찾아 new_id 하나로 치환합니다."""
        merged: list[int] = []
        i = 0
        while i < len(ids):
            if i < len(ids) - 1 and ids[i] == pair[0] and ids[i + 1] == pair[1]:
                merged.append(new_id)
                i += 2
            else:
                merged.append(ids[i])
                i += 1
        return merged

    def train(self, text: str, target_vocab_size: int) -> None:
        """말뭉치를 바이트 시퀀스로 변환한 뒤 목표 어휘 크기까지 빈도 기반 병합을 수행합니다."""
        ids = list(text.encode("utf-8"))
        num_merges = target_vocab_size - 256

        for step in range(num_merges):
            counts = self._get_pair_counts(ids)
            if not counts:
                break
            # 가장 빈도가 높은 쌍을 선택해 새로운 토큰 ID(256 + step) 부여
            best_pair = max(counts, key=counts.get)
            new_id = 256 + step
            ids = self._merge_pair(ids, best_pair, new_id)
            self.merges[best_pair] = new_id
            self.vocab[new_id] = self.vocab[best_pair[0]] + self.vocab[best_pair[1]]

    def encode(self, text: str) -> list[int]:
        """학습된 병합 순위(가장 작은 merge ID 우선)에 따라 입력 텍스트를 토큰 ID로 인코딩합니다."""
        ids = list(text.encode("utf-8"))
        while len(ids) >= 2:
            counts = self._get_pair_counts(ids)
            # 현재 시퀀스에 존재하는 쌍 중 가장 먼저 학습된(ID가 가장 작은) 규칙 선택
            pair = min(counts, key=lambda p: self.merges.get(p, float("inf")))
            if pair not in self.merges:
                break
            ids = self._merge_pair(ids, pair, self.merges[pair])
        return ids

    def decode(self, ids: list[int]) -> str:
        """토큰 ID 목록을 바이트열로 합친 뒤 UTF-8 문자열로 복원합니다."""
        raw_bytes = b"".join(self.vocab[token_id] for token_id in ids)
        return raw_bytes.decode("utf-8", errors="replace")


if __name__ == "__main__":
    corpus = "low lower lowest new newer newest wide wider widest " * 5
    tokenizer = ByteLevelBPE()
    tokenizer.train(corpus, target_vocab_size=276)

    encoded = tokenizer.encode("lowest!")
    print("Encoded IDs:", encoded)
    print("Decoded Text:", tokenizer.decode(encoded))
```

- **구현 상세 분석 및 효율성**:
  - `encode()` 단계에서 단순히 빈도를 다시 세는 것이 아니라 `self.merges.get(p, float("inf"))`로 **가장 먼저 학습된(토큰 ID가 작은) 쌍부터 우선 병합**해야 `train()` 시점과 동일한 계층적 서브워드 트리가 재현됩니다.
  - 예제 입력 `"lowest!"`의 느낌표(`!`)가 말뭉치에 없더라도 UTF-8 바이트 `33`으로 그대로 인코딩되므로 `<UNK>` 손실이 발생하지 않습니다.

### 3.2 PyTorch `nn.Embedding`과 RoPE 회전 변환 구현 (`rope_embedding.py`)

```python
import torch
import torch.nn as nn


def precompute_rope_freqs(
    head_dim: int, max_seq_len: int, base: float = 10000.0
) -> tuple[torch.Tensor, torch.Tensor]:
    """
    각 위치 m과 차원 쌍 i에 대한 cos(m * theta_i), sin(m * theta_i) 테이블을 사전 계산합니다.
    """
    assert head_dim % 2 == 0, "RoPE는 2차원 쌍 회전이므로 head_dim은 짝수여야 합니다."

    # theta_i = base^(-2i / head_dim)
    inv_freq = 1.0 / (base ** (torch.arange(0, head_dim, 2, dtype=torch.float32) / head_dim))
    positions = torch.arange(max_seq_len, dtype=torch.float32)

    # 외적(outer product): (max_seq_len, head_dim / 2)
    angles = torch.outer(positions, inv_freq)

    # 인접 쌍 또는 반분할(half-split) 적용을 위해 차원을 복제하여 (max_seq_len, head_dim) 구성
    emb = torch.cat([angles, angles], dim=-1)
    return emb.cos(), emb.sin()


def rotate_half(x: torch.Tensor) -> torch.Tensor:
    """마지막 차원을 절반으로 나누어 (-x2, x1) 형태로 부호 반전 후 교차 배치합니다."""
    half = x.shape[-1] // 2
    x1 = x[..., :half]
    x2 = x[..., half:]
    return torch.cat([-x2, x1], dim=-1)


def apply_rope(
    x: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor
) -> torch.Tensor:
    """
    Query 또는 Key 텐서 x: (batch, n_heads, seq_len, head_dim)에 RoPE 회전을 적용합니다.
    """
    seq_len = x.shape[2]
    # 현재 입력 길이에 맞게 슬라이싱 후 브로드캐스팅을 위해 (1, 1, seq_len, head_dim)으로 확장
    cos_slice = cos[:seq_len].unsqueeze(0).unsqueeze(0)
    sin_slice = sin[:seq_len].unsqueeze(0).unsqueeze(0)

    # 2D 회전 행렬 곱을 벡터 원소 연산으로 전개: x * cos + rotate_half(x) * sin
    return (x * cos_slice) + (rotate_half(x) * sin_slice)


if __name__ == "__main__":
    vocab_size, d_model, n_heads = 32000, 64, 4
    head_dim = d_model // n_heads  # 16

    token_emb = nn.Embedding(vocab_size, d_model)
    cos_cache, sin_cache = precompute_rope_freqs(head_dim=head_dim, max_seq_len=128)

    # (batch=1, seq_len=5) 토큰 ID 입력
    token_ids = torch.tensor([[101, 2045, 512, 88, 102]])
    x = token_emb(token_ids)  # (1, 5, 64)

    # 멀티헤드 분할: (batch, n_heads, seq_len, head_dim)
    q = x.view(1, 5, n_heads, head_dim).transpose(1, 2)
    k = x.view(1, 5, n_heads, head_dim).transpose(1, 2)

    q_rot = apply_rope(q, cos_cache, sin_cache)
    k_rot = apply_rope(k, cos_cache, sin_cache)

    # 검증: 회전 변환은 벡터의 L2 Norm을 보존함
    assert torch.allclose(q.norm(dim=-1), q_rot.norm(dim=-1), atol=1e-5)
    print("q_rot shape:", q_rot.shape)
```

- **구현 상세 분석 및 효율성**:
  - **행렬 곱 대신 `rotate_half` 원소별 연산 사용**: 실제 $2 \times 2$ 회전 행렬을 블록 대각 행렬로 만들어 곱하면 불필요한 $0$ 곱셈이 대량 발생합니다. 위 코드처럼 `x * cos + rotate_half(x) * sin`으로 전개하면 GPU에서 $O(d)$ 원소별(Element-wise) 연산만으로 동일한 회전 결과를 얻습니다.
  - **사전 계산 캐시(`cos_cache`, `sin_cache`)**: 삼각함수 계산은 입력 데이터에 의존하지 않으므로 모델 초기화 시 한 번만 계산해 버퍼에 올려두고 슬라이싱해 재사용합니다.
  - **Value($V$) 벡터 제외**: RoPE는 어텐션 스코어($Q K^T$)를 계산할 때만 상대 거리를 반영하면 되므로 `q`와 `k`에만 적용하고 `v`에는 적용하지 않습니다.

---

## 4. 적용 시 고려해야 할 점 (주의사항 및 예외 처리)

### 4.1 한국어 토큰 비효율(Token Fertility)과 바이트 폴백 처리
영어 중심 어휘 사전으로 학습된 Byte-Level BPE 토크나이저에 한국어를 입력하면, 한 음절(UTF-8 기준 3바이트)이 병합되지 못한 채 2\~3개의 개별 바이트 토큰으로 쪼개지는 현상이 발생합니다. 동일 의미의 문장을 처리할 때 영어 대비 토큰 수가 2\~3배 늘어나 문맥 길이(Context Window) 소모와 추론 지연이 커지므로, 한국어 도메인 모델이나 sLM을 구축할 때는 한국어 말뭉치 비율을 높여 토크나이저를 재학습하거나 어휘를 확장해야 합니다.

또한 한 음절이 여러 바이트 토큰으로 나뉜 상태에서 스트리밍 응답을 토큰 단위로 즉시 `decode()`하면 불완전한 UTF-8 바이트 경계에서 `` 문자가 출력될 수 있습니다. 스트리밍 디코딩 시에는 `codecs.getincrementaldecoder("utf-8")` 같은 증분 디코더를 사용해 완전한 UTF-8 문자가 완성될 때까지 버퍼링해야 합니다.

### 4.2 특수 토큰과 사전 분할(Pre-tokenization) 규칙
실제 LLM 토크나이저는 BPE 병합 전에 정규표현식(예: GPT-4의 `cl100k_base` 패턴)으로 숫자, 구두점, 공백 경계를 먼저 분리해 `"dog."`와 `"dog!"`처럼 구두점이 붙은 단어가 불필요하게 병합되는 것을 막습니다. 또한 `<|begin_of_text|>`, `<|im_end|>` 같은 특수 제어 토큰은 BPE 규칙으로 쪼개지지 않도록 `added_tokens`로 별도 등록해 단일 ID로 매핑해야 합니다.

### 4.3 RoPE의 `base` 주파수(`theta`)와 문맥 길이 확장
기본 RoPE의 `base=10000.0` 설정은 학습 길이보다 훨씬 긴 시퀀스(예: 4K에서 32K~128K 확장)를 넣으면 고주파 성분의 위상 회전이 겹치며 어텐션 성능이 저하됩니다. 긴 문맥을 지원하려면 LLaMA 3 등에서 채택한 것처럼 `base` 값을 `500000.0` 이상으로 키우거나(NTK-aware Scaling), 학습 후 YaRN(Yet another RoPE extensioN) 같은 주파수 보간(Interpolation) 기법을 적용해야 합니다.

### 4.4 혼합 정밀도(FP16/BF16) 환경에서의 RoPE 정밀도 유지
모델 전체 가중치를 `float16`이나 `bfloat16`으로 학습·추론하더라도 `precompute_rope_freqs()` 내부의 `inv_freq`와 각도(`angles`) 계산은 반드시 `float32`로 수행해야 합니다. `bfloat16`은 가수부 비트가 7비트뿐이므로 위치 인덱스 $m$이 커질수록 인접 위치의 회전 각도가 뭉개져 위치 구분 능력이 떨어집니다.

---

## 5. 결론

토크나이저, 임베딩, RoPE로 이어지는 LLM 입력 계층은 다음과 같은 구조적 이점을 제공합니다.

1. **어휘 손실 없는 시퀀스 압축**: Byte-Level BPE는 빈도 기반 병합으로 자주 쓰는 단어의 토큰 길이를 줄이면서 256개 기본 바이트 덕분에 미등록 단어(`<UNK>`) 없는 완전한 가역 변환을 보장합니다.
2. **의미 공간과 위치 정보의 역할 분리**: `nn.Embedding`은 순수한 토큰의 의미 벡터를 학습하는 데 집중하고, 위치 정보는 RoPE가 어텐션의 Query·Key 내적 시점에 회전 변환으로 주입합니다.
3. **상대 거리에 기반한 문맥 확장성**: RoPE는 내적 연산에서 절대 위치가 소거되고 상대 거리 $(n - m)$만 남도록 설계되어, `base` 주파수 조정만으로 긴 문맥 창으로 확장할 수 있는 기반을 제공합니다.
