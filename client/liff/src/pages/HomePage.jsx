import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import CourseCard from '../components/CourseCard';
import PendingPaymentBanner from '../components/PendingPaymentBanner';
import IncompleteGroupOrdersBanner from '../components/IncompleteGroupOrdersBanner';
import RefundPolicyNotice, { REFUND_POLICY_TITLE } from '../components/RefundPolicyNotice';
import LoadingSpinner from '../components/LoadingSpinner';
import BottomSheet from '../components/BottomSheet';
import { IconEntry } from '../components/IconEntry';
import ReminderCard from '../components/ReminderCard';
import FamilySheet, { FamilyEntry, familySummary } from '../components/FamilySheet';
import useFamilyBlock from '../hooks/useFamilyBlock';
import { promotionsApi } from '../api/promotions';
import { courseTypesApi } from '../api/courseTypes';
import { parentsApi } from '../api/parents';
import { venuesApi } from '../api/venues';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { formatTWDate, formatTWYMD } from '../utils/format';
import { promotionValueLabel } from '../utils/promotionLabel';
import { loadHomeVenueScope, listTypesForHome } from '../utils/homeVenue.mjs';
import { areaMismatch, clearArea, homeOrArea, readArea } from '../utils/areaEntry.mjs';

// 組別卡片的文案（title/subtitle/description）；文案可補缺；報價須選定場館後讀課程需求管理。
const COURSE_TYPES = [
  { type: 1, title: '1 對 1 個別教學', subtitle: '一位學員專屬教練', description: '完全客製化進度，最高效率提升技術。' },
  { type: 2, title: '1 對 2 雙人班', subtitle: '與好友共學', description: '兩位學員共享教練，互相切磋學習。' },
  { type: 3, title: '1 對 3 小團班', subtitle: '小組同訓', description: '三位學員精緻小班，氣氛輕鬆活潑。' },
  { type: 4, title: '1 對 4 團體班', subtitle: '4 人共學', description: '多人團體課，依單人價計費、人數越多越划算。' },
  { type: 5, title: '1 對 5 團體班', subtitle: '5 人共學', description: '多人團體課，依單人價計費、人數越多越划算。' },
  { type: 6, title: '1 對 6 團體班', subtitle: '6 人共學', description: '多人團體課，依單人價計費、人數越多越划算。' },
];
const TYPE_META = Object.fromEntries(COURSE_TYPES.map((t) => [t.type, t]));

// 折扣文字改由 utils/promotionLabel 提供，與教練端今日頁共用同一份實作。
const promotionValue = promotionValueLabel;

// 家庭邀請提醒按「稍後」或 × 之後不再顯示（存在這支手機上；改文案要重新提醒就升版號）。
const FAMILY_PROMPT_KEY = 'daos.liff.familyInvitePrompt.dismissed.v1';
const readFlag = (key) => { try { return localStorage.getItem(key) === '1'; } catch { return false; } };

