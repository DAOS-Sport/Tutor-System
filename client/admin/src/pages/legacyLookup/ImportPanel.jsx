import React, { useState } from 'react';
import { http } from '../../api/client';

const primary = 'rounded-lg bg-[#193469] px-3 py-2 text-sm font-semibold text-white hover:bg-[#254781] disabled:cursor-not-allowed disabled:opacity-50';
const fileStyle = 'mt-1 block w-full min-w-0 rounded-lg border border-[#d6dde6] bg-white text-sm file:mr-2 file:border-0 file:bg-[#e8edf5] file:px-3 file:py-2';

function Counts({ items }) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-[#475569]">{label}</dt>
          <dd className="font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Verification({ value }) {
  const { result, source, actual, failures, invoiceGroups, newerChecks } = value;
  const passed = result === 'PASS';
  return (
    <div className={`rounded-lg border p-3 ${passed ? 'border-[#cce9dc] bg-[#edf9f3]' : 'border-[#fecaca] bg-[#fef2f2]'}`} role="status">
      <h3 className="mb-2 text-sm font-bold">核對結果 {result}</h3>
      {!passed && <p className="mb-2 text-sm text-[#b91c1c]">本次匯入已取消，既有資料仍可查詢。</p>}
      <Counts items={[
        ['課程包（實收／來源）', `${actual.packages}／${source.packages}`],
        ['逐堂紀錄（實收／來源）', `${actual.records}／${source.records}`],
        ['核對紀錄（實收／來源）', `${actual.checks}／${source.packages}`],
        ['保留較新的核對', newerChecks],
        ['課程包差異', failures.packages],
        ['逐堂差異', failures.records],
        ['櫃台核對差異', failures.checks],
        ['館別差異', failures.venues],
        ['多餘課程包', failures.extra],
        ['發票組（實收／來源）', `${invoiceGroups.storedEstimate.groups}／${invoiceGroups.sourceEstimate.groups}`],
      ]} />
    </div>
  );
}

export default function ImportPanel({ onImported }) {
  const [snapshot, setSnapshot] = useState(null);
  const [settlement, setSettlement] = useState(null);
  const [plan, setPlan] = useState(null);
  const [verification, setVerification] = useState(null);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');

  function replaceFile(event, setFile) {
    setFile(event.target.files[0] || null);
    setPlan(null);
    setVerification(null);
    setError('');
  }

  async function upload(action) {
    if (!snapshot || pending || (action === 'apply' && !plan)) return;
    const form = new FormData();
    form.append('snapshot', snapshot);
    if (settlement) form.append('settlement', settlement);
    if (action === 'apply') form.append('sha256', plan.sha256);
    else setPlan(null);
    setError('');
    setVerification(null);
    setPending(action);
    try {
      const { data } = await http.post(`/legacy-lookup/import/${action}`, form, { timeout: 60000 });
      if (action === 'plan') {
        setPlan(data);
      } else {
        setVerification(data.verification);
        if (data.verification.result === 'PASS') onImported();
      }
    } catch (err) {
      if (err?.response?.status === 409) setPlan(null);
      const message = err?.response?.data?.error || '請求未完成，請確認連線後重試';
      setError(action === 'apply' ? `未取得核對結果。 ${message}` : message);
    } finally {
      setPending('');
    }
  }

  return (
    <details className="rounded-[14px] border border-[#e8ecf0] bg-white p-4 shadow-sm">
      <summary className="cursor-pointer text-sm font-bold text-[#193469]">匯入舊資料</summary>
      <form onSubmit={(event) => { event.preventDefault(); upload('plan'); }} className="mt-3 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block min-w-0 text-sm font-semibold">
            完整匯出 JSON（必填）
            <input className={fileStyle} type="file" accept=".json,application/json" required disabled={Boolean(pending)} onChange={(event) => replaceFile(event, setSnapshot)} />
          </label>
          <label className="block min-w-0 text-sm font-semibold">
            教練回報結案 JSON（選填）
            <input className={fileStyle} type="file" accept=".json,application/json" disabled={Boolean(pending)} onChange={(event) => replaceFile(event, setSettlement)} />
          </label>
        </div>
        <button type="submit" className={primary} disabled={!snapshot || Boolean(pending)}>
          {pending === 'plan' ? '正在讀取匯出檔…' : '查看匯入計畫'}
        </button>
        {plan && (
          <div className="space-y-3 rounded-lg border border-[#d6dde6] bg-[#f4f6f9] p-3">
            <h3 className="text-sm font-bold">匯入計畫</h3>
            <Counts items={[
              ['課程包', plan.source.packages],
              ['逐堂紀錄', plan.source.records],
              ['教練回報結案包', plan.source.closedByCoach.packages],
              ['綠燈', plan.source.lights['綠'] || 0],
              ['黃燈', plan.source.lights['黃'] || 0],
              ['紅燈', plan.source.lights['紅'] || 0],
              ['其他燈號', Object.entries(plan.source.lights).reduce((count, [light, n]) => (
                ['綠', '黃', '紅'].includes(light) ? count : count + n
              ), 0)],
            ]} />
            <p className="text-xs text-[#475569]">確認後會更新整份反查資料，保留比匯出更新的櫃台核對。</p>
            <button type="button" className={primary} disabled={Boolean(pending)} onClick={() => upload('apply')}>
              {pending === 'apply' ? '正在匯入及核對…' : '確認匯入'}
            </button>
          </div>
        )}
        {error && <p role="alert" className="text-sm text-[#b91c1c]">{error}</p>}
        {verification && <Verification value={verification} />}
      </form>
    </details>
  );
}
