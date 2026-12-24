//! Propagate a single, immutable resource through calls. Never clone a function.
use super::*;
use crate::{AddressSpace, GlobalVariable};
use alloc::vec;

#[derive(Clone, Copy, PartialEq)]
enum Origin {
    Uniform(Handle<GlobalVariable>),
    Keep,
}

type Args = Vec<Origin>;

fn calls(
    block: &mut Block,
    visit: &mut impl FnMut(Handle<Function>, &mut Vec<Handle<Expression>>),
) {
    for s in block.iter_mut() {
        match *s {
            Statement::Call {
                function,
                ref mut arguments,
                ..
            } => visit(function, arguments),
            Statement::Block(ref mut b) => calls(b, visit),
            Statement::If {
                ref mut accept,
                ref mut reject,
                ..
            } => {
                calls(accept, visit);
                calls(reject, visit);
            }
            Statement::Loop {
                ref mut body,
                ref mut continuing,
                ..
            } => {
                calls(body, visit);
                calls(continuing, visit);
            }
            Statement::Switch { ref mut cases, .. } => {
                for case in cases {
                    calls(&mut case.body, visit);
                }
            }
            _ => {}
        }
    }
}

pub(super) fn applicable(m: &Module) -> bool {
    m.global_variables.iter().any(|(_, g)| {
        g.space == AddressSpace::Uniform
            && matches!(m.types[g.ty].inner, TypeInner::Struct { .. })
            && m.functions
                .iter()
                .any(|(_, f)| f.arguments.iter().any(|a| a.ty == g.ty))
    })
}

// Functions precede their callers in validated Naga IR.
pub(super) fn lower(m: &mut Module, info: &ModuleInfo) -> bool {
    // None means unreachable. A reachable function may have no parameters.
    let mut args: Vec<Option<Args>> = vec![None; m.functions.len()];
    let collect = |f: &mut Function, caller: &[Origin], callees: &mut [Option<Args>]| {
        calls(&mut f.body, &mut |callee, actual| {
            let sources = actual.iter().map(|&a| match f.expressions[a] {
                Expression::Load { pointer } => match f.expressions[pointer] {
                    Expression::GlobalVariable(h)
                        if m.global_variables[h].space == AddressSpace::Uniform
                            && matches!(
                                m.types[m.global_variables[h].ty].inner,
                                TypeInner::Struct { .. }
                            ) =>
                    {
                        Origin::Uniform(h)
                    }
                    _ => Origin::Keep,
                },
                Expression::FunctionArgument(i) => {
                    caller.get(i as usize).copied().unwrap_or(Origin::Keep)
                }
                _ => Origin::Keep,
            });
            let known = &mut callees[callee.index()];
            if let Some(origins) = known.as_mut() {
                for (origin, source) in origins.iter_mut().zip(sources) {
                    if *origin != source {
                        *origin = Origin::Keep;
                    }
                }
            } else {
                *known = Some(sources.collect());
            }
        });
    };
    for ep in &mut m.entry_points {
        collect(&mut ep.function, &[], &mut args);
    }
    for (h, f) in m.functions.iter_mut().rev() {
        let (callees, from_here) = args.split_at_mut(h.index());
        if let Some(caller) = from_here[0].as_ref() {
            collect(f, caller, callees);
        }
    }
    // Visit callees first. Only eliminate a parameter if every use is a
    // member access or a call argument already eliminated by its callee.
    let mut changed = false;
    let mut uses = Vec::new();
    for (h, f) in m.functions.iter_mut() {
        let (callees, from_here) = args.split_at_mut(h.index());
        let Some(origins) = from_here[0].as_mut() else {
            continue;
        };
        uses.clear();
        uses.resize(origins.len(), (0usize, 0usize));
        remove_arguments(f, callees, |i| uses[i].1 += 1);
        if !origins.iter().any(|a| matches!(a, Origin::Uniform(_))) {
            continue;
        }
        for (e, expr) in f.expressions.iter() {
            match *expr {
                Expression::FunctionArgument(i) => uses[i as usize].0 += info[h][e].ref_count,
                Expression::AccessIndex { base, .. } => {
                    if let Expression::FunctionArgument(i) = f.expressions[base] {
                        uses[i as usize].1 += 1;
                    }
                }
                _ => {}
            }
        }
        for (origin, &(total, eliminated)) in origins.iter_mut().zip(&uses) {
            if total != eliminated {
                *origin = Origin::Keep;
            }
        }
        if origins.iter().any(|a| matches!(a, Origin::Uniform(_))) {
            lower_function(f, origins);
            changed = true;
        }
    }
    if changed {
        for ep in &mut m.entry_points {
            remove_arguments(&mut ep.function, &args, |_| {});
        }
    }
    changed
}

