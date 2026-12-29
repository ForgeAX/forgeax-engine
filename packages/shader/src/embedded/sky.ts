import skyProjection from '../sky-sh.wgsl?raw';
import skyPolynomial from '../sky-sh-polynomial.wgsl?raw';

export const SKY_SH_WGSL = /*#__PURE__*/ (() =>
  skyPolynomial.slice(skyPolynomial.indexOf('\n') + 1) + skyProjection)();
