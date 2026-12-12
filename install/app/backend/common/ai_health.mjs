// 최근 완료된 자동 분석 기준. 호출하지 않은 공급자는 연속 실패 횟수를 유지한다.
export function createAiHealth() {
  const tiers = {};
  function record(tier, provider, failed, now = Date.now()) {
    const previous = tiers[tier];
    const failures = { Gemini: 0, Ollama: 0, ...previous?.failures };
    for (const name of failed) failures[name] += 1;
    if (Object.hasOwn(failures, provider)) failures[provider] = 0;
    tiers[tier] = {
      provider, failures, updatedAt: now,
      fallbackSince: provider === 'quant_fallback' ? previous?.fallbackSince ?? now : null,
    };
  }
  function snapshot(now = Date.now(), minutes = Number(process.env.AI_OUTAGE_BLOCK_MINUTES)) {
    const blockMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : 0;
    const blocked = blockMinutes > 0 && Object.values(tiers).some(t =>
      t.fallbackSince != null && now - t.fallbackSince >= blockMinutes * 60000);
    return { ...tiers, blockMinutes, blocked };
  }
  return { record, snapshot };
}

export const aiHealth = createAiHealth();

export function analysisLabel() {
  const { FLASH, PRO } = aiHealth.snapshot();
  const modes = [FLASH, PRO].map(t => t?.provider === 'quant_fallback' ? '퀀트' : t?.provider || '대기');
  return `[Flash ${modes[0]} / Pro ${modes[1]}]`;
}
