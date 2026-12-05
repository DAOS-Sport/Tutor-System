import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePermissions } from '../../context/PermissionContext';
import {
  COUNTER_EDIT_FIELDS,
  RAW_FIELD_ORDER,
  SYNC_LABELS,
  formatSlashDate,
  formatTaiwanLocaleFull,
  getLightBadge,
  getSourceImportStatusHint,
  getTransferCellDisplay,
  isClosedByCoach,
  sortLessonRecords,
  splitReasons,
  suggestedActionForReason,
} from './constants';

function CopyButton({ value, label, onCopy, className = '' }) {
  if (!value) return null;
  return (
    <button
      type="button"
      onClick={() => onCopy(String(value), label)}
      className={`shrink-0 rounded border border-[#d6dde6] bg-white px-2 py-0.5 text-[11px] font-medium text-[#475569] hover:bg-[#f4f6f9] hover:text-[#193469] ${className}`}
    >
      複製
    </button>
  );
}

// 新系統訂單編號：有權限看「所有報名」才做成連結（點進去直接開那筆明細）；沒有就維持純文字。
// 一般點擊同分頁，Ctrl／中鍵由 <Link> 交給瀏覽器開新分頁。
function EnrollmentLinks({ ids, canLink }) {
  return ids.map((id, i) => (
    <React.Fragment key={`${id}-${i}`}>
      {i > 0 && '、'}
      {canLink ? (
        <Link
          to={`/enrollments?id=${encodeURIComponent(id)}`}
          title="到「所有報名」開啟這筆訂單明細"
          className="text-[#147d76] underline decoration-dotted underline-offset-2 hover:decoration-solid"
        >
          {id}
        </Link>
      ) : id}
    </React.Fragment>
  ));
}

function formatExpiryValue(rawVal) {
  const s = String(rawVal ?? '').trim();
  if (!s) return '—';
  if (s.startsWith('9999-12-31') || s.startsWith('9999/12/31')) return '家長加入後起算一年';
  return s;
}

