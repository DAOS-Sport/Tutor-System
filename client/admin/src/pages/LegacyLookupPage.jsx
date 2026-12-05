import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useHref, useLocation, useSearchParams } from 'react-router-dom';
import { http } from '../api/client';
import { useAuth } from '../context/AuthContext';
import ImportPanel from './legacyLookup/ImportPanel';
import CoachCombobox from './legacyLookup/CoachCombobox';
import DetailPanel from './legacyLookup/DetailPanel';
import {
  InvoiceReviewModal,
  LookupGuideModal,
  ManualViewerModal,
  SourceReconciliationModal,
} from './legacyLookup/LookupModals';
import TransactionTable from './legacyLookup/TransactionTable';
import {
  COUNTER_EDIT_FIELDS,
  formatTaiwanDateTime,
  shouldResetForm,
  mergeFormDraft,
} from './legacyLookup/constants';

// 網址參數：?order=<課程包 id>，例如 course-606。
const ORDER_PARAM = 'order';
// ?orderNo=<值>：從別的頁面跳過來查單（報名明細、對帳頁、上課紀錄）。?order= 優先於它。
const ORDER_NO_PARAM = 'orderNo';

function errorMessage(e) {
  return e?.response?.data?.error || '操作失敗，請稍後再試';
}

function initialForm(pkg) {
  return Object.fromEntries(
    Object.keys(COUNTER_EDIT_FIELDS).map((key) => [key, pkg?.[key] ?? (key === 'remaining' ? 0 : '')])
  );
}

const EMPTY_DRAFT = {
  name: '',
  phone: '',
  orderNo: '',
  invoice: '',
  branch: '',
  remainingOnly: false,
};

