import React, { useCallback, useEffect, useRef, useState } from 'react';
import { http } from '../api/client';

const labels = { MATCHED: '已轉移・已核對', UNCHECKED_FOUND: '新系統有、櫃台沒勾', PARTIAL: '同發票多包，只找到部分', CHECKED_MISSING: '勾了但新系統找不到', AMBIGUOUS: '對應不明，請人工確認', NONE: '未轉移' };
const fields = { transferStatus: '櫃台轉入狀態', remaining: '剩餘堂數', phone: '家長電話', account: '家長帳號', coach: '教練', notes: '備註' };
const detailNames = { oldId: '舊單號', student: '學員', studentId: '學員編號', parent: '家長', phone: '家長電話', line: 'LINE', account: '家長帳號', branch: '歸屬館別', originalBranch: '原建議館別', oldBranch: '舊館別', coach: '教練', course: '課程', date: '購買日', total: '總堂數', used: '已用堂數', remaining: '剩餘堂數', expired: '過期堂數', light: '狀態燈', status: '狀態', reason: '原因', holdReason: '保留原因', importResult: '匯入結果', newOrderId: '新系統訂單編號', issues: '問題', recordMode: '紀錄模式', transferStatus: '櫃台轉入狀態', notes: '備註' };
const recordNames = { coach: '教練', date: '日期', lesson: '堂次', packageCoach: '課程包教練', rawDate: '原始日期', source: '來源', sourceRow: '來源列', status: '狀態', student: '學員', substitute: '代課' };
const button = 'w-full md:w-auto rounded border px-3 py-2 text-sm hover:bg-gray-100';
const input = 'w-full md:w-auto rounded border px-2 py-2';
function errorMessage(e) { return e?.response?.data?.error || '操作失敗，請稍後再試'; }
function initialForm(p) { return Object.fromEntries(Object.keys(fields).map((key) => [key, p[key] ?? (key === 'remaining' ? 0 : '')])); }
function maskPhone(value) { const phone = String(value || ''); return phone.length > 7 ? `${phone.slice(0, 4)}・・・${phone.slice(-3)}` : phone ? '・・・' : ''; }
function light(value) { return value === '綠' || value === 'green' ? '🟢' : value === '黃' || value === 'yellow' ? '🟡' : value === '紅' || value === 'red' ? '🔴' : '⚪'; }

