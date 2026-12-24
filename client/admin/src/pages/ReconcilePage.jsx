import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import LoadingSpinner from '../components/LoadingSpinner';
import DataTable from '../components/DataTable';
import StatusBadge, { STATUS_TONE } from '../components/StatusBadge';
import FilterBar from '../components/FilterBar';
import ConfirmDialog from '../components/ConfirmDialog';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import { enrollmentsApi } from '../api/enrollments';
import { checkoutsApi } from '../api/checkouts';
import { venuesApi } from '../api/venues';
import { formatTWD, formatTWDateTime, courseTypeLabel, toTaipeiDateTimeInput } from '../utils/format';
import { exportEnrollmentsCsv, exportEnrollmentsXlsx } from '../utils/tableExport';
import ExportMenu from '../components/ExportMenu';
import Barcode from '../components/Barcode';
import ImageLightbox from '../components/ImageLightbox';
import { isSupportedImageCandidate, RECEIPT_IMAGE_ACCEPT } from '../utils/imagePreview.mjs';

const EMPTY_FILTERS = {
  submittedFrom: '', submittedTo: '', phone: '', parentName: '', studentName: '',
  coach: '', courseType: '', last5: '', venueId: '', orderKind: '', createdBy: '',
};

// 試上判斷：母單 order_kind 為主，子訂單任一筆 trial 亦視為試上（防母單欄位缺值的舊資料）。
const isTrialCheckout = (r) => r?.order_kind === 'trial' || (r?.sub_orders || []).some((o) => o.order_kind === 'trial');

const INVOICE_RE = /^[A-Z]{2}\d{8}$/;

// 場館是 checkout 的子訂單資料。優先使用後端提供的穩定 { venue_id, venue_name }
// 契約，舊回應才退回子訂單欄位；不可拿母單第一筆 venue 代表全部子訂單。
function checkoutVenueEntries(checkout) {
  const source = Array.isArray(checkout?.venues) && checkout.venues.length
    ? checkout.venues
    : (checkout?.sub_orders || []);
  const seen = new Set();
  return source
    .map((venue) => {
      const venueId = venue?.venue_id ?? venue?.id;
      if (venueId == null || venueId === '') return null;
      const id = String(venueId);
      if (seen.has(id)) return null;
      seen.add(id);
      return {
        venue_id: id,
        venue_name: venue?.venue_name || venue?.name || id,
      };
    })
    .filter(Boolean);
}

function VenueBadges({ checkout, className = '' }) {
  const entries = checkoutVenueEntries(checkout);
  if (!entries.length) return <span className="text-xs text-gray-400">未綁定場館</span>;
  return (
    <div className={`flex flex-wrap gap-1 ${className}`}>
      {entries.map((venue) => (
        <span
          key={venue.venue_id}
          title={`${venue.venue_name} (${venue.venue_id})`}
          className="inline-flex max-w-[10rem] truncate rounded-full border border-brand-teal/30 bg-brand-teal/10 px-2 py-0.5 text-xs font-medium text-brand-primary"
        >
          {venue.venue_name}
        </span>
      ))}
    </div>
  );
}

function checkoutProofUrls(checkout) {
  const candidates = Array.isArray(checkout?.payment_proof_urls)
    ? checkout.payment_proof_urls
    : [checkout?.payment_proof_url];
  return [...new Set(candidates.map((value) => String(value || '').trim()).filter(Boolean))];
}

function checkoutInvoiceFamilies(checkout) {
  const serverFamilies = Array.isArray(checkout?.invoice_families)
    ? checkout.invoice_families.filter((family) => family?.family_key)
    : [];
  if (serverFamilies.length) return serverFamilies;

  // 舊 API 回應相容：沒有家庭摘要時仍只走原本的一張發票流程，不在前端猜跨戶。
  const orders = checkout?.sub_orders || [];
  return [{
    family_key: `checkout:${checkout?.checkout_id || 'legacy'}`,
    parent_name: checkout?.parent_name || orders[0]?.parent_name || null,
    parent_phone: checkout?.parent_phone || orders[0]?.parent_phone || null,
    carrier: checkout?.carrier || orders[0]?.carrier || '',
    tax_id: checkout?.tax_id || orders[0]?.tax_id || '',
    amount: Number(checkout?.total_amount) || 0,
    order_ids: orders.map((order) => order.id).filter(Boolean),
    order_count: orders.length,
    payment_proof_urls: checkoutProofUrls(checkout),
  }];
}

function ordersForInvoiceFamily(checkout, family) {
  const ids = new Set(Array.isArray(family?.order_ids) ? family.order_ids.map(String) : []);
  return (checkout?.sub_orders || []).filter((order) => ids.has(String(order.id)));
}

function validateInvoiceImage(file, toast) {
  if (!file) return false;
  if (!isSupportedImageCandidate(file)) {
    toast.error('請選擇 JPG、PNG、WebP、HEIC、HEIF 或 AVIF 圖片');
    return false;
  }
  if (file.size > 5 * 1024 * 1024) {
    toast.error('圖片大小不得超過 5MB');
    return false;
  }
  return true;
}

// 對帳成功後的提示，照後端回的 notify 實際結果講「通知信有沒有寄出」（#12 假成功稽核）。
// 以前不看結果一律宣稱已推播給家長：家長沒有 Email、SMTP 失敗、演練模式都顯示成已通知，
// 櫃台以為家長收到了。對帳本身已成功，所以通知沒寄到用警告色而不是錯誤。
export function reconcileNotifyMessage(base, notify) {
  if (!notify) return { level: 'success', text: base }; // 舊版後端沒有 notify：不宣稱通知狀態
  const problems = [];
  if (notify.not_queued > 0) problems.push(`${notify.not_queued} 個家庭沒有可寄的 Email，未發送通知`);
  if (notify.enqueue_failed > 0) problems.push(`${notify.enqueue_failed} 封通知信排入失敗、未發送，請手動通知家長`);
  // 寄送失敗的信不在自動補寄範圍（補寄只撿 pending），不可承諾「稍後重寄」。
  if (notify.failed > 0) problems.push(`${notify.failed} 封通知信寄送失敗，請手動通知家長`);
  if (notify.dry_run > 0) problems.push(`${notify.dry_run} 封通知信為演練模式，未實際寄出`);
  if (problems.length) return { level: 'warning', text: `${base}；${problems.join('；')}` };
  if (notify.sent > 0) return { level: 'success', text: `${base}，已寄出 Email 通知家長` };
  return { level: 'success', text: base };
}

function showReconcileNotify(toast, result, base) {
  const { level, text } = reconcileNotifyMessage(base, result?.notify);
  if (level === 'warning') toast.warning(text, 8000);
  else toast.success(text);
}

