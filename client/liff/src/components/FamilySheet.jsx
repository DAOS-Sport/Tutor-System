import React, { useEffect, useState } from 'react';
import { useGuideDemo } from '../utils/guideDemo';
import ConfirmModal from './ConfirmModal';
import BottomSheet from './BottomSheet';
import { IconEntry } from './IconEntry';
import { useToast } from '../context/ToastContext';
import { familyApi, RELATIONSHIP_OPTIONS } from '../api/family';
import { formatPlainDate, formatTWDateTime } from '../utils/format';

// 「我的家庭」底部面板（規格 §8、§14；擁有者 2026-09-23 調整；2026-12 由個人頁折疊列改成首頁、個人頁共用的底部面板）。
// block＝GET /parents/me 的 family 區塊；null＝功能沒開或讀不到，什麼都不顯示。
// 申請表單的開關（applyDraft）由呼叫端控制：個人頁頂端的「申請合併」、新增學員被擋時也要能帶資料打開它。

const inputCls = 'w-full rounded-lg border border-gray-200 px-3 py-2.5 text-sm outline-none focus:border-brand-primary';
const btnPrimary = 'min-h-[44px] rounded-lg bg-brand-teal px-4 text-sm font-bold text-white active:bg-brand-primary disabled:opacity-60';
const btnGhost = 'min-h-[44px] rounded-lg border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 active:bg-gray-100 disabled:opacity-60';

// 家長人數與狀態：只有自己一位（沒有家庭，或家庭裡只剩自己）＝solo。
export function familySummary(block) {
  if (!block) return null;
  const parentCount = block.family ? (block.family.members || []).length || 1 : 1;
  return {
    parentCount,
    solo: parentCount <= 1,
    canInvite: !!block.can_invite,
    incoming: (block.incoming_requests || []).length,
  };
}

// 「我的家庭」圖示入口。block 為 null／undefined 時不出現（功能沒開、讀取中或失敗）。
// 首頁（variant="home"）只有一位家長時小字寫「邀請家人」；個人頁一律寫「N 位家長」。
// 有人等我同意時優先提示（原折疊列標題旁的提示，不能因為改成圖示就看不到）。
export function FamilyEntry({ block, variant, onClick }) {
  const s = familySummary(block);
  if (!s) return null;
  const invitable = s.solo && s.canInvite;
  let sub = `${s.parentCount} 位家長`;
  let warn = false;
  if (s.incoming) { sub = `${s.incoming} 筆待同意`; warn = true; }
  else if (invitable && variant === 'home') { sub = '邀請家人'; warn = true; }
  return <IconEntry icon="family" label="我的家庭" sub={sub} warn={warn} dot={s.incoming > 0 || invitable} onClick={onClick} />;
}

// 邀請家人加入（擁有者 2026-09-23）：擁有者，或還沒有家庭的家長（連結先放在準備中的家庭，有人加入才成立）。
// 點下去才產生連結；連結只能用一次、7 天有效、可作廢。長網址不直接秀出來，只給「用 LINE 傳送」與「複製」。
const fullUrl = (url) => (String(url || '').startsWith('/') ? `${window.location.origin}${url}` : url);

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* 沒有 API 或被拒絕（LINE 內建瀏覽器常見）：落到下面 */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('copy failed');
}

const shareHref = (inv) => `https://line.me/R/share?text=${encodeURIComponent(
  `邀請你加入我們的家庭，一起查看孩子的課程、幫忙繳費與簽到：${fullUrl(inv.url)}`)}`;

