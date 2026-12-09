import { useCallback, useEffect, useState } from 'react';
import { parentsApi } from '../api/parents';

// 首頁用：讀 GET /parents/me 的 family 區塊（後端把「功能沒開」與「讀取失敗」都回成 null）。
// 回傳 [block, reload]。block：undefined＝載入中；null＝沒有可用資料（功能沒開、API 失敗）—— 一律不顯示、不猜人數。
// reload 失敗時沿用上一次的內容，不因為一次重讀失敗就把入口藏起來。
export default function useFamilyBlock() {
  const [block, setBlock] = useState(undefined);
  const reload = useCallback(async () => {
    try {
      const me = await parentsApi.me();
      setBlock(me?.family ?? null);
    } catch {
      setBlock((prev) => (prev === undefined ? null : prev));
    }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  return [block, reload];
}
