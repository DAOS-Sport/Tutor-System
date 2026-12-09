import React from 'react';
import { Glyph } from './IconEntry';

// 提醒卡：一次只放一張，講清楚好處，附「稍後」。
// 首頁家庭邀請有 × 與永久收起（onClose）；個人頁的提醒只在本次瀏覽換下一則（moreCount）。
export default function ReminderCard({ icon, title, children, actionLabel, onAction, onLater, onClose, moreCount = 0 }) {
  return (
    <section aria-label={title} className="relative mb-4 flex gap-3 rounded-2xl border border-gray-100 bg-white p-4 shadow-sm">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-brand-teal/10 text-teal-700">
        <Glyph name={icon} size={26} />
      </span>
      <div className="min-w-0 flex-1">
        <h4 className={`text-[15px] font-bold text-gray-900 ${onClose ? 'pr-8' : ''}`}>{title}</h4>
        <p className="mt-1 text-[13px] leading-5 text-gray-600">{children}</p>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={onLater}
            className="min-h-[44px] rounded-lg border border-gray-200 bg-white px-4 text-[13px] text-gray-700 active:bg-gray-100"
          >
            稍後
          </button>
          <button
            type="button"
            onClick={onAction}
            className="min-h-[44px] rounded-lg bg-brand-teal px-4 text-[13px] font-bold text-white active:bg-brand-primary"
          >
            {actionLabel}
          </button>
        </div>
        {moreCount > 0 && <div className="mt-2 text-right text-[12px] text-gray-500">還有 {moreCount} 則提醒</div>}
      </div>
      {onClose && (
        <button
          type="button"
          aria-label="關閉"
          onClick={onClose}
          className="absolute right-1 top-1 flex h-11 w-11 items-center justify-center text-xl leading-none text-gray-400 active:text-gray-600"
        >
          ×
        </button>
      )}
    </section>
  );
}
