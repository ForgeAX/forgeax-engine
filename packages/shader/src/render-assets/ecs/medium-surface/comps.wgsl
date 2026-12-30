struct DYN_STRUCT_NAME {
DYN_STRUCT_FIELDS
};
fn DYN_READ_FN(_idx: u32) -> DYN_STRUCT_NAME {
  let _stride = DYN_STRIDE_WORDS;
  let _len = arrayLength(&s_dyn_records);
  if (_len < _stride) {
    return DYN_STRUCT_NAME(DYN_ZERO_ARGS);
  }
  let _max_idx = (_len / _stride) - 1u;
  let _base = min(_idx, _max_idx) * _stride;
  return DYN_STRUCT_NAME(DYN_READ_ARGS);
}