function FamilyInvoiceFields({ family, familyIndex, orders, value, onChange, busy, toast }) {
  const fileRef = useRef(null);
  const numOk = INVOICE_RE.test(value.invoiceNumber);
  const familyProofs = Array.isArray(family.payment_proof_urls)
    ? family.payment_proof_urls.filter(Boolean)
    : [];

  function handleFile(file) {
    if (!validateInvoiceImage(file, toast)) return;
    onChange('imageFile', file);
  }

  return (
    <section className="overflow-hidden rounded-xl border-2 border-brand-teal/30 bg-white">
      <div className="flex flex-wrap items-start justify-between gap-3 bg-brand-teal/10 px-4 py-3">
        <div>
          <div className="text-sm font-bold text-brand-primary">
            家庭 {familyIndex + 1}：{family.parent_name || '未命名家長'}
          </div>
          <div className="mt-0.5 text-xs text-gray-600">
            帳號手機 {family.parent_phone || '未提供（系統已採保守獨立歸戶）'}・{orders.length} 筆子訂單
          </div>
        </div>
        <div className="rounded-full bg-white px-3 py-1 font-mono text-sm font-bold text-brand-primary shadow-sm">
          應開 {formatTWD(family.amount)}
        </div>
      </div>

      <div className="space-y-4 p-4">
        {familyProofs.length > 0 && (
          <div>
            <div className="mb-2 text-xs font-semibold text-gray-600">此家庭的匯款／轉帳證明</div>
            <div className="flex flex-wrap gap-2">
              {familyProofs.map((url, index) => (
                <ImageLightbox
                  key={url}
                  src={url}
                  alt={`家庭 ${familyIndex + 1} 匯款證明 ${index + 1}`}
                  label={`家庭 ${familyIndex + 1} 匯款／轉帳證明 ${index + 1}`}
                />
              ))}
            </div>
          </div>
        )}

        <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
          <div className="mb-2 text-xs font-semibold text-gray-600">此家庭的發票品項</div>
          <div className="space-y-2">
            {orders.map((order) => (
              <div key={order.id} className="flex items-center justify-between gap-3 rounded-md bg-white px-3 py-2 text-sm">
                <div className="min-w-0">
                  <div className="truncate font-medium text-gray-800">{order.id}・{(order.students || []).join('、') || '—'}</div>
                  <div className="mt-0.5 text-xs text-gray-500">{order.coach}・{courseTypeLabel(order.course_type)}・第 {order.period_number || 1} 期</div>
                </div>
                <div className="shrink-0 font-mono font-bold">{formatTWD(order.final_price)}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3">
          {value.taxId && (
            <div className="mb-2 rounded-lg border border-indigo-200 bg-white px-3 py-2 text-sm text-indigo-900">
              <span className="text-xs font-semibold text-indigo-700">家長填寫的統一編號：</span>{' '}
              <span className="font-mono font-bold tracking-widest">{value.taxId}</span>
            </div>
          )}
          {!value.taxId && <>
          <label className="mb-1 block text-xs font-semibold text-indigo-700" htmlFor={`family-carrier-${familyIndex}`}>
            此家庭電子發票載具（選填，可直接用掃描器刷入）
          </label>
          <input
            id={`family-carrier-${familyIndex}`}
            type="text"
            maxLength={64}
            value={value.carrier}
            disabled={busy}
            onChange={(e) => onChange('carrier', e.target.value.slice(0, 64))}
            placeholder="例如 /ABC+123"
            className="w-full rounded-lg border border-indigo-200 bg-white px-3 py-2 font-mono text-sm text-indigo-900 focus:border-brand-teal focus:outline-none disabled:bg-gray-100"
          />
          {value.carrier && !value.taxId && (
            <div className="mt-2 inline-block rounded-lg bg-white p-2">
              <Barcode value={value.carrier} />
            </div>
          )}
          </>}
        </div>

        <div>
          <label className="mb-1 block text-sm font-semibold text-gray-700" htmlFor={`family-invoice-number-${familyIndex}`}>
            此家庭發票號碼 <span className="text-red-500">*</span>
          </label>
          <input
            id={`family-invoice-number-${familyIndex}`}
            type="text"
            maxLength={10}
            disabled={busy}
            className={`w-full rounded-lg border px-3 py-2 font-mono text-sm uppercase tracking-widest focus:outline-none focus:ring-2 ${numOk || !value.invoiceNumber ? 'border-gray-300 focus:ring-brand-teal' : 'border-red-400 focus:ring-red-400'}`}
            placeholder="AA00000000"
            value={value.invoiceNumber}
            onChange={(e) => onChange('invoiceNumber', e.target.value.toUpperCase())}
          />
          {value.invoiceNumber && !numOk && (
            <p className="mt-1 text-xs text-red-500">格式：2 大寫英文 + 8 數字，例如 AB12345678</p>
          )}
        </div>

        <div>
          <label className="mb-1 block text-sm font-semibold text-gray-700">
            此家庭發票照片 <span className="text-red-500">*</span>
            <span className="ml-2 font-normal text-gray-400">（JPG / PNG / WebP / HEIC / HEIF / AVIF，≤ 5MB）</span>
          </label>
          <div
            className={`relative flex min-h-24 flex-col items-center justify-center rounded-xl border-2 border-dashed p-4 transition ${value.imageFile ? 'border-brand-teal bg-brand-teal/5' : 'cursor-pointer border-gray-300 hover:border-brand-teal'}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); handleFile(e.dataTransfer.files?.[0]); }}
            onClick={() => !value.imageFile && fileRef.current?.click()}
          >
            {value.imageFile ? (
              <>
                <ImageLightbox
                  src={value.imageFile}
                  alt={`家庭 ${familyIndex + 1} 發票預覽`}
                  label={`家庭 ${familyIndex + 1} 新選擇的發票照片`}
                  fileName={value.imageFile.name}
                  thumbnailClassName="h-36 w-full max-w-sm"
                  onRetry={() => fileRef.current?.click()}
                />
                <button
                  type="button"
                  disabled={busy}
                  className="mt-2 text-xs text-gray-500 underline hover:text-red-500"
                  onClick={(e) => {
                    e.stopPropagation();
                    onChange('imageFile', null);
                    if (fileRef.current) fileRef.current.value = '';
                  }}
                >重新選擇</button>
              </>
            ) : (
              <div className="text-center text-sm text-gray-400">
                <div className="mb-1 text-3xl">📄</div>
                <div>拖放或點此選擇此家庭的發票照片</div>
              </div>
            )}
            <input
              ref={fileRef}
              type="file"
              accept={RECEIPT_IMAGE_ACCEPT}
              className="hidden"
              disabled={busy}
              onChange={(e) => handleFile(e.target.files?.[0])}
            />
          </div>
        </div>

      </div>
    </section>
  );
}

// 雅正轉（SPEC YZM-05）：付款單的子訂單全部是「舊系統轉移」。
const LEGACY_PAYMENT_METHOD = '舊系統轉移';
const isLegacyCheckout = (checkout) => {
  const orders = checkout?.sub_orders || [];
  return orders.length > 0 && orders.every((o) => o.payment_method === LEGACY_PAYMENT_METHOD);
};
const formatTaipeiDate = (v) => (v ? new Date(v).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei' }) : '');

function LegacyPackageLine({ p }) {
  return (
    <span>
      舊單 <b className="font-mono">{p.seq}</b>・{(p.students || []).join('、') || '—'}・{p.course_name || '—'}・快照剩 <b>{p.remaining_sessions ?? '—'}</b> 堂
      {p.invoice ? <span className="text-gray-500">・發票 {p.invoice}</span> : null}
    </span>
  );
}

/** 竹科這類整批匯入的場館：沒有舊發票，直接點選要轉的舊課程包。 */
function LegacyCandidateList({ packages, order, chosen, onToggle, disabled }) {
  if (!packages.length) {
    return <p className="mt-2 text-xs text-gray-500">沒有找到同手機、同學員或同教練的舊課程包，可以直接在下面打券號。</p>;
  }
  return (
    <div className="mt-2 max-h-64 space-y-2 overflow-y-auto">
      {packages.map((p) => {
        const on = chosen.has(p.seq);
        const notes = [!p.same_student && '學員不同', p.same_student && !p.same_phone && '手機不同', !p.same_coach && '教練不同', order?.course_type && p.course_type && Number(p.course_type) !== Number(order.course_type) && '組別不同'].filter(Boolean);
        return (
          <label key={p.seq} className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm ${on ? 'border-brand-teal bg-brand-teal/5' : 'border-gray-200 bg-white'}`}>
            <input type="checkbox" className="mt-1" checked={on} disabled={disabled} onChange={() => onToggle(p.seq)} />
            <span className="min-w-0">
              <b>{(p.students || []).join('、') || '—'}</b>・{p.coach || '—'}・剩 <b>{p.remaining_sessions}</b> 堂
              {(p.same_student || p.same_phone) && <span className="ml-1 rounded bg-emerald-100 px-1.5 py-0.5 text-xs font-semibold text-emerald-800">{p.same_student ? '學員相同' : '手機相同'}</span>}
              {notes.length > 0 && <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-xs font-semibold text-amber-800">{notes.join('、')}</span>}
              <span className="block text-xs text-gray-500">券號 {Number(p.seq.slice(1))}・{p.course_name || '—'}</span>
            </span>
          </label>
        );
      })}
    </div>
  );
}