export default function HomePage() {
  const navigate = useNavigate();
  const { parent } = useAuth();
  const toast = useToast();
  const [promos, setPromos] = useState(null);
  const [types, setTypes] = useState(null);
  const [typesError, setTypesError] = useState('');
  const [homeScoped, setHomeScoped] = useState(false); // 課別是否照家長館別查的
  const homeVenueId = homeOrArea(parent?.primary_venue_id);
  const [mismatch, setMismatch] = useState(null); // 地區專用網址跟自己的館別不同區
  const [areaCleared, setAreaCleared] = useState(false);
  const [policyOpen, setPolicyOpen] = useState(false);
  const [familyOpen, setFamilyOpen] = useState(false);
  const [applyDraft, setApplyDraft] = useState(null);
  const [family, reloadFamily] = useFamilyBlock();
  const promptKey = `${FAMILY_PROMPT_KEY}:${parent?.id || ''}`;
  const [promptDismissed, setPromptDismissed] = useState(() => readFlag(promptKey));
  const familyState = familySummary(family);
  // 只有這位家長自己、而且可以邀請時才提醒；人數拿不到（null／讀取中）就不顯示，不猜。
  const showInvitePrompt = !promptDismissed && !!familyState && familyState.solo && familyState.canInvite;

  function dismissInvitePrompt() {
    try { localStorage.setItem(promptKey, '1'); } catch { /* 存不進去就只在這次瀏覽收起 */ }
    setPromptDismissed(true);
  }

  useEffect(() => {
    let alive = true;
    // 有館別時，優惠與課別都照那個館查；沒填館別或館別停用就不分館。
    // 從別區的專用網址進來時兩樣都不列（該區的單後端不收，自己這區又不是他要找的），只顯示說明。
    const scopeLoad = (async () => {
      const list = homeVenueId || readArea() ? await venuesApi.list() : [];
      const other = areaMismatch(list, homeVenueId);
      if (alive) setMismatch(other);
      return other ? { venueId: null, closed: true, other } : loadHomeVenueScope(() => list, homeVenueId);
    })();
    scopeLoad
      .then((scope) => (scope.other ? [] : promotionsApi.list(scope.venueId)))
      .then((d) => alive && setPromos(Array.isArray(d) ? d : []))
      .catch(() => {
        if (!alive) return;
        // 優惠載入失敗不阻擋首頁，用 toast 提示且把 promos 設為空陣列讓 UI 繼續渲染
        setPromos([]);
        toast.error('優惠資訊載入失敗');
      });
    // 啟用品項取中央來源；載入失敗或空清單都不得補出可購買的預設品項。
    scopeLoad
      .then(async (scope) => {
        const d = await listTypesForHome(scope, courseTypesApi.listActive);
        if (!Array.isArray(d)) throw new Error('課程資料格式不正確');
        if (alive) { setTypes(d); setTypesError(''); setHomeScoped(!!scope.venueId); }
      })
      .catch(() => {
        if (alive) { setTypes([]); setTypesError('課程資訊載入失敗，請稍後再試或洽櫃檯'); }
      });
    return () => {
      alive = false;
    };
  }, [toast, homeVenueId, areaCleared]);

  // 進首頁即主動向 Ragic 同步名單（fire-and-forget；後端節流 5 分、失敗保留鏡像，
  // 故重複呼叫無害）。實際畫面更新在個資頁，這裡只負責「開 webApp 就先同步」。
  useEffect(() => {
    if (parent) parentsApi.sync?.().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 啟用品項、介紹取 API；本地只補文案。首頁尚未選上課場館，
  // 這裡不顯示報價或一期堂數，價格於選館後才顯示。
  const courseCards = useMemo(() => {
    if (!Array.isArray(types)) return [];
    return types
      .slice()
      .sort((a, b) => (a.sort_order - b.sort_order) || (a.course_type - b.course_type))
      .map((t) => {
        const meta = TYPE_META[t.course_type] || {};
        const body = String(t.body || '').trim();
        return {
          type: t.course_type,
          title: t.title || meta.title || t.label,
          subtitle: Number(t.max_students) > 1 ? `每組最多 ${t.max_students} 人` : (meta.subtitle || ''),
          description: body || meta.description || '',
          imageUrl: t.image_url || '',
        };
      });
  }, [types]);

  return (
    <div className="px-4 py-4">
      <section className="mb-5 rounded-2xl bg-gradient-to-br from-brand-primary to-brand-teal p-4 text-white shadow-md">
        <p className="text-xs opacity-90">您好，{parent?.name || '夢想學員'}</p>
        <h2 className="mt-1 text-lg font-bold">準備好開始今天的訓練了嗎？</h2>
        <p className="mt-1 text-xs opacity-80">挑選喜愛的組別與教練，立即報名 ✨</p>
      </section>

      <PendingPaymentBanner />

      <IncompleteGroupOrdersBanner />

      {showInvitePrompt && (
        <ReminderCard
          icon="people"
          title="讓家人也能幫孩子簽到"
          actionLabel="邀請家人"
          onAction={() => setFamilyOpen(true)}
          onLater={dismissInvitePrompt}
          onClose={dismissInvitePrompt}
        >
          邀請家人加入家庭，誰帶孩子來上課，都能用自己的手機簽到。
        </ReminderCard>
      )}

      {/* 四個入口：上課簽到、教學指南、期限退費、我的家庭。
          2026-11-03 老闆指示的使用期限與退費說明（告知義務）改由「期限退費」點開看全文，內容不刪。 */}
      <section className="mb-5 rounded-2xl border border-gray-100 bg-white p-2 shadow-sm">
        <div className="grid grid-cols-4 gap-1">
          <IconEntry
            primary
            data-tour-checkin
            icon="checkin"
            label="上課簽到"
            sub="出席・筆記"
            onClick={() => navigate('/my-courses')}
          />
          <IconEntry data-guide-entry to="/guide" icon="guide" label="教學指南" sub="報名・簽到" />
          <IconEntry icon="clock" label="期限退費" sub="一年內有效" onClick={() => setPolicyOpen(true)} />
          <FamilyEntry block={family} variant="home" onClick={() => setFamilyOpen(true)} />
        </div>
      </section>

      {/* 試上課程入口：僅在有任一品項開放試上（F-A07 trial_enabled）時顯示 */}
      {Array.isArray(types) && types.some((t) => t.trial_enabled === true) && (
        <button
          type="button"
          onClick={() => navigate('/trial')}
          className="mb-5 flex w-full items-center justify-between rounded-2xl bg-brand-teal p-4 text-left text-white active:opacity-90"
        >
          <div>
            <div className="text-sm font-bold">⚡ 試上課程</div>
            <div className="mt-0.5 text-[11px] text-white/80">單堂體驗・現場付費，滿意再續報</div>
          </div>
          <span aria-hidden="true">›</span>
        </button>
      )}

      {/* 進行中優惠（取代原好友推薦 mgm 區塊；好友 mgm 功能已關閉）
          位置在功能入口之下：家長開首頁是要簽到、看課、報名，不是看公告。
          橫向捲動而非垂直堆疊：四檔優惠垂直排開會佔掉整整一屏，把下面的
          「課程組別」擠到摺線以外。
          卡片寬度刻意不滿版，露出下一張的邊：那是「還有更多」的唯一提示，
          沒有它使用者不會知道可以滑。 */}
      {promos === null ? (
        <LoadingSpinner label="載入優惠中…" />
      ) : (
        promos.length > 0 && (
          <section className="mb-5">
            <div className="mb-2 flex items-baseline justify-between">
              <h3 className="text-sm font-bold text-brand-primary">🔥 進行中優惠</h3>
              {promos.length > 1 && (
                <span className="text-[11px] text-gray-400">{promos.length} 檔・可左右滑動</span>
              )}
            </div>
            {/* -mx-4 px-4：抵銷外層容器的左右內距，讓卡片一路捲到螢幕邊緣，
                而不是在畫面中間就被切齊。snap 讓每次停在卡片邊界，不會停在半張。 */}
            <div className="-mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {promos.map((p) => (
                <div
                  key={p.id}
                  className={`${promos.length > 1 ? 'w-[74%]' : 'w-full'} flex shrink-0 snap-start flex-col rounded-xl border-l-4 border-brand-amber bg-amber-50 px-3 py-2.5`}
                >
                  {/* 層級：標題 → 折扣 → 內容。
                      標題吃品牌深藍而不是琥珀 —— 邊框、底色、折扣徽章原本全是琥珀，
                      標題再一起就是一坨同色，看不出主從。琥珀只留給折扣，
                      整張卡才會有一個明確的視覺焦點。 */}
                  <div className="line-clamp-2 text-sm font-bold leading-5 text-brand-primary">
                    {p.title || p.name || '優惠活動'}
                  </div>
                  <div className="mt-1">
                    <span className="inline-block rounded-full bg-brand-amber px-2 py-0.5 text-[11px] font-black leading-4 text-white">
                      {promotionValue(p)}
                    </span>
                  </div>
                  {/* 固定兩行。舊版用 min-h-36 硬撐高度，描述短的那幾檔會留下
                      一大片空白，四張疊起來就是一整屏的空氣。 */}
                  <p className="mt-1.5 line-clamp-2 text-[11px] leading-4 text-gray-600">
                    {p.description || '活動詳情請洽櫃檯'}
                  </p>
                  {/* mt-auto：橫排卡片高度由最長那張決定，把日期壓到底才對得齊，
                      否則每張卡的日期各自浮在不同高度，看起來像沒對齊的表格。
                      日期用短版不帶星期 —— 「（週三）」在這個尺寸只是噪音。 */}
                  <div className="mt-auto pt-1.5 text-[10px] text-gray-500">
                    至 {formatTWYMD(p.expires_at).replace(/-/g, '/')}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )
      )}

      {mismatch && (
        <section className="rounded-2xl border border-brand-amber bg-amber-50 p-4">
          <h3 className="text-sm font-bold text-brand-primary">這是{mismatch.area}的報名網址</h3>
          <p className="mt-1 text-xs leading-5 text-gray-600">
            您目前登記的館別是{mismatch.home}。要報名{mismatch.area}的課程，請先到個人資料把館別改成{mismatch.area}。
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" onClick={() => navigate('/profile')} className="rounded-lg bg-brand-primary px-4 py-2 text-sm font-bold text-white">
              去改館別
            </button>
            <button type="button" onClick={() => { clearArea(); setMismatch(null); setTypes(null); setAreaCleared(true); }} className="rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-bold text-brand-primary">
              看{mismatch.home}的課程
            </button>
          </div>
        </section>
      )}

      {!mismatch && <section>
        <h3 className="mb-3 text-sm font-bold text-brand-primary">課程組別</h3>
        {types === null && <LoadingSpinner label="載入課程中…" />}
        {typesError && <p role="alert" className="text-sm text-brand-error">{typesError}</p>}
        {types !== null && !typesError && courseCards.length === 0 && (
          <p className="text-sm text-gray-500">{homeScoped ? '您的場館目前尚未開放報名' : '目前暫無開放報名的課程'}</p>
        )}
        <div data-guide-courses className="space-y-3">
          {courseCards.map((t) => (
            <CourseCard
              key={t.type}
              variant="catalog"
              type={t}
              onClick={() => navigate(`/venue?courseType=${t.type}`)}
            />
          ))}
        </div>
      </section>}

      <BottomSheet open={policyOpen} onClose={() => setPolicyOpen(false)} title={REFUND_POLICY_TITLE}>
        <RefundPolicyNotice />
      </BottomSheet>

      <FamilySheet
        open={familyOpen}
        onClose={() => setFamilyOpen(false)}
        block={family}
        selfName={parent?.name}
        applyDraft={applyDraft}
        setApplyDraft={setApplyDraft}
        onChanged={reloadFamily}
      />
    </div>
  );
}
