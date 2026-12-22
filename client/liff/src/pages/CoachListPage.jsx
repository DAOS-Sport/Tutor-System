import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { coachesApi } from '../api/coaches';
import { coursesApi } from '../api/courses';
import { venuesApi } from '../api/venues';
import CoachCard, { coachCardPrice } from '../components/CoachCard';
import CoachDetailModal from '../components/CoachDetailModal';
import LoadingSpinner from '../components/LoadingSpinner';
import PaymentDisclaimerModal from '../components/PaymentDisclaimerModal';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { courseTypeLabel, formatTWD } from '../utils/format';
import { hasCoursePricing } from '../../../shared/coursePricing';
import { coachMatchesVenue } from '../utils/venues';
import { filterCoaches, getTeachingItemOptions } from '../utils/coachFilters.mjs';
import { useGuideDemo } from '../utils/guideDemo';
import { coachListErrorMessage } from '../utils/homeVenue.mjs';
import { homeOrArea } from '../utils/areaEntry.mjs';
import { venueOutOfParentZone } from '../utils/venueZone.mjs';

const SELECT_CLASS = 'mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 focus:border-brand-teal focus:outline-none';

function guidePriceInfo(guide) {
  const data = guide?.bootData;
  return data ? { original_price: data.basePrice, tier_prices: data.tierPrices,
    trial_price: data.trialPrice, sessions_per_period: data.sessionsPerPeriod } : null;
}

