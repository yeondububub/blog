# Self-Attention과 Transformer 아키텍처 구조 분석

토크나이저(BPE)와 임베딩, RoPE를 거친 입력 시퀀스는 신경망 본체로 들어가 문맥을 해석하고 다음 토큰을 예측하는 연산을 수행합니다. 이 연산을 담당하는 핵심 구조가 **Transformer**이며, 그 중심에는 토큰 간 관계를 직접 계산하는 **Self-Attention** 메커니즘이 있습니다.

Transformer가 등장하기 전까지 자연어 처리는 RNN(Recurrent Neural Network)과 LSTM 같은 순환 신경망이 주류였습니다. 그러나 순환 구조는 이전 시점의 은닉 상태(Hidden State)가 계산되어야 다음 시점을 처리할 수 있어 병렬 연산이 불가능하고, 문장이 길어질수록 앞부분의 정보가 희석되는 한계를 가졌습니다.

본 문서에서는 순환 신경망의 병목 문제를 짚어보고, Scaled Dot-Product Attention과 Multi-Head Attention, Causal Masking, Pre-LN Transformer 블록이 동작하는 원리 및 PyTorch 구현을 분석합니다.

---

## 1. 기술적 배경 및 문제 제기 (기존 방식의 한계점)

시퀀스 데이터를 처리하던 기존 RNN/LSTM 구조는 다음 두 가지 구조적 한계를 가집니다.

### 1.1 순차 의존성으로 인한 GPU 병렬화 불가
RNN 계열 모델은 시점 $t$의 상태 $h_t = f(h_{t-1}, x_t)$를 계산하기 위해 반드시 $t-1$ 시점의 계산이 끝나기를 기다려야 합니다. 길이가 $L$인 문장을 학습할 때 $O(L)$번의 순차 단계가 강제되므로, 수천 개의 코어로 행렬 곱을 동시에 처리하는 GPU의 병렬 연산 능력을 활용하기 어렵습니다.

### 1.2 고정 크기 은닉 상태 병목과 장기 의존성 소실
문장의 앞부분부터 마지막 단어까지 모든 문맥 정보를 고정 차원의 단일 은닉 상태 벡터 $h_t$에 압축해 전달해야 합니다. 시퀀스가 길어질수록 초기 토큰의 정보가 뒤쪽 시점까지 전달되는 경로 길이가 멀어지면서 기울기 소실(Vanishing Gradient)과 문맥 정보 손실이 발생합니다.

Transformer는 순환(Recurrence)을 완전히 제거하고, 시퀀스 내 **모든 토큰 쌍을 한 번에 직접 연결($O(1)$ 경로 길이)**하는 Self-Attention으로 이 두 가지 문제를 해결했습니다.

---

## 2. 핵심 개념 설명

Decoder-Only LLM에서 한 개의 Transformer 블록이 Query, Key, Value 연산과 잔차 연결을 거쳐 출력을 생성하는 구조는 다음과 같습니다.

