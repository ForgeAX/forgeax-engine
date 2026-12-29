  let fb_irid = u_draw.physical2.z;
  if (fb_irid > 0.0) {
    let fb_irid_ior = u_draw.physical3.x;
    f0_dielectric = evaluateIridescenceIblF0(f0_dielectric, saturate(spec_int), fb_irid, fb_irid_ior, u_draw.physical3.z, ndotv);
  }
