  let fb_irid = u_draw.physical2.z;
  if (fb_irid > 0.0) {
    let fb_irid_ior = u_draw.physical3.x;
    let fb_irid_cos2 = sqrt(max(1.0 - (1.0 - ndotv * ndotv) / (fb_irid_ior * fb_irid_ior), 0.0));
    f0_dielectric = evaluateIridescenceFresnel(f0_dielectric, fb_irid, fb_irid_ior, u_draw.physical3.z * fb_irid_cos2);
  }