<div class="diagram-container">
<svg role="img" aria-labelledby="transformer-block-title transformer-block-desc" viewBox="0 0 960 340" xmlns="http://www.w3.org/2000/svg">
  <title id="transformer-block-title">Pre-LN 기반 Decoder-Only Transformer 블록과 Self-Attention 흐름</title>
  <desc id="transformer-block-desc">입력 텐서 x가 LayerNorm과 QKV 선형 투영을 거쳐 Scaled Dot-Product Attention 및 Causal Masking을 수행하고 잔차 연결과 FFN을 통과해 다음 블록으로 전달되는 구조</desc>
  <defs>
    <marker id="arr-tf-ink" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#2d3142"/>
    </marker>
    <marker id="arr-tf-accent" viewBox="0 0 10 7" refX="9" refY="3.5" markerWidth="7" markerHeight="5" orient="auto">
      <polygon points="0 0, 10 3.5, 0 7" fill="#bf4520"/>
    </marker>
  </defs>

  <!-- Canvas Background -->
  <rect width="960" height="340" fill="#f5f5f5" rx="8"/>

  <!-- Zone 1: Multi-Head Attention Sublayer -->
  <rect x="24" y="20" width="596" height="296" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="44" y="44" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">1. Multi-Head Causal Self-Attention 서브레이어</text>

  <!-- Zone 2: Feed-Forward Sublayer -->
  <rect x="640" y="20" width="296" height="296" rx="6" fill="#ececec" stroke="#bfc0c0" stroke-width="1" stroke-dasharray="5 3"/>
  <text x="660" y="44" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#4f5d75">2. FFN 서브레이어 (Pre-LN)</text>

  <!-- 1. ARROWS (drawn before boxes) -->
  <!-- Input -> LayerNorm1 -->
  <line x1="112" y1="124" x2="112" y2="148" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-tf-ink)"/>
  <!-- Residual bypass 1 (Input -> Add1) -->
  <path d="M 180 96 L 548 96 Q 556 96 556 104 L 556 236" fill="none" stroke="#4f5d75" stroke-width="1.25" stroke-dasharray="4 3" marker-end="url(#arr-tf-ink)"/>

  <!-- LayerNorm1 -> QKV Projection -->
  <line x1="180" y1="176" x2="220" y2="176" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-tf-ink)"/>
  <!-- QKV -> Attention -->
  <line x1="348" y1="176" x2="380" y2="176" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-tf-accent)"/>
  <!-- Attention -> Out Proj / Add1 -->
  <path d="M 464 208 L 464 256 Q 464 264 472 264 L 512 264" fill="none" stroke="#bf4520" stroke-width="1.75" marker-end="url(#arr-tf-accent)"/>

  <!-- Add1 -> Zone 2 LayerNorm2 -->
  <line x1="600" y1="264" x2="664" y2="264" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-tf-ink)"/>
  <!-- Residual bypass 2 (Add1 output -> Add2) -->
  <path d="M 624 264 L 624 104 Q 624 96 632 96 L 856 96 Q 864 96 864 104 L 864 148" fill="none" stroke="#4f5d75" stroke-width="1.25" stroke-dasharray="4 3" marker-end="url(#arr-tf-ink)"/>

  <!-- LayerNorm2 -> FFN -->
  <line x1="744" y1="236" x2="744" y2="208" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-tf-ink)"/>
  <!-- FFN -> Add2 -->
  <line x1="820" y1="176" x2="836" y2="176" stroke="#2d3142" stroke-width="1.25" marker-end="url(#arr-tf-ink)"/>

  <!-- 2. NODES -->
  <!-- Zone 1 Nodes -->
  <rect x="44" y="68" width="136" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="112" y="92" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">입력 텐서 (x)</text>
  <text x="112" y="110" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">(B, L, d_model)</text>

  <rect x="44" y="148" width="136" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="112" y="172" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">LayerNorm (Pre)</text>
  <text x="112" y="190" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">분산 정규화</text>

  <rect x="220" y="148" width="128" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="284" y="172" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Q, K, V 투영</text>
  <text x="284" y="190" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Linear + Split Heads</text>

  <rect x="380" y="140" width="168" height="68" rx="4" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="464" y="168" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">Scaled Dot-Product</text>
  <text x="464" y="186" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">Causal Mask + Softmax</text>

  <rect x="512" y="236" width="88" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="556" y="260" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">잔차 합 (+)</text>
  <text x="556" y="278" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">x + Attn(x)</text>

  <!-- Zone 2 Nodes -->
  <rect x="664" y="236" width="156" height="56" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="742" y="260" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">LayerNorm (Pre)</text>
  <text x="742" y="278" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">서브레이어 입력 정규화</text>

  <rect x="664" y="148" width="156" height="60" rx="4" fill="#ffffff" stroke="#2d3142" stroke-width="1.25"/>
  <text x="742" y="174" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#2d3142">Feed-Forward (FFN)</text>
  <text x="742" y="192" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#5a6580">Linear -> GELU -> Linear</text>

  <rect x="836" y="148" width="84" height="56" rx="4" fill="rgba(191,69,32,0.08)" stroke="#bf4520" stroke-width="1.75"/>
  <text x="878" y="172" text-anchor="middle" font-family="'Geist', 'Noto Sans KR', sans-serif" font-size="12" font-weight="600" fill="#bf4520">블록 출력</text>
  <text x="878" y="190" text-anchor="middle" font-family="'Geist Mono', monospace" font-size="9" fill="#bf4520">h + FFN(h)</text>
</svg>
</div>

