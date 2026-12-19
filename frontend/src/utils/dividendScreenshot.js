/**
 * [Antigravity-Comment]
 * @file dividendScreenshot.js
 * @description
 * 해외 주식 배당 패널(`OverseasDividendPanel`)의 전체 화면(스크롤 하단 및 가로로 넓은 테이블 포함)을
 * 고해상도 PNG 이미지로 캡처하고 다운로드하는 프론트엔드 유틸리티 모듈입니다.
 * - `html-to-image`를 동적 로드(lazy import)하여 초기 번들 크기에 영향을 주지 않습니다.
 * - 외부 웹폰트(CDN) 로딩 실패/CORS 오류 시 `skipFonts: true`로 자동 폴백합니다.
 * - 대형 테이블에서도 브라우저 캔버스 픽셀 한계를 넘지 않도록 `pixelRatio`를 자동 조정합니다.
 */

const DEFAULT_BACKGROUND_COLOR = '#0b0f19';
const DEFAULT_PADDING_PX = 24;
const MAX_CANVAS_SIDE_PX = 14000;
const MAX_CANVAS_AREA_PX = 100_000_000;

function sanitizeSlug(value, fallback = 'all') {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

/**
 * KST(Asia/Seoul) 기준 `YYYYMMDD-HHmmss` 타임스탬프 생성
 */
export function formatKstFileTimestamp(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}${map.month}${map.day}-${hour}${map.minute}${map.second}`;
}

/**
 * 현재 배당 탭/연도/티커/통화 상태를 반영한 스크린샷 PNG 파일명 생성
 */
export function buildDividendScreenshotFilename({
  activeTab = 'history',
  selectedYear = '',
  selectedTicker = '',
  tickerBoardYear = 'ALL',
  currency = 'USD',
  now = new Date(),
} = {}) {
  const tabSlug = activeTab === 'tickers' ? 'tickers' : 'history';
  const curSlug = String(currency).toUpperCase() === 'KRW' ? 'KRW' : 'USD';

  let scopeSlug;
  if (tabSlug === 'tickers') {
    scopeSlug = tickerBoardYear === 'ALL' ? 'all' : sanitizeSlug(tickerBoardYear, 'all');
  } else {
    const yearSlug = sanitizeSlug(selectedYear, 'year');
    const tickerSlug = selectedTicker ? sanitizeSlug(selectedTicker, '') : '';
    scopeSlug = tickerSlug ? `${yearSlug}_${tickerSlug}` : yearSlug;
  }

  const ts = formatKstFileTimestamp(now);
  return `overseas-dividends_${tabSlug}_${scopeSlug}_${curSlug}_${ts}.png`;
}

/**
 * 브라우저 캔버스 최대 크기 한계를 넘지 않도록 안전한 pixelRatio 산출
 */
export function computeSafePixelRatio(width, height, preferredRatio = 2) {
  const w = Number(width);
  const h = Number(height);
  const pref = Number(preferredRatio);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return 1;
  }
  const basePref = Number.isFinite(pref) && pref > 0 ? pref : 2;
  const sideLimit = Math.min(MAX_CANVAS_SIDE_PX / w, MAX_CANVAS_SIDE_PX / h);
  const areaLimit = Math.sqrt(MAX_CANVAS_AREA_PX / (w * h));
  const clamped = Math.min(basePref, sideLimit, areaLimit);
  const rounded = Math.floor(clamped * 100) / 100;
  return Math.max(0.5, rounded);
}

/**
 * `html-to-image` filter 콜백: `data-screenshot-ignore="true"` 속성이 있는 요소 제외
 */
export function shouldIncludeInScreenshot(node) {
  if (!node || typeof node.getAttribute !== 'function') {
    return true;
  }
  return node.getAttribute('data-screenshot-ignore') !== 'true';
}

/**
 * 복제 시 `<select>`, `<input>`의 현재 선택/입력 상태가 HTML 속성에 보존되도록 동기화하고 원복 함수 반환
 */
function syncFormAttributesForCapture(rootEl) {
  const restorers = [];
  if (!rootEl || typeof rootEl.querySelectorAll !== 'function') {
    return () => {};
  }

  const selects = rootEl.querySelectorAll('select');
  selects.forEach((selectEl) => {
    const options = Array.from(selectEl.options || []);
    const prevStates = options.map((opt) => opt.hasAttribute('selected'));
    options.forEach((opt) => {
      if (opt.selected) {
        opt.setAttribute('selected', 'selected');
      } else {
        opt.removeAttribute('selected');
      }
    });
    restorers.push(() => {
      options.forEach((opt, idx) => {
        if (prevStates[idx]) {
          opt.setAttribute('selected', 'selected');
        } else {
          opt.removeAttribute('selected');
        }
      });
    });
  });

  const inputs = rootEl.querySelectorAll('input');
  inputs.forEach((inputEl) => {
    const prevAttr = inputEl.getAttribute('value');
    inputEl.setAttribute('value', inputEl.value ?? '');
    restorers.push(() => {
      if (prevAttr === null) {
        inputEl.removeAttribute('value');
      } else {
        inputEl.setAttribute('value', prevAttr);
      }
    });
  });

  return () => {
    for (let i = restorers.length - 1; i >= 0; i -= 1) {
      try {
        restorers[i]();
      } catch (_) {}
    }
  };
}

/**
 * 좁은 화면에서 가로 스크롤로 가려진 테이블이 잘리지 않도록 일시적으로 펼치고 원복 함수 반환
 */
function expandScrollableTablesForCapture(rootEl) {
  const restorers = [];
  if (!rootEl || typeof rootEl.querySelectorAll !== 'function') {
    return { extraWidth: 0, restore: () => {} };
  }

  const rootRectWidth = Math.ceil(rootEl.getBoundingClientRect?.().width || rootEl.scrollWidth || 0);
  let requiredWidth = rootRectWidth;

  const wrappers = Array.from(rootEl.querySelectorAll('.table-wrapper'));
  wrappers.forEach((wrapper) => {
    const tableScrollWidth = Number(wrapper.scrollWidth || 0);
    const wrapperClientWidth = Number(wrapper.clientWidth || 0);
    if (tableScrollWidth > wrapperClientWidth) {
      const prevOverflow = wrapper.style.overflow;
      const prevOverflowX = wrapper.style.overflowX;
      const prevScrollLeft = wrapper.scrollLeft;

      wrapper.scrollLeft = 0;
      wrapper.style.overflow = 'visible';
      wrapper.style.overflowX = 'visible';

      const cardPaddingAllowance = Math.max(0, rootRectWidth - wrapperClientWidth);
      requiredWidth = Math.max(requiredWidth, tableScrollWidth + cardPaddingAllowance);

      restorers.push(() => {
        wrapper.style.overflow = prevOverflow;
        wrapper.style.overflowX = prevOverflowX;
        wrapper.scrollLeft = prevScrollLeft;
      });
    }
  });

  if (requiredWidth > rootRectWidth) {
    const prevWidth = rootEl.style.width;
    const prevMinWidth = rootEl.style.minWidth;
    rootEl.style.width = `${requiredWidth}px`;
    rootEl.style.minWidth = `${requiredWidth}px`;
    restorers.push(() => {
      rootEl.style.width = prevWidth;
      rootEl.style.minWidth = prevMinWidth;
    });
  }

  return {
    requiredWidth,
    restore: () => {
      for (let i = restorers.length - 1; i >= 0; i -= 1) {
        try {
          restorers[i]();
        } catch (_) {}
      }
    },
  };
}

function waitNextFrame() {
  if (typeof requestAnimationFrame !== 'function') {
    return Promise.resolve();
  }
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

/**
 * 대상 DOM 요소 전체(스크롤 아래 및 가로 확장 포함)를 PNG Blob으로 캡처
 */
export async function captureElementToPngBlob(
  element,
  {
    toBlobImpl,
    backgroundColor = DEFAULT_BACKGROUND_COLOR,
    padding = DEFAULT_PADDING_PX,
    preferredPixelRatio = 2,
  } = {}
) {
  if (!element) {
    throw new Error('캡처할 화면 영역을 찾을 수 없습니다.');
  }

  const toBlobFn = toBlobImpl || (await import('html-to-image')).toBlob;
  if (typeof toBlobFn !== 'function') {
    throw new Error('스크린샷 캡처 모듈을 초기화하지 못했습니다.');
  }

  const restoreForms = syncFormAttributesForCapture(element);
  const { restore: restoreTables } = expandScrollableTablesForCapture(element);

  try {
    await waitNextFrame();

    const contentWidth = Math.ceil(
      Math.max(element.scrollWidth || 0, element.getBoundingClientRect?.().width || 0)
    );
    const contentHeight = Math.ceil(
      Math.max(element.scrollHeight || 0, element.getBoundingClientRect?.().height || 0)
    );

    if (contentWidth <= 0 || contentHeight <= 0) {
      throw new Error('캡처할 영역의 크기가 유효하지 않습니다.');
    }

    const totalWidth = contentWidth + padding * 2;
    const totalHeight = contentHeight + padding * 2;
    const pixelRatio = computeSafePixelRatio(totalWidth, totalHeight, preferredPixelRatio);

    const baseOptions = {
      backgroundColor,
      pixelRatio,
      width: totalWidth,
      height: totalHeight,
      cacheBust: false,
      filter: shouldIncludeInScreenshot,
      style: {
        margin: '0',
        padding: `${padding}px`,
        boxSizing: 'border-box',
        width: `${totalWidth}px`,
        height: `${totalHeight}px`,
        maxHeight: 'none',
        overflow: 'visible',
        backgroundColor,
      },
    };

    let blob = null;
    try {
      blob = await toBlobFn(element, baseOptions);
    } catch (_fontOrStyleErr) {
      // 외부 웹폰트(CDN) CORS/네트워크 차단 환경에서는 폰트 임베딩을 건너뛰고 폴백 캡처
      blob = await toBlobFn(element, { ...baseOptions, skipFonts: true });
    }

    if (!blob) {
      throw new Error('스크린샷 이미지 생성 결과가 비어 있습니다.');
    }

    return {
      blob,
      width: totalWidth,
      height: totalHeight,
      pixelRatio,
    };
  } finally {
    restoreTables();
    restoreForms();
  }
}

/**
 * 생성된 Blob을 브라우저 다운로드로 저장
 */
export function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    document.body.removeChild(link);
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch (_) {}
    }, 1000);
  }
}

/**
 * 해외 주식 배당 패널 전체화면 스크린샷 촬영 및 PNG 자동 저장 원스톱 헬퍼
 */
export async function captureAndDownloadDividendScreenshot(element, meta = {}, options = {}) {
  const filename = buildDividendScreenshotFilename(meta);
  const result = await captureElementToPngBlob(element, options);
  triggerBlobDownload(result.blob, filename);
  return {
    filename,
    width: result.width,
    height: result.height,
    pixelRatio: result.pixelRatio,
  };
}
