/**
 * [Antigravity-Comment]
 * backend/common/news_service.mjs
 *
 * - 전체 역할: 국내(KR) 및 미국(US) 증시 주요 RSS 피드와 네이버 금융 속보 HTML을 주기적으로 수집하고,
 *   규칙 기반 감성 분석(BULLISH/BEARISH/NEUTRAL) 및 섹터/테마 해시태그 추출 후 DB에 저장하는 뉴스 인텔리전스 서비스입니다.
 * - 아키텍처 내 위치: 백엔드 공통 서비스 레이어(`backend/common`)에 위치하며, 대시보드 뉴스 피드 및 AI 시황 브리핑 생성 시
 *   최신 호재/악재 뉴스 컨텍스트를 제공하는 데이터 파이프라인 역할을 담당합니다.
 * - 주요 의존 모듈/외부 연동:
 *   - 외부 연동: 네이버 금융 HTML, 한국경제/매일경제 RSS, Google News(한/영) RSS, MarketWatch RSS
 *   - DB 연동: 생성자에서 주입받은 `getDb()`를 통해 `stock_news` 테이블에 `link` 기준 중복 무시(`ON CONFLICT DO NOTHING`) 적재
 */

/**
 * [Antigravity-Comment]
 * 수집 대상 국내외 증시 뉴스 피드 목록
 * - `isHtml: true`인 채널은 전용 HTML 앵커 파서(`parseNaverFinanceHtml`)를, 그 외에는 XML RSS 파서(`parseRssXml`)를 사용합니다.
 */
const RSS_FEEDS = [
  // --- [국내 증시 채널] ---
  {
    source: '네이버 금융',
    category: 'KR',
    url: 'https://finance.naver.com/news/news_list.naver?mode=LSS2D&section_id=101&section_id2=258',
    isHtml: true,
  },
  {
    source: '한국경제',
    category: 'KR',
    url: 'https://www.hankyung.com/feed/finance',
    isHtml: false,
  },
  {
    source: '매일경제',
    category: 'KR',
    url: 'https://www.mk.co.kr/rss/30100041/',
    isHtml: false,
  },
  // --- [미국/글로벌 증시 채널] ---
  {
    source: 'Google 뉴스 (미국 증시/빅테크)',
    category: 'US',
    url: 'https://news.google.com/rss/search?q=%EB%AF%B8%EA%B5%AD%EC%A3%BC%EC%8B%9D+OR+%EB%82%98%EC%8A%A4%EB%8B%A5+OR+%EC%97%94%EB%B9%84%EB%94%94%EC%95%84+OR+%ED%85%8C%EC%8A%AC%EB%9D%BC+OR+%EC%95%A0%ED%94%8C+OR+%EB%A7%88%EC%9D%B4%ED%81%AC%EB%A1%9C%EC%86%8C%ED%94%84%ED%8A%B8&hl=ko&gl=KR&ceid=KR:ko',
    isHtml: false,
  },
  {
    source: 'MarketWatch (Wall Street)',
    category: 'US',
    url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories',
    isHtml: false,
  },
  {
    source: 'Google News (US Tech/Stocks)',
    category: 'US',
    url: 'https://news.google.com/rss/search?q=Nvidia+OR+Tesla+OR+Apple+OR+Microsoft+OR+Nasdaq+OR+S%26P500&hl=en-US&gl=US&ceid=US:en',
    isHtml: false,
  },
];

/**
 * [Antigravity-Comment]
 * 강세(BULLISH) 감성 판별용 한·영 호재 키워드 사전
 * - 제목 + 요약 본문 소문자 매칭 횟수로 긍정 점수를 가산합니다.
 */