### 2.1 Scaled Dot-Product Attention과 $\sqrt{d_k}$ 스케일링
Self-Attention은 입력 벡터 $X \in \mathbb{R}^{L \times d}$를 선형 변환하여 **Query($Q$)**, **Key($K$)**, **Value($V$)** 세 행렬을 만든 뒤 다음 수식으로 가중합을 구합니다.

$$\text{Attention}(Q, K, V) = \text{softmax}\left(\frac{Q K^T}{\sqrt{d_k}} + M\right) V$$

- **역할 구분**: Query는 "현재 토큰이 문맥에서 찾고자 하는 정보", Key는 "각 토큰이 가진 색인 정보", Value는 "실제 전달할 내용"을 뜻합니다.
- **$\sqrt{d_k}$로 나누는 이유**: $Q$와 $K$의 각 원소가 평균 $0$, 분산 $1$인 독립 분포를 따를 때, 차원 $d_k$로 내적을 수행하면 결과값의 분산은 $d_k$배로 커집니다. 값이 지나치게 커진 상태로 `softmax`를 통과하면 한쪽 확률은 $1$에, 나머지는 $0$에 수렴해 기울기가 거의 $0$으로 사라집니다. $\sqrt{d_k}$로 나누면 분산을 다시 $1$로 맞춰 안정적인 역전파가 유지됩니다.

### 2.2 Causal Masking(인과적 마스킹)
다음 단어를 예측하는 자기회귀(Autoregressive) 언어 모델에서는 $t$번째 토큰이 $t+1$ 이후의 미래 토큰을 미리 참조하면 학습이 무의미해집니다. 이를 막기 위해 어텐션 스코어 행렬의 주대각선 위쪽(미래 시점, $j > i$) 원소에 $-\infty$ 값을 더하는 마스크 $M$을 적용합니다. $-\infty$는 `softmax`를 거치며 정확히 $0$이 되어 미래 토큰의 가중치가 완전히 차단됩니다.

### 2.3 Multi-Head Attention
단일 어텐션 헤드로 $d_{\text{model}}$ 차원 전체를 한 번만 계산하면 한 가지 문맥 관계(예: 주어-서술어)에만 집중하기 쉽습니다. Multi-Head Attention은 차원을 $h$개의 헤드로 분할($d_k = d_{\text{model}} / h$)해 각 헤드가 서로 다른 부분 공간(Subspace)에서 문법 관계, 대명사 지시 대상, 시제 등 다양한 패턴을 병렬로 포착한 뒤 다시 이어 붙여($\text{Concat}$) 선형 투영합니다.

### 2.4 Encoder-Only와 Decoder-Only 구조 비교

| 구분 | Encoder-Only (예: BERT, 임베딩 모델) | Decoder-Only (예: GPT, LLaMA) |
| :--- | :--- | :--- |
| **어텐션 마스킹** | 양방향(Bidirectional), 패딩 토큰만 마스킹 | 단방향(Causal Masking), 미래 토큰 차단 |
| **사전학습 목표** | 빈칸 맞히기(MLM) 및 문장 임베딩 추출 | 다음 토큰 순차 예측(Next-Token Prediction) |
| **주된 활용 영역** | 시맨틱 검색 임베딩, 문장 분류, 개체명 인식 | 대화 생성, 추론, 코드 작성, 에이전트 |

---

## 3. 코드 구현 및 라인별 상세 분석

PyTorch를 이용해 Causal Masking이 포함된 `MultiHeadSelfAttention`과 Pre-LN 기반 `TransformerBlock`을 구현합니다.

### 3.1 Multi-Head Causal Self-Attention 구현 (`self_attention.py`)

