struct __FX_RTPL_0__ {
__FX_RTPL_1__
};
fn read___FX_RTPL_2__(_idx: u32) -> __FX_RTPL_3__ {
  let _stride = __FX_RTPL_4__u;
  let _len = arrayLength(&s_dyn_records);
  if (_len < _stride) {
    return __FX_RTPL_5__(__FX_RTPL_6__);
  }
  let _max_idx = (_len / _stride) - 1u;
  let _base = min(_idx, _max_idx) * _stride;
  return __FX_RTPL_7__(__FX_RTPL_8__);
}
