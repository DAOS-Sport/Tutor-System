import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { useAuth } from './AuthContext';
import { pricingZonesApi } from '../api/pricingZones';
import { ALL_ZONES, canSwitchZone, pickZone, readZone, saveZone, zoneView } from '../utils/zoneScope.mjs';

// 這個分頁最初打開的網址；登入或換頁後網址會變，所以先記下來。
const ENTRY = { pathname: window.location.pathname, search: window.location.search };

const ZoneCtx = createContext({ mode: 'none', zone: '', name: '', zones: [], requestZone: '', setZone: () => {} });

export function ZoneProvider({ children }) {
  const { user } = useAuth();
  const userId = canSwitchZone(user?.role) ? user.id : null;
  const [zones, setZones] = useState([]);
  const [zone, setZoneState] = useState(() => (userId ? readZone(sessionStorage, userId) : ''));
  // 同一個分頁換人登入：畫面送出第一批請求前，先換成新帳號自己的選擇。
  const [ownerId, setOwnerId] = useState(userId);
  if (ownerId !== userId) {
    setOwnerId(userId);
    setZones([]);
    setZoneState(userId ? readZone(sessionStorage, userId) : '');
  }

  useEffect(() => {
    if (!userId) return undefined;
    let alive = true;
    pricingZonesApi.options().then((list) => {
      if (!alive) return;
      const saved = readZone(sessionStorage, userId);
      const valid = pickZone(list, saved, ENTRY);
      if (valid !== saved) saveZone(sessionStorage, userId, valid);
      setZones(list);
      setZoneState(valid);
    }).catch(() => {
      // 讀不到選項就沒有切換器可以改回來，不能留著舊的選擇。
      if (!alive) return;
      saveZone(sessionStorage, userId, '');
      setZones([]);
      setZoneState('');
    });
    return () => { alive = false; };
  }, [userId]);

  const value = useMemo(() => ({
    ...zoneView(zones, zone),
    zones,
    // 請求實際帶出去的地區。選項還沒載入時 zone 會是空的，內容區要跟著這個值重新載入。
    requestZone: zone,
    setZone: (next) => {
      const picked = next || ALL_ZONES;
      saveZone(sessionStorage, userId, picked);
      setZoneState(picked);
    },
  }), [zones, zone, userId]);

  return <ZoneCtx.Provider value={value}>{children}</ZoneCtx.Provider>;
}

export const useZone = () => useContext(ZoneCtx);
