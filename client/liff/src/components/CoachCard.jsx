import React from 'react';
import { formatTWD } from '../utils/format';
import { hasCoursePricing, resolvePricingMultiplier, resolveCurrentUnitPrice, resolveTrialUnitPrice } from '../../../shared/coursePricing';

const CHIP = 'rounded-md bg-brand-teal/10 px-1.5 py-0.5 text-[11px] font-medium text-brand-teal';

// Ragic H01 教學項目 → 圖示；沒列在這裡的項目只顯示文字。
const TEACHING_ITEM_ICONS = new Map([
  ['游泳', '🏊'],
  ['羽球', '🏸'],
  ['網球', '🎾'],
  ['籃球', '🏀'],
  ['伸展瑜伽', '🧘'],
]);

// 1對N 個人報名一次要選滿 N 位（min=max=組別），結帳金額＝單價 × N，所以卡片顯示這個最終金額。
// 小卡與詳細介紹共用這一支，兩邊才不會各算各的。
export function coachCardPrice({ coach, basePrice, tierPrices = null, isTrial = false, trialPrice = null, sessionsPerPeriod = null, seats = 1 }) {
  // 不可自己乘係數：課別對該加成級距若有落定明價，要以明價為準（與後端成交金額同源）。
  const multiplier = resolvePricingMultiplier(coach.multiplier, coach.pricing_multiplier);
  const priceReady = multiplier != null && hasCoursePricing(basePrice, sessionsPerPeriod);
  const adjusted = priceReady ? resolveCurrentUnitPrice(basePrice, multiplier, tierPrices) : null;
  const trialUnit = resolveTrialUnitPrice(basePrice, multiplier, tierPrices, trialPrice, sessionsPerPeriod);
  const unit = isTrial ? trialUnit : adjusted;
  const n = Math.max(1, Math.floor(Number(seats)) || 1);
  const unitLabel = isTrial ? '試上 1 堂' : priceReady ? `${Number(sessionsPerPeriod)} 堂` : '堂數待確認';
  return {
    multiplier,
    priceReady,
    unit,
    seats: n,
    total: unit == null ? null : unit * n,
    originalTotal: Number(basePrice) * n,
    note: n > 1 ? `${n} 人・${unitLabel}` : unitLabel,
  };
}

