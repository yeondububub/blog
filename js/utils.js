/**
 * 현재 브라우저 URL에서 GitHub Pages의 username과 repositoryName을 추출합니다.
 * @returns {{ username: string, repositoryName: string }}
 */
function extractFromUrl() {
  const url = new URL(window.location.href);

  // 호스트 서브도메인에서 GitHub username 추출 (예: "username.github.io" -> "username")
  const hostnameParts = url.hostname.split(".");
  const username = hostnameParts.length > 2 ? hostnameParts[0] : "";

  // pathname의 첫 번째 경로 세그먼트에서 repositoryName 추출 (예: "/blog" -> "blog")
  const pathParts = url.pathname.split("/").filter((part) => part.length > 0);
  const repositoryName = pathParts.length > 0 ? pathParts[0] : "";

  return {
    username: username,
    repositoryName: repositoryName,
  };
}

/**
 * 마크다운 텍스트 내 Base64 인라인 이미지를 HTML <img> 태그로 변환합니다.
 * @param {string} source - 원본 마크다운 텍스트
 * @returns {string} 변환된 텍스트
 */
function convertSourceToImage(source) {
  const base64ImageRegex = /!\[.*?\]\(data:image\/(png|jpeg);base64,(.*?)\)/g;

  return source.replace(base64ImageRegex, (match, fileType, imageData) => {
    return `<img src="data:image/${fileType};base64,${imageData}" alt="Embedded Image" />`;
  });
}

/**
 * XSS 방지를 위해 특수 HTML 문자를 엔티티 코드로 변환합니다.
 * @param {string} text - 이스케이프할 텍스트
 * @returns {string} 안전하게 변환된 텍스트
 */
function escapeHtml(text) {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

const DEFAULT_THUMB_COUNT = 10;
const POST_FILENAME_INFO_REGEX =
  /^\[(\d{8})\]_\[(.*?)\]_\[(.*?)\]_\[(.*?)\]_\[(.*?)\](?:\_\[(.*?)\])?(?:\.(md|ipynb))?$/;

let cachedDefaultThumbMap = null;
let cachedDefaultThumbSignature = "";

/**
 * 제목 문자열 기반으로 기본 썸네일 번호(1 ~ DEFAULT_THUMB_COUNT)를 해시 계산합니다.
 * @param {string} title - 포스트 제목
 * @returns {number}
 */
function computeTitleThumbIndex(title) {
  const titleCharCodeSum = Array.from(title).reduce(
    (acc, char) => acc + char.charCodeAt(0),
    0
  );
  return (titleCharCodeSum % DEFAULT_THUMB_COUNT) + 1;
}

/**
 * 전체 포스트 목록(오래된 글 -> 최신 글 순)을 기준으로 인접한 기본 썸네일 중복을 회피한 매핑을 생성합니다.
 * @returns {Map<string, number>|null}
 */
function getDefaultThumbMap() {
  if (typeof blogList === "undefined" || !Array.isArray(blogList) || blogList.length === 0) {
    return null;
  }

  const signature = `${blogList.length}:${blogList[0]?.name || ""}:${blogList[blogList.length - 1]?.name || ""}`;
  if (cachedDefaultThumbMap && cachedDefaultThumbSignature === signature) {
    return cachedDefaultThumbMap;
  }

  const map = new Map();
  let prevThumbIndex = -1;

  // 오래된 글부터 순회하여 새 글이 추가되어도 기존 글의 썸네일이 유지되도록 함
  for (let i = blogList.length - 1; i >= 0; i--) {
    const rawName = blogList[i]?.name;
    if (!rawName) continue;

    const normalizedName = rawName.normalize("NFC");
    const matches = normalizedName.match(POST_FILENAME_INFO_REGEX);
    if (!matches || matches[4]) continue;

    let thumbIndex = computeTitleThumbIndex(matches[2]);
    if (thumbIndex === prevThumbIndex) {
      thumbIndex = (thumbIndex % DEFAULT_THUMB_COUNT) + 1;
    }

    map.set(normalizedName, thumbIndex);
    prevThumbIndex = thumbIndex;
  }

  cachedDefaultThumbMap = map;
  cachedDefaultThumbSignature = signature;
  return map;
}

/**
 * 블로그 포스트 파일명 규칙을 정규식으로 파싱하여 메타데이터 객체를 반환합니다.
 * 파일명 형식: [YYYYMMDD]_[제목]_[카테고리]_[썸네일]_[설명]_[저자ID].(md|ipynb)
 * @param {string} filename - 파싱할 파일명
 * @returns {object|null} 추출된 포스트 메타데이터
 */
function extractFileInfo(filename) {
  if (!filename) return null;
  const normalizedFilename = filename.normalize("NFC");
  const matches = normalizedFilename.match(POST_FILENAME_INFO_REGEX);

  if (matches) {
    const title = matches[2];
    let defaultThumbIndex = computeTitleThumbIndex(title);

    if (!matches[4]) {
      const thumbMap = getDefaultThumbMap();
      if (thumbMap && thumbMap.has(normalizedFilename)) {
        defaultThumbIndex = thumbMap.get(normalizedFilename);
      }
    }

    return {
      date: matches[1],
      title: title,
      category: matches[3],
      thumbnail: matches[4]
        ? "img/" + matches[4]
        : `img/thumb${defaultThumbIndex}.png`,
      description: matches[5],
      author: matches[6] ? parseInt(matches[6], 10) : 0,
      fileType: matches[7] || "md",
    };
  }
  return null;
}

/**
 * YYYYMMDD 형식의 날짜 문자열을 YYYY/MM/DD 형식으로 변환합니다.
 * @param {string} dateString - 8자리 날짜 문자열
 * @returns {string} 포맷팅된 날짜 문자열
 */
function formatDate(dateString) {
  if (!dateString || dateString.length < 8) return "";
  const year = dateString.substring(0, 4);
  const month = dateString.substring(4, 6);
  const day = dateString.substring(6, 8);

  return `${year}/${month}/${day}`;
}

/**
 * 포스트 객체 또는 파일 경로를 전달받아 로컬 및 배포 환경에서 유효한 fetch URL을 반환합니다.
 * @param {object|string} post - 포스트 객체 또는 상대/절대 URL 문자열
 * @returns {string} 정규화된 fetch URL
 */
function getPostDownloadUrl(post) {
  if (!post) return "";
  const rawUrl = typeof post === "string" ? post : (post.download_url || post.path || "");
  if (!rawUrl) return "";
  if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) {
    return rawUrl;
  }
  const cleanPath = rawUrl.replace(/^\/+/, "");
  const pathDir = window.location.pathname.replace(/\/[^\/]*\.[^\/]*$/, "").replace(/\/+$/, "") + "/";
  return `${window.location.origin}${pathDir}${cleanPath}`;
}

