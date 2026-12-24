import React, { useEffect, useRef, useState } from 'react';
import { Controller } from 'react-hook-form';
import liff from '@line/liff';
import studentIdNumber from '@student-id-number';
import DateTimePicker from '../../../../shared/DateTimePicker.jsx';
import { authApi } from '../../api/auth';
import { USE_MOCK } from '../../api/client';
import { isValidTWPhone } from '../../utils/format';
import {
  QUICK_VENUE_NAMES, hasStudentName, isBlankStudent, isCompleteLegacyCode, normalizeLegacyCode, toggleLegacyStudent,
} from '../../utils/legacyCode.mjs';
import CounterHelp from './CounterHelp';
import {
  Field, IconArrowRight, IconCheck, IconChevronLeft, IconField, IconMail, IconPhone, IconPlus, IconTrash, IconUser, fieldCls,
} from './RegisterFields';

const bigInput = 'min-h-[48px] !text-base';
const GENDERS = ['生理女', '生理男', '不方便透漏'];
const LOOKUP_DELAY_MS = 800; // 證號前 5 碼長得像舊編號，等停手再查
const todayTaipei = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const validId = (value) => studentIdNumber.isValidStudentIdNumber(studentIdNumber.normalizeStudentIdNumber(value));

function lineIdToken() {
  try { return (liff.isLoggedIn?.() && liff.getIDToken?.()) || null; } catch { return null; }
}

/**
 * 竹科註冊：第 1 步註冊人、第 2 步學生，Ragic 必填的欄位這裡就收齊。
 * 第 2 步下方可用學員編號找回之前的資料；沒填或查不到都不影響送出。
 * knownPhone：這支手機已有登記資料。onLink：手機和編號已確認同一戶，點選姓名就連結並登入。
 */
