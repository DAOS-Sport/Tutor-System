import React, { useEffect, useRef, useState } from 'react';
import { http } from '../../api/client';
import {
  LOOKUP_GUIDE_SECTIONS,
  MANUAL_SLIDES,
  MANUAL_STORAGE_KEY,
  SYNC_LABELS,
  formatSlashDate,
  formatTaiwanLocaleFull,
  getSyncBadgeColors,
} from './constants';

function useEscClose(open, onClose) {
  useEffect(() => {
    if (!open) return undefined;
    function onKey(e) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
}

function ModalShell({ open, onClose, maxWidthClass = 'md:max-w-2xl', header, children, ariaLabel }) {
  useEscClose(open, onClose);
  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#0f172a]/50 backdrop-blur-[1px] md:items-center md:p-4"
    >
      <div className={`flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl md:max-h-[90dvh] ${maxWidthClass} md:rounded-2xl`}>
        <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-gray-300 md:hidden" />
        <div className="shrink-0">{header}</div>
        <div className="flex-1 overflow-y-auto px-5 py-4 text-sm text-[#25344a]">{children}</div>
      </div>
    </div>
  );
}

export function SourceReconciliationModal({ open, onClose, summaryData }) {
  const s = summaryData?.summary || {};
  const inv = s.invoices || { groups: 0, formatted: 0, shared: 0, consistent: 0, conflict: 0, incomplete: 0, partialScope: 0 };
  const meta = summaryData?.importMeta || {};
  const syncInfo = summaryData?.syncInfo || {};
  const guide = Array.isArray(meta.guide) ? meta.guide : [];

  const statsRows = [
    ['課程包', Number(s.packages || 0).toLocaleString()],
    ['來源逐堂紀錄', Number(meta.usageRows ?? s.records ?? 0).toLocaleString()],
    ['已用／過期／剩餘', `${Number(s.used || 0).toLocaleString()} / ${Number(s.expired || 0).toLocaleString()} / ${Number(s.remaining || 0).toLocaleString()}`],
    ['綠／黃／紅', `${Number(s.lights?.['綠'] || 0)} / ${Number(s.lights?.['黃'] || 0)} / ${Number(s.lights?.['紅'] || 0)}`],
    ['未標示燈號', String(s.unmarkedLights || 0)],
    ['資料待核對的課程包', Number(s.issuePackages || 0).toLocaleString()],
    ['未配對／有歧義的逐堂列', `${Number(meta.orphanRowsCount || 0)} / ${Number(meta.ambiguousRowsCount || 0)}`],
    ['使用日期回退的課程包', String(meta.legacyPackages || 0)],
  ];

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="資料來源與核對"
      maxWidthClass="md:max-w-2xl"
      header={(
        <div className="flex items-start justify-between border-b border-[#e8ecf0] px-5 py-4">
          <div>
            <div className="text-[11px] font-bold tracking-wider text-[#147d76]">SOURCE &amp; RECONCILIATION</div>
            <h2 className="mt-0.5 text-xl font-bold text-[#193469]">資料來源與核對</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉"
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#d6dde6] text-lg text-[#25344a] hover:bg-[#f4f6f9]"
          >
            ×
          </button>
        </div>
      )}
    >
      <div className="space-y-1 text-xs leading-6 text-[#5b6779]">
          <div className="font-medium text-[#25344a]">{meta.sourceName || '舊家教課程匯入快照'}</div>
          <div>
            已匯入雲端資料庫，授權後可跨裝置查詢。匯入時間：
            {formatTaiwanLocaleFull(meta.sourceImportedAt || meta.importedAt)}
          </div>
          <div>新系統狀態依最近收到的同步資料核對。</div>
          <div className="pt-1 text-[#25344a]">
            新系統已收 {Number(syncInfo.receivedOrders || 0).toLocaleString()} 筆訂單；最近全量快照：
            {syncInfo.fullSnapshotComplete ? '完整' : '同步中'}
          </div>
        </div>

        <div className="mt-4 divide-y divide-[#eef1f5] border-y border-[#eef1f5]">
          {statsRows.map(([k, v]) => (
            <div key={k} className="flex items-center justify-between py-2.5 text-sm">
              <span className="text-[#5b6779]">{k}</span>
              <span className="font-semibold text-[#193469]">{v}</span>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-[#738094]">
          待核對含缺電話、數據矛盾、來源發票檢核或堂數不一致等提示；不改寫來源狀態燈。
        </p>

        <div className="mt-5">
          <h3 className="text-sm font-bold text-[#193469]">同發票資料核對</h3>
          <p className="mt-1.5 text-xs leading-6 text-[#5b6779]">
            {inv.shared} 組同號關聯：資料衝突 {inv.conflict} 組、資料不足 {inv.incomplete} 組、交易資料一致 {inv.consistent} 組
            {inv.partialScope > 0 ? `、跨館需授權帳號整組核對 ${inv.partialScope} 組` : ''}。
            通過資料比對後，仍須核對來源建檔狀態。
          </p>
        </div>

        <div className="mt-5">
          <h3 className="text-sm font-bold text-[#193469]">Excel「說明」原文</h3>
          {guide.length > 0 ? (
            <div className="mt-2 divide-y divide-[#eef1f5] border-y border-[#eef1f5] text-xs">
              {guide.map(([k, v], i) => (
                <div key={`${k}-${i}`} className="grid grid-cols-[120px_1fr] gap-3 py-2.5">
                  <div className="font-medium text-[#5b6779]">{k}</div>
                  <div className="whitespace-pre-wrap text-[#25344a]">{v}</div>
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-2 rounded-lg bg-[#f4f6f9] p-3 text-xs text-[#5b6779]">
              此次匯入快照未附帶 Excel「說明」工作表原文；匯入完整快照後將自動顯示 16 列原文。
            </div>
          )}
        </div>
    </ModalShell>
  );
}

export function LookupGuideModal({ open, onClose }) {
  const [expanded, setExpanded] = useState({ 0: true });

  useEffect(() => {
    if (open) setExpanded({ 0: true });
  }, [open]);

  function toggle(idx) {
    setExpanded((prev) => ({ ...prev, [idx]: !prev[idx] }));
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="查詢說明"
      maxWidthClass="md:max-w-2xl"
      header={(
        <div className="flex items-start justify-between border-b border-[#e8ecf0] px-5 py-4">
          <div>
            <div className="text-[11px] font-bold tracking-wider text-[#147d76]">LOOKUP GUIDE</div>
            <h2 className="mt-0.5 text-xl font-bold text-[#193469]">常見狀況怎麼查</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉"
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#d6dde6] text-lg text-[#25344a] hover:bg-[#f4f6f9]"
          >
            ×
          </button>
        </div>
      )}
    >
      <p className="mb-4 text-xs text-[#5b6779]">
          舊系統（雅正 IC 卡）轉到新家教系統的課程包，供櫃台內部反查。
        </p>

        <div className="divide-y divide-[#e8ecf0]">
          {LOOKUP_GUIDE_SECTIONS.map((sec, idx) => {
            const isOpen = Boolean(expanded[idx]);
            return (
              <div key={sec.title} className="py-3">
                <button
                  type="button"
                  onClick={() => toggle(idx)}
                  aria-expanded={isOpen}
                  className="flex w-full items-center gap-2 text-left text-sm font-bold text-[#193469] hover:text-[#147d76]"
                >
                  <span className="text-xs text-[#5b6779]">{isOpen ? '▼' : '▸'}</span>
                  <span>{sec.title}</span>
                </button>
                {isOpen && (
                  <ol className="mt-2.5 list-decimal space-y-2 pl-6 text-xs leading-6 text-[#475569]">
                    {sec.items.map((line, lineIdx) => (
                      <li key={lineIdx}>{line}</li>
                    ))}
                  </ol>
                )}
              </div>
            );
          })}
        </div>

        <div className="mt-4 rounded-xl bg-[#f1f5f9] p-3.5 text-xs leading-6 text-[#5b6779]">
          ⓘ 真實資料存於後端資料庫，授權後台人員可查詢；更新僅限授權櫃台與管理員入口。本反查頁不執行自動合併或正式建檔，僅供核對與櫃台標記使用。
        </div>
    </ModalShell>
  );
}

export function InvoiceReviewModal({ open, onClose, review, loading, error }) {
  const statusCode = review?.groupStatus?.code;
  const boxStyle =
    statusCode === 'CONFLICT' || statusCode === 'PARTIAL_SCOPE'
      ? 'border-[#f5b7b1] bg-[#fff4f1] text-[#b42318]'
      : statusCode === 'INCOMPLETE'
        ? 'border-[#f4d08a] bg-[#fffbed] text-[#8b6023]'
        : statusCode === 'CONSISTENT_READY'
          ? 'border-[#a7f3d0] bg-[#ecfdf5] text-[#065f46]'
          : 'border-[#f4d08a] bg-[#fff9eb] text-[#8b6023]';

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="核對發票"
      maxWidthClass="md:max-w-3xl"
      header={(
        <div className="flex items-start justify-between border-b border-[#e8ecf0] px-5 py-4">
          <div>
            <div className="text-[11px] font-bold tracking-wider text-[#147d76]">INVOICE BATCH REVIEW</div>
            <h2 className="mt-0.5 text-xl font-bold text-[#193469]">
              發票 {review?.invoiceLabel || '—'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉"
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#d6dde6] text-lg text-[#25344a] hover:bg-[#f4f6f9]"
          >
            ×
          </button>
        </div>
      )}
    >
      {loading && <div className="py-10 text-center text-sm text-[#738094]">正在載入同發票資料…</div>}
        {error && <div role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</div>}
        {!loading && !error && review && (
          <>
            <p className="text-xs text-[#5b6779]">
              {review.hiddenMemberCount > 0
                ? `這張發票共 ${review.memberCount + review.hiddenMemberCount} 包，你可查看其中 ${review.memberCount} 包；另 ${review.hiddenMemberCount} 包屬於其他館別，需由有權限的帳號整組核對。`
                : `同發票號碼的 ${review.memberCount} 包資料完整列在這裡，不因搜尋或篩選而遺漏。`}
            </p>

            <div className={`mt-3 rounded-xl border p-4 ${boxStyle}`}>
              <div className="text-sm font-bold">{review.groupStatus.label}</div>
              <p className="mt-1 text-xs leading-5 opacity-90">{review.groupStatus.description}</p>
              <div className="mt-2 text-xs">
                來源燈號：綠 {review.groupStatus.lightCounts?.['綠'] || 0}、黃 {review.groupStatus.lightCounts?.['黃'] || 0}、紅 {review.groupStatus.lightCounts?.['紅'] || 0}。
              </div>
              <div className="mt-1 text-xs font-medium">本頁只核對，尚未執行合併或正式建檔。</div>
            </div>

            <div className="mt-5">
              <h3 className="text-sm font-bold text-[#193469]">資料一致性檢查</h3>
              <div className="mt-2 overflow-hidden rounded-xl border border-[#e8ecf0]">
                {(review.checks || []).map((chk) => {
                  const rowBg =
                    chk.status === 'conflict'
                      ? 'bg-[#fff4f1] text-[#b42318]'
                      : chk.status === 'incomplete'
                        ? 'bg-[#fffbed] text-[#8b6023]'
                        : 'bg-white text-[#25344a]';
                  return (
                    <div
                      key={chk.key}
                      className={`grid grid-cols-[140px_1fr] gap-3 border-b border-[#eef1f5] px-3.5 py-2.5 text-xs last:border-b-0 ${rowBg}`}
                    >
                      <div className="font-medium text-[#5b6779]">{chk.label}</div>
                      <div className="font-medium">{chk.message}</div>
                    </div>
                  );
                })}
              </div>
              <p className="mt-2 text-[11px] text-[#738094]">
                比對發票、交易、購買日期與家長身分欄位；來源若為推算、候選或缺漏，需人工確認。這些提示不改寫來源燈號。
              </p>
            </div>

            <div className="mt-5 divide-y divide-[#e8ecf0]">
              {(review.members || []).map((m) => {
                const dotColor = m.light === '紅' ? '#dc2626' : m.light === '黃' ? '#d97706' : '#16a34a';
                const syncBadge = getSyncBadgeColors(m.match?.result);
                const matchedOrders = [m.match?.enrollment_id, ...(m.match?.candidates || [])].filter(Boolean);
                const memberFields = [
                  ['交易編號', m.transactionNo || '—'],
                  ['購買日期', formatSlashDate(m.date)],
                  ['登記電話', m.phone || '—'],
                  ['雅正帳號', m.account || '—'],
                  ['家長姓名', m.parent || '—'],
                  ['原發票', m.rawInvoice || '—'],
                  ['發票檢核', m.invoiceCheck || '—'],
                  ['發票對應', m.invoiceMapping || '—'],
                ];
                return (
                  <div key={m.id} className="grid grid-cols-1 gap-3 py-4 md:grid-cols-[160px_1fr]">
                    <div className="space-y-1">
                      <div className="text-sm font-bold text-[#193469]">{m.student || '—'}</div>
                      <div className="text-xs text-[#5b6779]">舊 {m.oldId}</div>
                      <div className="text-xs text-[#738094]">
                        學員 {m.studentId || '—'}・來源第 {m.sourceRow ?? '—'} 列
                      </div>
                    </div>
                    <div className="space-y-2.5">
                      <div className="flex items-start gap-2 text-xs font-medium text-[#25344a]">
                        <span
                          className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: dotColor }}
                        />
                        <span>{m.reason || (m.light === '綠' ? '可直接建檔' : m.status || '—')}</span>
                      </div>

                      <div
                        className="rounded-lg border border-[#e2e8f0] p-3 text-xs"
                        style={{ backgroundColor: syncBadge.bg }}
                      >
                        <div className="font-semibold text-[#193469]">新系統發票核對</div>
                        <div className="mt-1 flex items-center gap-1.5 font-medium" style={{ color: syncBadge.text }}>
                          <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: syncBadge.dot }} />
                          <span>{SYNC_LABELS[m.match?.result] || '未轉移'}</span>
                        </div>
                        <div className="mt-1 text-[#475569]">
                          對應訂單：{matchedOrders.length > 0 ? matchedOrders.join('、') : '—'}
                        </div>
                        {(m.hiddenOrderCount > 0 || m.legacyOrderHidden) && (
                          <div className="mt-1 text-[11px] text-[#9a6000]">
                            部分訂單不在您的場館權限範圍，請管理員協助查詢。
                          </div>
                        )}
                      </div>

                      <div className="text-xs text-[#475569]">
                        {[m.course, m.coach, m.branch].filter(Boolean).join('・') || '—'}
                      </div>
                      <div className="text-xs font-semibold text-[#193469]">
                        總計 {m.total}／已用 {m.used}／剩餘 {m.remaining} 堂
                      </div>

                      <div className="divide-y divide-[#eef1f5] rounded-lg border border-[#eef1f5] text-xs">
                        {memberFields.map(([label, val]) => (
                          <div key={label} className="flex items-start justify-between gap-4 px-3 py-1.5">
                            <span className="shrink-0 text-[#738094]">{label}</span>
                            <span className="break-all text-right font-mono text-[#25344a]">{val}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
    </ModalShell>
  );
}

export function ManualViewerModal({ open, onClose, manualPdfAvailable }) {
  const [pageIndex, setPageIndex] = useState(0);
  const [resumedPage, setResumedPage] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [downloadState, setDownloadState] = useState('idle'); // idle | loading | error
  const containerRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setZoom(1);
    try {
      const saved = Number.parseInt(window.localStorage.getItem(MANUAL_STORAGE_KEY) || '1', 10);
      const valid = Number.isFinite(saved) && saved >= 1 && saved <= MANUAL_SLIDES.length ? saved : 1;
      setPageIndex(valid - 1);
      setResumedPage(valid);
    } catch {
      setPageIndex(0);
      setResumedPage(1);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    try {
      window.localStorage.setItem(MANUAL_STORAGE_KEY, String(pageIndex + 1));
    } catch {
      // ignore storage errors
    }
    function onKey(e) {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft') setPageIndex((i) => Math.max(0, i - 1));
      else if (e.key === 'ArrowRight') setPageIndex((i) => Math.min(MANUAL_SLIDES.length - 1, i + 1));
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, pageIndex, onClose]);

  if (!open) return null;

  const slide = MANUAL_SLIDES[pageIndex] || MANUAL_SLIDES[0];

  function toggleFullscreen() {
    const el = containerRef.current;
    if (!el) return;
    if (!document.fullscreenElement && el.requestFullscreen) {
      el.requestFullscreen().then(() => setIsFullscreen(true)).catch(() => {});
    } else if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().then(() => setIsFullscreen(false)).catch(() => {});
    }
  }

  // /manual-pdf 掛在 requireAdminAuth 後面，只認 Authorization header；
  // 一般 <a href> 不會帶 token，所以經 http（自動掛 Bearer）取 blob 再交給瀏覽器存檔。
  async function handleDownload() {
    setDownloadState('loading');
    try {
      const r = await http.get('/legacy-lookup/manual-pdf', { responseType: 'blob', timeout: 60000 });
      const url = URL.createObjectURL(r.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'legacy-transfer-manual.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadState('idle');
    } catch {
      setDownloadState('error');
    }
  }

  function handleWheel(e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom((z) => Math.max(1, Math.min(2, Number((z + (e.deltaY < 0 ? 0.2 : -0.2)).toFixed(2)))));
  }

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label="教學手冊"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-[#0b1220]/85 backdrop-blur-sm md:items-center md:p-4"
    >
      <div className="relative flex max-h-[94dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-[#111827] text-white shadow-2xl md:max-h-[92dvh] md:max-w-5xl md:rounded-2xl">
        <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-white/30 md:hidden" />

        {/* Top bar controls */}
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <div className="text-xs font-medium text-white/80">
            教學手冊（去識別操作投影片）
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleFullscreen}
              title={isFullscreen ? '退出全螢幕' : '全螢幕'}
              aria-label="全螢幕"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-sm text-white hover:bg-white/25"
            >
              ⛶
            </button>
            {manualPdfAvailable ? (
              <button
                type="button"
                onClick={handleDownload}
                disabled={downloadState === 'loading'}
                title={downloadState === 'error' ? '下載失敗，請稍後再試' : '下載原版 PDF'}
                aria-label="下載"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-sm text-white hover:bg-white/25 disabled:opacity-50"
              >
                {downloadState === 'loading' ? '…' : downloadState === 'error' ? '!' : '↓'}
              </button>
            ) : (
              <button
                type="button"
                disabled
                title="私密 PDF 未納入公開程式碼庫，可由伺服器設定 LEGACY_LOOKUP_MANUAL_PDF_PATH 後啟用下載"
                aria-label="下載（未設定私密 PDF）"
                className="flex h-9 w-9 cursor-not-allowed items-center justify-center rounded-full bg-white/5 text-sm text-white/35"
              >
                ↓
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title="關閉（Esc）"
              aria-label="關閉"
              className="flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-lg text-white hover:bg-white/25"
            >
              ×
            </button>
          </div>
        </div>

        {/* Slide viewport */}
        <div
          onWheel={handleWheel}
          className="relative flex flex-1 items-center justify-center overflow-y-auto px-3 py-5 md:px-14"
        >
          <button
            type="button"
            disabled={pageIndex <= 0}
            onClick={() => setPageIndex((i) => Math.max(0, i - 1))}
            aria-label="上一頁"
            className="absolute left-2 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/20 text-xl text-white hover:bg-white/30 disabled:opacity-25 md:left-3"
          >
            ‹
          </button>

          <div
            onClick={() => setZoom((z) => (z > 1 ? 1 : 1.25))}
            title="點一下縮放或按 Ctrl+滾輪"
            style={{ transform: `scale(${zoom})`, transformOrigin: 'center top' }}
            className="w-full max-w-3xl cursor-zoom-in rounded-xl bg-white p-6 text-[#25344a] shadow-xl transition-transform md:p-8"
          >
            <div className="flex items-center gap-2.5 border-l-4 border-[#dc2626] pl-3">
              <span className="rounded bg-[#edf4ff] px-2 py-0.5 text-xs font-bold text-[#193469]">
                {slide.eyebrow}
              </span>
              <h3 className="text-lg font-bold text-[#193469] md:text-2xl">{slide.title}</h3>
            </div>
            <p className="mt-3 text-sm text-[#5b6779]">{slide.lead}</p>
            <ol className="mt-5 list-decimal space-y-3 pl-5 text-sm leading-6 text-[#25344a]">
              {slide.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ol>
            <div className="mt-6 rounded-xl border border-[#bbf7d0] bg-[#f0fdf4] p-4 text-xs leading-6 text-[#166534]">
              <strong className="font-bold">重點提示：</strong>
              {slide.tip}
            </div>
          </div>

          <button
            type="button"
            disabled={pageIndex >= MANUAL_SLIDES.length - 1}
            onClick={() => setPageIndex((i) => Math.min(MANUAL_SLIDES.length - 1, i + 1))}
            aria-label="下一頁"
            className="absolute right-2 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/20 text-xl text-white hover:bg-white/30 disabled:opacity-25 md:right-3"
          >
            ›
          </button>
        </div>

        {/* Footer strip */}
        <div className="flex flex-col items-center gap-2 border-t border-white/10 bg-[#0b1220]/90 px-4 py-3">
          <div className="flex flex-wrap items-center justify-center gap-3 text-xs">
            <span className="rounded-full bg-white/15 px-3 py-0.5 font-bold text-white">
              {pageIndex + 1}/{MANUAL_SLIDES.length}
            </span>
            <span className="text-white/75">接續上次：第 {resumedPage} 頁</span>
            <button
              type="button"
              onClick={() => setPageIndex(0)}
              className="rounded border border-white/25 px-2 py-0.5 text-xs text-white/90 hover:bg-white/15"
            >
              從頭開始
            </button>
          </div>
          <div className="flex max-w-full items-center gap-2 overflow-x-auto pb-1">
            {MANUAL_SLIDES.map((s, idx) => (
              <button
                key={s.page}
                type="button"
                onClick={() => setPageIndex(idx)}
                className={`flex h-11 w-14 shrink-0 flex-col items-center justify-center rounded border text-[11px] font-bold transition ${
                  idx === pageIndex
                    ? 'border-[#38bdf8] bg-white text-[#193469] ring-2 ring-[#38bdf8]'
                    : 'border-white/20 bg-white/10 text-white/80 hover:bg-white/20'
                }`}
              >
                <span>P{s.page}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