function InviteBox({ hasFamily, invites, onChanged }) {
  const guide = useGuideDemo();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const list = invites || [];

  // 回傳可用的邀請；沒有就先產生。
  async function ensureInvite() {
    if (list[0]) return list[0];
    const res = await familyApi.createInvite();
    await onChanged();
    return res?.invite || null;
  }
  async function act(run, failText) {
    if (guide || busy) return;
    setBusy(true);
    try {
      let inv;
      try {
        inv = await ensureInvite();
      } catch (err) {
        toast.error(err?.response?.data?.error || '產生邀請連結失敗，請稍後再試', 4200);
        return;
      }
      if (!inv) return;
      try {
        await run(inv);
      } catch {
        toast.error(failText, 4200);
      }
    } finally {
      setBusy(false);
    }
  }
  const share = () => act((inv) => {
    const win = window.open(shareHref(inv), '_blank');
    if (win) win.opener = null;
    else toast.info('邀請連結已產生，請再按一次「用 LINE 傳送邀請」', 4200); // 剛產生時可能被瀏覽器擋，連結已在，再按就是同步開啟
  }, '開啟 LINE 失敗，請改用「複製邀請連結」');
  const copy = () => act(async (inv) => {
    await copyText(fullUrl(inv.url));
    setCopied(true);
    toast.success('已複製邀請連結');
  }, '複製失敗，請再按一次，或改用「用 LINE 傳送邀請」');
  async function more() {
    if (guide || busy) return;
    setBusy(true);
    try {
      await familyApi.createInvite();
      await onChanged();
      setCopied(false);
    } catch (err) {
      toast.error(err?.response?.data?.error || '產生邀請連結失敗，請稍後再試', 4200);
    } finally {
      setBusy(false);
    }
  }
  async function revoke(id) {
    if (guide || busy) return;
    setBusy(true);
    try {
      await familyApi.revokeInvite(id);
      toast.success('已作廢這個邀請連結');
      await onChanged();
    } catch (err) {
      toast.error(err?.response?.data?.error || '作廢失敗，請稍後再試');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={share} className={`${btnPrimary} flex-1`}>
          用 LINE 傳送邀請
        </button>
        <button type="button" disabled={busy} onClick={copy} className={`${btnGhost} flex-1`}>
          {copied ? '已複製 ✓' : '複製邀請連結'}
        </button>
      </div>
      <p className="mt-2 text-[12px] leading-5 text-gray-500">
        傳連結給家人，用 LINE 打開就能加入（限用一次、7 天有效）。{hasFamily ? '' : '有人加入後，您就是這個家庭的擁有者。'}
      </p>
      {list.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-[12px] text-gray-500">
          {list.map((inv) => (
            <li key={inv.id} className="flex items-center justify-between gap-2">
              <span>邀請連結・有效到 {formatTWDateTime(inv.expires_at)}</span>
              <button type="button" disabled={busy} onClick={() => revoke(inv.id)}
                className="min-h-[44px] shrink-0 px-2 font-medium text-brand-error disabled:opacity-60">作廢</button>
            </li>
          ))}
        </ul>
      )}
      {list.length > 0 && (
        <button type="button" disabled={busy} onClick={more}
          className="min-h-[44px] rounded-lg px-1 text-[13px] font-bold text-brand-primary disabled:opacity-60">再產生一條新連結</button>
      )}
    </div>
  );
}

