/**
 * 외부 URL 및 내부 블로그 문서 링크를 북마크 프리뷰 카드로 변환하는 모듈
 */

const LINK_PREVIEW_CACHE_PREFIX = "ydbb_link_preview_v1:";
const LINK_PREVIEW_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7일
const LINK_PREVIEW_FETCH_TIMEOUT_MS = 5000;

/**
 * URL 또는 파일명/제목 문자열을 기반으로 내부 블로그 포스트를 탐색합니다.
 * @param {string} target - URL, 파일 경로, 파일명 또는 포스트 제목
 * @returns {object|null} 매칭된 blogList 항목 또는 null
 */
function findInternalBlogPost(target) {
  if (!target || typeof blogList === "undefined" || !Array.isArray(blogList)) {
    return null;
  }

  let candidate = target.trim();

  // ?post=... 형태의 상대/절대 URL에서 post 파라미터 추출
  if (candidate.includes("?post=") || candidate.includes("&post=")) {
    try {
      const parsed = new URL(candidate, window.location.origin);
      const postParam = parsed.searchParams.get("post");
      if (postParam) {
        candidate = decodeURIComponent(postParam);
      }
    } catch (e) {
      const match = /[?&]post=([^&#]+)/.exec(candidate);
      if (match) {
        candidate = decodeURIComponent(match[1]);
      }
    }
  }

  const normalized = candidate.normalize("NFC");
  const normalizedLower = normalized.toLowerCase();

  return (
    blogList.find((post) => {
      const postName = (post.name || "").normalize("NFC");
      const postPath = (post.path || "").normalize("NFC");
      if (postName === normalized || postPath === normalized) {
        return true;
      }
      if (typeof extractFileInfo === "function") {
        const info = extractFileInfo(postName);
        if (info && info.title && info.title.normalize("NFC").toLowerCase() === normalizedLower) {
          return true;
        }
      }
      return false;
    }) || null
  );
}

// [[문서 제목]] 또는 [[파일명]] 형태의 내부 문서 위키 링크 확장 등록
if (typeof marked !== "undefined" && typeof marked.use === "function") {
  marked.use({
    extensions: [
      {
        name: "internalWikiLink",
        level: "inline",
        start(src) {
          return src.indexOf("[[");
        },
        tokenizer(src) {
          const match = /^\[\[([^\[\]\n]+?)\]\]/.exec(src);
          if (match) {
            return {
              type: "internalWikiLink",
              raw: match[0],
              target: match[1].trim(),
            };
          }
        },
        renderer(token) {
          const post = findInternalBlogPost(token.target);
          if (post) {
            const info = typeof extractFileInfo === "function" ? extractFileInfo(post.name) : null;
            const label = info && info.title ? info.title : post.name;
            const href = `?post=${encodeURIComponent(post.name)}`;
            return `<a href="${escapeHtml(href)}" class="internal-post-link" data-internal-post="${escapeHtml(post.name)}">${escapeHtml(label)}</a>`;
          }
          return escapeHtml(token.raw);
        },
      },
    ],
  });
}

/**
 * localStorage에서 캐시된 외부 링크 메타데이터를 조회합니다.
 * @param {string} url
 * @returns {object|null}
 */
function getCachedLinkPreview(url) {
  try {
    const raw = localStorage.getItem(LINK_PREVIEW_CACHE_PREFIX + url);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.timestamp || Date.now() - parsed.timestamp > LINK_PREVIEW_CACHE_TTL_MS) {
      localStorage.removeItem(LINK_PREVIEW_CACHE_PREFIX + url);
      return null;
    }
    return parsed.data || null;
  } catch (e) {
    return null;
  }
}

/**
 * 외부 링크 메타데이터를 localStorage에 저장합니다.
 * @param {string} url
 * @param {object} data
 */
function setCachedLinkPreview(url, data) {
  try {
    localStorage.setItem(
      LINK_PREVIEW_CACHE_PREFIX + url,
      JSON.stringify({ timestamp: Date.now(), data })
    );
  } catch (e) {
    // 저장 공간 초과 등 예외는 무시
  }
}

/**
 * 상대 경로 리소스(썸네일, 파비콘)를 현재 사이트 기준 절대 URL로 변환합니다.
 * @param {string} assetPath
 * @returns {string}
 */
function resolveBlogAssetUrl(assetPath) {
  if (!assetPath) return "";
  if (assetPath.startsWith("http://") || assetPath.startsWith("https://")) {
    return assetPath;
  }
  if (typeof getPostDownloadUrl === "function") {
    return getPostDownloadUrl(assetPath);
  }
  return assetPath;
}

/**
 * 링크 프리뷰 카드 DOM 엘리먼트를 생성합니다.
 * @param {object} options
 * @param {string} options.href - 이동할 링크 URL
 * @param {string} options.title - 카드 제목
 * @param {string} options.description - 카드 설명
 * @param {string} options.domain - 하단 도메인 또는 출처 텍스트
 * @param {string} options.image - 좌측 썸네일 이미지 URL
 * @param {string} options.favicon - 하단 파비콘 이미지 URL
 * @param {boolean} options.isInternal - 내부 블로그 문서 여부
 * @param {string} [options.postName] - 내부 문서 파일명
 * @returns {HTMLAnchorElement}
 */
function createLinkPreviewCard({
  href,
  title,
  description,
  domain,
  image,
  favicon,
  isInternal,
  postName,
}) {
  const card = document.createElement("a");
  card.className = "link-preview-card";
  card.href = href;

  if (!isInternal) {
    card.target = "_blank";
    card.rel = "noopener noreferrer";
  } else if (postName) {
    card.dataset.internalPost = postName;
    card.addEventListener("click", (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) {
        return;
      }
      event.preventDefault();
      if (typeof handleRoute === "function") {
        history.pushState(null, "", `?post=${encodeURIComponent(postName)}`);
        handleRoute();
      } else {
        window.location.href = href;
      }
    });
  }

  // 좌측 썸네일 영역
  const thumbWrapper = document.createElement("div");
  thumbWrapper.className = image ? "link-preview-thumb" : "link-preview-thumb hidden";
  const thumbImg = document.createElement("img");
  thumbImg.loading = "lazy";
  thumbImg.alt = title || domain || "Link preview";
  if (image) {
    thumbImg.src = image;
  }
  thumbImg.addEventListener("error", () => {
    thumbWrapper.classList.add("hidden");
  });
  thumbWrapper.appendChild(thumbImg);

  // 우측 텍스트 영역
  const body = document.createElement("div");
  body.className = "link-preview-body";

  const textGroup = document.createElement("div");
  textGroup.className = "link-preview-text";

  const titleEl = document.createElement("div");
  titleEl.className = "link-preview-title";
  titleEl.textContent = title || domain || href;

  const descEl = document.createElement("div");
  descEl.className = description ? "link-preview-desc" : "link-preview-desc hidden";
  descEl.textContent = description || "";

  textGroup.appendChild(titleEl);
  textGroup.appendChild(descEl);

  // 하단 파비콘 + 도메인 영역
  const footer = document.createElement("div");
  footer.className = "link-preview-footer";

  const faviconImg = document.createElement("img");
  faviconImg.className = favicon ? "link-preview-favicon" : "link-preview-favicon hidden";
  faviconImg.alt = "";
  if (favicon) {
    faviconImg.src = favicon;
  }
  faviconImg.addEventListener("error", () => {
    faviconImg.classList.add("hidden");
  });

  const domainEl = document.createElement("span");
  domainEl.className = "link-preview-domain";
  domainEl.textContent = domain || "";

  footer.appendChild(faviconImg);
  footer.appendChild(domainEl);

  body.appendChild(textGroup);
  body.appendChild(footer);

  card.appendChild(thumbWrapper);
  card.appendChild(body);

  return card;
}

