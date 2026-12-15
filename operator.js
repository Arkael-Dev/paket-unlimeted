'use strict';

/**
 * Deteksi operator dari prefix nomor Indonesia.
 * Hanya tebakan dari prefix: nomor porting bisa berbeda operator
 * aslinya, jadi pemanggil wajib menampilkan hasil deteksi dan minta
 * konfirmasi pengguna sebelum mengirim OTP.
 */

const PREFIXES = [
  // by.U memakai blok 08515 di dalam rentang Telkomsel 0851,
  // jadi harus dicek lebih dulu.
  { operator: 'byu', label: 'by.U', prefixes: ['08515'] },
  {
    operator: 'telkomsel',
    label: 'Telkomsel',
    prefixes: ['0811', '0812', '0813', '0821', '0822', '0823', '0851', '0852', '0853'],
  },
  {
    operator: 'smartfren',
    label: 'Smartfren',
    prefixes: ['0881', '0882', '0883', '0884', '0885', '0886', '0887', '0888', '0889'],
  },
  {
    operator: 'xl',
    label: 'XL',
    prefixes: ['0817', '0818', '0819', '0859', '0877', '0878'],
  },
  { operator: 'axis', label: 'Axis', prefixes: ['0831', '0832', '0833', '0838'] },
  {
    operator: 'im3',
    label: 'IM3',
    prefixes: ['0814', '0815', '0816', '0855', '0856', '0857', '0858'],
  },
  { operator: 'tri', label: '3', prefixes: ['0895', '0896', '0897', '0898', '0899'] },
];

/** Normalisasi ke format 62xxxxxxxxxxx; null bila bukan nomor HP ID. */
function normalizePhone(input) {
  let digits = String(input || '').replace(/[\s\-()]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (!/^\d+$/.test(digits)) return null;
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith('8')) digits = `62${digits}`;
  if (!/^628\d{7,12}$/.test(digits)) return null;
  return digits;
}

/**
 * Deteksi operator dari nomor (format apa pun yang dikenal
 * normalizePhone). Mengembalikan { operator, label, phone } atau
 * { operator: null, label: null, phone } bila prefix tidak dikenal,
 * dan null bila nomornya tidak valid sama sekali.
 */
function detectOperator(input) {
  const phone = normalizePhone(input);
  if (!phone) return null;
  const local = `0${phone.slice(2)}`;
  for (const entry of PREFIXES) {
    if (entry.prefixes.some((prefix) => local.startsWith(prefix))) {
      return { operator: entry.operator, label: entry.label, phone };
    }
  }
  return { operator: null, label: null, phone };
}

module.exports = { normalizePhone, detectOperator };
