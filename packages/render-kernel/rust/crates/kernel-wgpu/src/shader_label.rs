//! Shader module label sanitization for cross-platform graphics backends (including Windows DXC).

use std::borrow::Cow;

/// Sanitizes a shader module label before passing it to `wgpu::ShaderModuleDescriptor`.
///
/// On Windows DX12, `wgpu-hal` forwards `ShaderModuleDescriptor::label` as the first positional
/// `source_name` argument to `IDxcCompiler3::Compile`. DXC treats Windows path characters such as
/// `:` (drive letter / NTFS ADS), `\`, `/`, `<`, `>`, `"`, `|`, `?`, `*` as filesystem paths and
/// fails pipeline creation with `DXC compile error: error: error reading '<label>'` (for example
/// on `three-wgsl-surface:r:<hash>`). A leading `-` is also replaced so DXC never parses it as a
/// compiler flag.
pub(crate) fn sanitize_shader_module_label(label: &str) -> Cow<'_, str> {
    fn is_forbidden(c: char) -> bool {
        matches!(c, ':' | '\\' | '/' | '<' | '>' | '"' | '|' | '?' | '*') || c.is_control()
    }
    let needs_prefix_fix = label.starts_with('-');
    if !needs_prefix_fix && !label.chars().any(is_forbidden) {
        return Cow::Borrowed(label);
    }
    let mut out = String::with_capacity(label.len());
    for (idx, c) in label.chars().enumerate() {
        if is_forbidden(c) || (idx == 0 && c == '-') {
            out.push('_');
        } else {
            out.push(c);
        }
    }
    Cow::Owned(out)
}

#[cfg(test)]
mod shader_label_tests {
    use super::sanitize_shader_module_label;
    use std::borrow::Cow;

    #[test]
    fn sanitize_shader_module_label_replaces_windows_dxc_forbidden_chars() {
        assert_eq!(
            sanitize_shader_module_label("three-wgsl-surface:r:97fac37_a365a220"),
            "three-wgsl-surface_r_97fac37_a365a220"
        );
        assert_eq!(
            sanitize_shader_module_label("three-wgsl-surface:s:deadbeef"),
            "three-wgsl-surface_s_deadbeef"
        );
        assert_eq!(
            sanitize_shader_module_label(r#"a\b/c:d<e>f"g|h?i*j"#),
            "a_b_c_d_e_f_g_h_i_j"
        );
        assert_eq!(sanitize_shader_module_label("-E:bad\n\t\0"), "_E_bad___");
    }

    #[test]
    fn sanitize_shader_module_label_borrows_clean_labels_without_allocation() {
        assert!(matches!(
            sanitize_shader_module_label("kernel.shader.42"),
            Cow::Borrowed("kernel.shader.42")
        ));
        assert!(matches!(
            sanitize_shader_module_label("repro-abstract"),
            Cow::Borrowed("repro-abstract")
        ));
        assert!(matches!(
            sanitize_shader_module_label("three_wgsl_surface_r_97fac37"),
            Cow::Borrowed("three_wgsl_surface_r_97fac37")
        ));
    }
}