```python
import math
import torch
import torch.nn as nn
import torch.nn.functional as F


class MultiHeadSelfAttention(nn.Module):
    """Causal Masking이 적용된 Multi-Head Self-Attention 모듈"""

    def __init__(self, d_model: int, n_heads: int, max_seq_len: int, dropout: float = 0.1) -> None:
        super().__init__()
        assert d_model % n_heads == 0, "d_model은 n_heads로 나누어떨어져야 합니다."

        self.d_model = d_model
        self.n_heads = n_heads
        self.head_dim = d_model // n_heads

        # Q, K, V를 개별 Linear 3개 대신 단일 행렬 곱으로 일괄 투영해 커널 호출 오버헤드 감소
        self.qkv_proj = nn.Linear(d_model, 3 * d_model, bias=False)
        self.out_proj = nn.Linear(d_model, d_model, bias=False)
        self.attn_dropout = nn.Dropout(dropout)

        # 하삼각 행렬(tril): 현재 및 과거 위치는 1, 미래 위치(j > i)는 0
        causal_mask = torch.tril(torch.ones(max_seq_len, max_seq_len, dtype=torch.bool))
        # 학습 파라미터가 아니므로 register_buffer로 등록해 모델과 같은 디바이스(GPU)로 자동 이동
        self.register_buffer("causal_mask", causal_mask.view(1, 1, max_seq_len, max_seq_len))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        batch_size, seq_len, _ = x.shape

        # 1. QKV 투영 후 (B, L, 3, H, D) -> (3, B, H, L, D) 형태로 분리
        qkv = self.qkv_proj(x)
        qkv = qkv.view(batch_size, seq_len, 3, self.n_heads, self.head_dim)
        qkv = qkv.permute(2, 0, 3, 1, 4)
        q, k, v = qkv[0], qkv[1], qkv[2]

        # 2. Scaled Dot-Product Attention 스코어 계산: (B, H, L, L)
        scores = torch.matmul(q, k.transpose(-2, -1)) / math.sqrt(self.head_dim)

        # 3. 미래 토큰 마스킹: 0인 위치(미래 토큰)를 -inf로 채워 softmax 후 확률이 0이 되게 함
        mask_slice = self.causal_mask[:, :, :seq_len, :seq_len]
        scores = scores.masked_fill(~mask_slice, float("-inf"))

        # 4. Softmax 정규화 및 Value 가중합 계산
        attn_weights = F.softmax(scores, dim=-1)
        attn_weights = self.attn_dropout(attn_weights)
        context = torch.matmul(attn_weights, v)  # (B, H, L, D)

        # 5. 헤드 병합 후 출력 선형 투영: (B, L, d_model)
        context = context.transpose(1, 2).contiguous().view(batch_size, seq_len, self.d_model)
        return self.out_proj(context)
```

- **구현 상세 분석 및 효율성**:
  - **단일 `qkv_proj` 병합**: $Q$, $K$, $V$ 투영을 각각 별도 레이어로 실행하는 대신 출력 차원 $3 \times d_{\text{model}}$의 단일 선형 계층으로 합치면, 입력 텐서 `x`를 메모리에 한 번만 읽어 GPU 메모리 대역폭 활용률이 높아집니다.
  - **`.contiguous().view(...)`**: `transpose(1, 2)`는 텐서 데이터를 복사하지 않고 스트라이드(Stride)만 바꾼 비연속 뷰를 반환하므로, 뒤이어 차원을 병합하는 `.view()`를 호출하기 전에 `.contiguous()`로 메모리 배치를 정렬해야 런타임 오류가 나지 않습니다.

### 3.2 Pre-LN Transformer 블록 및 순전파 검증 (`transformer_block.py`)

```python
class FeedForward(nn.Module):
    """토큰별 독립 비선형 변환을 수행하는 위치별 FFN (Position-wise Feed-Forward Network)"""

    def __init__(self, d_model: int, d_ff: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(d_model, d_ff, bias=False),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(d_ff, d_model, bias=False),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x)


class TransformerBlock(nn.Module):
    """Pre-LN(Pre-Layer Normalization) 구조의 Decoder Transformer 블록"""

    def __init__(self, d_model: int, n_heads: int, d_ff: int, max_seq_len: int) -> None:
        super().__init__()
        self.norm1 = nn.LayerNorm(d_model)
        self.attn = MultiHeadSelfAttention(d_model, n_heads, max_seq_len)
        self.norm2 = nn.LayerNorm(d_model)
        self.ffn = FeedForward(d_model, d_ff)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        # Pre-LN: 정규화 후 서브레이어를 통과시키고 원본 x를 잔차 연결(+)로 더함
        x = x + self.attn(self.norm1(x))
        x = x + self.ffn(self.norm2(x))
        return x


if __name__ == "__main__":
    block = TransformerBlock(d_model=64, n_heads=4, d_ff=256, max_seq_len=128)
    sample_input = torch.randn(2, 10, 64)  # (batch=2, seq_len=10, d_model=64)
    output = block(sample_input)
    print("Output shape:", output.shape)  # torch.Size([2, 10, 64])
```

