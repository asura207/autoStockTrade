import { useLayoutEffect, useState } from 'react';

// 현재 방문 기록에만 화면 선택을 보관한다. 새 탭이나 다른 방문 기록과 공유하지 않는다.
export function usePageSelection(key, fallback, valid) {
  const [value, setValue] = useState(() => {
    const saved = window.history.state?.[key];
    return typeof saved === 'string' && valid(saved) ? saved : fallback;
  });

  useLayoutEffect(() => {
    const history = window.history;
    if (history.state?.[key] === value) return;
    history.replaceState({ ...history.state, [key]: value }, '');
  }, [key, value]);

  return [value, setValue];
}