fn remove_arguments(f: &mut Function, callees: &[Option<Args>], mut forwarded: impl FnMut(usize)) {
    calls(&mut f.body, &mut |callee, actual| {
        let Some(origins) = callees[callee.index()].as_ref() else {
            return;
        };
        let mut src = origins.iter();
        actual.retain(|&arg| {
            if !matches!(src.next(), Some(Origin::Uniform(_))) {
                return true;
            }
            match f.expressions[arg] {
                Expression::FunctionArgument(i) => forwarded(i as usize),
                Expression::Load { .. } => {
                    // Let compact discard named uniform snapshots with no users.
                    f.named_expressions.shift_remove(&arg);
                }
                _ => {}
            }
            false
        });
    });
}

fn lower_function(f: &mut Function, origins: &[Origin]) {
    let mut args = origins.iter();
    f.arguments
        .retain(|_| !matches!(args.next(), Some(Origin::Uniform(_))));
    let mut handles = HandleVec::with_capacity(f.expressions.len());
    let mut appended = HandleVec::with_capacity(f.expressions.len());
    let mut old = f.expressions.take();
    let mut pointers = vec![None; old.len()];
    for (h, mut expr, span) in old.drain() {
        let start = f.expressions.len() as u32;
        let mut value = None;
        match expr {
            Expression::FunctionArgument(i) => {
                let i = i as usize;
                if let Origin::Uniform(g) = origins[i] {
                    let p = f.expressions.append(Expression::GlobalVariable(g), span);
                    pointers[h.index()] = Some(p);
                    value = Some(p);
                } else {
                    let offset = origins[..i]
                        .iter()
                        .filter(|a| matches!(a, Origin::Uniform(_)))
                        .count();
                    expr = Expression::FunctionArgument((i - offset) as u32);
                }
            }
            Expression::AccessIndex { base, index } if pointers[base.index()].is_some() => {
                let p = f.expressions.append(
                    Expression::AccessIndex {
                        base: pointers[base.index()].unwrap(),
                        index,
                    },
                    span,
                );
                value = Some(f.expressions.append(Expression::Load { pointer: p }, span));
            }
            _ => adjust_expr(&handles, &mut expr),
        }
        let v = value.unwrap_or_else(|| f.expressions.append(expr, span));
        handles.insert(h, v);
        appended.insert(h, start..f.expressions.len() as u32);
    }
    f.named_expressions
        .retain(|h, _| pointers[h.index()].is_none());
    remap_function(f, &handles, &appended);
}

#[cfg(all(test, glsl_out, feature = "wgsl-in"))]
mod tests {
    use super::*;

    fn check(body: &str, ep: &str) -> Module {
        let source = alloc::format!(
            "
            struct Payload {{ x: vec4<f32>, y: vec4<f32> }}
            @group(0) @binding(0) var<uniform> a: Payload;
            @group(0) @binding(1) var<uniform> b: Payload;
            fn read_one(p: Payload) -> f32 {{return p.x.x;}}
            {body}"
        );
        let m = crate::front::wgsl::parse_str(&source).unwrap();
        let i = Validator::new(ValidationFlags::all(), Capabilities::all())
            .validate(&m)
            .unwrap();
        process_gles_overrides(
            &m,
            &i,
            Some((ir::ShaderStage::Fragment, ep)),
            &PipelineConstants::default(),
        )
        .unwrap()
        .0
        .into_owned()
    }
    fn arity(m: &Module, n: &str) -> usize {
        m.functions
            .iter()
            .find(|&(_, f)| f.name.as_deref() == Some(n))
            .unwrap()
            .1
            .arguments
            .len()
    }
    #[test]
    fn regular_path_keeps_the_aggregate() {
        let src = "struct Payload { x: vec4<f32> }
            @group(0) @binding(0) var<uniform> a: Payload;
            fn read_one(p: Payload) -> f32 {return p.x.x;}
            @fragment fn fs()->@location(0) f32 {return read_one(a);}";
        let m = crate::front::wgsl::parse_str(src).unwrap();
        let i = Validator::new(ValidationFlags::all(), Capabilities::all())
            .validate(&m)
            .unwrap();
        let (ordinary, _) = process_overrides(
            &m,
            &i,
            Some((ir::ShaderStage::Fragment, "fs")),
            &PipelineConstants::default(),
        )
        .unwrap();
        assert!(matches!(ordinary, Cow::Borrowed(_)));
        assert_eq!(arity(&ordinary, "read_one"), 1);
    }

