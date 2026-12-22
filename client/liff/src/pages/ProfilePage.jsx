import React, { useEffect, useMemo, useState } from 'react';
import DateTimePicker from '../../../shared/DateTimePicker.jsx';

// 生日不可能在未來。釘 UTC+8 取「今天」，不吃瀏覽器時區。
const todayTaipeiYMD = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
import { parentsApi } from '../api/parents';
import { venuesApi } from '../api/venues';
import { areaVenues, readArea } from '../utils/areaEntry.mjs';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { formatPlainDate, normalizeGender } from '../utils/format';
import studentIdNumber from '@student-id-number';
// Collapsible 原本定義在本檔案底部，教練端個人頁要用同一個外觀，已抽到共用元件。
import Collapsible from '../components/Collapsible';
import ConfirmModal from '../components/ConfirmModal';
import FamilySheet, { FamilyEntry } from '../components/FamilySheet';
import { IconEntry } from '../components/IconEntry';
import ReminderCard from '../components/ReminderCard';
import { useGuideDemo, demoStudent } from '../utils/guideDemo';

const BLOOD_TYPE_OPTIONS = ['A', 'B', 'O', 'AB', '不清楚'];
const emptyStudent = { name: '', id_number: '', birth_date: '', gender: '生理男', blood_type: '不清楚' };
const inputCls = 'w-full rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand-primary';
// 漏填必填時，輸入框亮紅框
const errCls = 'border-brand-error bg-brand-error/5 focus:border-brand-error';
const fieldCls = (hasErr) => `${inputCls} ${hasErr ? errCls : ''}`;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 家長必填欄位：姓名 / 館別 / 性別 / Email（身分欄位已移除，後端統一預設「一般身分」）
function validateParent(f) {
  const e = {};
  if (!String(f.name || '').trim()) e.name = '必填';
  if (!String(f.primary_venue_id || '').trim()) e.primary_venue_id = '必填';
  if (!String(f.gender || '').trim()) e.gender = '必填';
  if (!String(f.email || '').trim()) e.email = '必填';
  else if (!EMAIL_RE.test(f.email.trim())) e.email = 'Email 格式有誤';
  return e;
}

// 學員必填欄位：姓名 / 證號 / 出生年月日
function validateStudent(f, previousId) {
  const e = {};
  if (!String(f.name || '').trim()) e.name = '必填';
  const id = studentIdNumber.normalizeStudentIdNumber(f.id_number);
  if (!id) e.id_number = '必填';
  else if (id !== studentIdNumber.normalizeStudentIdNumber(previousId) && !studentIdNumber.isValidStudentIdNumber(id)) {
    e.id_number = studentIdNumber.STUDENT_ID_FORMAT_ERROR;
  }
  if (!String(f.birth_date || '').trim()) e.birth_date = '必填';
  return e;
}

function parentFormFrom(parent) {
  return {
    name: parent?.name || '',
    phone: parent?.phone || '',
    primary_venue_id: parent?.primary_venue_id || '',
    // 身分欄位已從 UI 移除：沿用既有值，未設定時預設「一般身分」。
    identity: parent?.identity || '一般身分',
    gender: normalizeGender(parent?.gender),
    email: isTempEmail(parent?.email) ? '' : (parent?.email || ''),
    home_phone: parent?.home_phone || '',
    line_id: parent?.line_id || '',
    home_address: parent?.home_address || '',
  };
}

// 遷移用的暫用信箱。比對時兩邊都轉小寫：Replit 同步會把這個假值換回真值，真值的大小寫不一定相同。
const TEMP_EMAIL = 'user41f6f1e4@example.com';
const isTempEmail = (v) => String(v || '').trim().toLowerCase() === TEMP_EMAIL.toLowerCase();

