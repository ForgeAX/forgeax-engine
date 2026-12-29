use naga::{Binding, Expression};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum Use {
    #[default]
    Unused,
    Clear,
    Load,
    Offscreen,
}

impl Use {
    pub(super) fn then(self, next: Self) -> Self {
        match (self, next) {
            (Self::Offscreen, _) | (_, Self::Offscreen) => Self::Offscreen,
            (Self::Unused, next) => next,
            (first, _) => first,
        }
    }

    pub(super) fn route(self, previous: Contents) -> Route {
        match (self, previous) {
            (_, Contents::Lost) | (Self::Unused, _) => Route::Skip,
            (Self::Clear, _) | (Self::Load, Contents::Window) => Route::Draw,
            (Self::Offscreen, Contents::Window) => Route::Restore,
            _ => Route::Skip,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Contents {
    Offscreen,
    Window,
    Lost,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Route {
    Skip,
    Draw,
    Restore,
}

pub(super) fn window_y(height: i32, y: i32, size: i32) -> i32 {
    height.saturating_sub(size).saturating_sub(y)
}

fn screen_input(binding: &Option<Binding>) -> bool {
    matches!(binding, Some(Binding::BuiltIn(_)))
}

// Clip control mirrors rasterization, but not gl_FragCoord or signed Y
// derivatives. A shared vertex/fragment IO struct may declare unused position.
pub(super) fn can_mirror(
    module: &naga::Module,
    index: usize,
    info: &naga::valid::FunctionInfo,
) -> bool {
    use naga::valid::GlobalUse;
    if info
        .global_uses
        .iter()
        .any(|usage| usage.intersects(GlobalUse::WRITE | GlobalUse::ATOMIC))
    {
        return false;
    }
    let entry = &module.entry_points[index].function;
    let needs_y = |function: &naga::Function| {
        function.expressions.iter().any(|(_, e)| {
            matches!(
                e,
                Expression::Derivative {
                    axis: naga::DerivativeAxis::Y,
                    ..
                } | Expression::SubgroupOperationResult { .. }
                    | Expression::SubgroupBallotResult
            )
        })
    };
    if needs_y(entry)
        || module
            .functions
            .iter()
            .any(|(_, function)| needs_y(function))
    {
        return false;
    }
    for (arg, expr) in entry.expressions.iter() {
        let Expression::FunctionArgument(i) = *expr else {
            continue;
        };
        let input = &entry.arguments[i as usize];
        if screen_input(&input.binding) {
            return false;
        }
        let naga::TypeInner::Struct { ref members, .. } = module.types[input.ty].inner else {
            continue;
        };
        if !members.iter().any(|member| screen_input(&member.binding)) {
            continue;
        }
        let mut fields = 0;
        for (_, e) in entry.expressions.iter() {
            if let Expression::AccessIndex { base, index } = *e {
                if base == arg {
                    if screen_input(&members[index as usize].binding) {
                        return false;
                    }
                    fields += 1;
                }
            }
        }
        if fields != info[arg].ref_count {
            return false;
        }
    }
    true
}

#[cfg(target_os = "android")]
pub(super) fn classify(
    desc: &crate::RenderPassDescriptor<super::QuerySet, super::TextureView>,
) -> Use {
    let is_window =
        |view: &super::TextureView| matches!(view.inner, super::TextureInner::AndroidWindow(_));
    if let [Some(color)] = desc.color_attachments {
        if is_window(color.target.view)
            && color.resolve_target.is_none()
            && color.ops.contains(crate::AttachmentOps::STORE)
            && desc.depth_stencil_attachment.is_none()
            && desc.multiview_mask.is_none()
            && desc.sample_count == 1
            && desc.occlusion_query_set.is_none()
        {
            return if color.ops.contains(crate::AttachmentOps::LOAD_CLEAR) {
                Use::Clear
            } else {
                Use::Load
            };
        }
    }
    if desc.color_attachments.iter().flatten().any(|color| {
        is_window(color.target.view)
            || color
                .resolve_target
                .as_ref()
                .is_some_and(|r| is_window(r.view))
    }) {
        Use::Offscreen
    } else {
        Use::Unused
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use naga::valid::{Capabilities, ValidationFlags, Validator};

    #[test]
    fn attachment_history_stays_in_one_place_until_a_clear_or_a_restore() {
        use Contents::{Lost, Window};
        use Route::{Draw, Restore, Skip};
        use Use::*;
        assert_eq!(
            Unused.then(Load).then(Clear).route(Contents::Offscreen),
            Skip
        );
        assert_eq!(Clear.then(Load).route(Contents::Offscreen), Draw);
        assert_eq!(Load.route(Window), Draw);
        assert_eq!(Unused.route(Window), Skip);
        assert_eq!(Clear.then(Offscreen).route(Window), Restore);
        assert_eq!(Offscreen.then(Clear).route(Contents::Offscreen), Skip);
        for usage in [Unused, Clear, Load, Offscreen] {
            assert_eq!(usage.route(Lost), Skip);
            for second in [Unused, Clear, Load, Offscreen] {
                for third in [Unused, Clear, Load, Offscreen] {
                    assert_eq!(
                        usage.then(second).then(third),
                        usage.then(second.then(third))
                    );
                }
            }
        }
    }

    #[test]
    fn subrectangles_keep_their_top_left_origin() {
        assert_eq!(window_y(540, 7, 31), 502);
        assert_eq!(window_y(540, 0, 540), 0);
        assert_eq!(window_y(540, 539, 1), 0);
        assert_eq!(window_y(540, 540, 0), 0);
        assert_eq!(window_y(540, -4, 15), 529);
    }

    fn check_with(extra: &str, body: &str) -> bool {
        let source = alloc::format!(
            "
            struct V {{ @builtin(position) p: vec4f, @location(0) uv: vec2f }}
            @group(0) @binding(0) var<storage, read_write> counter: atomic<u32>;
            fn extract(v: V) -> vec4f {{ return v.p; }}
            {extra}
            @fragment fn main(v: V) -> @location(0) vec4f {{ {body} }}
        "
        );
        let module = naga::front::wgsl::parse_str(&source).unwrap();
        let info = Validator::new(ValidationFlags::all(), Capabilities::all())
            .validate(&module)
            .unwrap();
        can_mirror(&module, 0, info.get_entry_point(0))
    }

    #[test]
    fn nested_screen_operations_require_the_offscreen_path() {
        let call = "return vec4f(delta(v.uv), 0, 1);";
        assert!(check_with(
            "fn delta(q: vec2f) -> vec2f { return dpdx(q); }",
            call
        ));
        assert!(!check_with(
            "fn delta(q: vec2f) -> vec2f { return dpdy(q); }",
            call
        ));
        assert!(!check_with(
            "@group(0) @binding(1) var<storage, read_write> dst: vec2f;
             fn store(q: vec2f) { dst = q; }",
            "store(v.uv); return vec4f(v.uv, 0, 1);",
        ));
    }

    #[test]
    fn position_may_be_declared_but_not_consumed() {
        let check = |body: &str| check_with("", body);
        assert!(check("return vec4f(v.uv, 0, 1);"));
        assert!(check("return vec4f(v.uv, v.uv);"));
        assert!(!check("return vec4f(v.p.xy, v.uv);"));
        assert!(!check("return extract(v);"));
        assert!(!check("atomicAdd(&counter, 1u); return vec4f(v.uv, 0, 1);"));
        assert!(!check("return vec4f(dpdy(v.uv), 0, 1);"));
    }
}