/**
 * 카드 엘리먼트에 비동기로 가져온 Open Graph 메타데이터를 반영합니다.
 * @param {HTMLAnchorElement} card
 * @param {object} meta
 * @param {string} fallbackUrl
 * @param {string} hostname
 */
function applyExternalMetaToCard(card, meta, fallbackUrl, hostname) {
  const titleEl = card.querySelector(".link-preview-title");
  const descEl = card.querySelector(".link-preview-desc");
  const thumbWrapper = card.querySelector(".link-preview-thumb");
  const thumbImg = thumbWrapper ? thumbWrapper.querySelector("img") : null;
  const faviconImg = card.querySelector(".link-preview-favicon");

  if (titleEl && meta.title) {
    titleEl.textContent = meta.title;
  }
  if (descEl) {
    if (meta.description) {
      descEl.textContent = meta.description;
      descEl.classList.remove("hidden");
    } else {
      descEl.textContent = fallbackUrl;
      descEl.classList.remove("hidden");
    }
  }
  if (thumbWrapper && thumbImg && meta.image) {
    thumbImg.alt = meta.title || hostname;
    thumbImg.src = meta.image;
    thumbWrapper.classList.remove("hidden");
  }
  if (faviconImg && meta.logo) {
    faviconImg.src = meta.logo;
    faviconImg.classList.remove("hidden");
  }
}