function syncErrMsg(e, context = 'parent') {
  const code = e?.response?.data?.code;
  const status = e?.response?.status;
  const MAP = {
    FIELD_REQUIRED: '請完成標示 ＊ 的必填欄位',
    EMAIL_INVALID: 'Email 格式有誤',
    VENUE_NOT_FOUND: '館別不存在，請重新選擇',
    STUDENT_INACTIVE_CONTACT_COUNTER: '此學員曾由櫃台停用或移除，請聯絡客服協助恢復或重新建檔。',
    STUDENT_ID_DUPLICATED: '此證號已有學員資料，請確認後再試；若需協助請聯絡客服。',
    STUDENT_ID_NUMBER_EXISTS: '此證號已有學員資料，請確認後再試；若需協助請聯絡客服。',
    STUDENT_IN_FAMILY: '這位孩子已在您的家庭中，不需要再新增。',
    FAMILY_LINK_FAILED: e?.response?.data?.error || '這位孩子登記在另一位家長的帳號下，目前無法自動綁定，請聯絡櫃台協助。',
    Z01_INCOMPLETE: context === 'student'
      ? '請先完成上方「家長資料」的必填欄位（＊），才能新增學員。'
      : '會員資料尚未完整，請完成必填欄位後再儲存。',
    LOCAL_VENUE_REFRESH_FAILED: '本地場館資料同步失敗，請聯絡客服確認場館設定。',
    RAGIC_Z02_REFRESH_FAILED: '學員資料重新讀取失敗，請稍後再試。',
    RAGIC_TIMEOUT: 'Ragic 回應較慢，請稍後再試。',
    RAGIC_REFRESH_STUDENTS_INCOMPLETE: '學員資料已送出，系統正在同步，請稍後重新整理。',
    LOCAL_STUDENT_REFRESH_FAILED: '學員資料已送出，本地同步尚未完成，請稍後重新整理。',
    Z03_RESOLVE_FAILED: '舊資料清理狀態更新失敗，請稍後再試。',
    PARENT_REFRESH_FAILED: '會員資料重新整理失敗，請稍後再試。',
  };
  if (code && MAP[code]) return MAP[code];
  if (/^RAGIC_|^SYNC_/i.test(String(code || ''))) return '本地資料已保留，外部資料正在背景同步。';
  if (status === 400) return e?.response?.data?.error || '資料格式有誤，請確認後再試';
  if (status === 409) return '資料已存在，請確認後再試；若需協助請聯絡客服。';
  return '資料暫時無法儲存，請稍後再試。';
}

function normalizeBloodType(v) {
  const value = String(v || '').trim().toUpperCase();
  return BLOOD_TYPE_OPTIONS.includes(value) ? value : '不清楚';
}

function guideProfile(guide) {
  return {
    id: 'DEMO-PARENT',
    name: 'DEMO 家長',
    phone: 'DEMO-不是真實手機',
    email: 'demo@example.invalid',
    primary_venue_id: guide?.venue?.id || 'DEMO-VENUE',
    gender: '不清楚',
    home_phone: 'DEMO-不是真實電話',
    line_id: 'DEMO-LINE',
    home_address: 'DEMO 教學地址',
    students: [demoStudent],
    family: { family: null, can_invite: true, invites: [], incoming_requests: [], duplicates: [] },
  };
}

