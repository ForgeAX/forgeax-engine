
        let _nl = max(dot(n, l), 0.0);
        if (_nl > 0.0) {
          let _h = normalize(l + v);
          let _nh = max(dot(n, _h), 0.0);
          let _p_spec = ((phong_shininess + 8.0) / (8.0 * PI)) * pow(_nh, phong_shininess) * specular_color;
          direct_diffuse = direct_diffuse + base * (1.0 / PI) * _nl * radiance;
          direct_specular = direct_specular + _p_spec * _nl * radiance;
        }