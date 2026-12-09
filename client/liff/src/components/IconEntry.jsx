import React from 'react';
import { Link } from 'react-router-dom';

// 首頁、個人頁的小圖示入口（icon＋名稱＋一行小字）。線條風格 inline SVG，不加圖示套件。
const PATHS = {
  checkin: (
    <>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4V3h6v1" />
      <path d="M8.5 13l2.3 2.3 4.7-4.8" />
    </>
  ),
  guide: (
    <>
      <path d="M4 5h6a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H4z" />
      <path d="M20 5h-6a2 2 0 0 0-2 2v13a2 2 0 0 1 2-2h6z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  family: (
    <>
      <path d="M4 11l8-6 8 6" />
      <path d="M6 10v10h12V10" />
      <circle cx="12" cy="14" r="2" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c1-4.5 4.3-7 8-7s7 2.5 8 7" />
    </>
  ),
  student: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <circle cx="10" cy="10" r="2.2" />
      <path d="M6.5 17c.6-2 2-3 3.5-3s2.9 1 3.5 3" />
      <path d="M15 9h3M15 12h2" />
    </>
  ),
  courses: (
    <>
      <rect x="6" y="3" width="12" height="18" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h4" />
    </>
  ),
  people: (
    <>
      <circle cx="9" cy="8" r="3" />
      <circle cx="17" cy="9" r="2.4" />
      <path d="M3.5 19c.6-3 2.9-5 5.5-5s4.9 2 5.5 5" />
      <path d="M15 14.2c2.4-.3 4.6 1.4 5.2 4.3" />
    </>
  ),
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3.5 6.5l8.5 6.5 8.5-6.5" />
    </>
  ),
};

export function Glyph({ name, size = 30 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}

// sub：一行彩色小字，不可換行。warn＝紅字；dot＝右上紅點；badge＝右上紅色數字；primary＝橘色強調。
// 有 `to` 走路由連結，否則是按鈕。其餘屬性（data-*）原樣帶到最外層元素。
export function IconEntry({ icon, label, sub, warn = false, dot = false, badge = 0, primary = false, to, onClick, ...rest }) {
  const cls = 'flex min-h-[44px] w-full flex-col items-center gap-1 rounded-xl px-0.5 py-1.5 text-center active:bg-gray-100';
  const body = (
    <>
      <span
        className={`relative flex h-10 w-10 items-center justify-center ${primary ? 'rounded-xl bg-brand-amber/15 text-brand-amber' : 'text-brand-primary'}`}
      >
        <Glyph name={icon} />
        {dot && (
          <span aria-hidden="true" className="absolute right-0 top-0 h-2.5 w-2.5 rounded-full border-2 border-white bg-brand-error" />
        )}
        {badge > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-2 -top-1 min-w-[18px] rounded-full border-2 border-white bg-brand-error px-1 text-center text-[10px] font-bold leading-4 text-white"
          >
            {badge}
          </span>
        )}
      </span>
      <span className="text-[13px] font-semibold text-gray-800">{label}</span>
      <span className={`min-h-[13px] whitespace-nowrap text-[11px] leading-tight ${warn ? 'text-brand-error' : 'text-teal-700'}`}>
        {sub || ' '}
      </span>
    </>
  );
  return to ? (
    <Link to={to} className={cls} {...rest}>{body}</Link>
  ) : (
    <button type="button" onClick={onClick} className={cls} {...rest}>{body}</button>
  );
}