export default function DetailPanel({
  details,
  loading,
  form,
  setForm,
  busy,
  onSaveEdit,
  onToggleCheck,
  onOpenInvoiceReview,
  onCopy,
  onCopyOrderLink,
  openEditSignal,
  panelRef,
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  // 跨頁連結要看使用者有沒有那一頁的權限：沒權限就不畫成連結（點進去只會看到「沒有權限」）。
  const { can } = usePermissions();
  const canLinkEnrollments = can('enrollments');
  const canLinkParents = can('customer-parents');

  // 父層要求展開某一筆的編輯表單（網址 ?order= 開進來，或點舊單號連結）。
  // 要等「那一筆」的明細載入完才動作：signal 到的時候 details 可能還是上一筆。
  // handledSignalRef 讓同一個 signal 只處理一次，之後每 10 秒的背景刷新不會把使用者收合的表單又打開。
  const detailsId = details?.id || null;
  const editSectionRef = useRef(null);
  const handledSignalRef = useRef(null);
  const scrollToEditRef = useRef(false);

  useEffect(() => {
    if (!openEditSignal || !detailsId) return;
    if (openEditSignal.id !== detailsId || handledSignalRef.current === openEditSignal) return;
    handledSignalRef.current = openEditSignal;
    scrollToEditRef.current = true;
    setEditOpen(true);
  }, [openEditSignal, detailsId]);

  // 表單渲染出來之後才捲過去（展開前它還不在畫面上）。
  useEffect(() => {
    if (!scrollToEditRef.current || !editOpen || !editSectionRef.current) return;
    scrollToEditRef.current = false;
    editSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [editOpen, detailsId, openEditSignal]);

  const sortedRecords = useMemo(() => sortLessonRecords(details?.records || []), [details?.records]);

  const primaryRecords = useMemo(() => {
    const usedOrExpired = sortedRecords.filter((r) => r.status === '已用' || r.status === '過期' || (!r.status && (r.date || r.rawDate)));
    return usedOrExpired.slice(0, 24);
  }, [sortedRecords]);

  const overflowRecords = useMemo(() => {
    const usedOrExpired = sortedRecords.filter((r) => r.status === '已用' || r.status === '過期' || (!r.status && (r.date || r.rawDate)));
    const remainingRows = sortedRecords.filter((r) => r.status === '剩餘');
    return { extraUsed: usedOrExpired.slice(24), remainingRows };
  }, [sortedRecords]);

  const rawEntries = useMemo(() => {
    const raw = details?.raw || {};
    const ordered = [];
    const seen = new Set();
    for (const key of RAW_FIELD_ORDER) {
      if (Object.hasOwn(raw, key)) {
        ordered.push([key, raw[key]]);
        seen.add(key);
      }
    }
    for (const [k, v] of Object.entries(raw)) {
      if (!seen.has(k)) ordered.push([k, v]);
    }
    return ordered;
  }, [details?.raw]);

  return (
    <aside
      ref={panelRef}
      className="lg:sticky lg:top-4 lg:self-start"
    >
      <div className="mb-2 flex items-center justify-between px-0.5">
        <div className="flex items-center gap-1.5 text-base font-bold text-[#193469]">
          <span aria-hidden="true">🕓</span>
          <h2>堂數使用紀錄</h2>
        </div>
        <span className="text-xs text-[#738094]">逐堂核對</span>
      </div>

      <div className="overflow-hidden rounded-[14px] border border-[#e8ecf0] bg-white p-4 shadow-sm lg:max-h-[calc(100dvh-110px)] lg:overflow-y-auto">
        {!details ? (
          <div className="flex flex-col items-center justify-center py-14 text-center">
            <div className="text-2xl text-[#94a3b8]">📖</div>
            <div className="mt-2 text-sm font-bold text-[#193469]">
              {loading ? '載入課程明細中…' : '沒有可顯示的課程'}
            </div>
            <div className="mt-1 text-xs text-[#738094]">
              選取左側交易後，這裡顯示逐堂紀錄。
            </div>
          </div>
        ) : (() => {
          const badge = getLightBadge(details);
          const closed = isClosedByCoach(details);
          const reasons = splitReasons(details);
          const transferDisplay = getTransferCellDisplay(details);
          const raw = details.raw || {};
          const syncEnrollmentId = details.match?.enrollment_id;
          const syncCandidates = Array.isArray(details.match?.candidates) ? details.match.candidates : [];
          const isGroupSync = !syncEnrollmentId && syncCandidates.length > 0;
          const syncOrdersText = syncEnrollmentId || syncCandidates.join('、');
          const syncIds = syncEnrollmentId ? [String(syncEnrollmentId)] : syncCandidates.map(String);
          // Excel 的「新系統訂單編號」格式不固定（可能是報名單號，也可能是外部單號 ABLEPOS:…），
          // 單看長相猜不準。只有它等於比對到的報名單號時才連 —— 那是已證實的新系統 id。
          const knownEnrollmentIds = new Set([syncEnrollmentId, ...syncCandidates].filter(Boolean).map(String));
          const newOrderLinkable = canLinkEnrollments && Boolean(details.newOrderId)
            && knownEnrollmentIds.has(String(details.newOrderId));
          const newOrderIdNode = newOrderLinkable ? (
            <Link
              to={`/enrollments?id=${encodeURIComponent(details.newOrderId)}`}
              title="到「所有報名」開啟這筆訂單明細"
              className="text-[#147d76] underline decoration-dotted underline-offset-2 hover:decoration-solid"
            >
              {details.newOrderId}
            </Link>
          ) : (details.newOrderId || '—');
          const phoneDigits = String(details.phone || '').replace(/\D/g, '');
          const issues = Array.isArray(details.issues) ? details.issues : [];
          const edits = Array.isArray(details.edits) ? details.edits : [];
          const overrides = details.overrides || {};
          const lightDotColor = closed || details.light === '紅' ? '#dc2626' : details.light === '黃' ? '#d97706' : '#16a34a';

          return (
            <div className="space-y-4 text-xs text-[#25344a]">
              {/* Status Color Banner */}
              <div
                style={{ backgroundColor: badge.bg, color: badge.color }}
                className="flex items-start justify-between gap-2 rounded-xl px-3.5 py-2.5"
              >
                <span className="shrink-0 text-xs font-bold">{badge.text}</span>
                <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
                  <span className="break-words text-right text-xs font-bold leading-snug">
                    {details.student || '—'}・舊單號 {details.oldId}
                  </span>
                  <button
                    type="button"
                    onClick={() => onCopy(String(details.oldId || ''), '舊單號')}
                    className="shrink-0 rounded bg-white px-2 py-0.5 text-[11px] font-bold text-[#193469] hover:bg-[#f4f6f9]"
                  >
                    複製
                  </button>
                  <button
                    type="button"
                    onClick={() => onCopyOrderLink(details.id)}
                    title="複製這筆訂單的連結（打開後直接顯示這筆與編輯表單）"
                    className="shrink-0 rounded bg-white px-2 py-0.5 text-[11px] font-bold text-[#193469] hover:bg-[#f4f6f9]"
                  >
                    複製連結
                  </button>
                </div>
              </div>

              {/* Reason → Suggested Action */}
              {reasons.length > 0 && (
                <div className="space-y-1 text-xs leading-5">
                  {reasons.map((r, i) => (
                    <div key={`${r}-${i}`}>
                      <strong className="font-bold text-[#193469]">{r}</strong>
                      <span className="text-[#475569]">：{suggestedActionForReason(r)}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Phone */}
              <div className="flex items-center gap-2 text-sm">
                <span className="text-[#475569]">電話：</span>
                <strong className="font-mono text-[#193469]">
                  {details.phone && canLinkParents && phoneDigits ? (
                    <Link
                      to={`/customer-parents?phone=${encodeURIComponent(phoneDigits)}`}
                      title="到「家長 & 學員關係」查這支電話"
                      className="text-[#147d76] underline decoration-dotted underline-offset-2 hover:decoration-solid"
                    >
                      {details.phone}
                    </Link>
                  ) : (details.phone || '未提供電話')}
                </strong>
                {details.phone && <CopyButton value={details.phone} label="電話" onCopy={onCopy} />}
              </div>

              {/* 3 Stat Tiles */}
              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-xl bg-[#f4f6f9] px-2 py-2.5 text-center">
                  <span className="text-xs text-[#5b6779]">購買 </span>
                  <strong className="text-base font-bold text-[#193469]">{details.total}</strong>
                </div>
                <div className="rounded-xl bg-[#f4f6f9] px-2 py-2.5 text-center">
                  <span className="text-xs text-[#5b6779]">已用 </span>
                  <strong className="text-base font-bold text-[#193469]">{details.used}</strong>
                </div>
                <div className="rounded-xl bg-[#f4f6f9] px-2 py-2.5 text-center">
                  <span className="text-xs text-[#5b6779]">剩餘 </span>
                  <strong className={`text-base font-bold ${closed ? 'text-[#c52222]' : 'text-[#193469]'}`}>
                    {details.remaining}
                  </strong>
                </div>
              </div>

              {/* Lesson Usage Records */}
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <h3 className="text-xs font-bold text-[#193469]">使用紀錄</h3>
                  {closed && (
                    <span className="rounded bg-[#fdecec] px-1.5 py-0.5 text-[10px] font-bold text-[#c52222]">
                      教練回報結案・剩餘強制 0
                    </span>
                  )}
                </div>

                {details.recordMode === 'dates_only' && (
                  <div className="mb-1.5 text-[11px] text-[#738094]">
                    來源只提供使用日期，未提供堂次或教練。
                  </div>
                )}

                {primaryRecords.length === 0 ? (
                  <div className="text-xs text-[#738094]">尚無使用紀錄</div>
                ) : (
                  <div className={`divide-y divide-[#eef1f5] ${primaryRecords.length > 8 ? 'grid grid-cols-1 gap-x-3 sm:grid-cols-2' : ''}`}>
                    {primaryRecords.map((r, i) => (
                      <div key={i} className="flex flex-wrap items-baseline gap-1.5 py-1.5 text-xs">
                        <strong className="shrink-0 font-bold text-[#193469]">第 {r.lesson ?? i + 1} 堂</strong>
                        <span className="font-mono text-[#475569]">{formatSlashDate(r.date || r.rawDate)}</span>
                        <span className="text-[#475569]">
                          {r.coach || details.coach || '—'}
                          {r.substitute ? '・代課' : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="mt-1.5 space-y-0.5 text-[11px] text-[#738094]">
                  {Number(details.expired) > 0 && <div>過期 {details.expired} 堂</div>}
                  {Number(details.remaining) > 0 && <div>尚有 {details.remaining} 堂未上</div>}
                  {closed && overflowRecords.remainingRows.length > 0 && (
                    <div>原始逐堂尚有 {overflowRecords.remainingRows.length} 筆「剩餘」列（因教練回報結案已強制歸 0，完整紀錄見下方更多資料）</div>
                  )}
                </div>
              </div>

              {/* Full Data (2-column grid with copy buttons) */}
              <div className="border-t border-[#eef1f5] pt-3">
                <h3 className="mb-2 text-xs font-bold text-[#193469]">完整資料</h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex flex-wrap items-center justify-between gap-1 border-b border-[#f1f5f9] pb-1.5">
                    <div className="min-w-0 break-all">
                      <span className="text-[#738094]">學員編號：</span>
                      <span className="font-mono text-[#25344a]">{details.studentId || '—'}</span>
                    </div>
                    <CopyButton value={details.studentId} label="學員編號" onCopy={onCopy} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1 border-b border-[#f1f5f9] pb-1.5">
                    <div className="min-w-0 break-all">
                      <span className="text-[#738094]">購買日：</span>
                      <span className="font-mono text-[#25344a]">{formatSlashDate(details.date)}</span>
                    </div>
                    <CopyButton value={formatSlashDate(details.date)} label="購買日" onCopy={onCopy} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1 border-b border-[#f1f5f9] pb-1.5">
                    <div className="min-w-0 break-words">
                      <span className="text-[#738094]">館別：</span>
                      <span className="text-[#25344a]">
                        {details.branch || '—'}
                        {details.branchFromOld ? '（依舊館別）' : ''}
                      </span>
                    </div>
                    <CopyButton value={details.branch} label="館別" onCopy={onCopy} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-1 border-b border-[#f1f5f9] pb-1.5">
                    <div className="min-w-0 break-words">
                      <span className="text-[#738094]">教練：</span>
                      <span className="text-[#25344a]">{details.coach || '—'}</span>
                    </div>
                    <CopyButton value={details.coach} label="教練" onCopy={onCopy} />
                  </div>
                  <div className="flex flex-wrap items-start justify-between gap-1 border-b border-[#f1f5f9] pb-1.5">
                    <div className="min-w-0 break-all">
                      <span className="text-[#738094]">交易編號：</span>
                      <span className="font-mono text-[#25344a]">{raw['交易編號'] || '—'}</span>
                    </div>
                    <CopyButton value={raw['交易編號']} label="交易編號" onCopy={onCopy} />
                  </div>
                  <div className="flex flex-wrap items-start justify-between gap-1 border-b border-[#f1f5f9] pb-1.5">
                    <div className="min-w-0 break-all">
                      <span className="text-[#738094]">發票號碼：</span>
                      <span className="font-mono text-[#25344a]">{raw['發票號碼'] || '—'}</span>
                    </div>
                    <CopyButton value={raw['發票號碼']} label="發票號碼" onCopy={onCopy} />
                  </div>
                  <div className="flex items-center justify-between gap-1 sm:col-span-2">
                    <div className="min-w-0 break-all">
                      <span className="text-[#738094]">新系統訂單編號（Excel）：</span>
                      <span className="font-mono text-[#25344a]">{newOrderIdNode}</span>
                    </div>
                    <CopyButton value={details.newOrderId} label="新系統訂單編號" onCopy={onCopy} />
                  </div>
                </div>

                {/* Live Sync Order Box */}
                {syncOrdersText && (
                  <div className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-[#d6e4f0] bg-[#f4f8fc] px-3 py-2">
                    <div className="min-w-0 break-all text-xs">
                      <strong className="font-bold text-[#193469]">
                        {isGroupSync ? '同發票整組訂單（同步）' : '新系統訂單編號（同步）'}
                      </strong>{' '}
                      <span className="font-mono text-[#25344a]">
                        <EnrollmentLinks ids={syncIds} canLink={canLinkEnrollments} />
                        {isGroupSync ? '；尚無法指定單筆' : ''}
                      </span>
                    </div>
                    <CopyButton value={syncOrdersText} label="新系統訂單編號（同步）" onCopy={onCopy} />
                  </div>
                )}

                {(details.match?.hiddenOrderCount > 0 || details.legacyOrderHidden) && (
                  <div className="mt-2 rounded-lg bg-[#fffbeb] px-3 py-2 text-[11px] text-[#9a6000]">
                    部分訂單不在您的場館權限範圍，請管理員協助查詢。
                  </div>
                )}

                {(details.invoiceGroup?.memberCount > 1 || details.invoiceGroup?.hiddenMemberCount > 0) && (
                  <div className="mt-2 flex items-center justify-between rounded-lg bg-[#f8fafc] px-3 py-1.5 text-[11px] text-[#475569]">
                    <span>
                      {details.invoiceGroup.hiddenMemberCount > 0
                        ? `同發票另有 ${details.invoiceGroup.hiddenMemberCount} 包在其他館別（${details.invoiceGroup.statusLabel}）`
                        : `同發票共 ${details.invoiceGroup.memberCount} 包（${details.invoiceGroup.statusLabel}）`}
                    </span>
                    <button
                      type="button"
                      onClick={() => onOpenInvoiceReview(details.id)}
                      className="font-semibold text-[#147d76] hover:underline"
                    >
                      核對發票
                    </button>
                  </div>
                )}
              </div>

              {/* Collapsible 更多資料 (7 subsections) */}
              <div className="border-t border-[#eef1f5] pt-3">
                <button
                  type="button"
                  onClick={() => setMoreOpen((v) => !v)}
                  aria-expanded={moreOpen}
                  className="flex items-center gap-1.5 text-xs font-bold text-[#5b6779] hover:text-[#193469]"
                >
                  <span>{moreOpen ? '▾' : '▸'}</span>
                  <span>更多資料</span>
                </button>

                {moreOpen && (
                  <div className="mt-3 space-y-3">
                    {/* 1. 其餘使用紀錄（超過 24 行與全部逐堂明細含剩餘／過期／代課） */}
                    {(overflowRecords.extraUsed.length > 0 || overflowRecords.remainingRows.length > 0) && (
                      <div className="rounded-xl border border-[#e2e8f0] bg-[#f8fafc] p-3">
                        <div className="font-bold text-[#193469]">其餘使用紀錄（共 {sortedRecords.length} 筆逐堂列）</div>
                        <div className="mt-1.5 max-h-48 space-y-1 overflow-y-auto text-[11px]">
                          {overflowRecords.extraUsed.map((r, idx) => (
                            <div key={`eu-${idx}`} className="flex flex-wrap gap-1.5 border-b border-[#eef1f5] pb-1">
                              <span className="font-semibold">第 {r.lesson ?? idx + 25} 堂</span>
                              <span className="font-mono">{formatSlashDate(r.date || r.rawDate)}</span>
                              <span>{r.coach || details.coach || '—'}{r.substitute ? '・代課' : ''}</span>
                              <span className="text-[#738094]">({r.status || '已用'})</span>
                            </div>
                          ))}
                          {overflowRecords.remainingRows.map((r, idx) => (
                            <div key={`rem-${idx}`} className="flex flex-wrap gap-1.5 border-b border-[#eef1f5] pb-1 text-[#5b6779]">
                              <span className="font-semibold">第 {r.lesson ?? idx + 1} 堂</span>
                              <span>{r.rawDate === '9999-09-09' || r.rawDate === '尚無' || !r.date ? '尚未上課' : formatSlashDate(r.date)}</span>
                              <span>{r.coach || details.coach || '—'}{r.substitute ? '・代課' : ''}</span>
                              <span className="rounded bg-white px-1 ring-1 ring-[#e2e8f0]">剩餘</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* 2. 來源匯入狀態 */}
                    <div className="rounded-xl border border-[#cce3dc] bg-[#f4fbf8] p-3">
                      <div className="font-bold text-[#193469]">來源匯入狀態</div>
                      <div className="mt-1.5">
                        <span className="inline-block rounded bg-white px-2 py-0.5 text-[11px] font-semibold text-[#25344a] ring-1 ring-[#d6dde6]">
                          {details.status || '未標示'}
                        </span>
                      </div>
                      <p className="mt-1.5 leading-5 text-[#475569]">{getSourceImportStatusHint(details.status)}</p>
                      {(details.holdReason || raw['保留原因']) && (
                        <div className="mt-1.5 text-[11px] text-[#5b6779]">
                          保留原因：{details.holdReason || raw['保留原因']}
                        </div>
                      )}
                    </div>

                    {/* 3. 舊系統現況 */}
                    <div className="rounded-xl border border-[#e2e8f0] bg-white p-3">
                      <div className="font-bold text-[#193469]">舊系統現況</div>
                      <div className="mt-1 text-[#475569]">{raw['舊系統現況'] || '—'}</div>
                      <div className="mt-2 divide-y divide-[#eef1f5] text-[11px]">
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">分流</span>
                          <span className="text-right text-[#25344a]">{raw['分流'] || '—'}</span>
                        </div>
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">分流細項</span>
                          <span className="text-right text-[#25344a]">{raw['分流細項'] || '—'}</span>
                        </div>
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">卡關原因</span>
                          <span className="text-right text-[#25344a]">{raw['卡關原因'] || '—'}</span>
                        </div>
                      </div>
                    </div>

                    {/* 4. 建檔狀態 */}
                    <div className="rounded-xl border border-[#f2e2b8] bg-[#fffcf4] p-3">
                      <div className="flex items-center gap-1.5 font-bold text-[#193469]">
                        <span>建檔狀態</span>
                        <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: lightDotColor }} />
                      </div>
                      <div className="mt-1 text-[#475569]">
                        {details.reason || (details.light === '綠' ? '可直接建檔' : details.status || '—')}
                      </div>
                      <div className="mt-2 divide-y divide-[#f2e8cf] text-[11px]">
                        {[
                          ['交易編號', raw['交易編號']],
                          ['發票號碼', raw['發票號碼']],
                          ['發票對應', raw['發票對應']],
                          ['雅正帳號', raw['雅正帳號']],
                        ].map(([label, val]) => (
                          <div key={label} className="flex items-center justify-between gap-2 py-1.5">
                            <span className="shrink-0 text-[#738094]">{label}</span>
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="break-all text-right font-mono text-[#25344a]">{val || '—'}</span>
                              <CopyButton value={val} label={label} onCopy={onCopy} />
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* 5. 匯入後回填及同步 */}
                    <div className="rounded-xl border border-[#d6e4f0] bg-[#f8fbff] p-3">
                      <div className="font-bold text-[#193469]">匯入後回填及同步</div>
                      <div className="mt-1 font-semibold" style={{ color: transferDisplay.color }}>
                        {transferDisplay.text}（{SYNC_LABELS[details.match?.result] || '未轉移'}）
                      </div>
                      {syncOrdersText && (
                        <div className="mt-2 flex items-center justify-between gap-2 rounded bg-white px-2.5 py-1.5 ring-1 ring-[#d6e4f0]">
                          <span className="break-all font-mono text-[11px]">
                            {isGroupSync ? '同發票整組訂單（同步）' : '新系統訂單編號（同步）'}{' '}
                            <EnrollmentLinks ids={syncIds} canLink={canLinkEnrollments} />
                          </span>
                          <CopyButton value={syncOrdersText} label="新系統訂單編號（同步）" onCopy={onCopy} />
                        </div>
                      )}
                      <div className="mt-1.5 text-[11px] text-[#738094]">
                        空白欄位顯示「—」，不推定已轉入或已認領。
                      </div>
                      <div className="mt-2 divide-y divide-[#e2ecf5] text-[11px]">
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">匯入結果</span>
                          <span>{details.importResult || raw['匯入結果'] || '—'}</span>
                        </div>
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">新系統單號</span>
                          <span className="font-mono">{newOrderIdNode}</span>
                        </div>
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">家長帳號</span>
                          <span className="font-mono">{details.account || raw['家長帳號'] || '—'}</span>
                        </div>
                        <div className="flex justify-between gap-2 py-1">
                          <span className="text-[#738094]">新系統到期日</span>
                          <span>{formatExpiryValue(raw['新系統到期日'])}</span>
                        </div>
                      </div>
                    </div>

                    {/* 6. 資料待核對 */}
                    <div className="rounded-xl border border-[#e2e8f0] bg-white p-3">
                      <div className="font-bold text-[#193469]">資料待核對</div>
                      {issues.length === 0 ? (
                        <div className="mt-1 text-[11px] text-[#738094]">無待核對提示</div>
                      ) : (
                        <ul className="mt-1.5 list-disc space-y-1 pl-4 text-[11px] text-[#8b6023]">
                          {issues.map((issue, idx) => <li key={idx}>{String(issue)}</li>)}
                        </ul>
                      )}
                    </div>

                    {/* 7. 全部原始欄位（41） */}
                    <div className="rounded-xl border border-[#e2e8f0] bg-white p-3">
                      <button
                        type="button"
                        onClick={() => setRawOpen((v) => !v)}
                        aria-expanded={rawOpen}
                        className="flex w-full items-center justify-between font-bold text-[#193469]"
                      >
                        <span>{rawOpen ? '▾' : '▸'} 全部原始欄位（{rawEntries.length}）</span>
                      </button>
                      {rawOpen && (
                        <div className="mt-2 divide-y divide-[#eef1f5] text-[11px]">
                          {rawEntries.map(([k, v]) => (
                            <div key={k} className="flex items-start justify-between gap-2 py-1.5">
                              <span className="shrink-0 text-[#738094]">{k}</span>
                              <div className="flex min-w-0 items-start gap-1.5">
                                <span className="whitespace-pre-wrap break-all text-right text-[#25344a]">
                                  {v === null || v === undefined || String(v) === '' ? '—' : String(v)}
                                </span>
                                <CopyButton value={v} label={k} onCopy={onCopy} />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="text-[11px] text-[#738094]">
                      來源：剩餘堂數，第 {details.sourceRow ?? '—'} 列。日期照原檔顯示，未轉換時區。
                    </div>
                  </div>
                )}
              </div>

              {/* Counter Operations Form (Task Item 3 — preserved without obscuring GPT view) */}
              <div ref={editSectionRef} className="scroll-mt-2 rounded-xl border border-[#d6dde6] bg-[#f8fafc] p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#193469]">櫃台核對與操作</span>
                  <button
                    type="button"
                    onClick={() => setEditOpen((v) => !v)}
                    aria-expanded={editOpen}
                    className="rounded border border-[#d6dde6] bg-white px-2 py-0.5 text-[11px] font-semibold text-[#193469] hover:bg-[#eef2f6]"
                  >
                    {editOpen ? '收合編輯表單' : '展開編輯表單'}
                  </button>
                </div>

                {/* Checked Toggle */}
                <label className="mt-2.5 flex cursor-pointer items-start gap-2 rounded-lg border border-[#e2e8f0] bg-white px-2.5 py-2 text-xs">
                  <input
                    type="checkbox"
                    checked={Boolean(details.sync?.checked)}
                    disabled={busy}
                    onChange={(e) => onToggleCheck(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-[#cbd5e1] text-[#147d76] focus:ring-[#147d76]"
                  />
                  <div className="min-w-0">
                    <div className="font-semibold text-[#193469]">櫃台已核對</div>
                    {details.sync?.checked_at && (
                      <div className="mt-0.5 text-[11px] text-[#738094]">
                        {details.sync.checked_by_label || '櫃台'}・{formatTaiwanLocaleFull(details.sync.checked_at)}
                      </div>
                    )}
                  </div>
                </label>

                {/* Editable 6-field form */}
                {editOpen && (
                  <div className="mt-3 space-y-3 border-t border-[#e2e8f0] pt-3">
                    <form onSubmit={onSaveEdit} className="space-y-2.5">
                      {Object.entries(COUNTER_EDIT_FIELDS).map(([key, label]) => (
                        <label key={key} className="block text-xs">
                          <div className="mb-1 flex items-center justify-between text-[#475569]">
                            <span className="font-medium">{label}</span>
                            {Object.hasOwn(overrides, key) && (
                              <span className="text-[10px] font-semibold text-[#147d76]">櫃台已修改</span>
                            )}
                          </div>
                          <input
                            type={key === 'remaining' ? 'number' : 'text'}
                            min={key === 'remaining' ? '0' : undefined}
                            required={key === 'remaining'}
                            value={form[key] ?? ''}
                            onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                            className="w-full rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs text-[#25344a] focus:border-[#147d76] focus:outline-none"
                          />
                        </label>
                      ))}
                      <button
                        type="submit"
                        disabled={busy}
                        className="w-full rounded-lg bg-[#193469] px-3 py-2 text-xs font-bold text-white hover:bg-[#132952] disabled:opacity-50"
                      >
                        {busy ? '儲存中…' : '儲存修改'}
                      </button>
                    </form>

                    {/* Audit Trail */}
                    <div className="border-t border-[#e2e8f0] pt-2.5">
                      <div className="text-[11px] font-bold text-[#5b6779]">修改紀錄（{edits.length}）</div>
                      {edits.length === 0 ? (
                        <div className="mt-1 text-[11px] text-[#94a3b8]">尚無修改</div>
                      ) : (
                        <div className="mt-1.5 space-y-2">
                          {edits.map((e, i) => (
                            <div key={i} className="rounded-lg border border-[#e2e8f0] bg-white p-2 text-[11px]">
                              <div className="font-semibold text-[#193469]">
                                {e.actor_label || e.actor_id}・{formatTaiwanLocaleFull(e.changed_at)}
                              </div>
                              {Object.keys(e.after_data || {}).map((k) => (
                                <div key={k} className="mt-0.5 text-[#475569]">
                                  {COUNTER_EDIT_FIELDS[k] || k}：{String(e.before_data?.[k] ?? '—')} → {String(e.after_data?.[k] ?? '—')}
                                </div>
                              ))}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })()}
      </div>
    </aside>
  );
}
