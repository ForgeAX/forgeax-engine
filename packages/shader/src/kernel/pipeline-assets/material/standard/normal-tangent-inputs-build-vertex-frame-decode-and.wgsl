
  let _tf = decodeTangentFrame32(packed_frame);
  var local_n = _tf.normal;
  let raw_tangent = _tf.tangent;
  let has_vcolor = false;
#ifdef STD_HAS_VERTEX_COLOR
  let v_rgba = vcolor_in;
#else
  let v_rgba = vec4<f32>(1.0);
#endif