export default function CoachListPage() {
  const guide = useGuideDemo();
  const [params] = useSearchParams();
  const venueId = params.get('venue');
  const courseType = Number(params.get('courseType') || 1);
  const isTrial = params.get('trial') === '1'; // 試上流程（/trial 入口）一路帶到報名頁
  const navigate = useNavigate();
  const toast = useToast();
  const { parent } = useAuth();
  const homeVenueId = homeOrArea(parent?.primary_venue_id);

  const [coaches, setCoaches] = useState(() => guide?.coach ? [guide.coach] : null);
  const [venue, setVenue] = useState(() => guide?.venue || null);
  const [basePrice, setBasePrice] = useState(() => guide?.bootData?.basePrice || 0);
  const [priceInfo, setPriceInfo] = useState(() => guidePriceInfo(guide)); // base-price 完整回應（trial_price / sessions_per_period）
  const [detailCoach, setDetailCoach] = useState(null);   // 「看詳細介紹」開啟的教練
  const [loadError, setLoadError] = useState(null);
  const [levelFilter, setLevelFilter] = useState('all'); // 'all' | 'senior' | 'regular'
  const [teachingItem, setTeachingItem] = useState('');
  const [nameQuery, setNameQuery] = useState('');
  const [pendingCoach, setPendingCoach] = useState(null);

  useEffect(() => {
    if (guide?.venue && guide?.coach) {
      setCoaches([guide.coach]);
      setVenue(guide.venue);
      setBasePrice(guide.bootData?.basePrice || 0);
      setPriceInfo(guidePriceInfo(guide));
      setLoadError(null);
      return undefined;
    }
    if (!venueId) {
      setLoadError('未指定場館，請從首頁重新選擇');
      return;
    }
    let alive = true;
    setLoadError(null);
    Promise.all([
      coachesApi.list({ venueId }),
      venuesApi.detail(venueId),
      coursesApi.basePrice(courseType, venueId),
      homeVenueId && homeVenueId !== venueId ? venuesApi.list() : [],
    ])
      .then(([cs, v, bp, venues]) => {
        if (!alive) return;
        if (venueOutOfParentZone(venues, venueId, homeVenueId)) {
          setLoadError('這個場館不在您的館別可報名範圍，請從首頁重新選擇');
          return;
        }
        if (!v) {
          setLoadError('找不到此場館');
          return;
        }
        if (!hasCoursePricing(bp?.original_price, bp?.sessions_per_period)) {
          throw new Error('課程定價資料不完整');
        }
        setCoaches(cs || []);
        setVenue(v);
        setBasePrice(bp.original_price);
        setPriceInfo(bp);
      })
      .catch((err) => {
        if (!alive) return;
        const message = coachListErrorMessage(err);
        setLoadError(message);
        toast.error(message);
      });
    return () => {
      alive = false;
    };
  }, [venueId, courseType, toast, guide?.index, homeVenueId]);

  function handleCoachSelect(coach) {
    if (guide) return;
    setPendingCoach(coach);
  }

  function handleDisclaimerAgree() {
    if (guide) return;
    const c = pendingCoach;
    setPendingCoach(null);
    navigate(`/enroll?venue=${venueId}&courseType=${courseType}&coach=${c.id}${isTrial ? '&trial=1' : ''}`);
  }

  const venueCoaches = useMemo(() => {
    if (!Array.isArray(coaches)) return [];
    return coaches.filter((coach) => coachMatchesVenue(coach, [venueId, venue?.id, venue?.name]));
  }, [coaches, venueId, venue?.id, venue?.name]);

  const teachingItems = useMemo(() => getTeachingItemOptions(venueCoaches), [venueCoaches]);
  const selectedItem = teachingItems.includes(teachingItem) ? teachingItem : '';
  const filteredCoaches = useMemo(
    () => filterCoaches(venueCoaches, { level: levelFilter, item: selectedItem, name: nameQuery }),
    [venueCoaches, levelFilter, selectedItem, nameQuery],
  );

  const realCoachCount = useMemo(
    () => filteredCoaches.filter((coach) => !coach.is_placeholder).length,
    [filteredCoaches],
  );

  if (loadError) {
    return (
      <div className="px-4 py-8 text-center">
        <div className="mb-3 text-sm text-brand-error">{loadError}</div>
        <button
          type="button"
          onClick={() => navigate('/', { replace: true })}
          className="rounded-lg bg-brand-primary px-4 py-2 text-sm font-bold text-white"
        >
          回首頁
        </button>
      </div>
    );
  }
  if (!coaches || !venue) return <LoadingSpinner fullPage label="載入教練中…" />;

  return (
    <div className="px-4 py-4">
      <div className="mb-4 rounded-lg bg-brand-primary/5 px-3 py-2 text-xs text-brand-primary">
        <span className="font-bold">{venue.name}</span>
        <span className="mx-1.5 text-gray-300">·</span>
        <span>{courseTypeLabel(courseType)}</span>
        {isTrial && (
          <>
            <span className="mx-1.5 text-gray-300">·</span>
            <span className="rounded-full bg-brand-teal/10 px-2 py-0.5 font-bold text-brand-teal">試上單次課</span>
          </>
        )}
      </div>

      {coaches.length > 0 && (
        <div className="mb-3 grid grid-cols-2 gap-2">
          <label className="text-xs text-gray-600">
            教練分類
            <select
              aria-label="教練分類"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.currentTarget.value)}
              className={SELECT_CLASS}
            >
              <option value="all">全部</option>
              <option value="senior">資深教練</option>
              <option value="regular">一般教練</option>
            </select>
          </label>
          <label className="text-xs text-gray-600">
            教學項目
            <select
              aria-label="教學項目"
              value={selectedItem}
              onChange={(e) => setTeachingItem(e.currentTarget.value)}
              className={SELECT_CLASS}
            >
              <option value="">全部</option>
              {teachingItems.map((item) => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <input
            type="text"
            value={nameQuery}
            onChange={(e) => setNameQuery(e.target.value)}
            placeholder="搜尋教練姓名"
            className="col-span-2 rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 placeholder:text-gray-400 focus:border-brand-teal focus:outline-none"
          />
        </div>
      )}

      {coaches.length === 0 && <p className="mb-3 text-xs text-gray-500">此場館暫無可預約教練</p>}
      {coaches.length > 0 && (
        <p className="mb-3 text-xs text-gray-500">
          {`共 ${realCoachCount} 位教練${filteredCoaches.some((coach) => coach.is_placeholder) ? '；另可選擇「待分配」' : ''}，金色徽章為「資深教練」（含學習歷程服務）`}
        </p>
      )}

      {coaches.length > 0 && filteredCoaches.length === 0 && (
        <div className="rounded-lg border border-dashed border-gray-300 px-4 py-10 text-center text-sm text-gray-400">
          查無符合條件的教練，請調整篩選條件或搜尋關鍵字
        </div>
      )}

      {filteredCoaches.length > 0 && (
        <div className="space-y-3">
          {filteredCoaches.map((c) => (
            <CoachCard
              key={c.id}
              coach={c}
              basePrice={basePrice}
              tierPrices={priceInfo?.tier_prices}
              isTrial={isTrial}
              trialPrice={priceInfo?.trial_price}
              sessionsPerPeriod={priceInfo?.sessions_per_period}
              seats={courseType}
              demo={!!guide}
              onSelect={() => handleCoachSelect(c)}
              onDetail={() => setDetailCoach(c)}
            />
          ))}
        </div>
      )}

      {detailCoach && (() => {
        // 詳細頁底部的價格要與小卡一致 —— 兩邊各算一次遲早會分岔，所以用小卡同一支 coachCardPrice。
        const { total, note } = coachCardPrice({
          coach: detailCoach, basePrice, tierPrices: priceInfo?.tier_prices, isTrial,
          trialPrice: priceInfo?.trial_price, sessionsPerPeriod: priceInfo?.sessions_per_period, seats: courseType,
        });
        return (
          <CoachDetailModal
            coach={detailCoach}
            venueId={venueId}
            venueNames={venue?.name ? [venue.name] : []}
            priceLabel={total == null ? '價格待確認' : formatTWD(total)}
            priceNote={note}
            onClose={() => setDetailCoach(null)}
            onSelect={() => { if (total == null) return; const c = detailCoach; setDetailCoach(null); handleCoachSelect(c); }}
          />
        );
      })()}

      <PaymentDisclaimerModal
        open={!!pendingCoach}
        onAgree={handleDisclaimerAgree}
        onCancel={() => setPendingCoach(null)}
      />
    </div>
  );
}
