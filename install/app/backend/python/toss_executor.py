#!/usr/bin/env python3
"""
토스증권(Toss Securities) Open API v1.2.28 실전/소수점 매매 실행기 (Python Core Executor)
- 하이브리드 아키텍처: Node.js/LLM 분석 엔진의 의사결정을 전달받아 Python이 실제 거래를 집행
- 국내주식 (정수 1주 단위 LIMIT / MARKET) 및 미국주식 소수점 거래 (orderAmount 금액 주문 / fractional quantity 매도) 지원
- OAuth 2.0 Client Credentials 인증 및 토큰 자동 갱신(401 복구)
"""

# [Antigravity-Comment]
# ==============================================================================
# 파일 역할: 토스증권 Open API v1.2.28과 통신하는 실전 매매·잔고·환율·체결조회 CLI 실행기
# 아키텍처 위치: Node.js 백엔드/매매 엔진이 child_process(subprocess)로 본 스크립트를 호출하면,
#               표준출력(stdout)으로 단일 JSON 결과를 반환하는 브로커 실행 어댑터입니다.
# 주요 의존성: Python 표준 라이브러리(urllib, gzip, json, argparse, time)만 사용하여
#               외부 패키지 의존 없이 독립 실행 가능하며, config/broker_config.json 및
#               config/.toss_token.json 파일을 참조/갱신합니다.
# ==============================================================================

import sys
import os
import json
import math
import time
import uuid
import gzip
import tempfile
import argparse
import urllib.request
import urllib.error
import urllib.parse
from typing import Dict, Any, Optional


def execution_values(order):
    """체결 내역을 우선하고 구형 응답도 지원한다. 주문 수량과 주문가는 체결 근거로 쓰지 않는다."""
    execution = order.get('execution')
    sources = (execution, order) if isinstance(execution, dict) else (order,)

    def number(*keys):
        for source in sources:
            for key in keys:
                raw = source.get(key)
                if raw is None or raw == '':
                    continue
                try:
                    value = float(raw)
                except (TypeError, ValueError, OverflowError):
                    return 0.0
                return value if not isinstance(raw, bool) and math.isfinite(value) and value > 0 else 0.0
        return 0.0

    return number('filledQuantity', 'filledQty'), number('averageFilledPrice', 'avgFilledPrice', 'averagePrice')


class TossApiError(RuntimeError):
    """토스 API HTTP 상태코드(429/422/5xx 등) 구분용 예외 클래스"""
    def __init__(self, status_code: int, message: str, body: str = ''):
        super().__init__(message)
        self.status_code = status_code
        self.body = body
        self.retryable = status_code == 429 or (500 <= status_code < 600)