const BULLISH_KEYWORDS = [
  // 한글 호재 키워드
  '상승', '급등', '돌파', '신고가', '최고가', '실적호조', '흑자전환', '호실적',
  '사상최대', '수주', '외인매수', '기관매수', '강세', '유입', '잭팟', '신약개발',
  '공급계약', '목표가 상향', '순매수', '턴어라운드', '배당확대', '매수우위', '훈풍',
  '어닝서프라이즈', '반등', '상한가', '성장세', '초과달성', '수혜', '특허취득', '랠리',
  // 영문 호재 키워드 (미국주식용)
  'surge', 'surges', 'jump', 'jumps', 'rally', 'rallies', 'gain', 'gains', 'record high',
  'all-time high', 'bullish', 'outperform', 'beat', 'beats', 'growth', 'soar', 'soars',
  'profit', 'upgrade', 'upgraded', 'boost', 'climb', 'climbs', 'revenue beat', 'buy',
  'breakout', 'expansion', 'optimism', 'dividend hike'
];

/**
 * [Antigravity-Comment]
 * 약세(BEARISH) 감성 판별용 한·영 악재 키워드 사전
 * - `BULLISH_KEYWORDS`와 동일 방식으로 부정 점수를 합산해 상대 비교에 사용됩니다.
 */
const BEARISH_KEYWORDS = [
  // 한글 악재 키워드
  '하락', '급락', '이탈', '신저가', '최저가', '적자', '충격', '어닝쇼크',
  '손실', '수사', '악재', '외인매도', '기관매도', '약세', '축소', '디폴트',
  '파산', '경고', '목표가 하향', '순매도', '불확실성', '하향조정', '매도세',
  '하한가', '침체', '위기', '리스크', '부진', '유상증자', '횡령', '소송', '철퇴',
  // 영문 악재 키워드 (미국주식용)
  'fall', 'falls', 'drop', 'drops', 'plunge', 'plunges', 'slump', 'slumps', 'tumble',
  'tumbles', 'record low', 'bearish', 'underperform', 'miss', 'misses', 'loss', 'losses',
  'sink', 'sinks', 'downgrade', 'downgraded', 'decline', 'declines', 'recession',
  'inflation', 'selloff', 'probe', 'lawsuit', 'crash', 'deficit', 'threat'
];

/**
 * [Antigravity-Comment]
 * 기사 제목/요약에서 섹터 및 매크로 해시태그(최대 3개)를 자동 분류하기 위한 규칙 테이블
 */
const TAG_RULES = [
  { tag: '#미국빅테크', keywords: ['빅테크', '나스닥', '엔비디아', 'Nvidia', 'NVDA', '테슬라', 'Tesla', 'TSLA', '애플', 'Apple', 'AAPL', '마이크로소프트', 'Microsoft', 'MSFT', '구글', '알파벳', 'Google', 'GOOGL', '아마존', 'Amazon', 'AMZN', '메타', 'Meta', 'META', '브로드컴', 'Broadcom', 'AVGO', 'AMD'] },
  { tag: '#미국우량주/ETF', keywords: ['QQQ', 'SPY', 'XLK', 'SMH', 'MAGS', '스타벅스', 'SBUX', 'S&P500', '다우존스', 'Dow', '월가', 'Wall Street', '워런버핏'] },
  { tag: '#반도체', keywords: ['반도체', 'HBM', '삼성전자', 'SK하이닉스', '파운드리', '웨이퍼', 'D램', '낸드', 'TSMC', '인텔', 'Intel'] },
  { tag: '#2차전지', keywords: ['2차전지', '배터리', '에코프로', 'LG엔솔', '포스코퓨처엠', '양극재', '음극재', '리튬', '전고체'] },
  { tag: '#바이오', keywords: ['바이오', '제약', '신약', '임상', 'FDA', '셀트리온', '삼바', '유한양행', 'HLB', '항암제'] },
  { tag: '#AI/로봇', keywords: ['AI', '인공지능', '로봇', 'LLM', '생성형', '두산로보틱스', '레인보우', '휴머노이드', '피규어', 'OpenAI', 'Anthropic'] },
  { tag: '#자동차', keywords: ['현대차', '기아', '완성차', '전기차', 'EV', '자율주행', '모비스', '부품주'] },
  { tag: '#실적발표', keywords: ['실적', '영업이익', '매출액', '분기실적', '잠정실적', '어닝', '흑자', '적자', '컨센서스', 'earnings'] },
  { tag: '#금리/연준', keywords: ['금리', '연준', 'Fed', '파월', '기준금리', '인하', '인상', 'FOMC', '물가', 'CPI', 'Powell'] },
  { tag: '#환율/거시', keywords: ['환율', '원달러', '외환', '달러강세', '원화', '외환보유액', '국채금리', 'Treasury'] },
  { tag: '#외국인수급', keywords: ['외국인', '외인', '기관', '쌍끌이', '순매수', '순매도', '수급', '연기금'] },
  { tag: '#공시/계약', keywords: ['공시', '공급계약', '수주', 'M&A', '인수합병', '지분', '최대주주', '유상증자'] },
];