export default function CoachCard({ coach, basePrice, tierPrices = null, onSelect, onDetail = null, isTrial = false, trialPrice = null, sessionsPerPeriod = null, seats = 1 }) {
  const isPlaceholder = !!coach.is_placeholder;
  const { multiplier, unit, seats: n, total: displayPrice, originalTotal, note } = coachCardPrice({
    coach, basePrice, tierPrices, isTrial, trialPrice, sessionsPerPeriod, seats,
  });
  const initial = isPlaceholder ? '待' : (coach.name || '？').slice(0, 1);
  const [avatarFailed, setAvatarFailed] = React.useState(false);
  const coefficientPct = multiplier == null ? null : Math.round(multiplier * 100);
  const isAdjustedCoefficient = coefficientPct != null && coefficientPct !== 100;

  return (
    <button data-guide-placeholder={isPlaceholder || coach.name === '待分配' || undefined}
      type="button"
      onClick={() => displayPrice != null && onSelect?.(coach)}
      className={`group block w-full rounded-2xl border-2 px-4 py-[18px] text-left transition active:scale-[0.99] ${
        isPlaceholder
          ? 'border-dashed border-brand-teal/60 bg-brand-teal/5'
          : isAdjustedCoefficient
          ? 'border-brand-amber bg-gradient-to-br from-amber-50 to-white shadow-sm shadow-amber-100'
          : coach.is_senior
          ? 'border-brand-gold bg-gradient-to-br from-amber-50 to-white'
          : 'border-gray-200 bg-white'
      }`}
    >
      <div className="flex items-start gap-3">
        {/* 有大頭照就畫照片，否則退回姓名首字。
            onError 也要退回 —— 檔案若哪天讀不到（2026-07 就掉過一張介紹圖），
            沒有 fallback 的話家長看到的是一個破圖框，比首字圓圈難看得多。 */}
        <div
          className={`flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full text-xl font-bold ${
            isPlaceholder ? 'bg-brand-teal text-white' : coach.is_senior ? 'bg-brand-gold text-white' : 'bg-brand-primary text-white'
          }`}
        >
          {!isPlaceholder && coach.avatar_url && !avatarFailed ? (
            <img
              src={coach.avatar_url}
              alt=""
              loading="lazy"
              onError={() => setAvatarFailed(true)}
              className="h-full w-full object-cover"
            />
          ) : initial}
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 break-words text-base font-bold text-gray-900">{coach.name}</h3>
            {isPlaceholder && (
              <span className="rounded-full bg-brand-teal/10 px-2 py-0.5 text-xs font-bold text-brand-teal">稍後分派</span>
            )}
            {coach.is_senior && (
              <span className="inline-flex items-center gap-1 rounded-full bg-brand-gold px-2 py-0.5 text-xs font-medium text-white">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M12 2l3 7h7l-5.5 4 2 7L12 16l-6.5 4 2-7L2 9h7z" />
                </svg>
                資深教練
              </span>
            )}

            {/* 只有「家長真的看得到圖」時才出現 —— has_public_media 已經把
                「未發布」算進去了，不然按鈕會開出一個沒有照片的空詳細頁。
                整張卡本身是一顆 button，所以這裡必須擋冒泡；用 span+role 而不是
                巢狀 button（button 裡包 button 是不合法的 HTML）。 */}
            {!isPlaceholder && onDetail && coach.has_public_media && (
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => { e.stopPropagation(); onDetail(); }}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onDetail(); } }}
                className="ml-auto shrink-0 cursor-pointer whitespace-nowrap rounded-full border border-brand-teal/40 bg-brand-teal/5 px-2.5 py-0.5 text-[11px] font-bold text-brand-teal active:bg-brand-teal/15"
              >
                看詳細介紹 ›
              </span>
            )}
          </div>

          {!isPlaceholder && coach.teaching_items?.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {coach.teaching_items.map((item) => (
                <span key={item} className={`${CHIP} inline-flex max-w-full items-center gap-0.5`}>
                  <span className="min-w-0 break-words">{item}</span>
                  {TEACHING_ITEM_ICONS.has(item) && <span aria-hidden="true" className="shrink-0">{TEACHING_ITEM_ICONS.get(item)}</span>}
                </span>
              ))}
            </div>
          )}

          {!isPlaceholder && coach.tags?.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1">
              {coach.tags.map((t) => (
                <span key={t} className={`${CHIP} max-w-full break-words`}>
                  {t}
                </span>
              ))}
            </div>
          )}

          {isPlaceholder ? (
            <p className="mt-2 text-xs leading-relaxed text-gray-600">先完成報名，櫃檯可於後續分派正式教練；不會納入教練介紹或業績。</p>
          ) : coach.bio && (
            <p className="mt-2 break-words text-xs text-gray-600">{coach.bio}</p>
          )}

        </div>
      </div>

      <div className="mt-3 flex items-end justify-between border-t border-gray-100 pt-3">
        <div className="text-xs text-gray-500">
          {isPlaceholder ? '待場館分派正式教練' : <>
          修課係數{' '}
          <span className={`font-bold ${isAdjustedCoefficient ? 'text-brand-amber' : 'text-brand-primary'}`}>
            {coefficientPct == null ? '待確認' : `${coefficientPct}%`}
          </span>
          <span className="ml-2">/ {note}</span>
          </>}
        </div>
        <div className="text-right">
          {isTrial && isPlaceholder && (
            <div className="text-[11px] text-gray-400">試上 1 堂</div>
          )}
          {!isTrial && isAdjustedCoefficient && (
            <div className="text-[11px] text-gray-400 line-through">{formatTWD(originalTotal)}</div>
          )}
          <div className="text-lg font-bold text-brand-primary">{displayPrice == null ? '價格待確認' : formatTWD(displayPrice)}</div>
          {n > 1 && unit != null && (
            <div className="text-[11px] text-gray-400">每人 {formatTWD(unit)}</div>
          )}
        </div>
      </div>
    </button>
  );
}

