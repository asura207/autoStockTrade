/**
 * AI 서비스 공용 싱글톤(llmDecisionService) 및 Gemini 쿼터/모델 폴백 체인 상수
 */
import { getDb } from "../../db/index.mjs";
import { PROJECT_ROOT } from "../../config/env.mjs";
import { LLMDecisionService } from "../../common/llm_decision_service.mjs";

export const llmDecisionService = new LLMDecisionService(PROJECT_ROOT, getDb);

export const GEMINI_DAILY_TOTAL_FREE_LIMIT = 50;
export const GEMINI_DAILY_AUTO_RESERVED = 36;
export const GEMINI_DAILY_MANUAL_LIMIT = 14;
export const GEMINI_SCHEDULE_HOURS = Array.from({ length: 24 }, (_, i) => i);

export const GEMINI_FLASH_MODEL_CHAIN = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite-preview",
  "gemini-3-flash-preview",
  "gemini-3.5-flash",
  "gemini-flash-latest",
  "gemini-3.8-flash",
];

export const GEMINI_PRO_MODEL_CHAIN = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite-preview",
  "gemini-3-flash-preview",
  "gemini-pro-latest",
  "gemini-3.1-pro-preview",
];

export const GEMINI_MODEL_FALLBACK_CHAIN = GEMINI_FLASH_MODEL_CHAIN;