export default function QuickRegisterSteps({
  step, form, students, venueId, venueOptions, blankStudent, isSubmitting, knownPhone, counterRows, counterHint, onLink, onNext, onBack,
}) {
  const { register, control, getValues, watch, errors } = form;
  const { fields, append, remove, replace } = students;
  const [boughtBefore, setBoughtBefore] = useState(knownPhone);
  const [code, setCode] = useState('');
  const [legacy, setLegacy] = useState({ state: 'idle' });
  const [linking, setLinking] = useState(false);
  const request = useRef(0);
  const timer = useRef(null);
  const currentStudents = watch('students');
  const phone = watch('phone');

  useEffect(() => () => clearTimeout(timer.current), []);
  // 查到的姓名是跟著手機核對的，改手機就要重查
  useEffect(() => { request.current += 1; setCode(''); setLegacy({ state: 'idle' }); }, [phone]);

  async function lookup(nextCode) {
    const id = ++request.current;
    const settle = (next) => { if (id === request.current) setLegacy(next); };
    const idToken = lineIdToken();
    if (!idToken && !USE_MOCK) { settle({ state: 'missed' }); return; }
    setLegacy({ state: 'loading' });
    try {
      const found = await authApi.legacyStudentCode({ idToken, venueId, code: nextCode, phone: getValues('phone') });
      settle({ state: 'found', names: found.student_names, linkable: !!found.linkable });
    } catch {
      settle({ state: 'missed' });
    }
  }

  function onCodeChange(e) {
    const next = normalizeLegacyCode(e.target.value);
    if (next === code) return;
    setCode(next);
    request.current += 1; // 還沒回來的上一次查詢作廢
    clearTimeout(timer.current);
    setLegacy({ state: 'idle' });
    if (isCompleteLegacyCode(next)) timer.current = setTimeout(() => lookup(next), LOOKUP_DELAY_MS);
  }

  async function pick(name) {
    const idNumber = legacy.linkable && validId(code) ? code : '';
    const before = getValues('students');
    // 名單上只有這位又還在這一頁，代表剛才沒連結成功：再點是重試，不是取消
    const retry = legacy.linkable && hasStudentName(before, name) && before.filter((s) => !isBlankStudent(s)).length === 1;
    const adding = retry || !hasStudentName(before, name);
    const next = retry ? before : toggleLegacyStudent(before, { name, idNumber }, blankStudent);
    if (!retry) replace(next);
    // 還填了其他孩子就留在表單，一起送出時會連結並建立
    if (!legacy.linkable || !adding || next.filter((s) => !isBlankStudent(s)).length > 1) return;
    setLinking(true);
    try { await onLink({ name, idNumber }); } finally { setLinking(false); }
  }

  if (step === 1) {
    return (
      <div className="space-y-5 rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div>
          <h2 className="text-lg font-black text-brand-primary">註冊人</h2>
          <p className="mt-1 text-sm text-gray-500">請填家長的資料。</p>
        </div>
        <IconField label="家長姓名" required icon={<IconUser />} error={errors.name?.message}>
          <input type="text" autoComplete="name" placeholder="請輸入真實姓名"
            {...register('name', { required: '請填寫家長姓名' })}
            className={`${fieldCls(!!errors.name, true)} ${bigInput}`} />
        </IconField>
        <IconField label="手機號碼" required icon={<IconPhone />} error={errors.phone?.message}>
          <input type="tel" inputMode="numeric" autoComplete="tel" placeholder="09xxxxxxxx"
            {...register('phone', { required: '請填寫手機', validate: (v) => isValidTWPhone(v) || '手機格式錯誤' })}
            className={`${fieldCls(!!errors.phone, true)} ${bigInput}`} />
        </IconField>
        <IconField label="Email" required icon={<IconMail />} error={errors.email?.message}>
          <input type="email" inputMode="email" autoComplete="email" placeholder="you@example.com"
            {...register('email', { required: '請填寫 Email', pattern: { value: /^[^\s@]+@[^\s@]+\.[^\s@]+$/, message: 'Email 格式錯誤' } })}
            className={`${fieldCls(!!errors.email, true)} ${bigInput}`} />
        </IconField>
        <Field label="性別" required error={errors.gender?.message}>
          <select {...register('gender', { required: '請選擇性別' })} className={`${fieldCls(!!errors.gender)} ${bigInput}`}>
            <option value="">請選擇</option>
            {GENDERS.map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
        </Field>
        <button type="button" onClick={onNext}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand-primary py-4 text-base font-bold text-white shadow-lg shadow-brand-primary/25 active:bg-brand-teal">
          下一步，填學生資料 <IconArrowRight className="h-4 w-4" />
        </button>
      </div>
    );
  }

  // 多加的空白學生卡不擋，有一位學生填好就能送出
  const needed = (idx, message, check) => ({
    required: false,
    validate: (value) => {
      const all = getValues('students');
      if (isBlankStudent(all[idx]) && all.some((s) => !isBlankStudent(s))) return true;
      return String(value || '').trim() ? (check ? check(value) : true) : message;
    },
  });

  return (
    <div className="space-y-4">
      <div className="space-y-4 rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div>
          <h2 className="text-lg font-black text-brand-primary">學生</h2>
          <p className="mt-1 text-sm text-gray-500">
            {knownPhone ? '這支手機之前登記過，往下用學員編號連結最快；也可以直接填孩子的資料。' : '建立孩子的學員資料要用，一次填好，之後不用再補。'}
          </p>
        </div>
        {fields.map((f, idx) => {
          const err = errors.students?.[idx] || {};
          return (
            <div key={f.id} className={idx > 0 ? 'space-y-4 border-t border-gray-100 pt-4' : 'space-y-4'}>
              {fields.length > 1 && (
                <div className="flex items-center justify-between">
                  <span className="text-sm font-black text-gray-700">學生 {idx + 1}</span>
                  <button type="button" onClick={() => remove(idx)} aria-label={`移除學生 ${idx + 1}`}
                    className="flex h-11 w-11 items-center justify-center rounded-xl text-gray-500 active:bg-brand-error-soft">
                    <IconTrash className="h-4 w-4" />
                  </button>
                </div>
              )}
              <Field label="學生姓名" required error={err.name?.message}>
                <input placeholder="請輸入學生姓名" {...register(`students.${idx}.name`, needed(idx, '請填寫學生姓名'))}
                  className={`${fieldCls(!!err.name)} ${bigInput}`} />
              </Field>
              <Field label="身分證／居留證／護照號碼" required error={err.id_number?.message}>
                <input placeholder="請輸入證號" autoComplete="off" spellCheck={false} autoCapitalize="characters"
                  {...register(`students.${idx}.id_number`, needed(idx, '請填寫學生的證號',
                    (value) => validId(value) || '證號好像打錯了，請再核對一次'))}
                  className={`${fieldCls(!!err.id_number)} ${bigInput} uppercase placeholder:normal-case`} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="出生年月日" required error={err.birth_date?.message}>
                  <Controller control={control} name={`students.${idx}.birth_date`} rules={needed(idx, '請選擇生日')}
                    render={({ field }) => (
                      <DateTimePicker value={field.value || ''} max={todayTaipei()} onChange={field.onChange} placeholder="請選擇" />
                    )} />
                </Field>
                <Field label="性別" required error={err.gender?.message}>
                  <select {...register(`students.${idx}.gender`, needed(idx, '請選擇性別'))}
                    className={`${fieldCls(!!err.gender)} ${bigInput}`}>
                    <option value="">請選擇</option>
                    {GENDERS.map((g) => <option key={g} value={g}>{g}</option>)}
                  </select>
                </Field>
              </div>
            </div>
          );
        })}
        <button type="button" onClick={() => append(blankStudent)}
          className="flex min-h-[44px] items-center gap-1.5 text-sm font-bold text-brand-primary">
          <IconPlus className="h-4 w-4" /> 再加一位學生
        </button>
        <Field label="上課館別" required error={errors.primary_venue_id?.message}>
          <select {...register('primary_venue_id', { required: '請選擇館別' })}
            className={`${fieldCls(!!errors.primary_venue_id)} ${bigInput}`}>
            {(venueOptions.some((v) => v.id === venueId) ? venueOptions : [{ id: venueId, name: QUICK_VENUE_NAMES[venueId] }])
              .map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </Field>
      </div>

      <div className="space-y-3 rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <label className="flex min-h-[44px] cursor-pointer items-center gap-3 text-base font-bold text-gray-800">
          <input type="checkbox" checked={boughtBefore} onChange={(e) => setBoughtBefore(e.target.checked)}
            className="h-6 w-6 shrink-0 accent-brand-primary" />
          之前買過家教課程
        </label>
        {boughtBefore && (
          <div className="border-t border-gray-100 pt-4">
            {knownPhone && (
              <p className="mb-3 text-sm leading-6 text-gray-700">
                填孩子的學員編號，點選姓名就能連結之前的資料，上面不用再填。
              </p>
            )}
            <Field label="學員編號" optional hint="櫃台給您的 S 開頭編號，或孩子登記的證號。沒有可以不填。">
              <input type="text" placeholder="例如 S0000" autoComplete="off" spellCheck={false} autoCapitalize="characters"
                value={code} onChange={onCodeChange} className={`${fieldCls(false)} ${bigInput}`} />
            </Field>
            <div aria-live="polite" className="text-sm leading-6">
              {legacy.state === 'loading' && <p className="mt-3 text-gray-500">查詢中…</p>}
              {legacy.state === 'missed' && (
                <p className="mt-3 rounded-xl bg-slate-50 px-3.5 py-3 text-gray-600">
                  {knownPhone
                    ? '用這個編號連結不到。請改填孩子登記的證號，或直接填上面孩子的資料。'
                    : '目前查不到這個編號，沒關係，把上面的學生資料填好就能註冊，之後再請櫃台協助。'}
                </p>
              )}
              {legacy.state === 'found' && (
                <div className="mt-3 rounded-xl bg-green-50 p-3.5">
                  <p className="font-bold text-gray-800">
                    {legacy.names.length > 1 ? '哪一位是您的孩子？可以選多位' : '這是您的孩子嗎？'}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {legacy.names.map((name) => {
                      const picked = hasStudentName(currentStudents, name);
                      return (
                        <button key={name} type="button" aria-pressed={picked} disabled={linking} onClick={() => pick(name)}
                          className={`flex min-h-[44px] items-center gap-1.5 rounded-xl border px-4 text-base font-bold disabled:opacity-60 ${
                            picked ? 'border-brand-primary bg-brand-primary text-white' : 'border-gray-300 bg-white text-gray-800'}`}>
                          {picked && <IconCheck className="h-4 w-4" />}{name}
                        </button>
                      );
                    })}
                  </div>
                  <p className="mt-2 text-xs leading-5 text-gray-600">
                    {linking ? '連結資料中…'
                      : legacy.linkable ? '點選姓名，就會連結之前的資料。'
                        : '舊課程要另外轉入，註冊後不會馬上出現。'}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}
        {counterRows && <CounterHelp rows={counterRows} hint={counterHint} />}
      </div>

      <button type="submit" disabled={isSubmitting || linking}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand-primary py-4 text-base font-bold text-white shadow-lg shadow-brand-primary/25 active:bg-brand-teal disabled:opacity-50">
        <IconCheck className="h-5 w-5" /> {isSubmitting ? '送出中…' : '完成註冊'}
      </button>
      <button type="button" onClick={onBack}
        className="flex min-h-[44px] w-full items-center justify-center gap-1.5 text-sm font-bold text-gray-500">
        <IconChevronLeft className="h-4 w-4" /> 上一步
      </button>
    </div>
  );
}