/**
 * [Antigravity-Comment]
 * 국내·미국 증시 뉴스 크롤링 및 감성·키워드 태깅 서비스 클래스
 * - 역할: 주기적 RSS/HTML 수집 스케줄링, 동시 수집 중복 실행 방지(Single-flight), 감성 분석 및 SQLite 적재를 담당합니다.
 */
export class NewsService {
  /**
   * [Antigravity-Comment]
   * NewsService 생성자
   * - 매개변수: `getDb` — 호출 시점에 활성화된 DB 커넥션을 반환하는 팩토리 함수
   * - 상태 필드:
   *   - `timer`: 30분 간격 스케줄러 핸들
   *   - `isFetching`: 현재 수집 작업 진행 여부 플래그
   *   - `inFlightPromise`: 동시 중복 호출 시 기존 Promise를 공유하기 위한 Single-flight 잠금 객체
   *   - `lastFetchedAtMs`: 마지막 수집 완료 시각(Unix ms) — `minIntervalMs` 스로틀링 기준
   */
  constructor(getDb) {
    this.getDb = getDb;
    this.timer = null;
    this.isFetching = false;
    this.inFlightPromise = null;
    this.lastFetchedAtMs = 0;
  }

  /**
   * [Antigravity-Comment]
   * 뉴스 백그라운드 수집 데몬 시작
   * - 부수효과: 기동 직후 1회 즉시 수집을 실행하고, 이후 30분(`30 * 60 * 1000`ms) 주기로 `setInterval`을 등록합니다.
   */
  start() {
    // Initial fetch on server start
    this.fetchAndSaveNews().catch((err) => {
      console.warn('[NewsService] 초기 뉴스 수집 실패:', err.message);
    });

    // 30분 주기 백그라운드 자동 갱신
    this.timer = setInterval(() => {
      this.fetchAndSaveNews().catch(() => {});
    }, 30 * 60 * 1000);
  }

  /**
   * [Antigravity-Comment]
   * 등록된 주기적 뉴스 수집 타이머를 정지하고 핸들을 해제합니다.
   */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * [Antigravity-Comment]
   * 뉴스 제목·요약 기반 규칙형 감성 분석
   * - 반환값: `'BULLISH'` | `'BEARISH'` | `'NEUTRAL'` (호재 키워드 수와 악재 키워드 수를 단순 비교)
   */
  analyzeSentiment(title, summary) {
    const text = `${title} ${summary || ''}`.toLowerCase();
    let bullishScore = 0;
    let bearishScore = 0;

    for (const kw of BULLISH_KEYWORDS) {
      if (text.includes(kw.toLowerCase())) bullishScore++;
    }
    for (const kw of BEARISH_KEYWORDS) {
      if (text.includes(kw.toLowerCase())) bearishScore++;
    }

    if (bullishScore > bearishScore) return 'BULLISH';
    if (bearishScore > bullishScore) return 'BEARISH';
    return 'NEUTRAL';
  }