    #[test]
    fn forwards_and_keeps_other_arguments() {
        let m = check(
            "
          fn pass_through(x:f32,p:Payload,y:f32,q:Payload)->f32 {
            let scale = x*y;
            if scale>0.0 {return read_one(p)+q.y.w*scale;}
            return p.y.z;
          }
          @fragment fn fs()->@location(0) f32{return pass_through(1.,a,2.,b);}",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 0);
        assert_eq!(arity(&m, "pass_through"), 2);
        for f in m
            .functions
            .iter()
            .map(|(_, f)| f)
            .chain(m.entry_points.iter().map(|e| &e.function))
        {
            assert!(!f.expressions.iter().any(|(_,e)|matches!(*e,Expression::Load{pointer} if matches!(f.expressions[pointer],Expression::GlobalVariable(_)))));
        }
    }
    #[test]
    fn distinct_bindings_across_control_flow() {
        let m = check(
            "
          @fragment fn fs(@location(0) x:f32)->@location(0) f32{
            if x<1.0 {return read_one(a);}
            loop {switch u32(x) {case 0u: {return read_one(b);} default:{break;}} break;}
            return read_one(a);
          }",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 1);
    }
    #[test]
    fn mixed_with_changed_copy() {
        let m = check(
            "@fragment fn fs()->@location(0) f32 {
          var c = a; c.x.x=3.;return read_one(a)+read_one(c);
        }",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 1);
    }
    #[test]
    fn storage_is_not_uniform() {
        let m = check(
            "@group(1) @binding(1) var<storage,read> c:Payload;
          @fragment fn fs()->@location(0) f32 {return read_one(c);}",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 1);
    }
    #[test]
    fn chooses_the_live_entry_binding() {
        let src = "@fragment fn first()->@location(0) f32{return read_one(a);}
            @fragment fn second()->@location(0) f32{return read_one(b);}";
        for (idx, entry) in ["first", "second"].iter().enumerate() {
            let m = check(src, entry);
            assert_eq!(arity(&m, "read_one"), 0);
            assert_eq!(m.global_variables.len(), 1);
            assert_eq!(
                m.global_variables
                    .iter()
                    .next()
                    .unwrap()
                    .1
                    .binding
                    .unwrap()
                    .binding,
                idx as u32
            );
        }
    }
    #[test]
    fn only_reachable_callers_contribute_bindings() {
        let src = "
            fn left() -> f32 { return read_one(a); }
            fn right() -> f32 { return read_one(b); }
            @fragment fn first()->@location(0) f32 {return left();}
            @fragment fn second()->@location(0) f32 {return right();}";
        for (binding, entry) in ["first", "second"].iter().enumerate() {
            let m = check(src, entry);
            assert_eq!(arity(&m, "read_one"), 0);
            assert_eq!(m.global_variables.len(), 1);
            let (_, global) = m.global_variables.iter().next().unwrap();
            assert_eq!(global.binding.unwrap().binding, binding as u32);
        }
    }

    #[test]
    fn reachable_zero_argument_caller_can_introduce_a_second_binding() {
        let m = check(
            "fn other() -> f32 {return read_one(b);}
            @fragment fn fs()->@location(0) f32 {return read_one(a) + other();}",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 1);
        assert_eq!(m.global_variables.len(), 2);
    }

    #[test]
    fn shared_snapshot_forwarded_to_a_mixed_call_stays_a_value() {
        let m = check(
            "fn forward(v: Payload) -> f32 {return read_one(v);}
            @fragment fn fs()->@location(0) f32 {
                let input = a;
                var changed = input;
                changed.x.x += 1.;
                return forward(input) + read_one(changed);
            }",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 1);
        assert_eq!(arity(&m, "forward"), 1);
    }

    #[test]
    fn named_snapshot_without_another_user_is_eliminated() {
        let m = check(
            "@fragment fn fs()->@location(0) f32 {let snapshot = a; return read_one(snapshot);}",
            "fs",
        );
        assert_eq!(arity(&m, "read_one"), 0);
        assert!(!m.entry_points[0]
            .function
            .expressions
            .iter()
            .any(|(_, e)| matches!(*e, Expression::Load { .. })));
    }

    #[test]
    fn override_and_whole_value_use() {
        let m = check(
            "override choose: bool = true;
          fn read_pair(c: Payload) -> Payload { if choose {return c;} return Payload(c.y,c.x);}
          @fragment fn fs()->@location(0) f32 {return read_pair(a).x.y;}",
            "fs",
        );
        assert_eq!(arity(&m, "read_pair"), 1);
        let (_, f) = m
            .functions
            .iter()
            .find(|&(_, f)| f.name.as_deref() == Some("read_pair"))
            .unwrap();
        assert!(f
            .expressions
            .iter()
            .all(|(_, e)| !matches!(e, Expression::Override(_))));
        assert!(f
            .expressions
            .iter()
            .any(|(_, e)| matches!(*e, Expression::FunctionArgument(0))));
    }
}
