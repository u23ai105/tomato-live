// The maximum matches PostgreSQL integer. Split digits before doing arithmetic.
const MAX_PAISE = 2_147_483_647;

export function toPaise(rupees: number | string): number {
  const text = String(rupees);
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(text)) throw new RangeError('Invalid rupee amount');
  const [whole, fraction = ''] = text.split('.');
  const value = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (value < 1 || value > MAX_PAISE) throw new RangeError('Amount out of range');
  return value;
}

export function toRupees(paise: number): number {
  if (!Number.isInteger(paise) || paise < 1 || paise > MAX_PAISE) {
    throw new RangeError('Invalid paise amount');
  }
  return paise / 100;
}