- **구현 상세 분석**:
  - 어텐션 계층이 토큰 간의 정보를 섞어주는 **Token Mixing** 역할을 수행한다면, FFN 계층(`d_model -> 4 * d_model -> d_model`)은 각 토큰 벡터의 표현력을 확장해 비선형 특징을 추출하는 **Channel Mixing** 역할을 담당합니다.
  - 블록 입력과 출력의 형상(`(B, L, d_model)`)이 동일하므로, LLM은 이 `TransformerBlock`을 수십 층(예: 32~80층) 수직으로 쌓아 올려 구성합니다.

---

## 4. 적용 시 고려해야 할 점 (주의사항 및 예외 처리)

### 4.1 시퀀스 길이에 따른 $O(L^2)$ 메모리 복잡도
Scaled Dot-Product Attention은 $(B, H, L, L)$ 크기의 어텐션 스코어 행렬을 생성하므로 시퀀스 길이 $L$이 2배 늘어나면 메모리 사용량과 연산량이 4배 증가합니다. 긴 문맥을 다루는 실제 학습과 추론에서는 $L \times L$ 행렬 전체를 GPU HBM(고대역폭 메모리)에 기록하지 않고 타일링(Tiling) 방식으로 SRAM 내부에서 `softmax`를 계산하는 **FlashAttention**(`F.scaled_dot_product_attention`)을 사용해야 OOM을 방지할 수 있습니다.

### 4.2 Post-LN 대신 Pre-LN을 사용하는 이유
초기 Transformer 논문은 잔차 합을 더한 뒤에 `LayerNorm`을 적용하는 Post-LN(`LayerNorm(x + Attn(x))`)을 사용했으나, 층이 깊어질수록 출력 계층의 기울기가 입력 쪽으로 갈수록 불안정해져 학습률 웜업(Warm-up) 없이는 수렴하지 않는 문제가 있었습니다. 현대 LLM은 대부분 `x + Attn(LayerNorm(x))` 형태의 **Pre-LN** 구조를 채택하여 잔차 경로(Residual Stream)가 방해받지 않고 기울기를 초기 층까지 직접 전달하도록 구성합니다. (최신 LLaMA/Qwen 계열에서는 평균 계산을 생략해 연산 속도를 높인 **RMSNorm**과 게이트 기반 활성화 함수 **SwiGLU**로 이 구조를 더 최적화합니다.)

### 4.3 추론 시 KV Cache를 고려한 어텐션 구조(MHA vs GQA)
생성형 LLM의 추론(Decoding) 단계에서는 이전에 계산한 모든 토큰의 Key와 Value를 GPU 메모리에 캐싱(KV Cache)해 두고 재사용합니다. 모든 헤드가 독립적인 Key·Value를 갖는 표준 Multi-Head Attention(MHA)은 문맥이 길어질수록 KV Cache 용량이 급격히 커지므로, 실제 sLM/LLM 아키텍처에서는 여러 개의 Query 헤드가 하나의 Key·Value 헤드를 공유하는 **GQA(Grouped-Query Attention)**로 확장해 메모리 대역폭 병목을 줄입니다.

---

## 5. 결론

Self-Attention과 Transformer 아키텍처는 시퀀스 모델링에서 다음과 같은 기술적 전환점을 제공합니다.

1. **전 구간 병렬 학습**: 순환 연결을 제거하고 행렬 곱으로 모든 토큰 쌍의 관계를 한 번에 계산함으로써 GPU 병렬 연산 효율을 극대화합니다.
2. **거리 제약을 없앤 문맥 포착**: 문장의 길이나 단어 간 물리적 거리에 관계없이 모든 토큰이 $O(1)$ 경로로 직접 정보를 주고받으며, Multi-Head 분할을 통해 다차원적 언어 패턴을 동시에 학습합니다.
3. **모듈화된 계층 확장성**: Pre-LN과 잔차 연결로 구성된 단일 `TransformerBlock`은 입력과 출력 차원이 동일하므로 모델 규모에 따라 층 수와 헤드 수를 일관되게 확장할 수 있습니다.
