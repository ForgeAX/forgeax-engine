
  let _tf = decodeTangentFrame32(packed_frame);
  var local_n = _tf.normal;
  let raw_tangent = _tf.tangent;
  let has_vcolor = false;
  let v_rgba = __FX_TPL_0__;