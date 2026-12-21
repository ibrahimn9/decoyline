import type { MaskedColumn } from '../mask/index.ts';

/** An invented value of the right type, about nobody, as PostgreSQL writes it. */
export function inventedValue(masked: MaskedColumn, i: number): string {
  const { type } = masked;
  const value = inventedItem(masked, i);
  if (type.array) return `{"${value.replaceAll('"', '\\"')}"}`;
  if (type.range) return type.multirange ? `{[${value},)}` : `[${value},)`;
  return value;
}

function inventedItem({ type, treatment }: MaskedColumn, i: number): string {
  switch (type.family) {
    case 'integer':
      return String(1 + (type.base === 'int2' ? i : i * i));
    case 'number': {
      const { modifier } = type;
      const digits = modifier < 4 ? 9 : ((modifier - 4) >> 16) & 0xffff;
      const scale = modifier < 4 ? 2 : (modifier - 4) & 0x7ff;
      // As many digits before the point as the column has, from one up.
      const whole = digits > scale ? String(1 + i * i).slice(0, digits - scale) : '0';
      return scale > 0 && scale <= digits ? `${whole}.${'5'.repeat(scale)}` : whole;
    }
    case 'date':
      return `${1930 + i}-06-15${type.base === 'date' ? '' : ' 12:00:00'}`;
    case 'uuid':
      return `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    case 'json':
      return JSON.stringify({ sample: i });
    case 'network':
      if (type.base === 'macaddr') return `02:00:00:00:00:${(16 + i).toString(16)}`;
      if (type.base === 'macaddr8') return `02:00:00:00:00:00:00:${(16 + i).toString(16)}`;
      return `10.0.0.${i}`;
    // Only text gets here with a fake. The others can only be blank.
    case 'text':
    case 'binary':
    case 'boolean':
    case 'document':
    case 'enum':
    case 'geometry':
    case 'other':
    case 'time': {
      const room = treatment.do === 'mask' ? treatment.key.room : Infinity;
      const kind = treatment.do === 'mask' ? treatment.mask.kind : null;
      const text =
        kind === 'phone'
          ? `06000000${String(i).padStart(2, '0')}`
          : `Sample ${i} ${'text '.repeat(i % 12)}`;
      return text.trim().slice(0, room);
    }
  }
}