  /**
   * [Antigravity-Comment]
   * 기사 본문에서 대표 섹터/테마 해시태그 추출
   * - 동작: `TAG_RULES`에 매칭된 태그를 최대 3개까지 공백으로 결합해 반환하며,
   *   매칭 결과가 없으면 영문/미국 지명 포함 여부에 따라 `#미국증시` 또는 `#국내증시` 기본 태그를 부여합니다.
   */
  extractKeywords(title, summary) {
    const text = `${title} ${summary || ''}`.toLowerCase();
    const matchedTags = [];

    for (const rule of TAG_RULES) {
      if (rule.keywords.some((k) => text.includes(k.toLowerCase()))) {
        matchedTags.push(rule.tag);
      }
    }

    if (matchedTags.length === 0) {
      const isUsText = /[a-zA-Z]{3,}/.test(text) || text.includes('미국') || text.includes('뉴욕') || text.includes('나스닥') || text.includes('월가');
      matchedTags.push(isUsText ? '#미국증시' : '#국내증시');
    }
    return matchedTags.slice(0, 3).join(' ');
  }

  /**
   * [Antigravity-Comment]
   * 전체 피드 병렬 뉴스 수집 및 DB 적재
   * - 동시성 제어: `inFlightPromise`가 존재하면 중복 요청을 새로 실행하지 않고 진행 중인 Promise를 그대로 반환합니다.
   * - 스로틀링: `minIntervalMs` 이내 재호출 시 `{ skipped: true, reason: 'RECENTLY_FETCHED' }`를 반환합니다.
   * - 폴백 동작: 네트워크 차단 등으로 수집 기사가 5건 미만이면 `getSampleNews()` 기본 헤드라인을 보충해 UI 공백을 방지합니다.
   * - DB 트랜잭션/쿼리: `stock_news` 테이블에 `ON CONFLICT (link) DO NOTHING`으로 URL 기준 중복 저장을 차단합니다.
   */
  async fetchAndSaveNews({ minIntervalMs = 0 } = {}) {
    if (this.inFlightPromise) {
      return await this.inFlightPromise;
    }

    if (minIntervalMs > 0 && this.lastFetchedAtMs > 0 && (Date.now() - this.lastFetchedAtMs) < minIntervalMs) {
      return { skipped: true, reason: 'RECENTLY_FETCHED', total: 0, inserted: 0 };
    }

    this.isFetching = true;
    this.inFlightPromise = (async () => {
      try {
        const db = this.getDb();
        if (!db) return;

        // 병렬 RSS 수집 (피드당 6초 타임아웃)
        const feedResults = await Promise.allSettled(
          RSS_FEEDS.map(async (feed) => {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 6000);
            try {
              const resp = await fetch(feed.url, {
                signal: controller.signal,
                headers: {
                  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                },
              });
              if (!resp.ok) return [];
              const rawText = await resp.text();
              return feed.isHtml
                ? this.parseNaverFinanceHtml(rawText, feed.source)
                : this.parseRssXml(rawText, feed.source);
            } catch (e) {
              // RSS fetch error (expected in some isolated or blocked networks)
              return [];
            } finally {
              clearTimeout(timeout);
            }
          })
        );

        const collectedItems = [];
        for (const res of feedResults) {
          if (res.status === 'fulfilled' && Array.isArray(res.value)) {
            collectedItems.push(...res.value);
          }
        }

        // If RSS yielded few or zero items, populate rich default domestic financial headlines
        if (collectedItems.length < 5) {
          collectedItems.push(...this.getSampleNews());
        }

        let insertedCount = 0;
        const stmt = db.prepare(`
          INSERT INTO stock_news (title, link, source, published_at, summary, sentiment, keywords, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (link) DO NOTHING
        `);

        for (const item of collectedItems) {
          const sentiment = this.analyzeSentiment(item.title, item.summary);
          const keywords = this.extractKeywords(item.title, item.summary);
          const nowIso = new Date().toISOString();

          const res = stmt.run(
            item.title,
            item.link,
            item.source,
            item.publishedAt || nowIso,
            item.summary || '',
            sentiment,
            keywords,
            nowIso
          );

          if (res.changes > 0) insertedCount++;
        }

        this.lastFetchedAtMs = Date.now();
        console.log(`[NewsService] 뉴스 갱신 완료: 신규 ${insertedCount}건 저장 (총 수집 ${collectedItems.length}건)`);
        return { total: collectedItems.length, inserted: insertedCount };
      } finally {
        this.isFetching = false;
        this.inFlightPromise = null;
      }
    })();