export default function LegacyLookupPage() {
  const [summary, setSummary] = useState(null), [items, setItems] = useState([]), [details, setDetails] = useState(null);
  const [q, setQ] = useState(''), [draft, setDraft] = useState(''), [coach, setCoach] = useState(''), [branch, setBranch] = useState(''), [color, setColor] = useState('');
  const [remainingOnly, setRemainingOnly] = useState(false), [transfer, setTransfer] = useState('');
  const [page, setPage] = useState(1), [pages, setPages] = useState(1), [total, setTotal] = useState(0);
  const [form, setForm] = useState({}), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const selectedId = details?.id;
  const refresh = useCallback(async (background = false) => {
    const current = ++generation.current;
    try {
      const [a, b, c] = await Promise.all([
        http.get('/legacy-lookup/summary', { skipAuthRedirect: background }),
        http.get('/legacy-lookup/search', { skipAuthRedirect: background, params: { q, coach, branch, light: color, remaining: remainingOnly ? '1' : '', transfer, page } }),
        selectedId ? http.get(`/legacy-lookup/${encodeURIComponent(selectedId)}`, { skipAuthRedirect: background }) : Promise.resolve(null),
      ]);
      if (current === generation.current) {
        setSummary(a.data); setItems(b.data.items); setPages(b.data.pages); setTotal(b.data.total); setError('');
        if (c) setDetails((old) => old?.id === selectedId ? { ...old, sync: c.data.sync, match: c.data.match } : old);
      }
    } catch (e) { if (current === generation.current) setError(errorMessage(e)); }
  }, [q, coach, branch, color, remainingOnly, transfer, page, selectedId]);
  useEffect(() => { refresh(); const timer = setInterval(() => refresh(true), 10000); return () => { clearInterval(timer); generation.current++; }; }, [refresh]);
  async function open(id) {
    try { const r = await http.get(`/legacy-lookup/${encodeURIComponent(id)}`); setDetails(r.data); setForm(initialForm(r.data)); setError(''); }
    catch (e) { setError(errorMessage(e)); }
  }
  async function save(event) {
    event.preventDefault(); if (!details) return; setBusy(true);
    try {
      const body = {};
      for (const key of Object.keys(fields)) { const v = key === 'remaining' ? Number(form[key]) : String(form[key]); if (v !== (details[key] ?? (key === 'remaining' ? 0 : ''))) body[key] = v; }
      if (Object.keys(body).length) await http.patch(`/legacy-lookup/${encodeURIComponent(details.id)}`, body);
      await open(details.id); await refresh();
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  async function check(value) {
    setBusy(true);
    try { await http.put(`/legacy-lookup/${encodeURIComponent(details.id)}/check`, { checked: value }); await refresh(); }
    catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  function filter(setter, value) { setter(value); setPage(1); }
  function reset() { setDraft(''); setQ(''); setCoach(''); setBranch(''); setColor(''); setTransfer(''); setRemainingOnly(false); setPage(1); }
  return <section className="space-y-4">
    <h1 className="text-2xl font-bold">舊家教系統反查</h1>
    {error && <div role="alert" className="rounded bg-red-50 p-3 text-red-800">{error}</div>}
    {summary && <div className="rounded bg-white p-4 shadow-sm space-y-1">
      <div>課程包 {summary.summary.packages} 包｜總堂數 {summary.summary.total}｜已用 {summary.summary.used}｜剩餘 {summary.summary.remaining}</div>
      <div>依發票號碼整理：{summary.summary.invoiceGroups} 組</div>
      <div>燈號：{Object.entries(summary.summary.lights).map(([k,v]) => `${light(k)} ${k} ${v}`).join('　')}</div>
      <div>狀態：{Object.entries(summary.summary.statuses).map(([k,v]) => `${k} ${v}`).join('　')}</div>
    </div>}
    <form className="flex flex-wrap gap-2 w-full md:w-auto rounded bg-white p-4 shadow-sm" onSubmit={(e) => { e.preventDefault(); filter(setQ,draft); }}>
      <input className={input} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="姓名、電話、舊單號、發票號碼" aria-label="搜尋" />
      <button type="submit" className={button}>查詢</button>
      <select className={input} value={coach} onChange={(e) => { filter(setCoach,e.target.value); setRemainingOnly(Boolean(e.target.value)); }} aria-label="教練"><option value="">全部教練</option>{summary?.coaches.map((x) => <option key={x}>{x}</option>)}</select>
      <select className={input} value={branch} onChange={(e) => filter(setBranch,e.target.value)} aria-label="館別"><option value="">全部館別</option>{summary?.hasUnassignedBranch && <option value="__empty__">未填</option>}{summary?.branches.map((x) => <option key={x}>{x}</option>)}</select>
      <select className={input} value={color} onChange={(e) => filter(setColor,e.target.value)} aria-label="狀態燈"><option value="">全部燈號</option>{Object.keys(summary?.summary.lights || {}).map((x) => <option key={x}>{x}</option>)}</select>
      <select className={input} value={transfer} onChange={(e) => filter(setTransfer,e.target.value)} aria-label="轉入狀態"><option value="">全部轉入狀態</option>{Object.entries(labels).map(([key,value]) => <option value={key} key={key}>{value}</option>)}</select>
      <label className="flex w-full md:w-auto items-center gap-1"><input type="checkbox" checked={remainingOnly} onChange={(e) => filter(setRemainingOnly,e.target.checked)} />只看還有剩餘</label>
      <button type="button" className={button} onClick={reset}>重設條件</button>
      <button type="button" className={button} onClick={() => refresh()}>更新核對</button>
      <span className="w-full text-sm text-gray-600">電話查不到時，可改用學員姓名搜尋。</span>
    </form>
    <div className="space-y-2">{items.map((p) => <article key={p.id} className="rounded bg-white p-4 shadow-sm">
      {p.invoiceGroupStart && p.invoiceGroupSize > 1 && <div className="mb-2 font-bold">同發票 {p.invoiceGroupSize} 包</div>}
      <div className="flex flex-wrap items-center gap-3"><span>{light(p.light)} {p.reason || p.holdReason || p.status}</span><strong className="text-xl">{p.oldId}</strong>{p.exactMatch && <span>完全符合</span>}<button className={button} onClick={() => navigator.clipboard.writeText(String(p.oldId || ''))}>複製舊單號</button>{Object.keys(p.overrides || {}).length > 0 && <span>櫃台已修改</span>}</div>
      <div><span className={p.searchMatch ? 'bg-yellow-100' : undefined}>{p.student}</span>｜{maskPhone(p.phone)}｜{p.course}</div><div>總 {p.total}／已用 {p.used}／剩餘 {p.remaining}｜{labels[p.match?.result] || p.match?.result}</div>
      <div>發票號碼：{p.raw?.['發票號碼'] || '—'} {p.raw?.['發票號碼'] && <button className={button} onClick={() => navigator.clipboard.writeText(String(p.raw['發票號碼']))}>複製發票號碼</button>}</div>
      {p.transferStatus && <div>櫃台轉入狀態：{p.transferStatus}</div>}
      <button className={button} onClick={() => open(p.id)}>查看明細與編輯</button>
    </article>)}</div>
    {summary && items.length === 0 && <div>查不到符合的課程包。手機可試末 4 碼，姓名可只打一個字，或重設篩選再找。</div>}
    <div className="flex items-center gap-2"><button className={button} disabled={page <= 1} onClick={() => setPage(page - 1)}>上一頁</button><span>第 {page} / {pages} 頁，共 {total} 筆</span><button className={button} disabled={page >= pages} onClick={() => setPage(page + 1)}>下一頁</button></div>
    {details && <div className="rounded bg-white p-4 shadow-sm space-y-4">
      <div className="flex items-center justify-between"><h2 className="text-xl font-bold">課程包明細 {details.oldId}</h2><button className={button} onClick={() => setDetails(null)}>關閉</button></div>
      <button className={button} onClick={() => navigator.clipboard.writeText(String(details.oldId || ''))}>複製舊單號</button>
      <div>新系統：{labels[details.match?.result]}　訂單：{[details.match?.enrollment_id, ...(details.match?.candidates || [])].filter(Boolean).join('、') || '—'}</div>
      {(details.match?.hiddenOrderCount > 0 || details.legacyOrderHidden) && <div>部分訂單不在您的場館權限範圍，請管理員協助查詢。</div>}
      {details.branchFromOld && <div>館別依舊館別歸屬：{details.branch}</div>}
      <label className="flex gap-2 items-center"><input type="checkbox" checked={details.sync.checked} disabled={busy} onChange={(e) => check(e.target.checked)} />櫃台已核對　{details.sync.checked_by_label || ''} {details.sync.checked_at ? new Date(details.sync.checked_at).toLocaleString('zh-TW') : ''}</label>
      <details><summary className="font-bold">核對發票</summary><div>發票號碼：{details.raw?.['發票號碼'] || '—'}｜對應：{details.raw?.['發票對應'] || '—'}｜檢核：{details.raw?.['發票號碼檢核'] || '—'}</div>{details.invoicePeers.length > 0 && <div>相同發票 {details.invoicePeers.length} 包：{details.invoicePeers.map((p) => `${p.oldId} ${p.student} ${p.phone || '無電話'} ${p.course}`).join('；')}</div>}</details>
      <h3 className="font-bold">課程包欄位</h3><dl className="grid gap-1 sm:grid-cols-2">{Object.entries(details).filter(([key]) => Object.hasOwn(detailNames, key)).map(([key,value]) => <div key={key}><dt className="inline font-medium">{detailNames[key]}：</dt><dd className="inline">{typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '')}</dd>{key === 'phone' && value && <button className={button} onClick={() => navigator.clipboard.writeText(String(value))}>複製電話</button>}</div>)}</dl>
      <h3 className="font-bold">原始課程包資料</h3><dl className="grid gap-1 sm:grid-cols-2">{Object.entries(details.raw || {}).map(([key,value]) => <div key={key}><dt className="inline font-medium">{key}：</dt><dd className="inline">{String(value ?? '')}</dd></div>)}</dl>
      <h3 className="font-bold">逐堂使用紀錄</h3>{details.records.filter((r) => r.status === '已用' || !r.status).sort((a,b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)).map((r,i) => <div key={i} className="border-b py-1">第 {r.lesson} 堂｜{r.date || r.rawDate}｜{r.coach} {r.substitute && '（代課）'}</div>)}
      {Number(details.expired) > 0 && <div>過期未用：{details.expired} 堂</div>}<div>尚有 {details.remaining} 堂未上</div>
      <details><summary>原始逐堂資料</summary>{details.records.map((r,i) => <details key={i} className="border-b py-1"><summary>{r.date || r.rawDate}｜{r.lesson}｜{r.coach} {r.substitute && '（代課）'}｜{r.status}</summary>{Object.entries(r).map(([key,value]) => <div key={key}>{recordNames[key] || key}：{String(value ?? '')}</div>)}</details>)}</details>
      <h3 className="font-bold">櫃台編輯</h3><form onSubmit={save} className="grid gap-3 sm:grid-cols-2">{Object.entries(fields).map(([key,label]) => <label key={key}>{label}{Object.hasOwn(details.overrides || {}, key) && '（櫃台已修改）'}<input className={`${input} block w-full`} type={key === 'remaining' ? 'number' : 'text'} min={key === 'remaining' ? '0' : undefined} required={key === 'remaining'} value={form[key] ?? ''} onChange={(e) => setForm({ ...form, [key]: e.target.value })} /></label>)}<button className={button} disabled={busy} type="submit">儲存修改</button></form>
      <h3 className="font-bold">修改紀錄</h3>{details.edits.length === 0 && <div>尚無修改</div>}{details.edits.map((e,i) => <div key={i} className="border-b py-2"><div>{e.actor_label || e.actor_id}｜{new Date(e.changed_at).toLocaleString('zh-TW')}</div>{Object.keys(e.after_data).map((key) => <div key={key}>{fields[key] || key}：{String(e.before_data[key] ?? '')} → {String(e.after_data[key] ?? '')}</div>)}</div>)}
    </div>}
  </section>;
}