export default function ProfilePage() {
  const guide = useGuideDemo();
  const { parent, user, setUser } = useAuth();
  const toast = useToast();
  const initialProfile = guide ? guideProfile(guide) : parent;
  const [profile, setProfile] = useState(initialProfile);
  const [parentForm, setParentForm] = useState(() => parentFormFrom(initialProfile));
  const [studentForm, setStudentForm] = useState(() => guide ? demoStudent : emptyStudent);
  const [editingId, setEditingId] = useState(() => guide ? demoStudent.id : null);
  const [busy, setBusy] = useState('');
  const [validationNotice, setValidationNotice] = useState('');
  const [venues, setVenues] = useState(() => guide?.venue ? [guide.venue] : []);
  const [parentErrors, setParentErrors] = useState({});
  const [studentErrors, setStudentErrors] = useState({});
  // 編輯資料：橫條式折疊。先點「編輯資料」展開兩個子橫條，再各自點擊往下展開內容。
  const [editOpen, setEditOpen] = useState(() => !!guide && ['parent', 'student'].includes(guide.view));
  const [parentOpen, setParentOpen] = useState(() => guide?.view === 'parent');
  const [studentOpen, setStudentOpen] = useState(() => guide?.view === 'student');
  // 家庭帳號（規格 §8、§14）：「我的家庭」底部面板的開關＋申請表單的內容（null＝沒打開）。
  // 頂端的「申請合併」提醒、新增學員被擋時會打開面板並帶資料打開表單。
  const [familyOpen, setFamilyOpen] = useState(() => !!guide && ['family', 'apply'].includes(guide.view));
  const [applyDraft, setApplyDraft] = useState(() => guide?.view === 'apply'
    ? { student_name: 'DEMO 學員', parent_phone: 'DEMO-不是真實手機', relationship: 'other', note: 'DEMO 教學備註' }
    : null);
  // 新增學員時身分證已在別的帳號 → 不顯示紅字，改成說明＋「申請加入家庭」
  const [dupApply, setDupApply] = useState(null);
  // 提醒卡一次只放一張；按「稍後」只在這次瀏覽換下一則，不記住。
  const [skippedReminders, setSkippedReminders] = useState([]);

  useEffect(() => {
    if (!guide) return;
    const data = guideProfile(guide);
    setProfile(data);
    setParentForm(parentFormFrom(data));
    setStudentForm(demoStudent);
    setEditingId(demoStudent.id);
    setEditOpen(['parent', 'student'].includes(guide.view));
    setParentOpen(guide.view === 'parent');
    setStudentOpen(guide.view === 'student');
    setFamilyOpen(['family', 'apply'].includes(guide.view));
    setApplyDraft(guide.view === 'apply'
      ? { student_name: 'DEMO 學員', parent_phone: 'DEMO-不是真實手機', relationship: 'other', note: 'DEMO 教學備註' }
      : null);
    setVenues(guide.venue ? [guide.venue] : []);
  }, [guide?.index]);

  // 改值時即時清掉該欄的紅框
  function setParentField(key, value) {
    setParentForm((p) => ({ ...p, [key]: value }));
    setParentErrors((e) => (e[key] ? { ...e, [key]: undefined } : e));
  }
  function setStudentField(key, value) {
    if (key === 'id_number' || key === 'birth_date' || key === 'name') setDupApply(null);
    setStudentForm((p) => ({ ...p, [key]: value }));
    setStudentErrors((e) => (e[key] ? { ...e, [key]: undefined } : e));
  }

  useEffect(() => {
    if (guide) return undefined;
    let alive = true;
    (async () => {
      try {
        // 開場主動向 Ragic 同步名單（後端節流 + 失敗保留鏡像）；完全失敗則退回讀 DB。
        // 一律以 DB 回傳的最新資料映射到 UI（不靠 localStorage 當資料庫）。
        let data;
        try { data = await parentsApi.sync(); }
        catch { data = await parentsApi.me(); }
        if (!alive) return;
        setProfile(data);
        setParentForm(parentFormFrom(data));
        if (user) setUser({ ...user, data });
      } catch {
        if (alive) toast.error('個人資料載入失敗');
      }
    })();
    venuesApi.list?.()
      .then((data) => alive && setVenues(Array.isArray(data) ? data : []))
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const students = useMemo(
    () => (profile?.students || []).filter((s) => s?.is_active !== false),
    [profile]
  );

  const incompleteStudents = students.filter((student) => Object.keys(validateStudent(student)).length > 0 || !normalizeGender(student.gender));
  const incompleteStudent = incompleteStudents[0];

  // 打開「我的家庭」面板並帶資料打開申請表單
  function openFamilyApply(draft) {
    setFamilyOpen(true);
    setApplyDraft(draft);
  }

  // 圖示入口：打開編輯資料區（可指定要展開的子區）並捲過去
  function openEdit(section) {
    setEditOpen(true);
    if (section === 'student') setStudentOpen(true);
    setTimeout(() => document.getElementById('profile-edit')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  }

  async function reloadProfile() {
    if (guide) return;
    try { updateAuth(await parentsApi.me()); } catch { /* 下次進頁面會再讀 */ }
  }

  function updateAuth(nextProfile) {
    setProfile(nextProfile);
    setParentForm(parentFormFrom(nextProfile));
    if (user) setUser({ ...user, data: nextProfile });
  }

  async function saveParent(e) {
    e.preventDefault();
    if (guide) return;
    const errs = validateParent(parentForm);
    if (Object.keys(errs).length) {
      setParentErrors(errs);
      setValidationNotice('填好的內容都還在，請補齊或修正紅框欄位後再儲存。');
      return;
    }
    setParentErrors({});
    setBusy('parent');
    try {
      const data = await parentsApi.updateMe(parentForm);
      updateAuth(data);
      toast.success('家長資料已更新');
    } catch (err) {
      if (['FIELD_REQUIRED', 'Z01_INCOMPLETE'].includes(err?.response?.data?.code)) setValidationNotice(syncErrMsg(err));
      else toast.error(syncErrMsg(err));
    } finally {
      setBusy('');
    }
  }

  function editStudent(s) {
    setEditingId(s.id);
    setStudentErrors({});
    setStudentForm({
      name: s.name || '',
      id_number: s.id_number || '',
      birth_date: formatPlainDate(s.birth_date),
      gender: normalizeGender(s.gender) || '生理男',
      blood_type: normalizeBloodType(s.blood_type),
    });
  }

  function resetStudentForm() {
    setEditingId(null);
    setStudentForm(emptyStudent);
    setStudentErrors({});
  }

  async function saveStudent(e) {
    e.preventDefault();
    if (guide) return;
    const previousId = students.find((student) => student.id === editingId)?.id_number;
    const errs = validateStudent(studentForm, previousId);
    if (Object.keys(errs).length) {
      setStudentErrors(errs);
      setValidationNotice('填好的內容都還在，請補齊或修正紅框欄位後再儲存。');
      return;
    }
    setStudentErrors({});
    setBusy('student');
    try {
      const result = editingId
        ? await parentsApi.updateStudent(editingId, studentForm)
        : await parentsApi.createStudent(studentForm);
      if (result?.students) {
        updateAuth(result);
      } else {
        // mock/dev fallback：舊 mock API 仍回單筆 student；正式後端一律回 refresh 後完整 profile。
        const savedStudent = result || {};
        const hasExisting = students.some((s) => s.id === savedStudent.id);
        const nextStudents = editingId
          ? students.map((s) => (s.id === editingId ? savedStudent : s))
          : hasExisting
            ? students.map((s) => (s.id === savedStudent.id ? savedStudent : s))
            : [...students, savedStudent];
        updateAuth({ ...profile, students: nextStudents });
      }
      resetStudentForm();
      if (result?.family_linked) {
        // 擁有者 2026-09-23：身分證＋姓名對得上家人帳號下的孩子 → 後端已綁進同一個家庭（不另建學員）
        const { student_name: kid, owner_name: owner } = result.family_linked;
        toast.success(`${kid}已登記在${owner || '家人'}的帳號，已幫您綁定到同一個家庭，可以一起查看課程、繳費與簽到。`, 5200);
        setFamilyOpen(true);
      } else if (result?.sync_status === 'refresh_pending') {
        toast.warning('學員資料已送出，系統正在同步；若畫面未更新請稍後重新整理。', 4200);
      } else {
        toast.success(editingId ? '學員資料已更新' : '學員已新增');
      }
    } catch (err) {
      const data = err?.response?.data;
      if (data?.code === 'STUDENT_ID_NUMBER_INVALID') {
        setStudentErrors({ id_number: data.error });
        return;
      }
      if (data?.code === 'STUDENT_ID_DUPLICATED' && data?.can_apply_family && !editingId) {
        setDupApply({ student_name: studentForm.name, parent_phone: '' });
        return;
      }
      if (['FIELD_REQUIRED', 'Z01_INCOMPLETE'].includes(err?.response?.data?.code)) setValidationNotice(syncErrMsg(err, 'student'));
      else toast.error(syncErrMsg(err, 'student'));
      if (err?.response?.data?.code === 'Z01_INCOMPLETE') {
        setEditOpen(true);
        setParentOpen(true);
      }
    } finally {
      setBusy('');
    }
  }

  // 家長端不再提供「停用/刪除學員」：移除/轉出/寄掛異動一律由櫃台在 Ragic 端處理
  // （避免覆蓋 Ragic 身分欄、避免破壞已報名課程連結造成孤兒資料）。

  if (!profile) return null;

  // 提醒（依重要性排序，一次只顯示第一張）：出現條件與動作沿用原本的三則橫條，只改外觀與排序。
  const familyBlock = profile.family;
  const reminders = [];
  if (familyBlock && !familyBlock.family && familyBlock.join_request?.status !== 'pending'
    && (familyBlock.duplicates || []).length > 0) {
    reminders.push({
      key: 'merge', icon: 'people', title: '孩子也在另一個家長帳號裡',
      body: '如果你們是一家人，合併成同一個家庭後，兩位家長都能幫孩子簽到，堂數共用。',
      actionLabel: '申請合併',
      onAction: () => {
        const dup = students.find((st) => st.id === familyBlock.duplicates[0].student_id);
        openFamilyApply({ student_name: dup?.name || familyBlock.duplicates[0].name || '', parent_phone: '' });
      },
    });
  }
  if (incompleteStudent) {
    reminders.push({
      key: 'student', icon: 'student', title: '學員資料待補',
      body: '部分學員資料尚未完整或需要修正，不影響您既有的課程與權益。請將學員資訊填寫正確；如無法修改，請聯絡櫃台協助。',
      actionLabel: '補填學員資料',
      onAction: () => { editStudent(incompleteStudent); openEdit('student'); },
    });
  }
  if (isTempEmail(profile.email)) {
    reminders.push({
      key: 'email', icon: 'mail', title: '信箱需要更新',
      body: '目前信箱為暫用資料，無法接收通知。請更新為您自己的 Email。',
      actionLabel: '更新信箱',
      onAction: () => { setParentOpen(true); openEdit(); },
    });
  }
  const pendingReminders = reminders.filter((r) => !skippedReminders.includes(r.key));
  const reminder = pendingReminders[0];

  return (
    <div className="px-4 py-4 pb-10">
      <div className="mb-4 rounded-xl bg-brand-primary p-4 text-white">
        <div className="text-xs opacity-80">家長帳號</div>
        <div className="mt-0.5 text-lg font-bold">{profile.name}</div>
        <div className="mt-1 text-xs opacity-90">{profile.phone}</div>
        {profile.email && <div className="text-xs opacity-90">{profile.email}</div>}
      </div>

      {reminder && (
        <ReminderCard
          key={reminder.key}
          icon={reminder.icon}
          title={reminder.title}
          actionLabel={reminder.actionLabel}
          onAction={reminder.onAction}
          onLater={() => setSkippedReminders((s) => [...s, reminder.key])}
          moreCount={pendingReminders.length - 1}
        >
          {reminder.body}
        </ReminderCard>
      )}

      <section className="mb-4 rounded-2xl border border-gray-100 bg-white p-3 shadow-sm">
        <h3 className="mb-1 px-1 text-base font-bold text-brand-primary">我的帳號</h3>
        <div className="grid grid-cols-4 gap-1">
          <IconEntry icon="user" label="編輯資料" onClick={() => (editOpen ? setEditOpen(false) : openEdit())} />
          <IconEntry
            icon="student"
            label="學員資料"
            badge={incompleteStudents.length}
            sub={incompleteStudents.length ? '待補資料' : `共 ${students.length} 位`}
            warn={incompleteStudents.length > 0}
            onClick={() => openEdit('student')}
          />
          <FamilyEntry block={familyBlock} variant="profile" onClick={() => setFamilyOpen(true)} />
          <IconEntry icon="courses" label="我的課程" sub="剩餘堂數" to="/my-courses" />
        </div>
      </section>

      {/* 編輯資料：點圖示展開 → 「家長資料 / 學員資料」兩個子橫條 → 各自再點擊往下展開內容。
          收合時整塊藏起來，內容仍由 Collapsible 依 open 決定要不要掛載。 */}
      <div id="profile-edit" hidden={!editOpen} className="mb-4">
        <Collapsible title="編輯資料" open={editOpen} onToggle={() => setEditOpen((o) => !o)} accent>
          <div className="space-y-2.5">
            <Collapsible title="家長資料" open={parentOpen} onToggle={() => setParentOpen((o) => !o)} nested>
              <form data-guide-parent-form className="grid gap-3" onSubmit={saveParent} noValidate>
                <p className="text-[11px] text-gray-400">標示 <span className="font-bold text-brand-error">＊</span> 為必填欄位，其餘欄位可留空。</p>
                <Field label="家長姓名" required error={parentErrors.name}>
                  <input className={fieldCls(parentErrors.name)} value={parentForm.name} onChange={(e) => setParentField('name', e.target.value)} />
                </Field>
                <Field label="手機">
                  <input className="w-full rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-600" value={parentForm.phone} readOnly />
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="館別" required error={parentErrors.primary_venue_id}>
                    <select className={fieldCls(parentErrors.primary_venue_id)} value={parentForm.primary_venue_id} onChange={(e) => setParentField('primary_venue_id', e.target.value)}>
                      <option value="">請選擇館別</option>
                      {areaVenues(venues, readArea(), profile?.primary_venue_id).map((v) => (
                        <option key={v.id} value={v.id}>{v.name}</option>
                      ))}
                    </select>
                  </Field>
                  <Field label="性別" required error={parentErrors.gender}>
                    <select className={fieldCls(parentErrors.gender)} value={parentForm.gender} onChange={(e) => setParentField('gender', e.target.value)}>
                      <option value="">請選擇</option>
                      <option value="生理女">生理女</option>
                      <option value="生理男">生理男</option>
                      <option value="不方便透漏">不方便透漏</option>
                    </select>
                  </Field>
                </div>
                <Field label="Email" required error={parentErrors.email}>
                  <input type="email" className={fieldCls(parentErrors.email)} value={parentForm.email} onChange={(e) => setParentField('email', e.target.value)} />
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="住家電話" optional>
                    <input className={inputCls} value={parentForm.home_phone} onChange={(e) => setParentField('home_phone', e.target.value)} />
                  </Field>
                  <Field label="LINE ID" optional>
                    <input className={inputCls} value={parentForm.line_id} onChange={(e) => setParentField('line_id', e.target.value)} />
                  </Field>
                </div>
                <Field label="住家地址" optional>
                  <input className={inputCls} value={parentForm.home_address} onChange={(e) => setParentField('home_address', e.target.value)} />
                </Field>
                <button type="submit" disabled={!!busy} className="rounded-lg bg-brand-primary py-2.5 text-sm font-bold text-white disabled:opacity-60">
                  {busy === 'parent' ? '同步中...' : '儲存家長資料'}
                </button>
              </form>
            </Collapsible>

            <Collapsible title="學員資料" subtitle={`共 ${students.length} 位`} open={studentOpen} onToggle={() => setStudentOpen((o) => !o)} nested>
              {incompleteStudent && (
                <p role="status" className="mb-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[12px] leading-5 text-amber-900">
                  部分學員資料尚未完整或需要修正，不影響您既有的課程與權益。請將學員資訊填寫正確；如無法修改，請聯絡櫃台協助。
                </p>
              )}
              <p className="mb-2 text-[11px] leading-5 text-gray-400">
                可新增或編輯學員資料。若需停用、移除或轉出學員（含暫時寄掛的小孩），請洽櫃台，或透過 LINE 官方帳號聯繫。
              </p>
              <div data-guide-student-list className="space-y-2">
                {students.map((s) => (
                  <div key={s.id} className="rounded-lg border border-gray-100 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-bold text-gray-900">{String(s.name || '').trim() || '待補姓名'}</div>
                        <div className="text-xs text-gray-500">{s.id_number}</div>
                        <div className="mt-0.5 text-xs text-gray-500">{formatPlainDate(s.birth_date)}・{normalizeGender(s.gender) || '未指定'}{s.blood_type ? `・${s.blood_type}` : ''}</div>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <button type="button" onClick={() => editStudent(s)} className="rounded-md border border-gray-200 px-2.5 py-1.5 text-xs font-medium text-gray-700">編輯</button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <form data-guide-student-form className="mt-3 grid gap-3 border-t border-gray-100 pt-3" onSubmit={saveStudent} noValidate>
                <h4 className="text-xs font-bold text-gray-700">{editingId ? '編輯學員' : '新增學員'}</h4>
                <p className="text-[11px] text-gray-400">標示 <span className="font-bold text-brand-error">＊</span> 為必填欄位，其餘欄位可留空。</p>
                <Field label="姓名" required error={studentErrors.name}>
                  <input className={fieldCls(studentErrors.name)} value={studentForm.name} onChange={(e) => setStudentField('name', e.target.value)} />
                </Field>
                <Field label="身分證／居留證／護照號碼" required error={studentErrors.id_number}>
                  <input className={fieldCls(studentErrors.id_number)} value={studentForm.id_number} onChange={(e) => setStudentField('id_number', e.target.value)} />
                </Field>
                <Field label="出生年月日" required error={studentErrors.birth_date}>
                  <DateTimePicker value={studentForm.birth_date} max={todayTaipeiYMD()}
                    onChange={(v) => setStudentField('birth_date', v)} placeholder="出生年月日" />
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="性別" optional>
                    <select className={inputCls} value={studentForm.gender} onChange={(e) => setStudentField('gender', e.target.value)}>
                      <option value="生理男">生理男</option>
                      <option value="生理女">生理女</option>
                      <option value="不方便透漏">不方便透漏</option>
                    </select>
                  </Field>
                  <Field label="血型" optional>
                    <select className={inputCls} value={studentForm.blood_type} onChange={(e) => setStudentField('blood_type', e.target.value)}>
                      {BLOOD_TYPE_OPTIONS.map((type) => (
                        <option key={type} value={type}>{type}</option>
                      ))}
                    </select>
                  </Field>
                </div>
                <div data-guide-student-actions className="flex gap-2">
                  <button type="submit" disabled={!!busy} className="flex-1 rounded-lg bg-brand-primary py-2.5 text-sm font-bold text-white disabled:opacity-60">
                    {busy === 'student' ? '同步中...' : (editingId ? '儲存學員' : '新增學員')}
                  </button>
                  {editingId && (
                    <button type="button" onClick={resetStudentForm} className="rounded-lg border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700">取消</button>
                  )}
                </div>
                {dupApply && (
                  <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
                    這個身分證已經登記在另一個家長帳號下，但名字對不上。名字打錯的話，改正後再新增一次就會直接綁定；如果你們是一家人，也可以申請加入同一個家庭，對方家長同意後就能一起查看、繳費、簽到。
                    <button type="button" className="mt-2 block rounded-lg bg-brand-primary px-3 py-2 text-xs font-bold text-white"
                      onClick={() => { const draft = dupApply; resetStudentForm(); setDupApply(null); openFamilyApply(draft); }}>
                      申請加入家庭
                    </button>
                  </div>
                )}
              </form>
            </Collapsible>
          </div>
        </Collapsible>
      </div>

      {/* 我的家庭：底部面板，由圖示、「申請合併」提醒或新增學員被擋時打開（功能沒開時 block 是 null，不出現） */}
      <FamilySheet open={familyOpen} onClose={() => setFamilyOpen(false)} block={profile.family || null} selfName={profile.name}
        applyDraft={applyDraft} setApplyDraft={setApplyDraft} onChanged={reloadProfile} />

      <ConfirmModal open={!!validationNotice} title="還差一點點，請確認資料"
        confirmLabel="返回填寫" cancelLabel="關閉"
        onConfirm={() => setValidationNotice('')} onCancel={() => setValidationNotice('')}>
        {validationNotice}
      </ConfirmModal>

      <p className="px-1 pb-2 text-[11px] text-gray-400">
        本系統保留師生對話記錄供場館管理使用。
      </p>
    </div>
  );
}

// 橫條式折疊：點標題列展開／收合內容。accent＝最外層（左側主色條、字較大）；nested＝子層（較精簡）。


function Field({ label, required, optional, error, children }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-gray-600">
        {label}
        {required && <span className="ml-0.5 font-bold text-brand-error">＊</span>}
        {optional && <span className="ml-1 font-normal text-gray-400">（選填）</span>}
      </span>
      {children}
      {error && <span className="mt-1 block text-[11px] font-medium text-brand-error">{error}</span>}
    </label>
  );
}