/**
 * 외부 URL의 Open Graph 메타데이터를 조회하여 카드를 갱신합니다.
 * @param {HTMLAnchorElement} card
 * @param {string} url
 * @param {string} hostname
 */
async function hydrateExternalLinkCard(card, url, hostname) {
  const cached = getCachedLinkPreview(url);
  if (cached) {
    applyExternalMetaToCard(card, cached, url, hostname);
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LINK_PREVIEW_FETCH_TIMEOUT_MS);

  try {
    const apiUrl = `https://api.microlink.io/?url=${encodeURIComponent(url)}&screenshot=false`;
    const response = await fetch(apiUrl, { signal: controller.signal });
    if (!response.ok) return;

    const json = await response.json();
    if (!json || json.status !== "success" || !json.data) return;

    const meta = {
      title: json.data.title || "",
      description: json.data.description || "",
      image: json.data.image && json.data.image.url ? json.data.image.url : "",
      logo: json.data.logo && json.data.logo.url ? json.data.logo.url : "",
    };

    setCachedLinkPreview(url, meta);
    applyExternalMetaToCard(card, meta, url, hostname);
  } catch (e) {
    // 네트워크 오류 또는 타임아웃 시 기본 도메인/파비콘 카드 유지
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 단독 문단(<p>) 또는 리스트 항목(<li>) 내의 링크가 프리뷰 카드 변환 대상인지 판별합니다.
 * @param {HTMLElement} containerEl
 * @returns {{ anchor: HTMLAnchorElement, href: string }|null}
 */
function extractStandaloneCardLink(containerEl) {
  let targetEl = containerEl;

  // 느슨한 리스트(<li><p><a>...</a></p></li>)인 경우 내부 <p>를 기준으로 판별
  if (
    containerEl.tagName === "LI" &&
    containerEl.children.length === 1 &&
    containerEl.children[0].tagName === "P"
  ) {
    const hasExtraText = Array.from(containerEl.childNodes).some(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0
    );
    if (hasExtraText) return null;
    targetEl = containerEl.children[0];
  }

  const anchors = targetEl.querySelectorAll("a");
  if (anchors.length !== 1) return null;

  const anchor = anchors[0];
  const nonEmptyNodes = Array.from(targetEl.childNodes).filter((node) => {
    if (node === anchor) return true;
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent.trim().length > 0;
    }
    return true;
  });

  // <a>...</a> 또는 @<a>...</a> (@[card](url) 문법)만 허용
  let hasAtPrefix = false;
  if (
    nonEmptyNodes.length === 2 &&
    nonEmptyNodes[0].nodeType === Node.TEXT_NODE &&
    nonEmptyNodes[0].textContent.trim() === "@"
  ) {
    hasAtPrefix = true;
  } else if (nonEmptyNodes.length !== 1 || nonEmptyNodes[0] !== anchor) {
    return null;
  }

  const href = (anchor.getAttribute("href") || "").trim();
  const text = anchor.textContent.trim();
  if (!href) return null;

  const isExplicitCard = text.toLowerCase() === "card" || hasAtPrefix;
  const isInternalWiki = anchor.classList.contains("internal-post-link");
  const isBareUrl =
    text === href ||
    (href.startsWith("http") && text.replace(/\/$/, "") === href.replace(/\/$/, ""));

  if (!isExplicitCard && !isInternalWiki && !isBareUrl) {
    return null;
  }

  return { anchor, href };
}

/**
 * 추출된 href를 기반으로 내부/외부 링크 프리뷰 카드 DOM을 생성합니다.
 * @param {string} href
 * @returns {HTMLAnchorElement|null}
 */
function buildPreviewCardFromHref(href) {
  const internalPost = findInternalBlogPost(href);

  if (internalPost) {
    const info = typeof extractFileInfo === "function" ? extractFileInfo(internalPost.name) : null;
    const blogTitle =
      typeof siteConfig !== "undefined" && siteConfig.blogTitle ? siteConfig.blogTitle : "ydbb";
    const categoryText = info && info.category ? ` · ${info.category}` : "";
    const fallbackDesc = info ? `${formatDate(info.date)}${categoryText}` : "";

    return createLinkPreviewCard({
      href: `?post=${encodeURIComponent(internalPost.name)}`,
      title: info && info.title ? info.title : internalPost.name,
      description: (info && info.description) || fallbackDesc,
      domain: `${blogTitle}${categoryText}`,
      image: info && info.thumbnail ? resolveBlogAssetUrl(info.thumbnail) : "",
      favicon: resolveBlogAssetUrl("img/icon/favicon.png"),
      isInternal: true,
      postName: internalPost.name,
    });
  }

  if (href.startsWith("http://") || href.startsWith("https://")) {
    let hostname = href;
    try {
      hostname = new URL(href).hostname;
    } catch (e) {
      return null;
    }

    const googleFavicon = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=64`;
    const card = createLinkPreviewCard({
      href,
      title: hostname,
      description: href,
      domain: hostname,
      image: "",
      favicon: googleFavicon,
      isInternal: false,
    });

    hydrateExternalLinkCard(card, href, hostname);
    return card;
  }

  return null;
}

/**
 * 본문 컨테이너 내부의 단독 URL, [card](url), [[문서 제목]] 문단 및 리스트 항목을 링크 프리뷰 카드로 변환합니다.
 * @param {HTMLElement} rootEl
 */
function enhanceLinkPreviews(rootEl) {
  if (!rootEl) return;

  // 1. 리스트(<ul>/<ol>) 내부의 단독 링크 항목 처리
  const lists = Array.from(rootEl.querySelectorAll("ul, ol"));
  lists.forEach((listEl) => {
    if (listEl.closest(".link-preview-card")) return;

    const listItems = Array.from(listEl.children).filter((child) => child.tagName === "LI");
    if (listItems.length === 0) return;

    const itemCards = listItems.map((li) => {
      const extracted = extractStandaloneCardLink(li);
      if (!extracted) return null;
      return { li, card: buildPreviewCardFromHref(extracted.href) };
    });

    const allAreCards = itemCards.every((entry) => entry && entry.card);
    if (allAreCards) {
      const fragment = document.createDocumentFragment();
      itemCards.forEach(({ card }) => fragment.appendChild(card));
      listEl.replaceWith(fragment);
      return;
    }

    itemCards.forEach((entry) => {
      if (entry && entry.card) {
        entry.li.classList.add("link-preview-list-item");
        entry.li.replaceChildren(entry.card);
      }
    });
  });

  // 2. 일반 문단(<p>) 내의 단독 링크 처리
  const paragraphs = Array.from(rootEl.querySelectorAll("p"));
  paragraphs.forEach((p) => {
    if (p.closest(".link-preview-card")) return;

    const extracted = extractStandaloneCardLink(p);
    if (!extracted) return;

    const card = buildPreviewCardFromHref(extracted.href);
    if (card) {
      p.replaceWith(card);
    }
  });
}