export default function LegacyLookupPage() {
  const { isAdmin } = useAuth();

  // 網址 ?order=<課程包 id>：打開頁面就選取那筆、載入明細，並展開「櫃台核對與操作」的編輯表單。
  // 只在第一次載入時讀；之後由頁內選取回寫網址，不反過來驅動選取。
  const [searchParams, setSearchParams] = useSearchParams();
  const { pathname } = useLocation();
  const pageHref = useHref(pathname);
  // 放 ref：refresh 的依賴不能跟著網址變，否則每次回寫網址都會重打一輪查詢。
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;
  // 連結指定的課程包：它不在目前這頁時也要留著，否則輪詢會把右側換回第一筆。
  // 使用者自己選了別筆、或改了查詢條件就解除。
  const pinnedIdRef = useRef((searchParams.get(ORDER_PARAM) || '').trim() || null);
  // ?orderNo=：帶進「單號」搜尋條件並執行搜尋；結果只有一筆命中時當成連結直接開那一筆。只讀第一次。
  const initialOrderNoRef = useRef(pinnedIdRef.current ? '' : (searchParams.get(ORDER_NO_PARAM) || '').trim());
  const autoOpenOrderNoRef = useRef(initialOrderNoRef.current || null);
  // 要求 DetailPanel 展開編輯表單。每次換新物件，同一筆再點一次也會重新展開並捲過去。
  const [openEditSignal, setOpenEditSignal] = useState(
    () => (pinnedIdRef.current ? { id: pinnedIdRef.current, seq: 1 } : null)
  );
  const [summaryData, setSummaryData] = useState(null);
  const [searchResult, setSearchResult] = useState(null);
  const [details, setDetails] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Draft fields: applied when clicking 查詢 or pressing Enter (§2)
  const [draft, setDraft] = useState(() => ({ ...EMPTY_DRAFT, orderNo: initialOrderNoRef.current }));
  const [applied, setApplied] = useState(() => ({ ...EMPTY_DRAFT, orderNo: initialOrderNoRef.current }));

  // Immediate filters (§2): coach combobox option, light, status, transfer, sort
  const [coach, setCoach] = useState('');
  const [lightFilter, setLightFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [transferFilter, setTransferFilter] = useState('');
  const [sortOrder, setSortOrder] = useState('newest');
  const [page, setPage] = useState(1);

  const [form, setForm] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncState, setSyncState] = useState('idle'); // idle | syncing | error
  const [toast, setToast] = useState('');

  // Modals
  const [sourceModalOpen, setSourceModalOpen] = useState(false);
  const [guideModalOpen, setGuideModalOpen] = useState(false);
  const [manualModalOpen, setManualModalOpen] = useState(false);
  const [invoiceModal, setInvoiceModal] = useState({ open: false, loading: false, error: '', data: null });

  const generation = useRef(0);
  const detailGen = useRef(0);
  const selectedIdRef = useRef(null);
  const formOwnerRef = useRef(null);
  const formBaseRef = useRef(null);
  const toastTimerRef = useRef(null);
  const nameInputRef = useRef(null);
  const detailPanelRef = useRef(null);

  const showToast = useCallback((msg) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(''), 2200);
  }, []);

  const copyText = useCallback(async (text, label) => {
    try {
      await navigator.clipboard.writeText(String(text || ''));
      showToast(`已複製${label}。`);
    } catch {
      showToast('無法複製到剪貼簿。');
    }
  }, [showToast]);

  // 這一筆的網址（含網站子路徑 /admin）。表格連結用相對路徑，複製用完整網址。
  const orderHref = useCallback(
    (id) => `${pageHref}?${ORDER_PARAM}=${encodeURIComponent(id)}`,
    [pageHref]
  );
  const copyOrderLink = useCallback((id) => {
    copyText(new URL(orderHref(id), window.location.origin).href, '訂單連結');
  }, [copyText, orderHref]);

  // 改網址參數：replace（不增加歷史紀錄），沒提到的 query 參數原樣保留。值為空＝移除該參數。
  const patchUrlParams = useCallback((patch) => {
    const current = searchParamsRef.current;
    const changed = Object.entries(patch).some(([key, value]) => (current.get(key) || null) !== (value || null));
    if (!changed) return;
    setSearchParamsRef.current((prev) => {
      const next = new URLSearchParams(prev);
      for (const [key, value] of Object.entries(patch)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      return next;
    }, { replace: true });
  }, []);

  // 把目前選取的課程包寫進網址（同時拿掉 orderNo：已經指到特定一筆了）。
  // id 為空＝移除 order，避免網址指著一筆、畫面卻顯示另一筆。
  const syncOrderParam = useCallback((id) => {
    patchUrlParams(id ? { [ORDER_PARAM]: id, [ORDER_NO_PARAM]: null } : { [ORDER_PARAM]: null });
  }, [patchUrlParams]);

  // 回傳 false 只代表「這次載入失敗」；被較新的請求取代的舊回應不算失敗。
  const loadDetail = useCallback(async (id, { preserveForm = false, background = false } = {}) => {
    if (!id) {
      // 清掉選取時一併作廢在途的明細請求，並解除表單綁定的課程包，晚到的回應不得回填或被儲存
      detailGen.current++;
      selectedIdRef.current = null;
      formOwnerRef.current = null;
      formBaseRef.current = null;
      setDetails(null);
      setDetailLoading(false);
      return true;
    }
    const gen = ++detailGen.current;
    selectedIdRef.current = id;
    if (!background) setDetailLoading(true);
    try {
      const r = await http.get(`/legacy-lookup/${encodeURIComponent(id)}`, { skipAuthRedirect: background });
      if (gen !== detailGen.current) return true;
      const nextBase = initialForm(r.data);
      if (shouldResetForm({ preserveForm, formOwnerId: formOwnerRef.current, responseId: r.data.id })) {
        setForm(nextBase);
        formOwnerRef.current = r.data.id;
      } else {
        const prevBase = formBaseRef.current;
        setForm((f) => mergeFormDraft(f, prevBase, nextBase));
      }
      formBaseRef.current = nextBase;
      setDetails(r.data);
      setError('');
      return true;
    } catch (e) {
      if (gen !== detailGen.current) return true;
      if (!background) setError(errorMessage(e));
      return false;
    } finally {
      if (gen === detailGen.current) setDetailLoading(false);
    }
  }, []);

  const refresh = useCallback(async (background = false) => {
    const current = ++generation.current;
    setSyncState('syncing');
    try {
      const params = {
        name: applied.name || undefined,
        phone: applied.phone || undefined,
        orderNo: applied.orderNo || undefined,
        invoice: applied.invoice || undefined,
        coach: coach || undefined,
        branch: applied.branch || undefined,
        light: lightFilter || undefined,
        status: statusFilter || undefined,
        transfer: transferFilter || undefined,
        remaining: applied.remainingOnly ? '1' : undefined,
        sort: sortOrder,
        page,
      };
      const [sumRes, searchRes] = await Promise.all([
        http.get('/legacy-lookup/summary', { skipAuthRedirect: background }),
        http.get('/legacy-lookup/search', { skipAuthRedirect: background, params }),
      ]);
      if (current !== generation.current) return;
      setSummaryData(sumRes.data);
      setSearchResult(searchRes.data);
      setError('');
      setSyncState('idle');

      const pageItems = Array.isArray(searchRes.data?.items) ? searchRes.data.items : [];
      const curId = selectedIdRef.current;
      const stillOnPage = curId && pageItems.some((item) => item.id === curId);

      // ?orderNo= 開進來：第一次拿到搜尋結果時判斷一次 —— 剛好只有一筆命中就當成連結直接開那一筆
      // （鎖定＋展開編輯表單，同 ?order=）；多筆就停在列表。使用者在結果回來前改了單號條件就不套用。
      const autoOpenNo = autoOpenOrderNoRef.current;
      if (autoOpenNo) {
        autoOpenOrderNoRef.current = null;
        const hits = pageItems.filter((item) => item.filterMatched);
        if (!pinnedIdRef.current && applied.orderNo === autoOpenNo && searchRes.data?.matchedTotal === 1 && hits.length === 1) {
          const hitId = hits[0].id;
          pinnedIdRef.current = hitId;
          setOpenEditSignal((prev) => ({ id: hitId, seq: (prev?.seq || 0) + 1 }));
          syncOrderParam(hitId);
        }
      }
      const pinnedId = pinnedIdRef.current;

      if (pinnedId) {
        // 網址指定的課程包：不在目前這頁也留著。只有第一次（前景）載入失敗才放棄鎖定，
        // 輪詢時偶發的失敗不該讓右側被換成別筆。失敗時錯誤照一般的明細錯誤顯示在頁面上方。
        const firstLoad = curId !== pinnedId;
        const ok = await loadDetail(pinnedId, { preserveForm: !firstLoad, background: !firstLoad });
        if (!ok && firstLoad && pinnedIdRef.current === pinnedId) pinnedIdRef.current = null;
      } else if (pageItems.length === 0) {
        syncOrderParam(null);
        await loadDetail(null);
      } else if (stillOnPage) {
        await loadDetail(curId, { preserveForm: true, background: true });
      } else {
        // 自動換成第一筆（不是使用者選的）：網址上的 order 已經不是畫面上這一筆，拿掉。
        syncOrderParam(null);
        await loadDetail(pageItems[0].id, { preserveForm: false, background });
      }
    } catch (e) {
      if (current !== generation.current) return;
      setSyncState('error');
      if (!background) setError(errorMessage(e));
    }
  }, [applied, coach, lightFilter, statusFilter, transferFilter, sortOrder, page, loadDetail, syncOrderParam]);

  // 改了查詢條件（含換頁、排序）就解除連結指定的鎖定，回到「選不到就換成第一筆」的一般行為。
  // 必須宣告在下面那個 refresh 的 effect 之前：同一次提交裡 effect 依宣告順序執行，
  // 鎖定要先解除，refresh 才不會又把它撈回來。
  const filterKey = JSON.stringify([applied, coach, lightFilter, statusFilter, transferFilter, sortOrder, page]);
  const filterKeyRef = useRef(filterKey);
  useEffect(() => {
    if (filterKeyRef.current === filterKey) return;
    filterKeyRef.current = filterKey;
    pinnedIdRef.current = null;
  }, [filterKey]);

  useEffect(() => {
    refresh(false);
    const timer = setInterval(() => refresh(true), 10000);
    return () => {
      clearInterval(timer);
      generation.current++;
    };
  }, [refresh]);

  useEffect(() => {
    function onKeyDown(e) {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = String(document.activeElement?.tagName || '').toLowerCase();
      if (['input', 'textarea', 'select'].includes(tag) || document.activeElement?.isContentEditable) return;
      e.preventDefault();
      nameInputRef.current?.focus();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  function handleSearchSubmit(e) {
    e.preventDefault();
    setApplied({ ...draft });
    setPage(1);
    // 使用者自己查了：網址上帶進來的 orderNo 不再代表目前的搜尋條件。
    patchUrlParams({ [ORDER_NO_PARAM]: null });
  }

  function handleReset() {
    setDraft(EMPTY_DRAFT);
    setApplied(EMPTY_DRAFT);
    patchUrlParams({ [ORDER_NO_PARAM]: null });
    setCoach('');
    setLightFilter('');
    setStatusFilter('');
    setTransferFilter('');
    setSortOrder('newest');
    setPage(1);
  }

  // openEdit：點舊單號連結才展開編輯表單；單純點列只選取。
  function handleSelectRow(id, { openEdit = false } = {}) {
    // 使用者自己選了一筆：不再鎖定連結指定的那筆。
    pinnedIdRef.current = null;
    setOpenEditSignal(openEdit ? (prev) => ({ id, seq: (prev?.seq || 0) + 1 }) : null);
    syncOrderParam(id);
    loadDetail(id, { preserveForm: false, background: false });
    // 要展開表單時由 DetailPanel 負責捲到表單，這裡不先捲到面板頂端（兩段捲動會打架）。
    if (!openEdit && typeof window !== 'undefined' && window.innerWidth <= 900 && detailPanelRef.current) {
      detailPanelRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  async function handleOpenInvoiceReview(packageId) {
    setInvoiceModal({ open: true, loading: true, error: '', data: null });
    try {
      const r = await http.get(`/legacy-lookup/${encodeURIComponent(packageId)}/invoice-review`);
      setInvoiceModal({ open: true, loading: false, error: '', data: r.data });
    } catch (e) {
      setInvoiceModal({ open: true, loading: false, error: errorMessage(e), data: null });
    }
  }

  async function handleSaveEdit(e) {
    e.preventDefault();
    if (!details) return;
    setBusy(true);
    try {
      const body = {};
      for (const key of Object.keys(COUNTER_EDIT_FIELDS)) {
        const val = key === 'remaining' ? Number(form[key]) : String(form[key] ?? '');
        const orig = details[key] ?? (key === 'remaining' ? 0 : '');
        if (val !== orig) body[key] = val;
      }
      if (Object.keys(body).length) {
        await http.patch(`/legacy-lookup/${encodeURIComponent(details.id)}`, body);
        showToast('已儲存櫃台修改。');
      }
      await loadDetail(details.id, { preserveForm: false, background: false });
      await refresh(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleCheck(checked) {
    if (!details) return;
    const targetId = details.id;
    const prevSync = details.sync;
    setDetails((old) => (old?.id === targetId ? { ...old, sync: { ...(old.sync || {}), checked } } : old));
    setBusy(true);
    try {
      await http.put(`/legacy-lookup/${encodeURIComponent(targetId)}/check`, { checked });
      showToast(checked ? '已標記櫃台已核對。' : '已取消櫃台核對標記。');
      await refresh(true);
    } catch (err) {
      setDetails((old) => (old?.id === targetId ? { ...old, sync: prevSync } : old));
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const syncInfo = searchResult?.syncInfo || summaryData?.syncInfo || null;
  const syncHintText = syncState === 'syncing'
    ? '正在更新發票核對…'
    : syncState === 'error'
      ? '自動更新暫時失敗…'
      : syncInfo
        ? `已收 ${syncInfo.receivedOrders} 筆新系統訂單・最後核對 ${formatTaiwanDateTime(syncInfo.checkedAt)}（台灣時間）・全量快照完整`
        : '每 10 秒自動核對';

  return (
    <div className="-m-4 flex min-h-[calc(100dvh-64px)] flex-col bg-[#f4f6f9] text-[#25344a] md:-m-6">
      {/* Top GPT-style Header */}
      <header className="border-b border-[#e8ecf0] bg-white">
        <div className="mx-auto flex max-w-[1720px] flex-wrap items-center justify-between gap-3 px-3 py-2.5 md:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#193469] text-white shadow-sm">
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                  <path d="M4 17L10 11L14 15L20 7" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M16 7H20V11" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <div className="min-w-0 leading-tight">
                <div className="truncate text-sm font-bold text-[#193469] md:text-base">家教舊系統資料反查</div>
                <div className="text-[10px] font-semibold tracking-wider text-[#738094]">LEGACY COURSE LOOKUP</div>
              </div>
            </div>

            <div className="hidden h-7 w-px bg-[#e8ecf0] sm:block" />

            <div className="hidden items-center gap-1.5 border-b-2 border-[#147d76] pb-1 pt-0.5 text-sm font-bold text-[#147d76] sm:inline-flex">
              <span aria-hidden="true">📖</span>
              <span>櫃台查詢</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <span className="sr-only" role="status" aria-live="polite">{syncHintText}</span>
            <a
              href="/admin/"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs font-medium text-[#25344a] hover:bg-[#f4f6f9]"
            >
              <span aria-hidden="true">↗</span>
              <span>家教系統</span>
            </a>
            <button
              type="button"
              onClick={() => setManualModalOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs font-medium text-[#25344a] hover:bg-[#f4f6f9]"
            >
              <span aria-hidden="true">📖</span>
              <span>教學手冊</span>
            </button>
            <button
              type="button"
              onClick={() => refresh(false)}
              title={syncHintText}
              className="inline-flex items-center gap-1 rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs font-medium text-[#25344a] hover:bg-[#f4f6f9]"
            >
              <span>{syncState === 'syncing' ? '更新中…' : '更新核對'}</span>
            </button>
            <button
              type="button"
              onClick={() => setGuideModalOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#d6dde6] bg-white px-2.5 py-1.5 text-xs font-medium text-[#25344a] hover:bg-[#f4f6f9]"
            >
              <span aria-hidden="true">?</span>
              <span>查詢說明</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <div className="mx-auto w-full max-w-[1720px] flex-1 space-y-4 px-3 py-4 md:px-5">
        {error && (
          <div role="alert" className="rounded-xl border border-[#fecaca] bg-[#fef2f2] px-4 py-3 text-sm text-[#b91c1c]">
            {error}
          </div>
        )}

        {summaryData?.imported === false && (
          <p role="status" className="rounded-lg border border-[#e8ecf0] bg-white px-4 py-3 text-sm">尚未匯入</p>
        )}
        {isAdmin && <ImportPanel onImported={() => refresh(false)} />}

        {/* Query Panel (§2) */}
        <section className="rounded-[14px] border border-[#e8ecf0] bg-white p-4 shadow-sm">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="text-[11px] font-bold tracking-wider text-[#147d76]">LEGACY COURSE LOOKUP</div>
              <h1 className="mt-0.5 text-xl font-bold text-[#193469] md:text-2xl">家教舊系統資料反查</h1>
              <p className="mt-1 text-xs text-[#738094]">反查舊系統課程，核對每一筆交易與每一堂使用紀錄。</p>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[#cce9dc] bg-[#edf9f3] px-3 py-1 text-xs font-semibold text-[#147d76]">
              <span className="inline-block h-2 w-2 rounded-full bg-[#16a34a]" />
              <span>雲端資料庫</span>
            </span>
          </div>

          <form onSubmit={handleSearchSubmit} className="mt-4">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_1fr_1.15fr_1fr_1.1fr_1fr_auto] lg:items-end">
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-[#475569]">姓名</span>
                <input
                  ref={nameInputRef}
                  type="text"
                  aria-label="姓名"
                  placeholder="輸入姓名"
                  value={draft.name}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  className="w-full rounded-lg border border-[#d6dde6] bg-white px-3 py-2 text-sm text-[#25344a] placeholder-[#94a3b8] focus:border-[#147d76] focus:outline-none focus:ring-2 focus:ring-[#147d76]/15"
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-[#475569]">電話</span>
                <input
                  type="text"
                  aria-label="電話"
                  placeholder="輸入電話"
                  value={draft.phone}
                  onChange={(e) => setDraft((d) => ({ ...d, phone: e.target.value }))}
                  className="w-full rounded-lg border border-[#d6dde6] bg-white px-3 py-2 text-sm text-[#25344a] placeholder-[#94a3b8] focus:border-[#147d76] focus:outline-none focus:ring-2 focus:ring-[#147d76]/15"
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-[#475569]">單號</span>
                <input
                  type="text"
                  aria-label="單號"
                  placeholder="舊單、交易或新單號"
                  value={draft.orderNo}
                  onChange={(e) => setDraft((d) => ({ ...d, orderNo: e.target.value }))}
                  className="w-full rounded-lg border border-[#d6dde6] bg-white px-3 py-2 text-sm text-[#25344a] placeholder-[#94a3b8] focus:border-[#147d76] focus:outline-none focus:ring-2 focus:ring-[#147d76]/15"
                />
              </label>

              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-[#475569]">發票號碼</span>
                <input
                  type="text"
                  aria-label="發票號碼"
                  placeholder="輸入發票號碼"
                  value={draft.invoice}
                  onChange={(e) => setDraft((d) => ({ ...d, invoice: e.target.value }))}
                  className="w-full rounded-lg border border-[#d6dde6] bg-white px-3 py-2 text-sm text-[#25344a] placeholder-[#94a3b8] focus:border-[#147d76] focus:outline-none focus:ring-2 focus:ring-[#147d76]/15"
                />
              </label>

              <div className="block">
                <span className="mb-1 block text-xs font-semibold text-[#475569]">教練</span>
                <CoachCombobox
                  coachOptions={summaryData?.coachOptions || []}
                  value={coach}
                  onSelect={(nextCoach) => {
                    setCoach(nextCoach);
                    setPage(1);
                  }}
                />
              </div>

              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-[#475569]">館別</span>
                <select
                  aria-label="館別"
                  value={draft.branch}
                  onChange={(e) => setDraft((d) => ({ ...d, branch: e.target.value }))}
                  className="w-full rounded-lg border border-[#d6dde6] bg-white px-3 py-2 text-sm text-[#25344a] focus:border-[#147d76] focus:outline-none focus:ring-2 focus:ring-[#147d76]/15"
                >
                  <option value="">全部館別</option>
                  {(summaryData?.branches || []).map((b) => (
                    <option key={b} value={b}>{b}</option>
                  ))}
                  {summaryData?.hasUnassignedBranch && <option value="__empty__">未填</option>}
                </select>
              </label>

              <button
                type="submit"
                className="col-span-2 inline-flex h-[38px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#193469] px-5 text-sm font-bold text-white shadow-sm transition hover:bg-[#132952] lg:col-span-1 lg:w-auto"
              >
                <span aria-hidden="true">🔍</span>
                <span>查詢</span>
              </button>
            </div>

            <div className="mt-3 flex w-full flex-wrap items-center justify-between gap-2 text-xs text-[#5b6779] md:w-auto">
              <div className="flex w-full flex-wrap items-center gap-4 md:w-auto">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[#25344a]">
                  <input
                    type="checkbox"
                    checked={draft.remainingOnly}
                    onChange={(e) => setDraft((d) => ({ ...d, remainingOnly: e.target.checked }))}
                    className="h-4 w-4 rounded border-[#cbd5e1] text-[#147d76] focus:ring-[#147d76]"
                  />
                  <span>只看還有剩餘</span>
                </label>
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex items-center gap-1 text-[#5b6779] hover:text-[#193469]"
                >
                  <span aria-hidden="true">↺</span>
                  <span>重設條件</span>
                </button>
              </div>
              <div className="text-[11px] text-[#738094]">
                ⓘ 電話查不到時，可改用學員姓名搜尋。
              </div>
            </div>
          </form>
        </section>

        {/* Main 7fr : 3fr Split */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(290px,3fr)]">
          <div className="min-w-0">
            <TransactionTable
              searchResult={searchResult}
              summaryData={summaryData}
              selectedId={details?.id || null}
              lightFilter={lightFilter}
              statusFilter={statusFilter}
              transferFilter={transferFilter}
              sortOrder={sortOrder}
              onSelectLight={(next) => { setLightFilter(next); setPage(1); }}
              onSelectStatus={(next) => { setStatusFilter(next); setPage(1); }}
              onSelectTransfer={(next) => { setTransferFilter(next); setPage(1); }}
              onToggleSort={() => { setSortOrder((s) => (s === 'newest' ? 'oldest' : 'newest')); setPage(1); }}
              onOpenSourceModal={() => setSourceModalOpen(true)}
              onOpenInvoiceReview={handleOpenInvoiceReview}
              onSelectRow={handleSelectRow}
              orderHref={orderHref}
              onChangePage={(nextPage) => setPage(nextPage)}
              onReset={handleReset}
              onCopy={copyText}
            />
          </div>

          <DetailPanel
            details={details}
            loading={detailLoading}
            form={form}
            setForm={setForm}
            busy={busy}
            onSaveEdit={handleSaveEdit}
            onToggleCheck={handleToggleCheck}
            onOpenInvoiceReview={handleOpenInvoiceReview}
            onCopy={copyText}
            onCopyOrderLink={copyOrderLink}
            openEditSignal={openEditSignal}
            panelRef={detailPanelRef}
          />
        </div>
      </div>

      {/* Footer (§5) */}
      <footer className="mt-auto border-t border-[#e8ecf0] bg-white/80">
        <div className="mx-auto flex max-w-[1720px] flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-[11px] text-[#738094] md:px-5">
          <div>● 授權櫃台查詢・僅授權櫃台可更新</div>
          <div>舊課依 Excel 快照・轉移狀態依最近同步資料</div>
        </div>
      </footer>

      {/* Modals (§7.1–§7.4) */}
      <SourceReconciliationModal
        open={sourceModalOpen}
        onClose={() => setSourceModalOpen(false)}
        summaryData={summaryData}
      />
      <LookupGuideModal
        open={guideModalOpen}
        onClose={() => setGuideModalOpen(false)}
      />
      <InvoiceReviewModal
        open={invoiceModal.open}
        onClose={() => setInvoiceModal({ open: false, loading: false, error: '', data: null })}
        review={invoiceModal.data}
        loading={invoiceModal.loading}
        error={invoiceModal.error}
      />
      <ManualViewerModal
        open={manualModalOpen}
        onClose={() => setManualModalOpen(false)}
        manualPdfAvailable={Boolean(syncInfo?.manualPdfAvailable)}
      />

      {/* Copy / Action Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full bg-[#193469] px-4 py-2 text-xs font-semibold text-white shadow-lg"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
