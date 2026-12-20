/**
 * How values look as text, for every session that reads or writes one. A copy would be wrong if
 * both sides differed: `1.234,50` read as money in another language is a hundred times more.
 */
export const VALUE_FORMATS = `
  SET datestyle = 'ISO, YMD';
  SET intervalstyle = 'postgres';
  SET timezone = 'UTC';
  SET extra_float_digits = 1;
  SET bytea_output = 'hex';
  SET xmloption = 'content';
  SET lc_monetary = 'C'`;