/** 比對結果（打舊發票或舊單號時即時顯示）。picked／onToggle 只在 CHOOSE（不同學員要點選）時用到。 */
function LegacyMatchPanel({ match, loading, picked, onToggle, newSessions }) {
  if (loading) return <p className="mt-2 text-xs text-gray-500">比對中…</p>;
  if (!match) return null;
  const built = (match.packages || []).filter((p) => p.built);
  const builtLines = built.map((p) => (
    <li key={`b-${p.seq}`} className="text-red-700">
      ✕ 舊單 <b className="font-mono">{p.seq}</b> 已在 {formatTaipeiDate(p.built.at)} 建檔（訂單 <span className="font-mono">{p.built.enrollment_id}</span>），不能再轉
    </li>
  ));
  let body;
  if (match.status === 'NOT_FOUND') {
    body = (
      <p className="text-red-700">
        {match.reason === 'COACH_MISMATCH'
          ? `✕ 這張舊發票的課程包不是這位教練的（快照教練：${(match.other_coaches || []).join('、')}）。請確認教練，或改打舊單號。`
          : match.reason === 'EMPTY' ? '請輸入舊系統發票號碼。'
            : match.reason === 'ERROR' ? '比對失敗，請稍後再試。' : '✕ 快照裡找不到這張舊發票。請到舊家教系統反查確認，或改打舊單號。'}
      </p>
    );
  } else if (match.status === 'ALL_BUILT') {
    body = <ul className="space-y-1">{builtLines}</ul>;
  } else if (match.status === 'SEQS') {
    body = (
      <ul className="space-y-1">
        {(match.packages || []).filter((p) => !p.built).map((p) => <li key={p.seq} className="text-emerald-800">✓ <LegacyPackageLine p={p} /></li>)}
        {builtLines}
        {(match.missing || []).map((s) => <li key={`m-${s}`} className="text-red-700">✕ {match.missing_reasons?.[s]
          ? <>舊單 <b className="font-mono">{s}</b> 還不能轉：{match.missing_reasons[s]}</>
          : <>快照裡找不到舊單 <b className="font-mono">{s}</b></>}</li>)}
      </ul>
    );
  } else if (match.status === 'MATCH') {
    const open = (match.packages || []).filter((p) => !p.built);
    body = (
      <>
        <p className="font-semibold text-emerald-800">
          ✓ {open.length > 1 ? `這張發票有 ${open.length} 包同學員同課程，共剩 ${match.remaining_total} 堂，全部轉入` : '對到 1 包'}
        </p>
        <ul className="mt-1 space-y-1 text-emerald-800">{open.map((p) => <li key={p.seq}><LegacyPackageLine p={p} /></li>)}</ul>
        {builtLines.length ? <ul className="mt-1 space-y-1">{builtLines}</ul> : null}
      </>
    );
  } else if (match.status === 'CHOOSE') {
    body = (
      <>
        <p className="font-semibold text-amber-800">這張發票＋教練對到不同學員的課程包，請點選這次要轉的學員（可多選）：</p>
        <div className="mt-2 space-y-2">
          {(match.options || []).map((opt) => {
            const on = opt.seqs.every((s) => picked.has(s));
            return (
              <label key={opt.seqs.join(',')} className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 ${on ? 'border-brand-teal bg-white' : 'border-amber-200 bg-white/60'}`}>
                <input type="checkbox" className="mt-0.5" checked={on} onChange={() => onToggle(opt.seqs, !on)} />
                <span>
                  <b>{(opt.students || []).join('、') || '—'}</b>・舊單 <span className="font-mono">{opt.seqs.join('、')}</span>・快照剩 {opt.remaining_total} 堂
                </span>
              </label>
            );
          })}
        </div>
        {builtLines.length ? <ul className="mt-1 space-y-1">{builtLines}</ul> : null}
      </>
    );
  }
  // v1.1（YZM-08，D7）：對帳通過後的堂數＝所選舊包「已用＋剩餘」，建檔填的堂數會被取代。
  const chosen = (match.packages || []).filter((p) => !p.built
    && (match.status === 'CHOOSE' ? picked.has(p.seq) : true));
  const sum = (key) => chosen.reduce((total, p) => total + (Number(p[key]) || 0), 0);
  const plan = { total: sum('total_sessions'), used: sum('used_sessions'), remaining: sum('remaining_sessions') };
  const planLine = (match.ok || (match.status === 'CHOOSE' && picked.size > 0)) && chosen.length
    ? (
      <p className="mt-2 rounded-md bg-white px-2 py-1.5 text-xs text-gray-700">
        對帳通過後：<b>總 {plan.total} 堂</b>（舊系統已用 {plan.used} 堂、剩 <b>{plan.remaining}</b> 堂）。
        {Number.isFinite(newSessions) && newSessions !== plan.total ? `建檔填的 ${newSessions} 堂會被取代。` : ''}
        {plan.used ? `舊系統上過的 ${plan.used} 堂會補成「舊系統轉移」上課紀錄，家長看得到，不計教練薪資。` : ''}
      </p>
    )
    : null;
  // D9／D10：會被擋的原因先講，櫃台不用送出才知道。
  const blockerLines = (match.blockers || []).length
    ? <ul className="mt-2 space-y-1">{match.blockers.map((b) => <li key={b.code} className="text-red-700">✕ {b.message}</li>)}</ul>
    : null;
  return <div className="mt-2 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm">{body}{planLine}{blockerLines}</div>;
}

function InvoiceModal({ checkout, canReconcile, onCancel, onDone }) {
  const toast = useToast();
  const fileRef = useRef(null);
  const invoiceFamilies = useMemo(() => checkoutInvoiceFamilies(checkout), [checkout]);
  const multiFamily = invoiceFamilies.length > 1;
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [taxId] = useState(() => checkoutInvoiceFamilies(checkout)[0]?.tax_id || checkout.tax_id || '');
  const [carrier, setCarrier] = useState(taxId ? '' : (checkout.carrier || ''));
  const [note, setNote] = useState('');
  const [imageFile, setImageFile] = useState(null);
  const [familyForms, setFamilyForms] = useState(() => Object.fromEntries(
    checkoutInvoiceFamilies(checkout).map((family) => [family.family_key, {
      invoiceNumber: '',
      carrier: family.tax_id ? '' : (family.carrier || ''),
      taxId: family.tax_id || '',
      imageFile: null,
    }])
  ));
  const [uploading, setUploading] = useState(false);
  const [busy, setBusy] = useState(false);
  const paymentProofUrls = checkoutProofUrls(checkout);
  // 雅正轉（YZM-05）：舊系統轉移的付款單，打舊發票（或舊單號）即時比對快照。
  const isLegacy = isLegacyCheckout(checkout) && !multiFamily;
  const [legacyMode, setLegacyMode] = useState('invoice');
  const [seqInput, setSeqInput] = useState('');
  const [legacyMatch, setLegacyMatch] = useState(null);
  // 這張付款單目前比對到、還沒建檔的第一個舊單號：給「到舊家教系統反查確認」連結用（拿不到就只有文字）。
  const legacyLookupSeq = (legacyMatch?.packages || []).find((p) => !p.built)?.seq || '';
  const [matchLoading, setMatchLoading] = useState(false);
  // 整批匯入的場館（竹科）沒有舊發票：null＝照舊用發票比對，陣列＝直接列出可轉的包。
  const [candidates, setCandidates] = useState(null);
  useEffect(() => {
    if (!isLegacy) return undefined;
    let alive = true;
    checkoutsApi.legacyCandidates(checkout.checkout_id).then((result) => {
      if (!alive || !result.direct) return;
      setCandidates(result.packages);
      setInvoiceNumber('');
      setLegacyMode('seqs');
    }).catch(() => {});
    return () => { alive = false; };
  }, [isLegacy, checkout.checkout_id]);
  const direct = candidates !== null;
  const typedSeqs = seqInput.split(/[\s,，、;；]+/).filter(Boolean);
  const candidateBySeq = new Map((candidates || []).flatMap((p) => [[p.seq, p.seq], [String(Number(p.seq.slice(1))), p.seq]]));
  const chosenSeqs = new Set(typedSeqs.map((v) => candidateBySeq.get(v)).filter(Boolean));
  function toggleCandidate(seq) {
    setSeqInput((chosenSeqs.has(seq)
      ? typedSeqs.filter((v) => candidateBySeq.get(v) !== seq)
      : [...typedSeqs, String(Number(seq.slice(1)))]).join(', '));
  }
  const [picked, setPicked] = useState(() => new Set());
  const newSessions = (checkout.sub_orders || []).reduce((sum, o) => sum + (Number(o.total_sessions) || 0), 0);
  useEffect(() => {
    if (!isLegacy) return undefined;
    const query = legacyMode === 'seqs' ? { seqs: seqInput.trim() } : { invoice: invoiceNumber.trim() };
    if (!(query.seqs || query.invoice)) { setLegacyMatch(null); setMatchLoading(false); return undefined; }
    let alive = true;
    setMatchLoading(true);
    const timer = setTimeout(async () => {
      try {
        const result = await checkoutsApi.legacyMatch(checkout.checkout_id, query);
        if (!alive) return;
        setLegacyMatch(result);
        setPicked(new Set());
      } catch {
        if (alive) setLegacyMatch({ status: 'NOT_FOUND', reason: 'ERROR', packages: [], selectable: [], ok: false });
      } finally {
        if (alive) setMatchLoading(false);
      }
    }, 350);
    return () => { alive = false; clearTimeout(timer); };
  }, [isLegacy, legacyMode, seqInput, invoiceNumber, checkout.checkout_id]);
  function togglePicked(seqs, on) {
    setPicked((previous) => {
      const next = new Set(previous);
      seqs.forEach((seq) => (on ? next.add(seq) : next.delete(seq)));
      return next;
    });
  }
  const legacyOk = !!legacyMatch && !matchLoading && !(legacyMatch.blockers || []).length
    && (legacyMatch.ok || (legacyMatch.status === 'CHOOSE' && picked.size > 0));

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy) onCancel(); };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = ''; };
  }, [busy, onCancel]);

  function handleFile(file) {
    if (!validateInvoiceImage(file, toast)) return;
    setImageFile(file);
  }

  function updateFamilyForm(familyKey, field, value) {
    setFamilyForms((previous) => ({
      ...previous,
      [familyKey]: { ...previous[familyKey], [field]: value },
    }));
  }

  const numOk = INVOICE_RE.test(invoiceNumber);
  const familyNumbers = invoiceFamilies.map((family) => familyForms[family.family_key]?.invoiceNumber || '');
  const familyFormsOk = invoiceFamilies.every((family) => {
    const form = familyForms[family.family_key];
    return form && INVOICE_RE.test(form.invoiceNumber) && form.imageFile;
  }) && new Set(familyNumbers).size === familyNumbers.length;
  const canSubmit = (multiFamily ? familyFormsOk : isLegacy ? legacyOk : (numOk && imageFile)) && !busy && canReconcile;

  async function handleSubmit() {
    if (!canSubmit) return;
    setBusy(true);
    try {
      setUploading(true);
      if (multiFamily) {
        const uploadedFamilies = await Promise.all(invoiceFamilies.map(async (family) => {
          const form = familyForms[family.family_key];
          const uploaded = await enrollmentsApi.uploadInvoice(form.imageFile);
          return { family, form, uploaded };
        }));
        setUploading(false);
        if (uploadedFamilies.some(({ uploaded }) => uploaded.conversion_status === 'pending')) {
          toast.warning('原始圖片已保存，部分預覽轉檔處理中；本次對帳仍可繼續');
        }
        const result = await checkoutsApi.reconcile(checkout.checkout_id, {
          family_invoices: uploadedFamilies.map(({ family, form, uploaded }) => ({
            family_key: family.family_key,
            invoice_number: form.invoiceNumber,
            invoice_image_url: uploaded.preview_url || uploaded.url,
            carrier: form.taxId ? '' : (form.carrier.trim() || undefined),
            tax_id: form.taxId || undefined,
          })),
          note: note.trim() || undefined,
        });
        showReconcileNotify(toast, result, `對帳通過，已依 ${invoiceFamilies.length} 個家庭記錄 ${invoiceFamilies.length} 張發票`);
        onDone();
        return;
      }

      if (isLegacy) {
        let legacyImageUrl;
        if (imageFile) {
          const legacyUpload = await enrollmentsApi.uploadInvoice(imageFile);
          legacyImageUrl = legacyUpload.preview_url || legacyUpload.url;
        }
        setUploading(false);
        const result = await checkoutsApi.reconcile(checkout.checkout_id, {
          invoice_number: invoiceNumber.trim() || undefined,
          invoice_image_url: legacyImageUrl,
          carrier: taxId ? '' : (carrier.trim() || undefined),
          tax_id: taxId || undefined,
          note: note.trim() || undefined,
          legacy: legacyMode === 'seqs'
            ? { mode: 'seqs', seqs: seqInput }
            : { mode: 'invoice', seqs: legacyMatch?.status === 'CHOOSE' ? [...picked] : undefined },
        });
        const lg = result?.legacy || {};
        toast.success(`對帳通過（雅正轉），涵蓋舊單 ${(lg.seqs || []).join('、') || '—'}`
          + (Number.isFinite(lg.total) ? `；總 ${lg.total} 堂、舊系統已用 ${lg.used} 堂、剩 ${lg.remaining} 堂` : '')
          + '；5 分鐘內同步到舊家教系統反查');
        onDone();
        return;
      }

      const uploaded = await enrollmentsApi.uploadInvoice(imageFile);
      const imageUrl = uploaded.preview_url || uploaded.url;
      setUploading(false);
      if (uploaded.conversion_status === 'pending') {
        toast.warning('原始圖片已保存，預覽轉檔處理中；本次對帳仍可繼續');
      }
      const result = await checkoutsApi.reconcile(checkout.checkout_id, {
        invoice_number: invoiceNumber,
        invoice_image_url: imageUrl,
        carrier: taxId ? '' : (carrier.trim() || undefined),
        tax_id: taxId || undefined,
        note: note.trim() || undefined,
      });
      showReconcileNotify(toast, result, `對帳通過，發票 ${invoiceNumber} 已記錄`);
      onDone();
    } catch (err) {
      setUploading(false);
      toast.error(err?.response?.data?.error || '對帳失敗');
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 md:items-center md:px-4"
      onClick={(e) => e.target === e.currentTarget && !busy && onCancel()}
      role="dialog" aria-modal="true" aria-label="對帳通過 — 輸入發票資訊"
    >
      {/* 原本在 375px 會發生什麼：面板置中浮在畫面中央，底部那排「取消 / 確認通過」
          停在螢幕垂直中線附近。櫃檯對帳是一手拿手機、一手比對匯款單，能用的只有拇指，
          中線以上的按鈕每次都要換手。多家庭時面板更高、按鈕又被往上推得更遠。
          改成 md 以下貼底升起的面板：滿版、上緣圓角、85dvh，主要動作留在拇指區。
          md 以上完全不動 —— 一樣是 items-center + max-w-3xl/lg + rounded-2xl + 90dvh。
          maxHeight 從 inline style 改成 class，因為 inline style 沒辦法分斷點。 */}
      <div className={`flex max-h-[85dvh] w-full flex-col rounded-t-2xl bg-white shadow-xl pb-[env(safe-area-inset-bottom)] md:max-h-[90dvh] md:rounded-2xl ${multiFamily ? 'md:max-w-3xl' : 'md:max-w-lg'}`}>
        {/* grabber：行動裝置上「這個可以往下拉」的通用暗示，桌機沒有這個手勢所以 md:hidden。 */}
        <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-gray-300 md:hidden" aria-hidden="true" />
        {/* ── 固定 Header ── */}
        <div className="shrink-0 border-b border-gray-100 px-6 pt-5 pb-4">
          <h3 className="text-lg font-bold text-brand-primary">對帳通過 — 輸入發票資訊</h3>
          <p className="mt-0.5 text-xs text-gray-500">
            {checkout.checkout_id} ／ {multiFamily ? `${invoiceFamilies.length} 個家庭` : checkout.parent_name} ／ 應收 {formatTWD(checkout.total_amount)}，末 5 碼 <b>{checkout.transfer_last_5 || '—'}</b>
            {isLegacy && <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-800">舊系統轉移</span>}
          </p>
        </div>

        {/* ── 可捲動 Body ── */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {checkout.parent_note && (
            <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3">
              <div className="mb-1 text-xs font-semibold text-indigo-700">家長備註</div>
              <p className="whitespace-pre-wrap text-sm text-indigo-900">{checkout.parent_note}</p>
            </div>
          )}

          {paymentProofUrls.length > 0 && (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
              <div className="mb-2 text-xs font-semibold text-gray-600">家長上傳的匯款／轉帳證明</div>
              <div className="flex flex-wrap gap-2">
                {paymentProofUrls.map((url, index) => (
                  <ImageLightbox
                    key={url}
                    src={url}
                    alt={`匯款證明 ${index + 1}`}
                    label={`匯款／轉帳證明 ${index + 1}`}
                  />
                ))}
              </div>
            </div>
          )}

          {multiFamily ? (
            <>
              <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
                <div className="font-bold">此付款單包含 {invoiceFamilies.length} 個不同家庭，需分別開立 {invoiceFamilies.length} 張發票。</div>
                <div className="mt-1 text-xs">系統已依家長帳號歸戶品項與金額；每戶的發票號碼、照片及載具皆獨立保存。</div>
              </div>
              {invoiceFamilies.map((family, index) => (
                <FamilyInvoiceFields
                  key={family.family_key}
                  family={family}
                  familyIndex={index}
                  orders={ordersForInvoiceFamily(checkout, family)}
                  value={familyForms[family.family_key]}
                  onChange={(field, value) => updateFamilyForm(family.family_key, field, value)}
                  busy={busy}
                  toast={toast}
                />
              ))}
              {familyNumbers.some(Boolean) && new Set(familyNumbers.filter(Boolean)).size !== familyNumbers.filter(Boolean).length && (
                <p className="text-xs font-medium text-red-600">不同家庭不可填寫相同的發票號碼。</p>
              )}
            </>
          ) : (
            <>
          <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3">
            {taxId && (
              <div className="mb-2 rounded-lg border border-indigo-200 bg-white px-3 py-2 text-sm text-indigo-900">
                <span className="text-xs font-semibold text-indigo-700">家長填寫的統一編號：</span>{' '}
                <span className="font-mono font-bold tracking-widest">{taxId}</span>
              </div>
            )}
            {!taxId && <>
            <label className="mb-1 block text-xs font-semibold text-indigo-700" htmlFor="reconcile-carrier">
              電子發票載具（選填，可直接用掃描器刷入）
            </label>
            <input
              id="reconcile-carrier"
              type="text"
              maxLength={64}
              value={carrier}
              disabled={busy}
              onChange={(e) => setCarrier(e.target.value.slice(0, 64))}
              placeholder="例如 /ABC+123；舊團購可在此補刷"
              className="w-full rounded-lg border border-indigo-200 bg-white px-3 py-2 font-mono text-sm text-indigo-900 focus:border-brand-teal focus:outline-none disabled:bg-gray-100"
            />
            {carrier && !taxId && (
              <div className="mt-2 inline-block rounded-lg bg-white p-2">
                <Barcode value={carrier} />
              </div>
            )}
            </>}
          </div>

          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="mb-2 text-xs font-semibold text-gray-600">發票品項</div>
            <div className="space-y-2">
              {(checkout.sub_orders || []).map((order) => (
                <div key={order.id} className="flex items-center justify-between gap-3 rounded-md bg-gray-50 px-3 py-2 text-sm">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-gray-800">{order.id}・{(order.students || []).join('、') || '—'}</div>
                    <div className="mt-0.5 text-xs text-gray-500">{order.coach}・{courseTypeLabel(order.course_type)}・第 {order.period_number || 1} 期</div>
                  </div>
                  <div className="shrink-0 font-mono font-bold">{formatTWD(order.final_price)}</div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <label className="mb-1 block text-sm font-semibold text-gray-700">
              {direct ? '選擇要轉的舊課程包' : isLegacy ? '舊系統發票號碼' : '發票號碼'} {(direct || !(isLegacy && legacyMode === 'seqs')) && <span className="text-red-500">*</span>}
            </label>
            {direct && <LegacyCandidateList packages={candidates} order={checkout.sub_orders?.[0]} chosen={chosenSeqs} onToggle={toggleCandidate} disabled={busy} />}
            {!direct && <input
              type="text" maxLength={isLegacy ? 20 : 10}
              className={`w-full rounded-lg border px-3 py-2 font-mono text-sm uppercase tracking-widest focus:outline-none focus:ring-2 ${isLegacy || numOk || !invoiceNumber ? 'border-gray-300 focus:ring-brand-teal' : 'border-red-400 focus:ring-red-400'}`}
              placeholder={isLegacy ? '舊系統發票（打錯的也照打）' : 'AA00000000'}
              value={invoiceNumber}
              onChange={(e) => setInvoiceNumber(e.target.value.toUpperCase())}
            />}
            {!isLegacy && invoiceNumber && !numOk && (
              <p className="mt-1 text-xs text-red-500">格式：2 大寫英文 + 8 數字，例如 AB12345678</p>
            )}
            {isLegacy && (
              <>
                {!direct && <button type="button" className="mt-1 text-xs text-brand-teal underline"
                  onClick={() => setLegacyMode((mode) => (mode === 'seqs' ? 'invoice' : 'seqs'))}>
                  {legacyMode === 'seqs' ? '改回用舊發票比對' : '沒有發票？改打舊單號'}
                </button>}
                {legacyMode === 'seqs' && (
                  <input type="text" maxLength={200} value={seqInput} onChange={(e) => setSeqInput(e.target.value)}
                    placeholder={direct ? '也可以直接打券號，多個用逗號分開' : '舊單號，多個用逗號分開，例如 4231, 4232'}
                    className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-brand-teal" />
                )}
                <LegacyMatchPanel match={legacyMatch} loading={matchLoading} picked={picked} onToggle={togglePicked} newSessions={newSessions} />
              </>
            )}
          </div>

          <div>
            <label className="mb-1 block text-sm font-semibold text-gray-700">
              發票照片 {isLegacy ? <span className="font-normal text-gray-400">（舊系統轉移可不上傳）</span> : <span className="text-red-500">*</span>}
              <span className="ml-2 font-normal text-gray-400">（JPG / PNG / WebP / HEIC / HEIF / AVIF，≤ 5MB）</span>
            </label>
            <div
              className={`relative flex min-h-24 flex-col items-center justify-center rounded-xl border-2 border-dashed p-4 transition ${imageFile ? 'border-brand-teal bg-brand-teal/5' : 'cursor-pointer border-gray-300 hover:border-brand-teal'}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); handleFile(e.dataTransfer.files?.[0]); }}
              onClick={() => !imageFile && fileRef.current?.click()}
            >
              {imageFile ? (
                <>
                  <ImageLightbox
                    src={imageFile}
                    alt="發票預覽"
                    label="新選擇的發票照片"
                    fileName={imageFile.name}
                    thumbnailClassName="h-36 w-full max-w-sm"
                    onRetry={() => fileRef.current?.click()}
                  />
                  <button
                    type="button"
                    className="mt-2 text-xs text-gray-500 underline hover:text-red-500"
                    onClick={(e) => { e.stopPropagation(); setImageFile(null); if (fileRef.current) fileRef.current.value = ''; }}
                  >重新選擇</button>
                </>
              ) : (
                <div className="text-center text-sm text-gray-400">
                  <div className="mb-1 text-3xl">📄</div>
                  <div>拖放或點此選擇發票照片</div>
                </div>
              )}
              <input ref={fileRef} type="file" accept={RECEIPT_IMAGE_ACCEPT} className="hidden"
                onChange={(e) => handleFile(e.target.files?.[0])} />
            </div>
          </div>

            </>
          )}

          <div>
            <label className="mb-1 block text-sm font-semibold text-gray-700" htmlFor="reconcile-note">
              備註
              <span className="ml-2 font-normal text-gray-400">（選填，僅供內部稽核紀錄查閱）</span>
            </label>
            <textarea
              id="reconcile-note"
              value={note}
              maxLength={500}
              rows={2}
              disabled={busy}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：家長來電補充說明、對帳異常處理方式"
              className="w-full resize-y rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand-teal focus:outline-none disabled:bg-gray-100"
            />
          </div>

          <div className="rounded-lg bg-amber-50 p-3 text-xs text-amber-700">
            {isLegacy
              ? (
                <>
                  {`舊系統轉移：對帳後開通此付款單的 ${checkout.sub_orders?.length || 0} 筆子訂單，不寄通知信給家長；涵蓋的舊單號 5 分鐘內同步到舊家教系統反查。`}
                  {legacyLookupSeq && (
                    <>
                      {' '}
                      {/* 開新分頁：這是還沒送出的對帳表單（含已選的發票照片），同分頁跳走會整個丟掉。 */}
                      <Link
                        to={`/reconcile/legacy-lookup?orderNo=${encodeURIComponent(legacyLookupSeq)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-semibold underline hover:text-amber-900"
                      >
                        到舊家教系統反查確認
                      </Link>
                    </>
                  )}
                </>
              )
              : multiFamily
              ? `對帳後系統將一次開通此付款單的 ${checkout.sub_orders?.length || 0} 筆子訂單，並依家庭分別保存及推播各自的發票。`
              : `對帳後系統將一次開通此付款單的 ${checkout.sub_orders?.length || 0} 筆子訂單，並透過 LINE 推播發票通知給家長。`}
          </div>
        </div>

        {/* ── 固定 Footer ── */}
        <div className="shrink-0 flex justify-end gap-3 border-t border-gray-100 px-6 py-4">
          <button type="button" disabled={busy}
            className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50"
            onClick={onCancel}>取消</button>
          <button type="button" disabled={!canSubmit}
            className="rounded-lg bg-brand-green px-4 py-2 text-sm font-bold text-white hover:bg-brand-teal disabled:opacity-50"
            onClick={handleSubmit}>
            {uploading ? '上傳中…' : busy ? '處理中…' : multiFamily ? `確認 ${invoiceFamilies.length} 張發票並對帳` : '確認對帳'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function ReconcilePage() {
  const toast = useToast();
  const { isAdmin, venueIds, user } = useAuth();
  // 對帳改由行政櫃檯處理：staff 亦可對帳（後端 reconcile 已開放 staff）。
  const canReconcile = true;
  const [list, setList] = useState(null);
  const [venues, setVenues] = useState([]);
  const [loadError, setLoadError] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  // 團購對帳：核准時每個家庭一張 checkout，同團的會散在清單各處。
  // 點「同團」就把畫面收斂到那一團，方便一起核對帳款。空字串＝沒有聚焦。
  const [groupFocus, setGroupFocus] = useState('');
  const [cancelling, setCancelling] = useState(null);
  // U14 退回補件：與「取消付款單」並存。多數退回其實只是付款資料填錯，
  // 用取消會讓家長得從頭報名一次。
  const [returning, setReturning] = useState(null);
  const [returnReason, setReturnReason] = useState('');
  const [returnBusy, setReturnBusy] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelBusy, setCancelBusy] = useState(false);
  const [expanded, setExpanded] = useState({});
  const loadVersionRef = useRef(0);

  async function load(venueId = filters.venueId) {
    const loadVersion = ++loadVersionRef.current;
    setIsRefreshing(true);
    setLoadError('');
    try {
      // 場館篩選送進 API；後端仍以 token venue_ids 交集裁判，不能只相信前端下拉選單。
      const [data, vs] = await Promise.all([
        checkoutsApi.list({
          status: 'pending', venueId: venueId || undefined,
          submittedFrom: filters.submittedFrom || undefined,
          submittedTo: filters.submittedTo || undefined,
        }),
        venuesApi.list(),
      ]);
      // 場館下拉快速切換時，舊請求不可覆蓋較新的篩選結果。
      if (loadVersion !== loadVersionRef.current) return;
      setList(Array.isArray(data) ? data : []);
      setVenues(Array.isArray(vs) ? vs : []);
      setIsRefreshing(false);
    } catch (err) {
      if (loadVersion !== loadVersionRef.current) return;
      const message = err?.response?.data?.error || '載入待對帳清單失敗';
      setLoadError(message);
      setIsRefreshing(false);
      toast.error(message);
    }
  }
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [filters.venueId, filters.submittedFrom, filters.submittedTo]);

  const coachOptions = useMemo(() => {
    const names = new Set((list || []).flatMap((r) => (r.sub_orders || []).map((o) => o.coach)).filter(Boolean));
    return [...names].sort().map((name) => ({ value: name, label: name }));
  }, [list]);

  const courseTypeOptions = useMemo(() => {
    const types = new Set((list || []).flatMap((r) => (r.sub_orders || []).map((o) => o.course_type)).filter((t) => t != null));
    return [...types].sort((a, b) => a - b).map((t) => ({ value: String(t), label: courseTypeLabel(t) }));
  }, [list]);

  // 建單人（2026-11-03）：每個帳號都能篩出自己建的單；家長自己報名的沒有建單人。
  const createdByOptions = useMemo(() => {
    const names = new Set((list || []).flatMap((r) => (r.sub_orders || []).map((o) => o.created_by_name)).filter(Boolean));
    return [
      { value: '', label: '全部' },
      { value: '__me__', label: '我建的' },
      { value: '__parent__', label: '家長自己報名' },
      ...[...names].sort().map((name) => ({ value: name, label: name })),
    ];
  }, [list]);

  const isVenueScoped = !isAdmin;
  const venueOptions = useMemo(() => {
    const allowed = isVenueScoped
      ? venues.filter((venue) => venueIds.map(String).includes(String(venue.id)))
      : venues;
    return [
      { value: '', label: isVenueScoped ? '全部（我的場館）' : '全部場館' },
      ...allowed.map((venue) => ({ value: String(venue.id), label: venue.name || venue.id })),
    ];
  }, [venues, isVenueScoped, venueIds]);

  const filterFields = [
    { key: 'submitted', label: '報名日期', type: 'dateRange', maxMonths: 3 },
    { key: 'phone', label: '行動電話', type: 'input', placeholder: '家長手機' },
    { key: 'parentName', label: '家長姓名', type: 'input' },
    { key: 'studentName', label: '學員姓名', type: 'input' },
    { key: 'coach', label: '教練', type: 'combo', options: coachOptions, placeholder: '可輸入或選擇' },
    { key: 'courseType', label: '組別', type: 'select',
      options: [{ value: '', label: '全部' }, ...courseTypeOptions] },
    { key: 'venueId', label: '場館', type: 'select', options: venueOptions },
    { key: 'last5', label: '末五碼', type: 'input', placeholder: '轉帳末 5 碼' },
    { key: 'orderKind', label: '訂單類型', type: 'select',
      options: [{ value: '', label: '全部' }, { value: 'trial', label: '試上' }, { value: 'standard', label: '一般' }] },
    { key: 'createdBy', label: '建單人', type: 'select', options: createdByOptions },
  ];

  const filteredList = useMemo(() => {
    if (!Array.isArray(list)) return [];
    const phoneQ = filters.phone.trim();
    const parentQ = filters.parentName.trim().toLowerCase();
    const studentQ = filters.studentName.trim().toLowerCase();
    const coachQ = filters.coach.trim().toLowerCase();
    const last5Q = filters.last5.trim();
    const venueQ = filters.venueId;
    return list.filter((r) => {
      if (groupFocus && String(r.group_order?.id || '') !== groupFocus) return false;
      // submitted_at 是帶 Z 的 UTC 時刻，直接 slice 拿到的是 UTC 日期 —— 台北 00:00~08:00
      // 送出的單會被歸到前一天，日期篩選就會漏單。先轉台北日期再比。
      const submittedYMD = r.submitted_at ? toTaipeiDateTimeInput(r.submitted_at).slice(0, 10) : '';
      if (filters.submittedFrom && submittedYMD < filters.submittedFrom) return false;
      if (filters.submittedTo && submittedYMD > filters.submittedTo) return false;
      const orders = r.sub_orders || [];
      if (phoneQ && !(r.parent_phone || '').includes(phoneQ) && !orders.some((o) => (o.parent_phone || '').includes(phoneQ))) return false;
      if (parentQ && !(r.parent_name || '').toLowerCase().includes(parentQ) && !orders.some((o) => (o.parent_name || '').toLowerCase().includes(parentQ))) return false;
      if (studentQ && !orders.some((o) => (o.students || []).some((s) => (s || '').toLowerCase().includes(studentQ)))) return false;
      if (coachQ && !orders.some((o) => (o.coach || '').toLowerCase().includes(coachQ))) return false;
      if (filters.courseType && !orders.some((o) => String(o.course_type) === filters.courseType)) return false;
      if (venueQ && !checkoutVenueEntries(r).some((venue) => venue.venue_id === venueQ)) return false;
      if (last5Q && !(r.transfer_last_5 || '').includes(last5Q)) return false;
      if (filters.orderKind === 'trial' && !isTrialCheckout(r)) return false;
      if (filters.orderKind === 'standard' && isTrialCheckout(r)) return false;
      if (filters.createdBy === '__me__' && !orders.some((o) => user && o.created_by && String(o.created_by) === String(user.id))) return false;
      if (filters.createdBy === '__parent__' && orders.some((o) => o.created_by)) return false;
      if (filters.createdBy && !filters.createdBy.startsWith('__') && !orders.some((o) => o.created_by_name === filters.createdBy)) return false;
      return true;
    });
  }, [list, filters, groupFocus]);

  // 聚焦中那一團的摘要。從清單任一筆拿即可 —— 同團每張付款單帶的是同一份。
  // 必須放在下面 `if (!list) return` 之前：hook 數量每次 render 都要一樣，放在後面的話
  // 清單載入前後 hook 數不同，React 丟 #310，整頁變成「頁面發生錯誤」（2026-09-23 正式站）。
  const groupFocusInfo = useMemo(() => {
    if (!groupFocus) return null;
    const hit = (list || []).find((r) => String(r.group_order?.id || '') === groupFocus);
    return hit ? hit.group_order : null;
  }, [list, groupFocus]);

  async function handleCancelConfirm() {
    if (!cancelling) return;
    const reason = cancelReason.trim();
    if (!reason) { toast.warning('請填寫取消原因'); return; }
    setCancelBusy(true);
    try {
      await checkoutsApi.cancel(cancelling.checkout_id, { reason });
      // 僅在 API 成功後才移除；失敗時保留原列，避免前端假裝取消成功。
      setList((prev) => (prev || []).filter((row) => row.checkout_id !== cancelling.checkout_id));
      toast.success('已取消此付款單');
      setCancelling(null);
      setCancelReason('');
    } catch (err) {
      toast.error(err?.response?.data?.error || '取消失敗');
    } finally {
      setCancelBusy(false);
    }
  }

  async function handleReturnConfirm() {
    if (!returning) return;
    const reason = returnReason.trim();
    if (!reason) { toast.warning('請填寫退回原因'); return; }
    // 後端以單筆 enrollment 為入口，但有 checkout_id 時會一併退回整張 checkout 的付款狀態，
    // 與家長端 payment-proof 的 checkout 層級語意一致，故傳第一筆子訂單即可。
    const firstId = returning.sub_orders?.[0]?.id;
    if (!firstId) { toast.error('此付款單沒有可退回的子訂單'); return; }
    setReturnBusy(true);
    try {
      await enrollmentsApi.returnForFix(firstId, reason);
      toast.success('已退回補件，家長可重新填寫付款資料');
      setReturning(null);
      setReturnReason('');
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || '退回補件失敗');
    } finally {
      setReturnBusy(false);
    }
  }

  if (!list && !loadError) return <LoadingSpinner fullPage />;

  if (loadError) {
    return (
      <>
        <PageHeader title="待對帳清單" subtitle="目前無法確認查詢結果" />
        <FilterBar fields={filterFields} values={filters} onChange={setFilters} onReset={() => setFilters(EMPTY_FILTERS)} />
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <p>{loadError}。目前不顯示舊結果或空清單，避免誤判。</p>
          <button type="button" onClick={() => load()} className="mt-2 rounded border border-red-300 bg-white px-3 py-1.5 font-semibold">重新查詢</button>
        </div>
      </>
    );
  }

  const venueName = (id) => venues.find((v) => v.id === id)?.name || id;

  const exportRows = (list || []).flatMap((checkout) => (
    (checkout.sub_orders || []).map((order) => ({
      ...order,
      parent_name: checkout.parent_name || order.parent_name,
      parent_phone: checkout.parent_phone || order.parent_phone,
      transfer_last_5: checkout.transfer_last_5 || order.transfer_last_5,
      payment_proof_url: checkout.payment_proof_url || order.payment_proof_url,
    }))
  ));

  const columns = [
    {
      key: 'checkout_id',
      label: 'Checkout_ID',
      render: (r) => (
        <div className="min-w-[132px]">
          <button
            type="button"
            className="text-left font-mono text-xs text-brand-primary underline-offset-2 hover:underline"
            onClick={() => setExpanded((prev) => ({ ...prev, [r.checkout_id]: !prev[r.checkout_id] }))}
          >
            {r.checkout_id}
          </button>
          {/* 窄螢幕橫向表格時，仍在第一欄呈現館別，不能只藏在右側欄位。 */}
          <VenueBadges checkout={r} className="mt-1 md:hidden" />
        </div>
      ),
    },
    {
      key: 'venues',
      label: '場館',
      render: (r) => <VenueBadges checkout={r} />,
    },
    { key: 'submitted_at', label: '送出時間', render: (r) => <span className="text-xs text-gray-600">{formatTWDateTime(r.submitted_at)}</span> },
    {
      key: 'parent',
      label: '家長',
      render: (r) => (
        <div>
          <div className="font-medium">{r.requires_separate_invoices ? `${r.family_count} 個家庭` : r.parent_name}</div>
          <div className="text-xs text-gray-500">{r.requires_separate_invoices ? '需分開立發票' : r.parent_phone}</div>
          {isTrialCheckout(r) && (
            <span className="mt-1 inline-flex rounded-full border border-teal-300 bg-teal-50 px-2 py-0.5 text-[11px] font-bold text-teal-700">
              試上{r.payment_method === 'on_site' ? '・現場付費' : ''}
            </span>
          )}
          {r.requires_separate_invoices && (
            <span className="mt-1 inline-flex rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-700">
              {r.family_count} 張家庭發票
            </span>
          )}
          {/* 團購核准時是「每個家庭一張 checkout」，同團的會散在清單各處，櫃檯很難
              知道它們是同一團。只有「已核准」而且不只一家才給入口 —— 一家的團點下去
              畫面不會變，等於騙人按。 */}
          {r.group_order?.status === 'approved' && r.group_order.checkout_count > 1 && (
            <button
              type="button"
              onClick={() => setGroupFocus(r.group_order.id)}
              title={'只顯示這一團的付款單（同團 ' + r.group_order.checkout_count + ' 家）'}
              className="mt-1 inline-flex items-center gap-1 rounded-full border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100"
            >
              團購・同團 {r.group_order.checkout_count} 家 →
            </button>
          )}
        </div>
      ),
    },
    {
      key: 'sub_orders',
      label: '子訂單',
      render: (r) => {
        const open = !!expanded[r.checkout_id];
        const orders = r.sub_orders || [];
        return (
          <div className="min-w-[260px]">
            <button
              type="button"
              className="rounded-md border border-gray-300 px-2 py-1 text-xs font-bold text-gray-700 hover:bg-gray-50"
              onClick={() => setExpanded((prev) => ({ ...prev, [r.checkout_id]: !prev[r.checkout_id] }))}
            >
              {open ? '收合' : '展開'} {orders.length} 筆
            </button>
            {open && (
              <div className="mt-2 space-y-2">
                {orders.map((order) => (
                  <div key={order.id} className="rounded-md bg-gray-50 p-2 text-xs text-gray-700">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-gray-500">{order.id}</span>
                      <span className="font-mono font-bold text-brand-primary">{formatTWD(order.final_price)}</span>
                    </div>
                    <div className="mt-1">{(order.students || []).join('、') || '—'}</div>
                    {r.requires_separate_invoices && (
                      <div className="mt-0.5 font-medium text-amber-700">
                        發票歸戶：{order.parent_name || '未命名家長'}／{order.parent_phone || '未提供手機'}
                      </div>
                    )}
                    <div className="mt-0.5 text-gray-500">
                      {order.coach}／{order.venue_name || venueName(order.venue_id)}／{courseTypeLabel(order.course_type)}／第 {order.period_number || 1} 期
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      },
    },
    { key: 'total_amount', label: '應收總額', className: 'text-right', render: (r) => <span className="font-mono">{formatTWD(r.total_amount)}</span> },
    { key: 'transfer_last_5', label: '末 5 碼', className: 'text-center', render: (r) => <span className="font-mono">{r.transfer_last_5}</span> },
    {
      key: 'actions', label: '操作', className: 'text-right',
      render: (r) => {
        if (r.payment_status === 'cancelled') {
          return <StatusBadge tone={STATUS_TONE.cancelled}>已取消</StatusBadge>;
        }
        if (!canReconcile) {
          return <span className="text-xs text-gray-400" title="僅主管 / 管理員可對帳">唯讀</span>;
        }
        return (
          <div className="flex justify-end gap-2">
            <button className="rounded-md bg-brand-green px-3 py-1.5 text-xs font-bold text-white hover:bg-brand-teal"
              onClick={() => setConfirming(r)}>對帳通過</button>
            <button className="rounded-md border border-amber-400 px-3 py-1.5 text-xs font-bold text-amber-600 hover:bg-amber-50"
              title="退回讓家長補正付款資料，訂單保留、不需重新報名"
              onClick={() => { setReturnReason(''); setReturning(r); }}>退回補件</button>
            <button className="rounded-md border border-gray-300 px-3 py-1.5 text-xs font-bold text-gray-600 hover:bg-gray-100"
              onClick={() => { setCancelReason(''); setCancelling(r); }}>取消</button>
          </div>
        );
      },
    },
  ];

  return (
    <div>
      <PageHeader
        title="待對帳清單"
        subtitle={`F-M02 · ${isRefreshing ? '查詢更新中' : `目前篩選 ${filteredList.length} 筆／符合日期的待對帳共 ${list.length} 筆`}${isVenueScoped ? '（限您管轄的場館）' : ''}`}
        actions={
          <ExportMenu
            disabled={!list || list.length === 0}
            onExportCsv={() => {
              if (!list || list.length === 0) { toast.error('沒有可匯出的資料'); return; }
              exportEnrollmentsCsv({ filenamePrefix: 'reconcile', enrollments: exportRows, venueName });
              toast.success(`已匯出 ${exportRows.length} 筆子訂單資料 (CSV)`);
            }}
            onExportXlsx={() => {
              if (!list || list.length === 0) { toast.error('沒有可匯出的資料'); return; }
              exportEnrollmentsXlsx({ filenamePrefix: 'reconcile', enrollments: exportRows, venueName })
                .then(() => toast.success(`已匯出 ${exportRows.length} 筆子訂單資料 (XLSX)`))
                .catch(() => toast.error('匯出失敗，請稍後再試'));
            }}
          />
        }
      />
      <FilterBar fields={filterFields} values={filters} onChange={setFilters} onReset={() => setFilters(EMPTY_FILTERS)} />
      {/* 條件是 groupFocus 而不是 groupFocusInfo：把該團最後一張對帳完之後，
          list 裡就再也找不到這個 group id，groupFocusInfo 會變 null。若橫幅跟著消失，
          過濾條件卻還在，表格會永久空白而且沒有出口。 */}
      {groupFocus && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-300 bg-indigo-50 px-4 py-2">
          <div className="text-sm text-indigo-900">
            {!groupFocusInfo && '這一團的付款單都已經對帳完了。'}
            {groupFocusInfo && <>只顯示這一團的付款單・同團 <b>{groupFocusInfo.checkout_count}</b> 家</>}
            {/* 清單只載入「待對帳」的，同團已經對完的那幾家不在畫面上。講清楚，
                不然櫃檯會以為這團只有這幾家。 */}
            {groupFocusInfo && groupFocusInfo.checkout_count > groupFocusInfo.pending_checkout_count && (
              <span className="ml-1 text-indigo-700">
                （其中 {groupFocusInfo.checkout_count - groupFocusInfo.pending_checkout_count} 家已不在待對帳清單）
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setGroupFocus('')}
            className="rounded-full border border-indigo-300 bg-white px-3 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
          >
            顯示全部
          </button>
        </div>
      )}
      {isRefreshing
        ? <div role="status" className="rounded-lg border border-gray-200 bg-white p-6 text-center text-sm text-gray-600">正在更新符合條件的付款單…</div>
        : <DataTable columns={columns} rows={filteredList} rowKey={(r) => r.checkout_id} empty="目前沒有符合條件的待對帳付款單" />}

      {confirming && (
        <InvoiceModal
          checkout={confirming}
          canReconcile={canReconcile}
          onCancel={() => setConfirming(null)}
          onDone={() => { setConfirming(null); load(); }}
        />
      )}
      <ConfirmDialog
        open={!!returning}
        title="退回補件？"
        confirmLabel="確定退回補件" cancelLabel="返回"
        busy={returnBusy} confirmDisabled={!returnReason.trim()}
        onConfirm={handleReturnConfirm}
        onCancel={() => {
          if (returnBusy) return;
          setReturning(null);
          setReturnReason('');
        }}
      >
        {returning && (
          <div className="space-y-3">
            <p>
              {returning.parent_name}／{returning.sub_orders?.length || 0} 筆子訂單，末 5 碼 {returning.transfer_last_5 || '—'}。
              退回後訂單<strong>保留</strong>並回到「待繳款」，原本的末 5 碼與匯款證明會清空供家長重填，
              家長會收到 LINE 通知看到下方原因。不需要重新報名。
            </p>
            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-gray-700">退回原因 <span className="text-brand-error">*</span></span>
              <textarea
                value={returnReason}
                maxLength={500}
                rows={3}
                disabled={returnBusy}
                onChange={(e) => setReturnReason(e.target.value)}
                placeholder="例如：轉帳末 5 碼與帳戶紀錄不符，請重新確認後填寫"
                className="w-full resize-y rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand-teal focus:outline-none disabled:bg-gray-100"
              />
            </label>
          </div>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={!!cancelling}
        title="確定取消此筆付款單？"
        confirmLabel="確定取消" cancelLabel="返回"
        tone="danger" busy={cancelBusy} confirmDisabled={!cancelReason.trim()}
        onConfirm={handleCancelConfirm}
        onCancel={() => {
          if (cancelBusy) return;
          setCancelling(null);
          setCancelReason('');
        }}
      >
        {cancelling && (
          <div className="space-y-3">
            <p>
              {cancelling.parent_name}／{cancelling.sub_orders?.length || 0} 筆子訂單，末 5 碼 {cancelling.transfer_last_5 || '—'}。
              取消後會從待對帳清單移除，仍可在「所有報名」的已取消篩選中追查。
            </p>
            <label className="block">
              <span className="mb-1 block text-xs font-semibold text-gray-700">取消原因 <span className="text-brand-error">*</span></span>
              <textarea
                value={cancelReason}
                maxLength={500}
                rows={3}
                disabled={cancelBusy}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="請記錄取消原因（最多 500 字）"
                className="w-full resize-y rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand-teal focus:outline-none disabled:bg-gray-100"
              />
            </label>
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