export default function FamilySheet({ open, onClose, block, selfName, applyDraft, setApplyDraft, onChanged }) {
  const guide = useGuideDemo();
  const toast = useToast();
  const [relationship, setRelationship] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [unbinding, setUnbinding] = useState(null); // 要解綁的家人
  const [rejecting, setRejecting] = useState(null); // 要拒絕的申請

  useEffect(() => { if (guide) { setRelationship('mother'); setNote('DEMO'); } }, [guide?.index]);

  if (!block) return null;
  const { family, join_request: request, rebind_required: rebindRequired } = block;
  const pending = request?.status === 'pending' ? request : null;
  const incoming = block.incoming_requests || [];
  const isOwner = family?.role === 'owner';

  const studentName = String(applyDraft?.student_name || '').trim();
  const parentPhone = String(applyDraft?.parent_phone || '').trim();
  const canSubmit = studentName.replace(/\s/g, '').length >= 2 && /^09\d{8}$/.test(parentPhone) && relationship && !busy;

  async function submit(e) {
    e.preventDefault();
    if (guide) return;
    if (!canSubmit) return;
    setBusy(true);
    try {
      await familyApi.createRequest({ student_name: studentName, parent_phone: parentPhone, relationship, note: note.trim() || undefined });
      toast.success('已送出申請，對方家長同意後就會加入');
      setApplyDraft(null);
      setRelationship('');
      setNote('');
      await onChanged();
    } catch (err) {
      toast.error(err?.response?.data?.error || '申請送出失敗，請稍後再試', 4200);
    } finally {
      setBusy(false);
    }
  }

  async function run(fn, okText) {
    if (guide) return false;
    setBusy(true);
    try {
      await fn();
      toast.success(okText);
      await onChanged();
      return true;
    } catch (err) {
      toast.error(err?.response?.data?.error || '操作失敗，請稍後再試');
      return false;
    } finally {
      setBusy(false);
    }
  }

  // 家人名下的孩子，依所屬家長分組（唯讀）
  const groups = [];
  for (const kid of family?.students || []) {
    let g = groups.find((x) => x.owner === kid.owner_parent_id);
    if (!g) { g = { owner: kid.owner_parent_id, name: kid.owner_name, rel: kid.owner_relationship_label, kids: [] }; groups.push(g); }
    g.kids.push(kid);
  }

  return (
    <>
      <BottomSheet open={open} onClose={onClose} title="我的家庭">
        <div id="family-card" className="space-y-3 text-[13px] leading-5 text-gray-600">
          <p>家人加入後，誰帶孩子來上課都能自己簽到，課程堂數共用，不會重複扣。</p>

          {rebindRequired && (
            <p className="rounded-lg bg-amber-50 p-2.5 text-amber-900">LINE 帳號換過了，請洽櫃台重新綁定家庭。</p>
          )}

          {incoming.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-amber-900">
              <div className="text-sm font-bold">等您同意的申請</div>
              {incoming.map((r) => (
                <div key={r.id} className="mt-2 rounded-lg bg-white p-2.5 text-gray-700">
                  <div><b>{r.applicant_name}</b>（{r.relationship_label}）想加入您的家庭・孩子：{r.student_name}</div>
                  {r.note && <div className="text-gray-500">備註：{r.note}</div>}
                  <div className="text-gray-400">{formatTWDateTime(r.created_at)}</div>
                  <div className="mt-1.5 flex gap-2">
                    <button type="button" disabled={busy}
                      onClick={() => run(() => familyApi.approveRequest(r.id), `已同意，${r.applicant_name}現在是您的家人了`)}
                      className={btnPrimary}>同意</button>
                    <button type="button" disabled={busy} onClick={() => setRejecting(r)} className={btnGhost}>拒絕</button>
                  </div>
                </div>
              ))}
              <p className="mt-2">同意後，對方可以一起查看孩子的課程、繳費與簽到。不認識的人請直接拒絕。</p>
            </div>
          )}

          <div className="rounded-xl border border-gray-100">
            {family ? (family.members || []).map((m) => (
              <div key={m.parent_id} className="flex items-center justify-between gap-2 border-b border-gray-100 px-3 py-2 last:border-b-0">
                <span className="text-sm font-medium text-gray-900">{m.name}</span>
                <span className="flex items-center gap-1 text-xs text-gray-500">
                  {m.relationship_label}{m.role === 'owner' ? '・擁有者' : ''}{m.is_self ? '（你）' : ''}
                  {isOwner && m.role !== 'owner' && (
                    <button type="button" disabled={busy} onClick={() => setUnbinding(m)}
                      className="min-h-[44px] px-2 font-bold text-brand-error disabled:opacity-60">解綁</button>
                  )}
                </span>
              </div>
            )) : (
              <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                <span className="text-sm font-medium text-gray-900">{selfName || '我'}</span>
                <span className="text-xs text-gray-500">家長（你）</span>
              </div>
            )}
          </div>

          {family ? (
            <>
              {groups.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-bold text-gray-600">家人名下的孩子</div>
                  {groups.map((g) => (
                    <div key={g.owner} className="rounded-lg border border-gray-100 p-2.5">
                      <div className="text-gray-400">{g.name}（{g.rel}）名下</div>
                      {g.kids.map((k) => (
                        <div key={k.id} className="mt-0.5 font-medium text-gray-900">
                          {k.name}<span className="ml-1 font-normal text-gray-500">{formatPlainDate(k.birth_date)}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
              <p className="text-gray-400">家人可一起看課程、繳費、簽到與預約；孩子資料由所屬家長維護。</p>
              {block.can_invite && <InviteBox hasFamily invites={block.invites} onChanged={onChanged} />}
              {isOwner ? (
                <p className="text-gray-400">您是擁有者，可以邀請或解綁家人；要轉移擁有者請洽櫃台。</p>
              ) : (
                <button type="button" disabled={busy} onClick={() => setLeaving(true)} className={btnGhost}>退出家庭</button>
              )}
            </>
          ) : pending ? (
            <>
              <p className="rounded-lg bg-brand-teal/10 p-2.5 text-gray-700">
                <b>等對方同意</b>：以「{pending.relationship_label}」申請加入「{pending.target_student_name}」的家庭（{formatTWDateTime(pending.created_at)}），對方家長同意後就會加入。
              </p>
              <button type="button" disabled={busy} onClick={() => setCancelling(true)} className={btnGhost}>取消申請</button>
            </>
          ) : (
            <>
              {request?.status === 'rejected' && (
                <p className="rounded-lg bg-brand-error/5 p-2.5 text-brand-error">上次申請未通過：{request.reject_reason}</p>
              )}
              {block.can_invite && <InviteBox hasFamily={false} invites={block.invites} onChanged={onChanged} />}
              <div>
                <div className="text-sm font-bold text-gray-800">或申請加入家人的家庭</div>
                <p className="mt-0.5 text-gray-500">填孩子的名字和對方家長的手機，對方同意後就會加入。</p>
              </div>
              {!applyDraft && (
                <button type="button" onClick={() => setApplyDraft({ student_name: '', parent_phone: '' })} className={btnGhost}>申請加入家庭</button>
              )}
            </>
          )}

          {applyDraft && !family && !pending && (
            <form data-guide-family-apply className="grid gap-3 border-t border-gray-100 pt-3" onSubmit={submit} noValidate>
              <p className="text-gray-500">填家裡一位孩子的名字，和孩子登記在的那位家長的手機；對方同意後就會加入。</p>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-600">孩子的名字</span>
                <input className={inputCls} data-guide-family-child value={applyDraft.student_name || ''} maxLength={40}
                  onChange={(e) => setApplyDraft({ ...applyDraft, student_name: e.target.value })} />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-600">對方家長的手機</span>
                <input className={`${inputCls} font-mono`} data-guide-family-phone inputMode="numeric" placeholder="09xxxxxxxx" value={applyDraft.parent_phone || ''}
                  onChange={(e) => setApplyDraft({ ...applyDraft, parent_phone: e.target.value.replace(/[^\d]/g, '').slice(0, 10) })} />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-600">您是孩子的</span>
                <select data-guide-family-relation className={inputCls} value={relationship} onChange={(e) => setRelationship(e.target.value)}>
                  <option value="">請選擇</option>
                  {RELATIONSHIP_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-gray-600">備註<span className="ml-1 font-normal text-gray-400">（選填）</span></span>
                <input className={inputCls} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="例：我是孩子的阿姨，平常負責接送" />
              </label>
              <div className="flex gap-2">
                <button data-guide-family-submit type="submit" disabled={!canSubmit} className={`${btnPrimary} flex-1`}>
                  {busy ? '送出中...' : '送出申請'}
                </button>
                <button type="button" onClick={() => setApplyDraft(null)} className={btnGhost}>取消</button>
              </div>
            </form>
          )}
        </div>
      </BottomSheet>

      <ConfirmModal open={leaving} title="退出家庭？" confirmLabel="確定退出" cancelLabel="返回" tone="danger" busy={busy}
        onCancel={() => !busy && setLeaving(false)}
        onConfirm={async () => { await run(() => familyApi.leave(), '已退出家庭'); setLeaving(false); }}>
        退出後您只看得到自己名下的資料，家人也看不到您名下的孩子。孩子的課程與付款記錄不受影響；之後要再加入需要重新申請。
      </ConfirmModal>
      <ConfirmModal open={cancelling} title="取消申請？" confirmLabel="取消申請" cancelLabel="返回" busy={busy}
        onCancel={() => !busy && setCancelling(false)}
        onConfirm={async () => { await run(() => familyApi.cancelRequest(pending.id), '已取消申請'); setCancelling(false); }}>
        取消後可以再重新申請。
      </ConfirmModal>
      <ConfirmModal open={!!unbinding} title={`解綁「${unbinding?.name || ''}」？`} confirmLabel="確定解綁" cancelLabel="返回" tone="danger" busy={busy}
        onCancel={() => !busy && setUnbinding(null)}
        onConfirm={async () => { await run(() => familyApi.revokeMember(unbinding.parent_id), '已解綁'); setUnbinding(null); }}>
        解綁後他只看得到自己名下的資料，家人也看不到他名下的孩子。孩子的課程與付款記錄不受影響；之後要再加入需要重新邀請。
      </ConfirmModal>
      <ConfirmModal open={!!rejecting} title="拒絕這筆申請？" confirmLabel="確定拒絕" cancelLabel="返回" tone="danger" busy={busy}
        onCancel={() => !busy && setRejecting(null)}
        onConfirm={async () => { await run(() => familyApi.rejectRequest(rejecting.id), '已拒絕'); setRejecting(null); }}>
        {rejecting ? `${rejecting.applicant_name}（${rejecting.relationship_label}）不會加入您的家庭，對方會收到「申請未通過」的通知。` : ''}
      </ConfirmModal>
    </>
  );
}
