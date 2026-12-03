'use strict';

const TAIWAN_NATIONAL_ID = /^[A-Z][12]\d{8}$/;
const TAIWAN_LETTERS = 'ABCDEFGHJKLMNPQRSTUVXYWZIO';
const INTERNATIONAL_ID = /^[A-Z0-9-]{5,20}$/;
const STUDENT_ID_LABEL = '身分證／居留證／護照號碼';
const STUDENT_ID_FORMAT_ERROR = `${STUDENT_ID_LABEL}格式有誤。請填 5 至 20 碼英文字母、數字或連字號，至少含一個數字。台灣身分證號碼請核對檢查碼。`;

function normalizeStudentIdNumber(value) {
  return String(value ?? '').trim()
    .replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\s+/g, '')
    .replace(/[a-z]/g, (char) => char.toUpperCase());
}

// Callers pass the normalized value they intend to store.
function isValidStudentIdNumber(id) {
  if (!TAIWAN_NATIONAL_ID.test(id)) return INTERNATIONAL_ID.test(id) && /\d/.test(id);

  const letterCode = TAIWAN_LETTERS.indexOf(id[0]) + 10;
  let sum = Math.floor(letterCode / 10) + (letterCode % 10) * 9;
  for (let index = 1; index <= 8; index += 1) {
    sum += Number(id[index]) * (9 - index);
  }
  return (sum + Number(id[9])) % 10 === 0;
}

module.exports = {
  normalizeStudentIdNumber,
  isValidStudentIdNumber,
  STUDENT_ID_LABEL,
  STUDENT_ID_FORMAT_ERROR,
};
