import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';

// 底部面板：首頁、個人頁共用（我的家庭、使用期限及退費說明）。
// 掛到 document.body 的理由同 ConfirmModal：AppLayout 外層是 overflow-hidden，
// WKWebView 對巢狀在其中的 fixed 有已知定位問題。
export default function BottomSheet({ open, title, onClose, children, ...rest }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40"
      onClick={(e) => e.target === e.currentTarget && onClose?.()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex max-h-[85dvh] w-full max-w-[390px] flex-col overflow-hidden rounded-t-2xl bg-white"
        {...rest}
      >
        <div aria-hidden="true" className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-gray-200" />
        <div className="flex shrink-0 items-center justify-between gap-2 pl-4 pr-1 pt-1">
          <h3 className="text-lg font-bold text-brand-primary">{title}</h3>
          <button
            type="button"
            aria-label="關閉"
            onClick={onClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center text-2xl leading-none text-gray-400 active:text-gray-600"
          >
            ×
          </button>
        </div>
        <div
          className="flex-1 overflow-y-auto overscroll-contain px-4 pt-1"
          style={{ paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))' }}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body
  );
}