/**
 * 포스트 본문 내 상대 경로 이미지(예: ./diagram.png, diagram.png)를
 * 해당 포스트 폴더 기준의 URL로 변환합니다.
 * 외부 URL, data URI, 루트 절대 경로, 기존 img/ 공용 경로는 그대로 유지합니다.
 * @param {string} rawSrc - 원본 img src 속성값
 * @param {string} baseDir - 포스트가 위치한 디렉터리 경로 (예: "backend/[20261226]_.../")
 * @returns {string} 보정된 이미지 URL
 */
function resolveRelativePostImageUrl(rawSrc, baseDir) {
  if (!rawSrc || !baseDir) return rawSrc || "";
  const trimmed = rawSrc.trim();
  if (
    !trimmed ||
    /^(https?:\/\/|\/\/|data:|blob:|\/|#)/i.test(trimmed) ||
    trimmed.startsWith("img/")
  ) {
    return trimmed;
  }

  const normalizedBase = baseDir.replace(/^\/+/, "").replace(/\/?$/, "/");
  const normalizedRel = trimmed.replace(/^\.\//, "");
  const encodedPath = `${normalizedBase}${normalizedRel}`
    .split("/")
    .map((segment) => {
      try {
        return encodeURIComponent(decodeURIComponent(segment));
      } catch (e) {
        return encodeURIComponent(segment);
      }
    })
    .join("/");

  return getPostDownloadUrl(encodedPath);
}

let blogToastTimer = null;

/**
 * 화면 하단에 자체 토스트 알림을 표시하고 지정된 시간(기본 3초) 후 자동으로 숨깁니다.
 * @param {string} message - 표시할 알림 메시지
 * @param {'success'|'error'|'info'} [type='success'] - 알림 유형
 * @param {number} [duration=3000] - 표시 유지 시간(ms)
 */
function showToast(message, type = "success", duration = 3000) {
  if (typeof document === "undefined" || !document.body) return;

  let toastEl = document.getElementById("blog-toast");
  if (!toastEl) {
    toastEl = document.createElement("div");
    toastEl.id = "blog-toast";
    toastEl.className = "blog-toast";
    toastEl.setAttribute("role", "status");
    toastEl.setAttribute("aria-live", "polite");
    document.body.appendChild(toastEl);
  }

  const iconSvg =
    type === "error"
      ? '<svg class="blog-toast-icon" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-11a1 1 0 10-2 0v4a1 1 0 102 0V7zm-1 8a1.25 1.25 0 100-2.5A1.25 1.25 0 0010 15z" clip-rule="evenodd"/></svg>'
      : '<svg class="blog-toast-icon" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.707a1 1 0 00-1.414-1.414L9 10.172 7.707 8.879a1 1 0 10-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"/></svg>';

  toastEl.classList.remove("blog-toast-success", "blog-toast-error", "blog-toast-info");
  toastEl.classList.add(`blog-toast-${type}`);
  toastEl.innerHTML = `${iconSvg}<span class="blog-toast-message">${escapeHtml(message)}</span>`;

  if (blogToastTimer) {
    clearTimeout(blogToastTimer);
    blogToastTimer = null;
  }

  requestAnimationFrame(() => {
    toastEl.classList.add("is-visible");
  });

  blogToastTimer = setTimeout(() => {
    toastEl.classList.remove("is-visible");
    blogToastTimer = null;
  }, duration);
}
