import React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useZone } from '../context/ZoneContext';
import { isZonePage } from '../utils/zoneScope.mjs';

export default function ZoneSwitcher() {
  const { mode, zone, name, zones, setZone } = useZone();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  if (mode === 'none') return null;
  if (mode === 'label') {
    return <div className="border-b border-white/10 px-4 py-2 text-center text-sm font-bold">{name}</div>;
  }
  const onChange = (e) => {
    setZone(e.target.value);
    // 網址上的篩選（例如某一館）換區後可能對不上，一併清掉。
    if (isZonePage(pathname)) navigate(pathname, { replace: true });
  };
  return (
    // 側欄點任何地方都會收起手機選單，切換地區時不要跟著收。
    <div className="border-b border-white/10 px-4 py-3" onClick={(e) => e.stopPropagation()}>
      <label className="block text-[11px] font-bold tracking-wider text-white/50" htmlFor="admin-zone">地區</label>
      <select
        id="admin-zone"
        value={zone}
        onChange={onChange}
        className="mt-1 h-11 w-full rounded-md border border-white/30 bg-white px-2 text-sm font-bold text-brand-primary"
      >
        <option value="">全部地區</option>
        {zones.map((z) => <option key={z.id} value={String(z.id)}>{z.name}</option>)}
      </select>
      {zone && !isZonePage(pathname) && (
        <p className="mt-1 text-[11px] text-white/70">這一頁不分地區，顯示全部資料</p>
      )}
    </div>
  );
}