# [Antigravity-Comment] 토스증권 OAuth 인증, 계좌 식별, 잔고/시세/체결 조회 및 주문 전송을 캡슐화한 실행기 클래스
class TossPythonExecutor:
    # [Antigravity-Comment] 실행기 인스턴스 초기화 및 broker_config.json 로드
    # [Antigravity-Comment] 매개변수: project_root(config 디렉터리가 위치한 프로젝트 루트 절대/상대 경로)
    def __init__(self, project_root: str):
        self.project_root = project_root
        # [Antigravity-Comment] 메모리 캐시된 OAuth 액세스 토큰 및 만료 Epoch(초 단위)
        self.token: Optional[str] = None
        self.token_expires_at: float = 0.0
        # [Antigravity-Comment] API 헤더(X-Tossinvest-Account)에 실을 계좌 순번(accountSeq) 및 계좌번호
        self.account_seq: Optional[int] = None
        self.account_no: Optional[str] = None
        self.config = self.load_config()

    # [Antigravity-Comment] HTTP 응답 본문 바이트를 gzip 압축 해제(매직넘버 0x1f8b 감지 시) 후 UTF-8 문자열로 디코딩합니다.
    @staticmethod
    def _decode_body(raw_bytes: bytes) -> str:
        if not raw_bytes:
            return ""
        # [Antigravity-Comment] 서버가 Accept-Encoding 여부와 무관하게 gzip 바디를 내려줄 수 있어 매직 바이트로 직접 판별
        if raw_bytes[:2] == b'\x1f\x8b':
            try:
                raw_bytes = gzip.decompress(raw_bytes)
            except Exception:
                pass
        return raw_bytes.decode('utf-8', errors='replace')

    # [Antigravity-Comment] config/broker_config.json의 'toss' 섹션에서 API 인증 정보와 엔드포인트 기본 URL을 로드합니다.
    # [Antigravity-Comment] 반환값: api_key, api_secret, account_no, base_url을 담은 dict (파일 부재/파싱 실패 시 빈 키와 기본 URL 반환)
    def load_config(self) -> Dict[str, Any]:
        cfg_path = os.path.join(self.project_root, 'config', 'broker_config.json')
        if os.path.exists(cfg_path):
            try:
                with open(cfg_path, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    toss = data.get('toss', {})
                    return {
                        'api_key': toss.get('api_key', ''),
                        'api_secret': toss.get('api_secret', ''),
                        'account_no': toss.get('account_no', ''),
                        'base_url': toss.get('base_url', 'https://openapi.tossinvest.com')
                    }
            except Exception as e:
                # [Antigravity-Comment] stdout은 상위 프로세스의 JSON 파싱 전용이므로 경고 로그는 반드시 stderr로 출력
                sys.stderr.write(f"[PythonExecutor] broker_config.json 로드 실패: {e}\n")

        return {
            'api_key': '',
            'api_secret': '',
            'account_no': '',
            'base_url': 'https://openapi.tossinvest.com'
        }

    # [Antigravity-Comment] OAuth 토큰 디스크 캐시 파일(config/.toss_token.json)의 경로를 반환합니다.
    def get_token_file_path(self) -> str:
        return os.path.join(self.project_root, 'config', '.toss_token.json')

    # [Antigravity-Comment] 디스크 캐시(.toss_token.json)에서 유효한 토큰을 읽어 메모리 상태를 복원합니다.
    # [Antigravity-Comment] 반환값: 만료 60초 이상 남은 유효 access_token 문자열 또는 None
    def load_cached_token(self) -> Optional[str]:
        path = self.get_token_file_path()
        if os.path.exists(path):
            try:
                with open(path, 'r', encoding='utf-8') as f:
                    data = json.load(f)
                    # [Antigravity-Comment] 캐시 파일의 expires_at은 밀리초(ms) 단위이므로 60,000ms(60초) 안전 마진을 두고 유효성 검증
                    now_ms = time.time() * 1000
                    if data.get('access_token') and data.get('expires_at', 0) > (now_ms + 60000):
                        self.token = data['access_token']
                        self.token_expires_at = data['expires_at'] / 1000.0
                        return self.token
            except Exception:
                pass
        return None

    # [Antigravity-Comment] 새로 발급받은 OAuth 토큰을 디스크 캐시 파일과 인스턴스 메모리에 저장합니다.
    # [Antigravity-Comment] 매개변수: token(액세스 토큰), expires_in_sec(유효 기간, 초 단위) | 부수효과: 0o600 권한 파일 기록
    def save_cached_token(self, token: str, expires_in_sec: int):
        path = self.get_token_file_path()
        tmp_path = None
        try:
            expires_at = int((time.time() + expires_in_sec) * 1000)
            dir_name = os.path.dirname(path) or '.'
            fd, tmp_path = tempfile.mkstemp(prefix='.toss_token_', suffix='.tmp', dir=dir_name)
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                json.dump({'access_token': token, 'expires_at': expires_at}, f)
                f.flush()
                os.fsync(f.fileno())
            try:
                os.chmod(tmp_path, 0o600)
            except Exception:
                pass
            os.replace(tmp_path, path)
            tmp_path = None
            self.token = token
            self.token_expires_at = time.time() + expires_in_sec
        except Exception:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except Exception:
                    pass

    # [Antigravity-Comment] 유효한 OAuth 2.0 Bearer 토큰을 반환합니다 (메모리 캐시 -> 파일 캐시 -> /oauth2/token 신규 발급).
    # [Antigravity-Comment] 매개변수: force_refresh(True 시 캐시를 무시하고 강제 재발급) | 예외: 키 미설정 시 ValueError, 인증 실패 시 RuntimeError
    def get_auth_token(self, force_refresh: bool = False) -> Optional[str]:
        now = time.time()
        if not force_refresh:
            # [Antigravity-Comment] 만료 60초 전까지는 불필요한 재발급 없이 메모리/파일 캐시 토큰 재사용
            if self.token and self.token_expires_at > (now + 60):
                return self.token
            cached = self.load_cached_token()
            if cached:
                return cached

        if not self.config['api_key'] or not self.config['api_secret']:
            raise ValueError("토스증권 API Key 또는 Secret이 설정되지 않았습니다.")

        # [Antigravity-Comment] OAuth 2.0 Client Credentials Grant 요청 조립 (form-urlencoded 방식)
        token_url = f"{self.config['base_url']}/oauth2/token"
        payload = urllib.parse.urlencode({
            'grant_type': 'client_credentials',
            'client_id': self.config['api_key'],
            'client_secret': self.config['api_secret']
        }).encode('utf-8')

        req = urllib.request.Request(
            token_url,
            data=payload,
            headers={'Content-Type': 'application/x-www-form-urlencoded'}
        )

        try:
            with urllib.request.urlopen(req, timeout=6) as resp:
                data = json.loads(self._decode_body(resp.read()))
                self.token = data.get('access_token')
                # [Antigravity-Comment] expires_in 누락 시 기본 24시간(86400초)으로 간주해 캐시 저장
                expires_in = int(data.get('expires_in', 86400))
                self.save_cached_token(self.token, expires_in)
                return self.token
        except urllib.error.HTTPError as e:
            err_body = self._decode_body(e.read())
            raise RuntimeError(f"토스 인증 실패 ({e.code}): {err_body}")
        except Exception as e:
            raise RuntimeError(f"토스 인증 네트워크 오류: {str(e)}")

    # [Antigravity-Comment] 인증 토큰과 계좌 헤더를 자동 첨부하여 토스증권 REST API를 호출하는 공통 HTTP 클라이언트입니다.
    # [Antigravity-Comment] 매개변수: path(상대경로 또는 전체 URL), method(HTTP 메서드), data(JSON 바디), need_account_seq(계좌 헤더 필요 여부), retry(401 재시도 횟수)
    # [Antigravity-Comment] 반환값: 파싱된 응답 JSON dict | 예외: HTTP 401 외 오류 또는 재시도 소진 시 RuntimeError
    def fetch_with_auth(self, path: str, method: str = 'GET', data: Optional[Dict[str, Any]] = None, need_account_seq: bool = True, retry: int = 1, max_backoff_retries: int = 2) -> Dict[str, Any]:
        token = self.get_auth_token()
        # [Antigravity-Comment] 계좌 헤더가 필요한 엔드포인트인데 account_seq가 미확정이면 /api/v1/accounts로 먼저 조회
        if need_account_seq and self.account_seq is None:
            self.resolve_account_seq()

        url = path if path.startswith('http') else f"{self.config['base_url']}{path}"
        is_order_post = '/api/v1/orders' in str(path) and method.upper() == 'POST'
        req_timeout = 10 if is_order_post else 8

        attempt = 0
        while True:
            headers = {
                'Authorization': f"Bearer {self.token or token}",
                'Content-Type': 'application/json'
            }
            if need_account_seq and self.account_seq:
                headers['X-Tossinvest-Account'] = str(self.account_seq)

            body_bytes = json.dumps(data).encode('utf-8') if data is not None else None
            req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method)

            try:
                with urllib.request.urlopen(req, timeout=req_timeout) as resp:
                    return json.loads(self._decode_body(resp.read()))
            except urllib.error.HTTPError as e:
                err_body = self._decode_body(e.read())
                # [Antigravity-Comment] 서버 측 토큰 폐기/만료(401) 시 메모리 토큰을 비우고 강제 재발급 후 1회 자동 재시도
                if e.code == 401 and retry > 0:
                    self.token = None
                    self.token_expires_at = 0.0
                    self.get_auth_token(force_refresh=True)
                    return self.fetch_with_auth(path, method, data, need_account_seq, retry - 1, max_backoff_retries)
                # 422 등은 즉시 실패 (재시도 금지). 429/5xx만 지수 백오프 적용 (주문 POST는 동일 clientOrderId가 명시된 경우에만 429 제한 재시도)
                is_retryable_status = (e.code == 429) or (500 <= e.code < 600)
                can_retry_order = (not is_order_post) or (e.code == 429 and isinstance(data, dict) and bool(data.get('clientOrderId')))
                if is_retryable_status and can_retry_order and attempt < max_backoff_retries:
                    attempt += 1
                    time.sleep(0.5 * (2 ** (attempt - 1)))
                    continue
                raise TossApiError(e.code, f"토스 API 오류 ({e.code}): {err_body}", err_body)
            except Exception as e:
                raise RuntimeError(f"토스 API 요청 실패: {str(e)}")

    # [Antigravity-Comment] 계좌 목록(/api/v1/accounts)에서 설정된 account_no에 해당하는 accountSeq를 찾아 캐시합니다.
    # [Antigravity-Comment] 계좌 목록이 비어 있거나 설정된 account_no와 일치하는 계좌가 없으면 accountSeq=1 폴백 대신 명시적 예외를 발생시킵니다.
    def resolve_account_seq(self) -> int:
        if self.account_seq is not None:
            return self.account_seq

        res = self.fetch_with_auth('/api/v1/accounts', method='GET', need_account_seq=False)
        accounts = res.get('result', [])
        if not isinstance(accounts, list) or len(accounts) == 0:
            raise RuntimeError("토스 계좌 목록 조회 결과가 비어 있어 accountSeq를 확정할 수 없습니다.")

        target_no = str(self.config.get('account_no', '') or '').strip()
        if target_no:
            matched = next((a for a in accounts if str(a.get('accountNo', '')).strip() == target_no), None)
            if not matched:
                raise RuntimeError(f"설정된 토스 계좌번호({target_no})와 일치하는 계좌를 찾을 수 없습니다.")
        else:
            if len(accounts) > 1:
                raise RuntimeError("토스 계좌가 복수 개 존재하지만 설정된 account_no가 비어 있어 계좌를 특정할 수 없습니다.")
            matched = accounts[0]

        seq_val = matched.get('accountSeq')
        if seq_val is None:
            raise RuntimeError("토스 계좌 응답에 accountSeq가 누락되었습니다.")

        self.account_seq = int(seq_val)
        self.account_no = str(matched.get('accountNo') or target_no)
        return self.account_seq

    # [Antigravity-Comment] 토스증권 Open API에서 현재 USD/KRW 환율을 조회합니다 (실패 시 1340.0원 기본값 폴백).
    def get_exchange_rate(self) -> float:
        try:
            res = self.fetch_with_auth('/api/v1/exchange-rate?baseCurrency=USD&quoteCurrency=KRW', method='GET', need_account_seq=False)
            rate = float(res.get('result', {}).get('rate', 1340.0))
            return rate
        except Exception:
            return 1340.0

    # [Antigravity-Comment] 원화·달러 예수금(주문가능금액)과 보유 종목 평가 내역을 종합 조회하여 원화 기준 통합 잔고 리포트를 반환합니다.
    # [Antigravity-Comment] 반환값: accountNo, accountSeq, availableCash, availableUsd, operatingBudget(총현금의 90%), totalAssetAmount, holdings 등
    def get_balance(self) -> Dict[str, Any]:
        seq = self.resolve_account_seq()
        usd_rate = self.get_exchange_rate()

        # 1) Buying Power (KRW & USD)
        bp = self.fetch_with_auth('/api/v1/buying-power?currency=KRW', method='GET', need_account_seq=True)
        cash_buying_power = int(bp.get('result', {}).get('cashBuyingPower', 0))

        available_usd = 0.0
        try:
            # [Antigravity-Comment] 외화 예수금 조회 실패(미가입 등) 시에도 원화 잔고 조회가 깨지지 않도록 0.0 폴백 처리
            bp_usd = self.fetch_with_auth('/api/v1/buying-power?currency=USD', method='GET', need_account_seq=True)
            available_usd = float(bp_usd.get('result', {}).get('cashBuyingPower', 0.0))
        except Exception:
            available_usd = 0.0

        # [Antigravity-Comment] 원화+달러 환산 총 현금의 90%만 가용 운용 예산(operatingBudget)으로 산정 (10% 안전 버퍼 유지)
        available_usd_krw = int(available_usd * usd_rate)
        total_cash_krw = cash_buying_power + available_usd_krw
        operating_budget = int(total_cash_krw * 0.90)

        # 2) Holdings
        hold = self.fetch_with_auth('/api/v1/holdings', method='GET', need_account_seq=True)
        res = hold.get('result', {})

        # [Antigravity-Comment] 계좌 전체 원화/달러 주식 평가금액을 실시간 환율로 합산해 원화 총 평가액 산출
        krw_market = float(res.get('marketValue', {}).get('amount', {}).get('krw', 0.0))
        usd_market = float(res.get('marketValue', {}).get('amount', {}).get('usd', 0.0))
        stock_eval_krw = round(krw_market + (usd_market * usd_rate))

        items = []
        for it in res.get('items', []):
            is_usd = it.get('currency') == 'USD'
            # [Antigravity-Comment] USD 종목은 실시간 환율을 곱해 원화 기준으로 단가·평가금·손익을 통일하고, 수익률은 백분율(%)로 변환
            rate = usd_rate if is_usd else 1.0
            items.append({
                'symbol': it.get('symbol'),
                'name': it.get('name'),
                'currency': it.get('currency', 'KRW'),
                'qty': float(it.get('quantity', 0.0)),
                'avgPrice': round(float(it.get('averagePurchasePrice', 0.0)) * rate),
                'currentPrice': round(float(it.get('lastPrice', 0.0)) * rate),
                'evalAmount': round(float(it.get('marketValue', {}).get('amount', 0.0)) * rate),
                'profitKrw': round(float(it.get('profitLoss', {}).get('amount', 0.0)) * rate),
                'profitPct': round(float(it.get('profitLoss', {}).get('rate', 0.0)) * 100, 2)
            })

        return {
            'accountNo': self.account_no or self.config['account_no'],
            'accountSeq': seq,
            'availableCash': cash_buying_power,
            'availableUsd': available_usd,
            'availableUsdKrw': available_usd_krw,
            'totalCashKrw': total_cash_krw,
            'operatingBudget': operating_budget,
            'stockEvalAmount': stock_eval_krw,
            'totalAssetAmount': total_cash_krw + stock_eval_krw,
            'exchangeRateUsdKrw': usd_rate,
            'holdings': items
        }

    # [Antigravity-Comment] 국내 온주 및 미국 온주/소수점 주문을 토스 Open API(/api/v1/orders)로 전송합니다.
    # [Antigravity-Comment] 매개변수: params(symbol, side, orderType, market, quantity, orderAmount, price, clientOrderId 등)
    # [Antigravity-Comment] 반환값: 주문 ID, 소수점 여부, 전송 payload 및 원본 API 응답을 포함한 실행 결과 dict
    def execute_order(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """
        토스증권 실전 주문 집행 (Python)
        - 국내주식: LIMIT / MARKET, 정수 quantity
        - 미국주식:
            - 소수점 매수: MARKET, orderAmount (달러 금액)
            - 소수점 매도: MARKET, quantity (소수점 주 수량)
            - 일반 지정가: LIMIT, quantity (정수 주 수량)
        """
        symbol = str(params.get('symbol', '')).strip().upper()
        side = str(params.get('side', 'BUY')).upper()
        order_type = str(params.get('orderType', 'MARKET')).upper()
        market = str(params.get('market', '')).upper()
        session_code = str(params.get('sessionCode') or params.get('session') or '').strip().upper()
        timeout_sec = int(float(params.get('timeoutSec') or params.get('timeout_sec') or 0))
        limit_price_param = params.get('limitPrice') if params.get('limitPrice') is not None else params.get('price')

        if not market:
            # 심볼이 숫자로 시작하면 국내(KR), 알파벳이면 미국(US)
            market = 'KR' if symbol and symbol[0].isdigit() else 'US'

        # [Antigravity-Comment] 멱등성 및 사후 주문 대사(reconciliation)를 위해 미지정 시 UUID 기반 고유 clientOrderId 자동 부여
        client_order_id = params.get('clientOrderId') or f"py-order-{uuid.uuid4().hex[:16]}"

        payload = {
            'clientOrderId': client_order_id,
            'symbol': symbol,
            'side': side,
            'orderType': order_type,
        }

        is_fractional = False

        if market == 'US':
            # 미국 주식 처리
            if side == 'BUY':
                # 소수점 금액 매수 (orderAmount) 또는 수량 매수
                order_amount = params.get('orderAmount')
                # [Antigravity-Comment] 미국 소수점 매수는 수량 대신 달러 금액(orderAmount, 소수 2자리) + MARKET 주문 방식 사용
                if order_amount is not None and float(order_amount) > 0:
                    payload['orderAmount'] = f"{float(order_amount):.2f}"
                    payload['orderType'] = 'MARKET' # 소수점 금액주문은 MARKET 전용
                    is_fractional = True
                else:
                    raw_qty = params.get('quantity')
                    if raw_qty is None or float(raw_qty) <= 0:
                        raise ValueError("미국 주식 매수 시 유효한 주문 수량(quantity) 또는 주문 금액(orderAmount)이 필요합니다.")
                    qty = float(raw_qty)
                    payload['quantity'] = str(int(qty)) if (order_type == 'LIMIT' and qty == int(qty)) else f"{qty}"
                    if order_type == 'LIMIT':
                        if limit_price_param is None or float(limit_price_param) <= 0:
                            raise ValueError("미국 주식 지정가(LIMIT) 매수 시 유효한 limitPrice가 필요합니다.")
                        lp = float(limit_price_param)
                        payload['price'] = f"{lp:.2f}" if lp >= 1.0 else f"{lp:.4f}"
            else: # SELL
                raw_qty = params.get('quantity')
                if raw_qty is None or float(raw_qty) <= 0:
                    raise ValueError("미국 주식 매도 시 유효한 주문 수량(quantity)이 필요합니다.")
                qty = float(raw_qty)
                # 소수점 매도는 MARKET 전용
                # [Antigravity-Comment] 1주 미만이거나 소수 자릿수가 있는 매도 수량은 소수점 매도로 간주해 MARKET 강제 적용
                if qty < 1.0 or (qty % 1.0 != 0.0):
                    payload['orderType'] = 'MARKET'
                    payload['quantity'] = f"{qty}"
                    is_fractional = True
                else:
                    payload['quantity'] = str(int(qty)) if order_type == 'LIMIT' else f"{qty}"
                    if order_type == 'LIMIT' and limit_price_param is not None and float(limit_price_param) > 0:
                        lp = float(limit_price_param)
                        payload['price'] = f"{lp:.2f}" if lp >= 1.0 else f"{lp:.4f}"

            # [Antigravity-Comment] 2차 방어선: 미국 소수점 주문은 정규장 소수점 가능 창(US_REGULAR, 09:30~15:00 ET) 외 차단
            if is_fractional and session_code and session_code != 'US_REGULAR':
                return {
                    'success': False,
                    'status': 'REJECTED_OUT_OF_FRACTIONAL_WINDOW',
                    'orderStatus': 'REJECTED_OUT_OF_FRACTIONAL_WINDOW',
                    'executor': 'Python Toss Executor v1.4',
                    'clientOrderId': client_order_id,
                    'symbol': symbol,
                    'side': side,
                    'market': market,
                    'isFractional': True,
                    'message': f"소수점 주문 가능 시간 외 차단 ({session_code})",
                }
            if is_fractional and not session_code:
                if not self._is_us_fractional_window_now():
                    return {
                        'success': False,
                        'status': 'REJECTED_OUT_OF_FRACTIONAL_WINDOW',
                        'orderStatus': 'REJECTED_OUT_OF_FRACTIONAL_WINDOW',
                        'executor': 'Python Toss Executor v1.4',
                        'clientOrderId': client_order_id,
                        'symbol': symbol,
                        'side': side,
                        'market': market,
                        'isFractional': True,
                        'message': "미국 정규장 소수점 실시간 체결 창(09:30~15:00 ET) 외 차단",
                    }
        else:
            # 국내 주식 (KR) - 정수 온주 주문만 지원 (수량 누락 시 기본값 1주 주문 원천 차단)
            raw_qty = params.get('quantity')
            if raw_qty is None or float(raw_qty) <= 0:
                raise ValueError("국내 주식 주문 수량(quantity)은 1주 이상의 양의 정수여야 합니다.")
            qty = int(float(raw_qty))
            if qty <= 0 or float(raw_qty) != float(qty):
                raise ValueError("국내 주식 주문 수량은 1주 이상의 정수여야 합니다.")
            payload['quantity'] = str(qty)
            if order_type == 'LIMIT' and params.get('price'):
                payload['price'] = str(int(params.get('price')))

        res = self.fetch_with_auth('/api/v1/orders', method='POST', data=payload, need_account_seq=True)
        res_obj = res.get('result', {}) if isinstance(res.get('result'), dict) else {}
        order_id = str(res_obj.get('orderId') or client_order_id)

        # 주문 직후 실제 체결 상태·체결 수량·체결 단가 확인 (거부/취소 주문의 허위 OPEN 기록 방지)
        rejected_statuses = {'REJECTED', 'CANCELED', 'CANCELLED', 'FAILED', 'EXPIRED'}
        filled_statuses = {'FILLED', 'COMPLETED', 'EXECUTED'}

        order_status = str(res_obj.get('status') or res_obj.get('orderStatus') or '').upper()
        filled_qty, avg_raw_price = execution_values(res_obj)

        if payload['orderType'] == 'MARKET' and order_status not in (rejected_statuses | filled_statuses):
            for _ in range(3):
                time.sleep(0.4)
                st = self.get_order_status({'orderId': order_id, 'clientOrderId': client_order_id})
                if st.get('found'):
                    order_status = str(st.get('status') or order_status).upper()
                    if float(st.get('filledQty') or 0.0) > 0:
                        filled_qty = float(st.get('filledQty'))
                    if float(st.get('avgPrice') or 0.0) > 0:
                        avg_raw_price = float(st.get('avgPrice'))
                    if order_status in rejected_statuses or (order_status in filled_statuses and filled_qty > 0):
                        break

        # [Antigravity-Comment] 미국 시간외 지정가(LIMIT) 주문 미체결 타임아웃 폴링 및 자동 취소(CANCELLED_UNFILLED)
        is_extended_limit = (
            market == 'US'
            and payload['orderType'] == 'LIMIT'
            and (timeout_sec > 0 or session_code in {'US_DAY_MARKET', 'US_PRE_MARKET', 'US_AFTER_MARKET', 'US_ATS_ONLY'})
        )
        if is_extended_limit and order_status not in (rejected_statuses | filled_statuses):
            wait_limit_sec = timeout_sec if timeout_sec > 0 else 20
            deadline = time.time() + wait_limit_sec
            while time.time() < deadline:
                time.sleep(min(1.5, max(0.2, deadline - time.time())))
                st = self.get_order_status({'orderId': order_id, 'clientOrderId': client_order_id})
                if st.get('found'):
                    order_status = str(st.get('status') or order_status).upper()
                    if float(st.get('filledQty') or 0.0) > 0:
                        filled_qty = float(st.get('filledQty'))
                    if float(st.get('avgPrice') or 0.0) > 0:
                        avg_raw_price = float(st.get('avgPrice'))
                    if order_status in rejected_statuses or (order_status in filled_statuses and filled_qty > 0):
                        break

            if order_status not in (rejected_statuses | filled_statuses):
                cancel_res = self.cancel_order(order_id, client_order_id)
                post_st = cancel_res.get('postCancelStatus') or {}
                if post_st.get('found'):
                    order_status = str(post_st.get('status') or order_status).upper()
                    if float(post_st.get('filledQty') or 0.0) > 0:
                        filled_qty = float(post_st.get('filledQty'))
                    if float(post_st.get('avgPrice') or 0.0) > 0:
                        avg_raw_price = float(post_st.get('avgPrice'))
                # 취소 API 접수만으로는 잔량 취소를 단정할 수 없다.
                if order_status not in (rejected_statuses | filled_statuses):
                    return {
                        'success': False,
                        'status': 'CANCEL_UNCERTAIN',
                        'orderStatus': 'CANCEL_UNCERTAIN',
                        'isPendingFill': True,
                        'orderId': order_id,
                        'clientOrderId': client_order_id,
                        'filledQty': filled_qty,
                        'executionPriceRaw': avg_raw_price,
                        'message': '지정가 주문 잔량 취소 미확정 — 대사 대기',
                        'cancelResponse': cancel_res,
                    }
                if order_status in rejected_statuses and filled_qty <= 0:
                    return {
                        'success': False, 'status': 'CANCELLED_UNFILLED',
                        'orderStatus': 'CANCELLED_UNFILLED', 'isPendingFill': False,
                        'orderId': order_id, 'clientOrderId': client_order_id,
                        'filledQty': 0, 'message': '지정가 주문 미체결 취소 확인',
                        'cancelResponse': cancel_res,
                    }

        # 취소/만료는 잔량에만 적용된다. 이미 체결된 수량과 평균가는 보존한다.
        if order_status in rejected_statuses and filled_qty > 0:
            order_status = 'PARTIAL_CANCELLED'
        if order_status in rejected_statuses:
            return {
                'success': False,
                'executor': 'Python Toss Executor v1.3',
                'orderId': order_id,
                'clientOrderId': client_order_id,
                'orderStatus': order_status,
                'message': f"토스 주문 거부/취소 확인 ({order_status})",
                'response': res,
            }

        execution_price_krw = None
        if avg_raw_price > 0:
            if market == 'US':
                usd_rate = float(params.get('exchangeRate') or 0.0) or self.get_exchange_rate()
                execution_price_krw = round(avg_raw_price * usd_rate)
            else:
                execution_price_krw = round(avg_raw_price)

        return {
            'success': True,
            'executor': 'Python Toss Executor v1.3',
            'orderId': order_id,
            'clientOrderId': client_order_id,
            'orderStatus': order_status or 'SUBMITTED',
            'isPendingFill': filled_qty <= 0,
            'filledQty': filled_qty if filled_qty > 0 else None,
            'executionPrice': execution_price_krw,
            'executionPriceRaw': avg_raw_price if avg_raw_price > 0 else None,
            'symbol': symbol,
            'side': side,
            'orderType': payload['orderType'],
            'market': market,
            'isFractional': is_fractional,
            'payload': payload,
            'response': res
        }

    def _is_us_fractional_window_now(self) -> bool:
        """미국 동부시간(America/New_York) 기준 정규장 소수점 가능 시간(평일 09:30~15:00 ET) 여부 판별"""
        try:
            from datetime import datetime
            from zoneinfo import ZoneInfo
            now_et = datetime.now(ZoneInfo('America/New_York'))
            if now_et.weekday() >= 5:
                return False
            total_min = now_et.hour * 60 + now_et.minute
            return (9 * 60 + 30) <= total_min < (15 * 60)
        except Exception:
            return True

    def cancel_order(self, order_id: str, client_order_id: str = '') -> Dict[str, Any]:
        """미체결/부분체결 잔여 주문 취소 요청 후 상태 재조회 검증"""
        target_id = str(order_id or client_order_id or '').strip()
        if not target_id:
            return {'success': False, 'error': 'orderId 필요'}
        attempts = [
            (f'/api/v1/orders/{urllib.parse.quote(target_id)}', 'DELETE', None),
            (f'/api/v1/orders/{urllib.parse.quote(target_id)}/cancel', 'POST', {'orderId': target_id, 'clientOrderId': client_order_id}),
        ]
        last_err = ''
        for ep, method, data in attempts:
            try:
                res = self.fetch_with_auth(ep, method=method, data=data, need_account_seq=True)
                post_status = self.get_order_status({'orderId': target_id, 'clientOrderId': client_order_id})
                return {'success': True, 'endpoint': ep, 'response': res, 'postCancelStatus': post_status}
            except Exception as e:
                last_err = str(e)
                continue
        return {'success': False, 'error': last_err or '취소 요청 실패'}

    # [Antigravity-Comment] 주문 ID 또는 클라이언트 주문 ID로 토스 API의 체결 상태·체결 수량·평균 체결가를 대사 조회합니다.
    # [Antigravity-Comment] 매개변수: params(orderId 및/또는 clientOrderId 포함 dict) | 반환값: found, status, filledQty, avgPrice, raw 포함 dict
    def get_order_status(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """clientOrderId 또는 orderId 기반 주문 체결 상태 대사 조회"""
        client_order_id = str(params.get('clientOrderId', '') or '').strip()
        order_id = str(params.get('orderId', '') or '').strip()
        if not client_order_id and not order_id:
            return {'success': False, 'found': False, 'status': 'UNKNOWN', 'error': 'clientOrderId 또는 orderId 필요'}

        # [Antigravity-Comment] 단건 주문번호 조회 -> clientOrderId 쿼리 조회 -> 전체 주문 목록 스캔 순으로 폴백 엔드포인트 구성
        endpoints = []
        if order_id:
            endpoints.append(f'/api/v1/orders/{order_id}')
        if client_order_id:
            endpoints.append(f'/api/v1/orders?clientOrderId={urllib.parse.quote(client_order_id)}')
        endpoints.append('/api/v1/orders')

        for ep in endpoints:
            try:
                res = self.fetch_with_auth(ep, method='GET', need_account_seq=True)
                result = res.get('result')
                # [Antigravity-Comment] API 응답 result가 단일 dict이거나 리스트일 수 있어 리스트 형태로 일원화
                candidates = result if isinstance(result, list) else ([result] if isinstance(result, dict) else [])
                for item in candidates:
                    if not isinstance(item, dict):
                        continue
                    item_cid = str(item.get('clientOrderId') or '')
                    item_oid = str(item.get('orderId') or item.get('id') or '')
                    is_single_id_ep = bool(order_id and ep == f'/api/v1/orders/{urllib.parse.quote(order_id)}')
                    # [Antigravity-Comment] clientOrderId/orderId가 일치하거나, 단건 조회 응답이 식별자 필드를 생략한 1건 객체인 경우 매칭 인정
                    if (client_order_id and item_cid == client_order_id) or (order_id and item_oid == order_id) or (is_single_id_ep and len(candidates) == 1 and not item_oid and not item_cid):
                        filled_qty, avg_raw_price = execution_values(item)
                        return {
                            'success': True,
                            'found': True,
                            'status': str(item.get('status') or item.get('orderStatus') or 'UNKNOWN').upper(),
                            'orderId': item_oid or order_id,
                            'clientOrderId': item_cid or client_order_id,
                            'filledQty': filled_qty,
                            'avgPrice': avg_raw_price,
                            'raw': item,
                        }
            except Exception:
                # [Antigravity-Comment] 특정 엔드포인트가 404/미지원 오류를 반환해도 다음 폴백 엔드포인트로 계속 탐색
                continue

        return {
            'success': True,
            'found': False,
            'status': 'NOT_FOUND',
            'orderId': order_id,
            'clientOrderId': client_order_id,
        }


# [Antigravity-Comment] CLI 진입점: --action(health|balance|rate|quote|order|order-status)과 --params JSON을 받아 실행 후 stdout으로 JSON 결과를 출력합니다.
# [Antigravity-Comment] 예외 발생 시에도 호출부(Node.js 등)가 파싱할 수 있도록 JSON 에러 객체를 stdout에 출력한 뒤 종료 코드 1로 종료합니다.
def main():
    parser = argparse.ArgumentParser(description="Toss Securities Python Core Executor")
    parser.add_argument('--action', required=True, choices=['balance', 'order', 'order-status', 'cancel', 'health', 'rate', 'quote'], help="Action to execute")
    parser.add_argument('--params', default='{}', help="JSON string of order parameters")
    parser.add_argument('--root', default=os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), help="Project root directory")
    parser.add_argument('--order-type', dest='order_type', default=None, help="Order type override (LIMIT|MARKET)")
    parser.add_argument('--limit-price', dest='limit_price', type=float, default=None, help="Limit order price (USD/KRW)")
    parser.add_argument('--session', dest='session_code', default=None, help="US 23h session code")
    parser.add_argument('--timeout-sec', dest='timeout_sec', type=int, default=None, help="Limit order unfilled cancel timeout in seconds")

    args = parser.parse_args()
    executor = TossPythonExecutor(project_root=args.root)

    try:
        if args.action == 'health':
            # [Antigravity-Comment] 토큰 발급/유효성 및 계좌 시퀀스 조회 가능 여부를 함께 점검
            token = executor.get_auth_token()
            seq = executor.resolve_account_seq()
            print(json.dumps({'status': 'ok', 'hasToken': bool(token), 'accountSeq': seq}, ensure_ascii=False))

        elif args.action == 'balance':
            bal = executor.get_balance()
            print(json.dumps(bal, ensure_ascii=False))

        elif args.action == 'rate':
            rate = executor.get_exchange_rate()
            print(json.dumps({'exchangeRate': rate}, ensure_ascii=False))

        elif args.action == 'quote':
            params = json.loads(args.params)
            sym = str(params.get('symbol', 'AAPL')).strip().upper()
            res = executor.fetch_with_auth(f'/api/v1/prices?symbols={sym}', method='GET', need_account_seq=False)
            rate = executor.get_exchange_rate()
            print(json.dumps({'quote': res.get('result', []), 'exchangeRate': rate}, ensure_ascii=False))

        elif args.action == 'order':
            params = json.loads(args.params)
            if args.order_type:
                params['orderType'] = args.order_type
            if args.limit_price is not None:
                params['limitPrice'] = args.limit_price
            if args.session_code:
                params['sessionCode'] = args.session_code
            if args.timeout_sec is not None:
                params['timeoutSec'] = args.timeout_sec
            result = executor.execute_order(params)
            print(json.dumps(result, ensure_ascii=False))

        elif args.action == 'order-status':
            params = json.loads(args.params)
            result = executor.get_order_status(params)
            print(json.dumps(result, ensure_ascii=False))

        elif args.action == 'cancel':
            params = json.loads(args.params)
            result = executor.cancel_order(params.get('orderId', ''), params.get('clientOrderId', ''))
            print(json.dumps(result, ensure_ascii=False))

    except Exception as e:
        err_res = {
            'success': False,
            'error': str(e)
        }
        print(json.dumps(err_res, ensure_ascii=False))
        sys.exit(1)

if __name__ == '__main__':
    main()

