'use strict';

const { normalizeStudentIdNumber } = require('../../client/shared/studentIdNumber.cjs');

// PostgreSQL translate removes source characters without a corresponding target.
const fullwidth = Array.from({ length: 94 }, (_, index) => String.fromCharCode(0xff01 + index)).join('');
const whitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const source = `abcdefghijklmnopqrstuvwxyz${fullwidth}${whitespace}`;

function unicodeLiteral(value) {
  return `U&'${Array.from(value, (char) => `\\${char.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')}'`;
}

const sourceSql = unicodeLiteral(source);
const targetSql = unicodeLiteral(normalizeStudentIdNumber(source));

// Callers supply a fixed column reference. User values remain bound parameters.
function studentIdNumberSql(column) {
  return `translate(${column}, ${sourceSql}, ${targetSql})`;
}

module.exports = { studentIdNumberSql };