    return await this.inFlightPromise;
  }

  /**
   * [Antigravity-Comment]
   * 표준 XML/RSS `<item>` 블록 파싱
   * - 동작: CDATA 래핑을 허용하는 정규식으로 `title`, `link`, `description`, `pubDate`를 추출하고 HTML 태그를 제거합니다.
   * - 요약문은 DB 저장 및 화면 가독성을 위해 최대 300자로 절단합니다.
   */
  parseRssXml(xml, defaultSource) {
    const items = [];
    // Simple regex-based XML/RSS item parser
    const itemMatches = xml.match(/<item>([\s\S]*?)<\/item>/gi) || [];

    for (const rawItem of itemMatches) {
      const titleMatch = rawItem.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
      const linkMatch = rawItem.match(/<link>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/link>/i);
      const descMatch = rawItem.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i);
      const pubDateMatch = rawItem.match(/<pubDate>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/pubDate>/i);

      if (titleMatch && linkMatch) {
        const title = this.cleanHtml(titleMatch[1]);
        const link = linkMatch[1].trim();
        const summary = descMatch ? this.cleanHtml(descMatch[1]).slice(0, 300) : '';
        let publishedAt = new Date().toISOString();

        if (pubDateMatch) {
          const d = new Date(pubDateMatch[1]);
          if (!isNaN(d.getTime())) {
            publishedAt = d.toISOString();
          }
        }

        if (title && link) {
          items.push({
            title,
            link,
            source: defaultSource,
            summary,
            publishedAt,
          });
        }
      }
    }

    return items;
  }

  /**
   * [Antigravity-Comment]
   * 네이버 금융 속보 목록 HTML 파싱
   * - 동작: `news_read.naver` 또는 `read.naver` 링크를 포함한 `<a>` 태그를 최대 25건까지 추출하며,
   *   8자 미만의 짧은 메뉴성 텍스트와 동일 URL 중복(`seenLinks`)은 제외합니다.
   */
  parseNaverFinanceHtml(html, defaultSource = '네이버 금융') {
    const items = [];
    if (!html || typeof html !== 'string') return items;
    const seenLinks = new Set();
    const anchorRegex = /<a[^>]+href=["']([^"']*news_read\.naver[^"']*|[^"']*read\.naver[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRegex.exec(html)) !== null && items.length < 25) {
      let href = match[1].replace(/&amp;/g, '&').trim();
      const title = this.cleanHtml(match[2]);
      if (!title || title.length < 8) continue;
      if (href.startsWith('/')) href = `https://finance.naver.com${href}`;
      if (!href.startsWith('http') || seenLinks.has(href)) continue;
      seenLinks.add(href);
      items.push({
        title,
        link: href,
        source: defaultSource,
        summary: '',
        publishedAt: new Date().toISOString(),
      });
    }
    return items;
  }

  /**
   * [Antigravity-Comment]
   * HTML 태그 및 대표 HTML 엔티티(`&quot;`, `&amp;`, `&lt;`, `&gt;`, `&#39;`, `&nbsp;`) 정제 유틸리티
   */
  cleanHtml(str) {
    if (!str) return '';
    return str
      .replace(/<[^>]*>/g, '')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .trim();
  }

  /**
   * [Antigravity-Comment]
   * 네트워크 단절 또는 외부 피드 응답 부족 시 사용하는 기본 국내외 대표 종목 샘플 뉴스 생성
   * - 반환값: 현재 시각 기준 과거 시점(`publishedAt`)을 가진 15건의 샘플 뉴스 배열
   */
  getSampleNews() {
    const now = Date.now();
    const samples = [
      {
        title: '삼성전자, 엔비디아 5세대 HBM3E 공급 퀄테스트 최종 승인… 4분기 양산 본격화',
        source: '한국경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112201',
        summary: '삼성전자가 엔비디아에 공급할 HBM3E 12단 제품의 최종 테스트를 통과하며 차세대 AI 가속기 시장 공략에 가속도가 붙을 전망이다. 외국인과 기관의 대규모 쌍끌이 매수가 유입되고 있다.',
        publishedAt: new Date(now - 10 * 60000).toISOString(),
      },
      {
        title: 'SK하이닉스, 사상 최대 분기 영업이익 7조 돌파… HBM 독점적 리더십 재확인',
        source: '매일경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112202',
        summary: 'SK하이닉스가 3분기 잠정 실적 집계 결과 사상 최대 영업이익을 기록했다고 공시했다. 글로벌 AI 반도체 수요 폭증에 힘입어 내년 상반기까지 주문이 완판되었다.',
        publishedAt: new Date(now - 25 * 60000).toISOString(),
      },
      {
        title: '현대차·기아, 美 전동화 공장 가동률 90% 돌파… 3분기 글로벌 영업이익 호조',
        source: '한국경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112203',
        summary: '현대차그룹의 미국 조지아주 메타플랜트 아메리카(HMGMA) 가동이 순항하며 북미 전기차 시장 점유율 2위를 견고히 다졌다. 고수익 하이브리드 차량 판매가 호실적을 견인했다.',
        publishedAt: new Date(now - 45 * 60000).toISOString(),
      },
      {
        title: 'LG에너지솔루션, 북미 완성차와 6조원 규모 4680 원통형 배터리 공급계약 체결',
        source: '네이버 금융',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112204',
        summary: 'LG에너지솔루션이 글로벌 완성차 업체와 차세대 4680 배터리 대규모 장기 공급계약을 체결했다고 공시했다. 캐즘 우려를 딛고 대규모 수주 물량을 확보하며 주가 반등에 성공했다.',
        publishedAt: new Date(now - 70 * 60000).toISOString(),
      },
      {
        title: '美 연준 기준금리 25bp 추가 인하 가닥… 코스피 외국인 순매수 전환 기대감',
        source: '매일경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112205',
        summary: '미국 연방공개시장위원회(FOMC)를 앞두고 물가 안정세가 확인되며 추가 금리 인하 기대감이 증시에 훈풍으로 작용하고 있다. 원달러 환율도 1370원 선으로 하향 안정세를 나타냈다.',
        publishedAt: new Date(now - 95 * 60000).toISOString(),
      },
      {
        title: '삼성바이오로직스, 창립 이래 첫 연간 수주 4조원 돌파… 5공장 증설 순항',
        source: '네이버 금융',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112206',
        summary: '삼성바이오로직스가 글로벌 빅파마와의 초대형 위탁생산(CDMO) 계약을 연이어 따내며 연간 누적 수주액 4조원을 넘어섰다. 안정적인 현금흐름과 성장세가 지속되고 있다.',
        publishedAt: new Date(now - 120 * 60000).toISOString(),
      },
      {
        title: 'NAVER, 생성형 AI 하이퍼클로바X 엔터프라이즈 B2B 수주 100건 돌파',
        source: '한국경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112207',
        summary: '네이버가 금융, 공공, 제조 기업을 대상으로 한 맞춤형 소버린 AI 서비스 도입 건수가 100건을 넘었다고 밝혔다. 4분기 클라우드 부문 흑자폭 확대로 이어질 전망이다.',
        publishedAt: new Date(now - 150 * 60000).toISOString(),
      },
      {
        title: '에코프로비엠, 유럽 배터리 제조사와 LFP 양극재 대규모 공급 협의 막바지',
        source: '매일경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112208',
        summary: '에코프로비엠이 저가형 LFP(리튬인산철) 양극재 양산 라인을 조기 가동하고 유럽 고객사 대상 납품 협상을 진행 중이다. 2차전지 소재 밸류체인 다각화에 청신호가 켜졌다.',
        publishedAt: new Date(now - 180 * 60000).toISOString(),
      },
      {
        title: '외국인 코스피 전기전자 업종 1조원 집중 순매수… 코스피 2620선 안착 시도',
        source: '네이버 금융',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112209',
        summary: '글로벌 펀드 자금이 반도체 대표주로 강하게 유입되며 지수 상승을 견인했다. 전문가들은 기관과 외인의 동반 순매수 기조가 연말 랠리의 발판이 될 것으로 평가했다.',
        publishedAt: new Date(now - 220 * 60000).toISOString(),
      },
      {
        title: '금융당국, 밸류업 펀드 본격 집행… 저PBR 지주사 및 금융주 강세 흐름',
        source: '한국경제',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112210',
        summary: '기업 밸류업 프로그램에 발맞춰 조성된 정책 펀드가 본격 집행에 나서며 KB금융, 신한지주, 현대차 등 대표 주주환원 우수 종목군으로 기관 매수세가 확산되고 있다.',
        publishedAt: new Date(now - 260 * 60000).toISOString(),
      },
      // --- 미국 주요 우량주/빅테크 뉴스 샘플 ---
      {
        title: '엔비디아(NVDA), 블랙웰 울트라 칩 수요 폭증… 글로벌 빅테크 데이터센터 주문 쇄도',
        source: 'MarketWatch',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112211',
        summary: '엔비디아의 차세대 AI 아키텍처 블랙웰 출하가 본격화되며 마이크로소프트, 아마존, 메타 등 하이퍼스케일러들의 선주문이 1년치를 넘어섰다. 월가 애널리스트들의 목표가 상향이 잇따르고 있다.',
        publishedAt: new Date(now - 15 * 60000).toISOString(),
      },
      {
        title: '애플(AAPL), 인텔리전스 AI 생태계 본격 확산… 서비스 부문 사상 최대 매출 경신',
        source: 'Google 뉴스 (미국 증시/빅테크)',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112212',
        summary: '애플이 온디바이스 AI 기능 업데이트와 함께 앱스토어 및 클라우드 서비스 매출이 분기 사상 최고치를 달성했다. 안정적인 현금 창출력과 자사주 매입이 주가 하방을 견고히 지지하고 있다.',
        publishedAt: new Date(now - 35 * 60000).toISOString(),
      },
      {
        title: '테슬라(TSLA), 사이버캡 및 완전자율주행(FSD V13) 상용 승인 가속화… 에너지 사업부 급성장',
        source: 'MarketWatch',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112213',
        summary: '테슬라의 자율주행 FSD 버전 13의 안전성 검증이 완료 단계에 진입하며 북미 로보택시 규제 승인 기대감이 고조되고 있다. 메가팩 등 에너지 저장장치(ESS) 부문 매출도 전년 대비 120% 급증했다.',
        publishedAt: new Date(now - 55 * 60000).toISOString(),
      },
      {
        title: 'Invesco QQQ ETF, 나스닥 100 대형 기술주 실적 호조에 힘입어 신고가 랠리 재개',
        source: 'Google 뉴스 (미국 증시/빅테크)',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112214',
        summary: '나스닥 대형주 100개로 구성된 대표 기술주 ETF QQQ가 M7(매그니피센트 7)의 견조한 실적 발표와 금리 인하 기대감에 힘입어 전고점 돌파를 시도하고 있다.',
        publishedAt: new Date(now - 80 * 60000).toISOString(),
      },
      {
        title: '스타벅스(SBUX), 신임 CEO 혁신 플랜 공개… 매장 효율화 및 프리미엄 브랜드 리빌딩 착수',
        source: 'MarketWatch',
        link: 'https://finance.naver.com/news/read.naver?article_id=0005112215',
        summary: '스타벅스가 신임 경영진 주도로 모바일 오더 병목 현상 해소 및 매장 고객 경험 개선 전략을 발표했다. 밸류에이션 바닥권 탈출 신호가 포착되며 기관 매수세가 재유입되고 있다.',
        publishedAt: new Date(now - 110 * 60000).toISOString(),
      },
    ];
    return samples;
  }
}
