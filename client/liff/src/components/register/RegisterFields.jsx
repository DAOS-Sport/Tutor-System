import React from 'react';

const inputCls = 'w-full rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 text-sm outline-none transition focus:border-brand-teal focus:ring-4 focus:ring-brand-teal/10';
const inputWithIconCls = 'w-full rounded-xl border border-gray-200 bg-white py-2.5 pl-9 pr-3.5 text-sm outline-none transition focus:border-brand-teal focus:ring-4 focus:ring-brand-teal/10';
const errInputCls = 'border-brand-error bg-brand-error-soft focus:border-brand-error focus:ring-brand-error/10';
export function fieldCls(hasErr, withIcon) {
  return `${withIcon ? inputWithIconCls : inputCls} ${hasErr ? errInputCls : ''}`;
}

export function StepDot({ n, label, active, done }) {
  return (
    <div className="flex items-center gap-2">
      <div className={`flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold transition-colors ${
        active || done ? 'bg-brand-primary text-white shadow-md shadow-brand-primary/20' : 'bg-gray-200 text-gray-500'
      }`}>
        {n}
      </div>
      <span className={`text-xs transition-colors ${active ? 'font-bold text-gray-800' : 'font-medium text-gray-400'}`}>
        {label}
      </span>
    </div>
  );
}

export function Field({ label, error, required, optional, hint, children }) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-baseline gap-1 text-xs font-bold text-gray-600">
        {label}
        {required && <span className="text-brand-error">＊</span>}
        {optional && <span className="font-normal text-gray-300">（選填）</span>}
      </span>
      {children}
      {hint && !error && <span className="mt-1 block text-[11px] leading-4 text-gray-400">{hint}</span>}
      {error && <span className="mt-1 block text-[11px] font-medium text-brand-error">{error}</span>}
    </label>
  );
}

// 帶左側圖示的欄位（家長資料主要三欄：姓名／手機／Email）
export function IconField({ label, error, required, hint, icon, children }) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-baseline gap-1 text-xs font-bold text-gray-600">
        {label}
        {required && <span className="text-brand-error">＊</span>}
      </span>
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3 text-gray-400">
          {icon}
        </span>
        {children}
      </div>
      {hint && !error && <span className="mt-1 block text-[11px] leading-4 text-gray-400">{hint}</span>}
      {error && <span className="mt-1 block text-[11px] font-medium text-brand-error">{error}</span>}
    </label>
  );
}

// ── 內嵌 SVG 圖示（Feather 風格 stroke，免外部圖示庫依賴）──────────────────
export function IconBase({ d, className = 'h-4 w-4', extra }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className}>
      {Array.isArray(d) ? d.map((p, i) => <path key={i} d={p} />) : <path d={d} />}
      {extra}
    </svg>
  );
}
export function IconUser(props) { return <IconBase {...props} d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" extra={<circle cx="12" cy="7" r="4" />} />; }
export function IconPhone(props) { return <IconBase {...props} d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92z" />; }
export function IconMail(props) { return <IconBase {...props} d={['M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z', 'm22 6-10 7L2 6']} />; }
export function IconChevronDown(props) { return <IconBase {...props} d="m6 9 6 6 6-6" />; }
export function IconChevronLeft(props) { return <IconBase {...props} d="m15 18-6-6 6-6" />; }
export function IconArrowRight(props) { return <IconBase {...props} d={['M5 12h14', 'm12 5 7 7-7 7']} />; }
export function IconPlus(props) { return <IconBase {...props} d="M12 5v14M5 12h14" />; }
export function IconTrash(props) { return <IconBase {...props} d={['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2']} />; }
export function IconCheck(props) { return <IconBase {...props} d="M20 6 9 17l-5-5" />; }
export function IconShield(props) { return <IconBase {...props} d={['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z', 'm9 12 2 2 4-4']} />; }
export function IconInfo(props) { return <IconBase {...props} d={['M12 16v-4', 'M12 8h.01']} extra={<circle cx="12" cy="12" r="10" />} />; }
