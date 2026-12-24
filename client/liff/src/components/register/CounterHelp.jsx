import React, { useEffect, useRef } from 'react';

/** 這些情況家長自己解不開：手機或 LINE 已屬於別的帳號、學生資料和登記的對不上。 */
export const needsCounter = (err) => err?.response?.status === 409 || err?.response?.data?.code === 'CLAIM_COOLDOWN';

export function counterRowsFor(err, { name, phone, students }) {
  const data = err?.response?.data || {};
  return [['家長', name], ['手機', phone], ['學生', students],
    ['案件編號', data.recovery_request_id], ['驗證碼', data.recovery_token]];
}

/** 竹科：系統無法自行確認身分時，在原本的畫面裡提示，填好的資料都還在，可以改完再送。 */
export default function CounterHelp({ rows, hint }) {
  const box = useRef(null);
  useEffect(() => { box.current?.scrollIntoView({ block: 'center' }); }, [rows]);
  return (
    <div ref={box} role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-sm leading-6 text-gray-700">
      <p className="font-bold text-gray-800">還連不上之前的資料</p>
      <p className="mt-1">{hint}還是不行的話，把這個畫面截圖傳到本館 LINE 官方帳號，或拿給櫃台看，我們幫您開通。</p>
      <dl className="mt-2 space-y-1 border-t border-amber-200 pt-2">
        {rows.filter(([, value]) => value).map(([label, value]) => (
          <div key={label} className="flex justify-between gap-4">
            <dt className="shrink-0 text-gray-500">{label}</dt>
            <dd className="break-all text-right font-bold text-gray-800">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
