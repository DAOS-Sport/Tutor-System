import React from 'react';
import {
  DEFAULT_STATUS_OPTIONS,
  SYNC_LABELS,
  TRANSFER_OPTION_KEYS,
  buildPageNumbers,
  formatSlashDate,
  getLightBadge,
  getRowVisual,
  getTransferCellDisplay,
  splitReasons,
} from './constants';

function CopyIcon() {
  return (
    <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function splitTransactions(value) {
  return String(value ?? '')
    .split(/[\n,、;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function InvoiceCell({ pkg, showReviewBtn, onCopy, onOpenInvoiceReview }) {
  const meta = pkg.invoiceMeta || {};
  const rawInv = meta.rawInvoice || String(pkg.raw?.['發票號碼'] || '').trim();
  const candidates = Array.isArray(meta.candidates) ? meta.candidates : [];

  if (meta.isPending) {
    const tooltipText = candidates.length > 0
      ? `候選發票：${candidates.join('、')}`
      : '來源未提供候選號碼';
    return (
      <div className="space-y-1 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <span className="font-medium text-[#9a6000]">待確認</span>
          {showReviewBtn && (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onOpenInvoiceReview(pkg.id); }}
              className="rounded border border-[#d6dde6] bg-white px-2 py-0.5 text-[11px] font-medium text-[#25344a] hover:bg-[#f4f6f9]"
            >
              核對發票
            </button>
          )}
        </div>
        <div className="group relative inline-block">
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            className="border-b border-dashed border-[#b87500] text-[11px] font-medium text-[#b87500] focus:outline-none"
          >
            {meta.candidateCount || candidates.length || 0} 張候選
          </button>
          <div
            role="tooltip"
            className="pointer-events-none invisible absolute left-0 top-full z-20 mt-1 w-56 rounded-lg bg-[#193469] px-2.5 py-2 text-[11px] leading-5 text-white shadow-lg group-focus-within:visible group-hover:visible"
          >
            {tooltipText}
          </div>
        </div>
      </div>
    );
  }

  if (!rawInv) {
    return (
      <div className="space-y-1 text-xs text-[#738094]">
        <div>—</div>
        {showReviewBtn && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onOpenInvoiceReview(pkg.id); }}
            className="rounded border border-[#d6dde6] bg-white px-2 py-0.5 text-[11px] font-medium text-[#25344a] hover:bg-[#f4f6f9]"
          >
            核對發票
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        <span className={`break-all font-mono font-semibold ${meta.isWrong ? 'text-[#c52222]' : 'text-[#25344a]'}`}>
          {rawInv}
        </span>
        {meta.isInferred && (
          <span className="rounded bg-[#f1f5f9] px-1 py-0.5 text-[10px] text-[#5b6779]">推算</span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          title="複製發票號碼"
          aria-label="複製發票號碼"
          onClick={(e) => { e.stopPropagation(); onCopy(rawInv, '發票號碼'); }}
          className="inline-flex h-6 w-6 items-center justify-center rounded border border-[#d6dde6] bg-white text-[#5b6779] hover:bg-[#f4f6f9] hover:text-[#193469]"
        >
          <CopyIcon />
        </button>
        {showReviewBtn && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onOpenInvoiceReview(pkg.id); }}
            className="rounded border border-[#d6dde6] bg-white px-2 py-0.5 text-[11px] font-medium text-[#25344a] hover:bg-[#f4f6f9]"
          >
            核對發票
          </button>
        )}
      </div>
      {meta.isWrong && (
        <div className="text-[11px] font-medium leading-4 text-[#c52222]">舊系統打錯，請對紙本</div>
      )}
    </div>
  );
}

function sectionBannerStyle(key) {
  if (key === 'issues') return 'border-t-2 border-[#d9b568] bg-[#fff7e9] text-[#8b6023]';
  if (key === 'search_hit') return 'border-t border-[#cde8dc] bg-[#edf7f1] text-[#176b59]';
  if (key === 'transferred') return 'border-t border-[#c9ddf7] bg-[#edf4ff] text-[#205995]';
  return 'border-t border-[#e2e8f0] bg-[#f8fafc] text-[#475569]';
}

function groupStatusColor(code) {
  if (code === 'CONFLICT' || code === 'PARTIAL_SCOPE') return 'text-[#c52222] font-bold';
  if (code === 'INCOMPLETE') return 'text-[#9a6000] font-semibold';
  if (code === 'CONSISTENT_READY') return 'text-[#16803d] font-semibold';
  return 'text-[#8b6023] font-medium';
}

function ReasonChips({ pkg }) {
  const reasons = splitReasons(pkg);
  if (reasons.length === 0) return null;
  const shown = reasons.slice(0, 2);
  const extra = reasons.length - shown.length;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1">
      {shown.map((r, i) => (
        <span
          key={`${r}-${i}`}
          className="inline-block max-w-full rounded bg-white/85 px-1.5 py-0.5 text-[11px] leading-4 text-[#475569] ring-1 ring-[#e2e8f0]"
        >
          {r}
        </span>
      ))}
      {extra > 0 && (
        <span className="inline-block rounded bg-white/85 px-1.5 py-0.5 text-[11px] font-semibold text-[#5b6779] ring-1 ring-[#e2e8f0]">
          +{extra}
        </span>
      )}
    </div>
  );
}

// 舊單號連結：href 是「這一筆的網址」，所以能複製、能用 Ctrl／Cmd／中鍵開新分頁。
// 一般左鍵點擊維持頁內選取，並要求展開編輯表單（與直接開網址的效果一致）。
function OrderLink({ pkg, orderHref, onSelectRow }) {
  return (
    <a
      href={orderHref(pkg.id)}
      title="開啟這筆訂單與編輯表單（Ctrl＋點擊可在新分頁開啟）"
      onClick={(e) => {
        // 一律不往上傳：列本身的 onClick 只「選取」，這裡要的是「選取並展開」，
        // 帶修飾鍵的點擊交給瀏覽器開新分頁時也不該改動目前這頁的選取。
        e.stopPropagation();
        if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        onSelectRow(pkg.id, { openEdit: true });
      }}
      // 列的 onKeyDown 對 Enter 會 preventDefault（只選取）；連結上要讓 Enter 走瀏覽器原生的點擊。
      onKeyDown={(e) => e.stopPropagation()}
      className="rounded-sm hover:underline focus-visible:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#147d76]/40"
    >
      舊單號 {pkg.oldId}
    </a>
  );
}

export default function TransactionTable({
  searchResult,
  summaryData,
  selectedId,
  lightFilter,
  statusFilter,
  transferFilter,
  sortOrder,
  onSelectLight,
  onSelectStatus,
  onSelectTransfer,
  onToggleSort,
  onOpenSourceModal,
  onOpenInvoiceReview,
  onSelectRow,
  orderHref,
  onChangePage,
  onReset,
  onCopy,
}) {
  const sections = Array.isArray(searchResult?.sections) ? searchResult.sections : [];
  const lightCounts = searchResult?.lightCounts || { all: 0, 綠: 0, 黃: 0, 紅: 0 };
  const transferCounts = searchResult?.transferCounts || {};
  const pageSummary = searchResult?.pageSummary || { count: 0, green: 0, yellow: 0, red: 0, transferred: 0 };
  const statusOptions = Array.isArray(summaryData?.statuses) && summaryData.statuses.length
    ? summaryData.statuses
    : DEFAULT_STATUS_OPTIONS;
  const issuePackagesCount = summaryData?.summary?.issuePackages ?? 0;
  const page = searchResult?.page || 1;
  const totalPages = searchResult?.pages || 1;
  const totalDisplayed = searchResult?.total || 0;
  const matchedTotal = searchResult?.matchedTotal || 0;
  const pageStart = searchResult?.pageStart || 0;
  const pageEnd = searchResult?.pageEnd || 0;
  const pageNumbers = buildPageNumbers(page, totalPages);

  const lightButtons = [
    { key: '', label: '全部', count: lightCounts.all || 0, dot: null, border: '#cbd5e1', activeBg: '#193469' },
    { key: '綠', label: '可直接建檔', count: lightCounts['綠'] || 0, dot: '#16a34a', border: '#16a34a', activeBg: '#16803d' },
    { key: '黃', label: '有問題訂單', count: lightCounts['黃'] || 0, dot: '#b87500', border: '#b87500', activeBg: '#996000' },
    { key: '紅', label: '不建檔', count: lightCounts['紅'] || 0, dot: '#dc2626', border: '#dc2626', activeBg: '#c52222' },
  ];

  return (
    <div className="overflow-hidden rounded-[14px] border border-[#e8ecf0] bg-white shadow-sm">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#eef1f5] px-4 py-3.5">
        <div className="flex items-center gap-2">
          <span className="h-4 w-1 rounded-full bg-[#147d76]" />
          <h2 className="text-base font-bold text-[#193469]">交易紀錄</h2>
          <span className="rounded-md bg-[#eef2f6] px-2 py-0.5 text-xs font-bold text-[#475569]">
            {matchedTotal}
          </span>
        </div>
        <div className="text-xs text-[#738094]">每頁 5 筆・同發票可整組核對</div>
      </div>

      {/* Light Filter Buttons */}
      <div className="px-4 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          {lightButtons.map((btn) => {
            const active = lightFilter === btn.key;
            return (
              <button
                key={btn.key || 'all'}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectLight(btn.key)}
                style={{
                  borderColor: btn.border,
                  backgroundColor: active ? btn.activeBg : btn.key === '' ? '#edf4f2' : '#ffffff',
                  color: active ? '#ffffff' : '#25344a',
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-90"
              >
                {btn.dot && (
                  <span
                    className="inline-block h-2 w-2 rounded-full"
                    style={{ backgroundColor: active ? '#ffffff' : btn.dot }}
                  />
                )}
                <span>{btn.label}</span>
                <span className="text-[15px] font-bold leading-none">{btn.count}</span>
              </button>
            );
          })}
        </div>

        {/* Filter & Sort Toolbar */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex w-full flex-wrap items-center gap-2 md:w-auto">
            <label className="flex w-full flex-col gap-1 text-xs text-[#738094] md:w-auto md:flex-row md:items-center md:gap-1.5">
              <span className="shrink-0">轉入狀態</span>
              <select
                aria-label="轉入狀態"
                value={statusFilter}
                onChange={(e) => onSelectStatus(e.target.value)}
                className="w-full rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs text-[#25344a] focus:border-[#147d76] focus:outline-none md:w-auto"
              >
                <option value="">全部轉入狀態</option>
                {statusOptions.map((st) => (
                  <option key={st} value={st}>{st}</option>
                ))}
              </select>
            </label>

            <label className="flex w-full flex-col gap-1 text-xs text-[#738094] md:w-auto md:flex-row md:items-center md:gap-1.5">
              <span className="shrink-0">新系統核對</span>
              <select
                aria-label="新系統核對"
                value={transferFilter}
                onChange={(e) => onSelectTransfer(e.target.value)}
                className="w-full rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs text-[#25344a] focus:border-[#147d76] focus:outline-none md:w-auto"
              >
                <option value="">全部核對結果</option>
                {TRANSFER_OPTION_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {SYNC_LABELS[key]}（{transferCounts[key] || 0}）
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex items-center gap-3 text-xs">
            <button
              type="button"
              onClick={onOpenSourceModal}
              className="font-medium text-[#5b6779] hover:text-[#193469] hover:underline"
            >
              資料核對 <span className="font-bold text-[#193469]">{issuePackagesCount}</span>
            </button>
            <button
              type="button"
              onClick={onToggleSort}
              className="inline-flex items-center gap-1 font-medium text-[#5b6779] hover:text-[#193469]"
            >
              <span>⇅</span>
              <span>{sortOrder === 'oldest' ? '最早購買' : '最新購買'}</span>
            </button>
          </div>
        </div>

        {/* Page Summary Strip */}
        {pageSummary.count > 0 && (
          <div className="mt-3 pb-2.5 text-xs text-[#475569]">
            這一頁 {pageSummary.count} 筆：
            <span className="font-semibold text-[#16803d]">✓ {pageSummary.green} 筆可直接建檔</span>、
            <span className="font-semibold text-[#9a6000]">！{pageSummary.yellow} 筆有問題訂單</span>、
            <span className="font-semibold text-[#c52222]">✕ {pageSummary.red} 筆不建檔</span>、
            <span className="font-semibold text-[#2563a6]">✓ {pageSummary.transferred} 筆已轉入</span>
          </div>
        )}
      </div>

      {/* Empty State */}
      {sections.length === 0 ? (
        <div className="flex flex-col items-center justify-center px-4 py-14 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#f1f5f9] text-xl text-[#94a3b8]">
            📖
          </div>
          <h3 className="mt-3 text-base font-bold text-[#193469]">沒有符合條件的交易</h3>
          <p className="mt-1 text-xs text-[#738094]">
            試試其他姓名、電話或單號，也可以重設篩選條件。
          </p>
          <button
            type="button"
            onClick={onReset}
            className="mt-4 rounded-lg border border-[#d6dde6] bg-white px-4 py-1.5 text-xs font-medium text-[#25344a] hover:bg-[#f4f6f9]"
          >
            重設條件
          </button>
        </div>
      ) : (
        <>
          {/* Desktop Table (>= 768px) */}
          <div className="hidden md:block">
            <table className="w-full table-fixed border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-y border-[#e8ecf0] bg-[#f8fafc] text-[11px] font-semibold text-[#5b6779]">
                <tr>
                  <th className="w-[14%] px-2 py-2.5">狀態</th>
                  <th className="w-[12%] px-1.5 py-2.5">交易編號</th>
                  <th className="w-[13%] px-1.5 py-2.5">發票號碼</th>
                  <th className="w-[9%] px-1.5 py-2.5">館別</th>
                  <th className="w-[10%] px-1.5 py-2.5">購買日</th>
                  <th className="w-[11%] px-1.5 py-2.5">品項／教練</th>
                  <th className="w-[8%] px-1.5 py-2.5">總堂數</th>
                  <th className="w-[13%] px-1.5 py-2.5">學員姓名</th>
                  <th className="w-[10%] px-1.5 py-2.5">轉入狀態</th>
                </tr>
              </thead>
              <tbody>
                {sections.map((sec) => (
                  <React.Fragment key={sec.key}>
                    <tr>
                      <td colSpan={9} className={`px-3.5 py-2 text-xs font-bold ${sectionBannerStyle(sec.key)}`}>
                        <span>{sec.title}</span>
                        <span className="ml-2 font-normal opacity-80">{sec.count} 筆</span>
                      </td>
                    </tr>
                    {(sec.groups || []).map((grp) => {
                      const hidden = grp.hiddenInInvoice || 0;
                      const isMulti = grp.totalInInvoice + hidden > 1;
                      const firstItem = grp.items[0];
                      return (
                        <React.Fragment key={`${sec.key}-${grp.groupKey}`}>
                          {isMulti && (
                            <tr className="border-t border-[#e2e8f0] bg-[#f8fafc]">
                              <td colSpan={9} className="px-3.5 py-2">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-bold text-[#193469]">
                                      同發票 {grp.totalInInvoice + hidden} 包・本區 {grp.sectionCount} 包
                                    </span>
                                    {hidden > 0 && (
                                      <span className="font-semibold text-[#c52222]">
                                        其中 {hidden} 包在其他館別，需由有權限的帳號整組核對
                                      </span>
                                    )}
                                    <span className={groupStatusColor(grp.statusCode)}>
                                      {grp.statusLabel}
                                    </span>
                                    {grp.matchedCount < grp.totalInInvoice && (
                                      <span className="text-[11px] text-[#738094]">
                                        條件命中 {grp.matchedCount} 包，其餘同號課程可在核對視窗查看
                                      </span>
                                    )}
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => firstItem && onOpenInvoiceReview(firstItem.id)}
                                    className="rounded border border-[#d6dde6] bg-white px-2.5 py-1 text-[11px] font-medium text-[#25344a] hover:bg-[#eef2f6]"
                                  >
                                    核對發票
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )}
                          {(grp.items || []).map((p) => {
                            const badge = getLightBadge(p);
                            const visual = getRowVisual(p);
                            const transfer = getTransferCellDisplay(p);
                            const selected = p.id === selectedId;
                            const txList = splitTransactions(p.raw?.['交易編號']);
                            const hasOverrides = Object.keys(p.overrides || {}).length > 0;
                            return (
                              <tr
                                key={p.id}
                                tabIndex={0}
                                aria-selected={selected}
                                onClick={() => onSelectRow(p.id)}
                                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectRow(p.id); } }}
                                style={{
                                  backgroundColor: visual.bg,
                                  boxShadow: selected
                                    ? `inset 4px 0 0 ${visual.borderLeft}, inset 0 0 0 2px #1e3a5f`
                                    : `inset 4px 0 0 ${visual.borderLeft}`,
                                }}
                                className="cursor-pointer border-t border-[#e8ecf0] align-top transition-colors hover:brightness-[0.985]"
                              >
                                <td className="px-2 py-3">
                                  <span
                                    style={{ backgroundColor: badge.bg, color: badge.color }}
                                    className="inline-block whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-bold leading-4"
                                  >
                                    {badge.text}
                                  </span>
                                  <ReasonChips pkg={p} />
                                </td>
                                <td className="px-1.5 py-3">
                                  {txList.length > 0 && (
                                    <div className="space-y-0.5 font-mono text-[10px] leading-3.5 text-[#5b6779] break-all">
                                      {txList.map((tx, idx) => <div key={`${tx}-${idx}`}>{tx}</div>)}
                                    </div>
                                  )}
                                  <div className="mt-0.5 text-[13px] font-bold text-[#193469] leading-tight">
                                    <OrderLink pkg={p} orderHref={orderHref} onSelectRow={onSelectRow} />
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); onCopy(String(p.oldId || ''), '舊單號'); }}
                                    className="mt-1 rounded border border-[#d6dde6] bg-white px-2 py-0.5 text-[11px] text-[#475569] hover:bg-[#f4f6f9]"
                                  >
                                    複製
                                  </button>
                                </td>
                                <td className="px-1.5 py-3">
                                  <InvoiceCell
                                    pkg={p}
                                    showReviewBtn={!isMulti}
                                    onCopy={onCopy}
                                    onOpenInvoiceReview={onOpenInvoiceReview}
                                  />
                                </td>
                                <td className="whitespace-nowrap px-1.5 py-3 text-xs text-[#25344a]">
                                  {p.branch || '—'}
                                </td>
                                <td className="whitespace-nowrap px-1.5 py-3 font-mono text-xs text-[#25344a]">
                                  {formatSlashDate(p.date)}
                                </td>
                                <td className="px-1.5 py-3">
                                  <div className="font-medium text-[#25344a] leading-snug">{p.course || '—'}</div>
                                  <div className="mt-0.5 text-[11px] text-[#738094]">{p.coach || '—'}</div>
                                </td>
                                <td className="px-1.5 py-3">
                                  <div className="text-sm font-bold text-[#193469]">{p.total}</div>
                                  <div className="mt-0.5 whitespace-nowrap text-[11px] text-[#5b6779]">剩餘 {p.remaining} 堂</div>
                                </td>
                                <td className="px-1.5 py-3">
                                  <div className="font-bold text-[#193469] leading-snug">
                                    <span className={p.nameHit ? 'rounded bg-[#f7eac0] px-1' : undefined}>
                                      {p.student || '—'}
                                    </span>
                                  </div>
                                  <div className="mt-0.5 font-mono text-[11px] text-[#5b6779] break-all">
                                    {p.phone || '未提供電話'}
                                  </div>
                                </td>
                                <td className="px-1.5 py-3">
                                  <div className="text-xs font-bold leading-snug" style={{ color: transfer.color }}>
                                    {transfer.text}
                                  </div>
                                  {p.transferStatus && (
                                    <div className="mt-1 text-[11px] text-[#475569]">櫃台：{p.transferStatus}</div>
                                  )}
                                  {hasOverrides && (
                                    <span className="mt-1 inline-block rounded bg-[#eef2ff] px-1.5 py-0.5 text-[10px] font-semibold text-[#193469]">
                                      櫃台已修改
                                    </span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile 2-column Cards (< 768px) */}
          <div className="divide-y divide-[#e8ecf0] md:hidden">
            {sections.map((sec) => (
              <div key={sec.key}>
                <div className={`flex items-center justify-between px-3.5 py-2 text-xs font-bold ${sectionBannerStyle(sec.key)}`}>
                  <span>{sec.title}</span>
                  <span className="font-normal">{sec.count} 筆</span>
                </div>
                {(sec.groups || []).map((grp) => {
                  const hidden = grp.hiddenInInvoice || 0;
                  const isMulti = grp.totalInInvoice + hidden > 1;
                  const firstItem = grp.items[0];
                  return (
                    <div key={`${sec.key}-${grp.groupKey}`}>
                      {isMulti && (
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e2e8f0] bg-[#f8fafc] px-3.5 py-2 text-xs">
                          <div className="space-y-0.5">
                            <div className="font-bold text-[#193469]">
                              同發票 {grp.totalInInvoice + hidden} 包・本區 {grp.sectionCount} 包
                            </div>
                            {hidden > 0 && (
                              <div className="font-semibold text-[#c52222]">
                                其中 {hidden} 包在其他館別，需由有權限的帳號整組核對
                              </div>
                            )}
                            <div className={groupStatusColor(grp.statusCode)}>{grp.statusLabel}</div>
                            {grp.matchedCount < grp.totalInInvoice && (
                              <div className="text-[11px] text-[#738094]">
                                條件命中 {grp.matchedCount} 包，其餘同號課程可在核對視窗查看
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => firstItem && onOpenInvoiceReview(firstItem.id)}
                            className="rounded border border-[#d6dde6] bg-white px-2.5 py-1 text-xs font-medium text-[#25344a]"
                          >
                            核對發票
                          </button>
                        </div>
                      )}
                      {(grp.items || []).map((p) => {
                        const badge = getLightBadge(p);
                        const visual = getRowVisual(p);
                        const transfer = getTransferCellDisplay(p);
                        const selected = p.id === selectedId;
                        const txList = splitTransactions(p.raw?.['交易編號']);
                        const hasOverrides = Object.keys(p.overrides || {}).length > 0;
                        return (
                          <article
                            key={p.id}
                            onClick={() => onSelectRow(p.id)}
                            style={{
                              backgroundColor: visual.bg,
                              boxShadow: selected
                                ? `inset 4px 0 0 ${visual.borderLeft}, inset 0 0 0 2px #1e3a5f`
                                : `inset 4px 0 0 ${visual.borderLeft}`,
                            }}
                            className="cursor-pointer border-t border-[#e8ecf0] px-3.5 py-3 text-xs"
                          >
                            <div>
                              <div className="text-[11px] text-[#738094]">狀態</div>
                              <div className="mt-1">
                                <span
                                  style={{ backgroundColor: badge.bg, color: badge.color }}
                                  className="inline-block rounded px-2 py-0.5 text-xs font-bold"
                                >
                                  {badge.text}
                                </span>
                                <ReasonChips pkg={p} />
                              </div>
                            </div>

                            <div className="mt-3 grid grid-cols-2 gap-3">
                              <div className="min-w-0">
                                <div className="text-[11px] text-[#738094]">交易編號</div>
                                {txList.length > 0 && (
                                  <div className="mt-0.5 break-all font-mono text-[11px] text-[#5b6779]">
                                    {txList.join(' ')}
                                  </div>
                                )}
                                <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                                  <strong className="text-sm text-[#193469]">
                                    <OrderLink pkg={p} orderHref={orderHref} onSelectRow={onSelectRow} />
                                  </strong>
                                  <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); onCopy(String(p.oldId || ''), '舊單號'); }}
                                    className="rounded border border-[#d6dde6] bg-white px-1.5 py-0.5 text-[11px] text-[#475569]"
                                  >
                                    複製
                                  </button>
                                </div>
                              </div>
                              <div className="min-w-0">
                                <div className="text-[11px] text-[#738094]">發票號碼</div>
                                <div className="mt-0.5">
                                  <InvoiceCell
                                    pkg={p}
                                    showReviewBtn={!isMulti}
                                    onCopy={onCopy}
                                    onOpenInvoiceReview={onOpenInvoiceReview}
                                  />
                                </div>
                              </div>
                            </div>

                            <div className="mt-3 grid grid-cols-2 gap-3">
                              <div>
                                <div className="text-[11px] text-[#738094]">館別</div>
                                <div className="mt-0.5 font-medium text-[#25344a]">{p.branch || '—'}</div>
                              </div>
                              <div>
                                <div className="text-[11px] text-[#738094]">購買日</div>
                                <div className="mt-0.5 font-mono text-[#25344a]">{formatSlashDate(p.date)}</div>
                              </div>
                            </div>

                            <div className="mt-3 grid grid-cols-2 gap-3">
                              <div>
                                <div className="text-[11px] text-[#738094]">品項</div>
                                <div className="mt-0.5 font-medium text-[#25344a]">{p.course || '—'}</div>
                                <div className="text-[11px] text-[#738094]">{p.coach || '—'}</div>
                              </div>
                              <div>
                                <div className="text-[11px] text-[#738094]">總堂數</div>
                                <div className="mt-0.5 text-sm font-bold text-[#193469]">{p.total}</div>
                                <div className="text-[11px] text-[#5b6779]">剩餘 {p.remaining} 堂</div>
                              </div>
                            </div>

                            <div className="mt-3 grid grid-cols-2 gap-3">
                              <div className="min-w-0">
                                <div className="text-[11px] text-[#738094]">學員姓名</div>
                                <div className="mt-0.5 font-bold text-[#193469]">
                                  <span className={p.nameHit ? 'rounded bg-[#f7eac0] px-1' : undefined}>
                                    {p.student || '—'}
                                  </span>
                                </div>
                                <div className="mt-0.5 break-all font-mono text-[#5b6779]">
                                  {p.phone || '未提供電話'}
                                </div>
                              </div>
                              <div>
                                <div className="text-[11px] text-[#738094]">轉入狀態</div>
                                <div className="mt-0.5 font-bold" style={{ color: transfer.color }}>
                                  {transfer.text}
                                </div>
                                {hasOverrides && (
                                  <span className="mt-1 inline-block rounded bg-[#eef2ff] px-1.5 py-0.5 text-[10px] font-semibold text-[#193469]">
                                    櫃台已修改
                                  </span>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </>
      )}

      {/* Pagination Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#e8ecf0] bg-white px-4 py-3 text-xs text-[#5b6779]">
        <div>
          {totalDisplayed === 0
            ? '共 0 組交易'
            : `第 ${pageStart}–${pageEnd} 筆，共 ${totalDisplayed} 筆・條件命中 ${matchedTotal} 包`}
        </div>
        {totalDisplayed > 0 && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => onChangePage(page - 1)}
              aria-label="上一頁"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#d6dde6] bg-white text-sm text-[#25344a] hover:bg-[#f4f6f9] disabled:opacity-40"
            >
              ‹
            </button>
            {pageNumbers.map((item, idx) =>
              item === '…' ? (
                <span key={`ellipsis-${idx}`} className="px-1.5 text-[#94a3b8]">…</span>
              ) : (
                <button
                  key={item}
                  type="button"
                  onClick={() => onChangePage(item)}
                  aria-current={item === page ? 'page' : undefined}
                  className={`flex h-8 min-w-[32px] items-center justify-center rounded-lg border px-2 text-xs font-semibold transition ${
                    item === page
                      ? 'border-[#193469] bg-[#193469] text-white'
                      : 'border-[#d6dde6] bg-white text-[#25344a] hover:bg-[#f4f6f9]'
                  }`}
                >
                  {item}
                </button>
              )
            )}
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => onChangePage(page + 1)}
              aria-label="下一頁"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[#d6dde6] bg-white text-sm text-[#25344a] hover:bg-[#f4f6f9] disabled:opacity-40"
            >
              ›
            </button>
          </div>
        )}
      </div>

      {/* Bottom Notice */}
      <div className="border-t border-[#eef1f5] bg-[#f8fafc] px-4 py-2.5 text-[11px] text-[#738094]">
        ⓘ 搜尋只顯示符合條件的資料；「核對發票」可查看同號整組，確認交易與家長資料一致後再建檔。
      </div>
    </div>
  );
}
