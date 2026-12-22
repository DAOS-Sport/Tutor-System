import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { useAuth } from './AuthContext';
import { pricingZonesApi } from '../api/pricingZones';
import { canSwitchZone, readZone, saveZone, zoneView } from '../utils/zoneScope.mjs';

const ZoneCtx = createContext({ mode: 'none', zone: '', name: '', zones: [], setZone: () => {} });

export function ZoneProvider({ children }) {
  const { user } = useAuth();
  const userId = canSwitchZone(user?.role) ? user.id : null;
  const [zones, setZones] = useState([]);
  const [zone, setZoneState] = useState(() => (userId ? readZone(sessionStorage, userId) : ''));

  useEffect(() => {
    if (!userId) { setZones([]); setZoneState(''); return undefined; }
    let alive = true;
    pricingZonesApi.options().then((list) => {
      if (!alive) return;
      const saved = readZone(sessionStorage, userId);
      const valid = zoneView(list, saved).zone;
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
    setZone: (next) => { saveZone(sessionStorage, userId, next); setZoneState(next); },
  }), [zones, zone, userId]);

  return <ZoneCtx.Provider value={value}>{children}</ZoneCtx.Provider>;
}

export const useZone = () => useContext(ZoneCtx);
