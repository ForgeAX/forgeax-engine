use alloc::{borrow::ToOwned, vec};

use pp_rs::token::PreprocessorError;

use super::{
    ast::Profile,
    error::ExpectedToken,
    error::{Error, ErrorKind, ParseErrors},
    token::TokenValue,
    Frontend, Options, Span,
};
use crate::ShaderStage;

#[cfg(test)]
use std::println;

#[test]
fn version() {
    let mut frontend = Frontend::default();

    // invalid versions
    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                "#version 99000\n void main(){}",
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![Error {
                kind: ErrorKind::InvalidVersion(99000),
                meta: Span::new(9, 14)
            }],
        },
    );

    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                "#version 449\n void main(){}",
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![Error {
                kind: ErrorKind::InvalidVersion(449),
                meta: Span::new(9, 12)
            }]
        },
    );

    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                "#version 450 smart\n void main(){}",
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![Error {
                kind: ErrorKind::InvalidProfile("smart".into()),
                meta: Span::new(13, 18),
            }]
        },
    );

    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                "#version 450\nvoid main(){} #version 450",
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![
                Error {
                    kind: ErrorKind::PreprocessorError(PreprocessorError::UnexpectedHash,),
                    meta: Span::new(27, 28),
                },
                Error {
                    kind: ErrorKind::InvalidToken(
                        TokenValue::Identifier("version".into()),
                        vec![ExpectedToken::Eof]
                    ),
                    meta: Span::new(28, 35)
                }
            ]
        },
    );

    // valid versions
    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            "  #  version 450\nvoid main() {}",
        )
        .unwrap();
    assert_eq!(
        (frontend.metadata().version, frontend.metadata().profile),
        (450, Profile::Core)
    );

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            "#version 450\nvoid main() {}",
        )
        .unwrap();
    assert_eq!(
        (frontend.metadata().version, frontend.metadata().profile),
        (450, Profile::Core)
    );

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            "#version 450 core\nvoid main(void) {}",
        )
        .unwrap();
    assert_eq!(
        (frontend.metadata().version, frontend.metadata().profile),
        (450, Profile::Core)
    );
}

#[test]
fn control_flow() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            if (true) {
                return 1;
            } else {
                return 2;
            }
        }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            if (true) {
                return 1;
            }
        }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            int x;
            int y = 3;
            switch (5) {
                case 2:
                    x = 2;
                case 5:
                    x = 5;
                    y = 2;
                    break;
                default:
                    x = 0;
            }
        }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            int x = 0;
            while(x < 5) {
                x = x + 1;
            }
            do {
                x = x - 1;
            } while(x >= 4)
        }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            int x = 0;
            for(int i = 0; i < 10;) {
                x = x + 2;
            }
            for(;;);
            return x;
        }
        "#,
        )
        .unwrap();
}

#[test]
fn declarations() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        layout(location = 0) in vec2 v_uv;
        layout(location = 0) out vec4 o_color;
        layout(set = 1, binding = 1) uniform texture2D tex;
        layout(set = 1, binding = 2) uniform sampler tex_sampler;

        layout(early_fragment_tests) in;

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        layout(std140, set = 2, binding = 0)
        uniform u_locals {
            vec3 model_offs;
            float load_time;
            ivec4 atlas_offs;
        };

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        layout(push_constant)
        uniform u_locals {
            vec3 model_offs;
            float load_time;
            ivec4 atlas_offs;
        };

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        layout(std430, set = 2, binding = 0)
        uniform u_locals {
            vec3 model_offs;
            float load_time;
            ivec4 atlas_offs;
        };

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        layout(std140, set = 2, binding = 0)
        uniform u_locals {
            vec3 model_offs;
            float load_time;
        } block_var;

        void main() {
            load_time * model_offs;
            block_var.load_time * block_var.model_offs;
        }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        float vector = vec4(1.0 / 17.0,  9.0 / 17.0,  3.0 / 17.0, 11.0 / 17.0);

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        precision highp float;

        void main() {}
        "#,
        )
        .unwrap();
}

#[test]
fn textures() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #version 450
        layout(location = 0) in vec2 v_uv;
        layout(location = 0) out vec4 o_color;
        layout(set = 1, binding = 1) uniform texture2D tex;
        layout(set = 1, binding = 2) uniform sampler tex_sampler;
        void main() {
            o_color = texture(sampler2D(tex, tex_sampler), v_uv);
            o_color.a = texture(sampler2D(tex, tex_sampler), v_uv, 2.0).a;
        }
        "#,
        )
        .unwrap();
}

#[test]
fn functions() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void test1(float);
        void test1(float) {}

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void test2(float a) {}
        void test3(float a, float b) {}
        void test4(float, float) {}

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        float test(float a) { return a; }

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        float test(vec4 p) {
            return p.x;
        }

        void main() {}
        "#,
        )
        .unwrap();

    // Function overloading
    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        float test(vec2 p);
        float test(vec3 p);
        float test(vec4 p);

        float test(vec2 p) {
            return p.x;
        }

        float test(vec3 p) {
            return p.x;
        }

        float test(vec4 p) {
            return p.x;
        }

        void main() {}
        "#,
        )
        .unwrap();

    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                r#"
                #  version 450
                int test(vec4 p) {
                    return p.x;
                }

                float test(vec4 p) {
                    return p.x;
                }

                void main() {}
                "#,
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![Error {
                kind: ErrorKind::SemanticError("Function already defined".into()),
                meta: Span::new(134, 152),
            }]
        },
    );

    println!();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        float callee(uint q) {
            return float(q);
        }

        float caller() {
            callee(1u);
        }

        void main() {}
        "#,
        )
        .unwrap();

    // Nested function call
    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
            #  version 450
            layout(set = 0, binding = 1) uniform texture2D t_noise;
            layout(set = 0, binding = 2) uniform sampler s_noise;

            void main() {
                textureLod(sampler2D(t_noise, s_noise), vec2(1.0), 0);
            }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void fun(vec2 in_parameter, out float out_parameter) {
            ivec2 _ = ivec2(in_parameter);
        }

        void main() {
            float a;
            fun(vec2(1.0), a);
        }
        "#,
        )
        .unwrap();
}

#[test]
fn constants() {
    use crate::{Constant, Expression, Type, TypeInner};

    let mut frontend = Frontend::default();

    let module = frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        const float a = 1.0;
        float global = a;
        const float b = a;

        void main() {}
        "#,
        )
        .unwrap();

    let mut types = module.types.iter();
    let mut constants = module.constants.iter();
    let mut global_expressions = module.global_expressions.iter();

    let (ty_handle, ty) = types.next().unwrap();
    assert_eq!(
        ty,
        &Type {
            name: None,
            inner: TypeInner::Scalar(crate::Scalar::F32)
        }
    );

    let (init_handle, init) = global_expressions.next().unwrap();
    assert_eq!(init, &Expression::Literal(crate::Literal::F32(1.0)));

    assert_eq!(
        constants.next().unwrap().1,
        &Constant {
            name: Some("a".to_owned()),
            ty: ty_handle,
            init: init_handle
        }
    );

    assert_eq!(
        constants.next().unwrap().1,
        &Constant {
            name: Some("b".to_owned()),
            ty: ty_handle,
            init: init_handle
        }
    );

    assert!(constants.next().is_none());
}

#[test]
fn function_overloading() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450

        float saturate(float v) { return clamp(v, 0.0, 1.0); }
        vec2 saturate(vec2 v) { return clamp(v, vec2(0.0), vec2(1.0)); }
        vec3 saturate(vec3 v) { return clamp(v, vec3(0.0), vec3(1.0)); }
        vec4 saturate(vec4 v) { return clamp(v, vec4(0.0), vec4(1.0)); }

        void main() {
            float v1 = saturate(1.5);
            vec2 v2 = saturate(vec2(0.5, 1.5));
            vec3 v3 = saturate(vec3(0.5, 1.5, 2.5));
            vec3 v4 = saturate(vec4(0.5, 1.5, 2.5, 3.5));
        }
        "#,
        )
        .unwrap();
}

#[test]
fn implicit_conversions() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            mat4 a = mat4(1);
            float b = 1u;
            float c = 1 + 2.0;
        }
        "#,
        )
        .unwrap();

    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                r#"
                #  version 450
                void test(int a) {}
                void test(uint a) {}

                void main() {
                    test(1.0);
                }
                "#,
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![Error {
                kind: ErrorKind::SemanticError("Unknown function \'test\'".into()),
                meta: Span::new(156, 165),
            }]
        },
    );

    assert_eq!(
        frontend
            .parse(
                &Options::from(ShaderStage::Vertex),
                r#"
                #  version 450
                void test(float a) {}
                void test(uint a) {}

                void main() {
                    test(1);
                }
                "#,
            )
            .err()
            .unwrap(),
        ParseErrors {
            errors: vec![Error {
                kind: ErrorKind::SemanticError("Ambiguous best function for \'test\'".into()),
                meta: Span::new(158, 165),
            }]
        }
    );
}

#[test]
fn structs() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        Test {
            vec4 pos;
          } xx;

        void main() {}
        "#,
        )
        .unwrap_err();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        struct Test {
            vec4 pos;
        };

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        const int NUM_VECS = 42;
        struct Test {
            vec4 vecs[NUM_VECS];
        };

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        struct Hello {
            vec4 test;
        } test() {
            return Hello( vec4(1.0) );
        }

        void main() {}
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        struct Test {};

        void main() {}
        "#,
        )
        .unwrap_err();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        inout struct Test {
            vec4 x;
        };

        void main() {}
        "#,
        )
        .unwrap_err();
}

#[test]
fn swizzles() {
    let mut frontend = Frontend::default();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            vec4 v = vec4(1);
            v.xyz = vec3(2);
            v.x = 5.0;
            v.xyz.zxy.yx.xy = vec2(5.0, 1.0);
        }
        "#,
        )
        .unwrap();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            vec4 v = vec4(1);
            v.xx = vec2(5.0);
        }
        "#,
        )
        .unwrap_err();

    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            vec3 v = vec3(1);
            v.w = 2.0;
        }
        "#,
        )
        .unwrap_err();
}

#[test]
fn expressions() {
    let mut frontend = Frontend::default();

    // Vector indexing
    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        float test(int index) {
            vec4 v = vec4(1.0, 2.0, 3.0, 4.0);
            return v[index] + 1.0;
        }

        void main() {}
        "#,
        )
        .unwrap();

    // Prefix increment/decrement
    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            uint index = 0;

            --index;
            ++index;
        }
        "#,
        )
        .unwrap();

    // Dynamic indexing of array
    frontend
        .parse(
            &Options::from(ShaderStage::Vertex),
            r#"
        #  version 450
        void main() {
            const vec4 positions[1] = { vec4(0) };

            gl_Position = positions[gl_VertexIndex];
        }
        "#,
        )
        .unwrap();
}

/// Parses `source` in the WebGL dialect and returns the module with its
/// located interface as `(name, location, is_input)`.
/// A parsed WebGL stage and its host uniform interface.
#[cfg(test)]
type WebGlParse = (crate::Module, vec::Vec<(alloc::string::String, u32, bool)>);

#[cfg(test)]
fn webgl(
    stage: ShaderStage,
    options: super::WebGlOptions,
    source: &str,
) -> Result<WebGlParse, ParseErrors> {
    let mut frontend = Frontend::default();
    let module = frontend.parse_webgl(&Options::from(stage), &options, source)?;
    let interface = frontend
        .interface(&module)
        .map(|(name, _, location, input)| (name.to_owned(), location, input))
        .collect();
    Ok((module, interface))
}

#[test]
fn webgl_loose_interface() {
    use crate::{AddressSpace, ResourceBinding, TypeInner};

    // WebGL 1 source: no version, no layouts, a combined sampler and gl_FragColor.
    let (module, interface) = webgl(
        ShaderStage::Fragment,
        super::WebGlOptions {
            group: 1,
            uniform_binding: 2,
            next_binding: 3,
            sampler_bindings: [("map".to_owned(), 0)].into_iter().collect(),
            input_locations: [("vUv".to_owned(), 4)].into_iter().collect(),
            ..Default::default()
        },
        r#"
        precision highp float;
        precision highp sampler2D;
        uniform sampler2D map;
        uniform float gain;
        uniform sampler2D other;
        uniform bool on;
        uniform vec3 tint;
        uniform float kernel[3];
        varying vec2 vUv;
        vec4 lookup(sampler2D s, vec2 at) { return texture2D(s, at); }
        void main() {
            float sample = kernel[1];
            vec4 color = lookup(map, vUv) * gain * sample + texture2D(other, vUv);
            gl_FragColor = on ? color : vec4(tint, 1.0);
        }
        "#,
    )
    .unwrap();

    assert_eq!(
        interface,
        vec![
            ("vUv".to_owned(), 4, true),
            ("gl_FragColor".to_owned(), 0, false)
        ]
    );

    let bound = |name: &str| {
        module
            .global_variables
            .iter()
            .find(|&(_, global)| global.name.as_deref() == Some(name))
            .map(|(_, global)| (global.space, global.binding))
            .unwrap()
    };
    let at = |binding| Some(ResourceBinding { group: 1, binding });
    assert_eq!(bound("map"), (AddressSpace::Handle, at(0)));
    assert_eq!(bound("map_sampler"), (AddressSpace::Handle, at(1)));
    assert_eq!(bound("other"), (AddressSpace::Handle, at(3)));
    assert_eq!(bound("other_sampler"), (AddressSpace::Handle, at(4)));
    assert_eq!(bound("webgl_uniforms"), (AddressSpace::Uniform, at(2)));

    // Bare uniforms are block members in declaration order at std140 offsets:
    // a bool is stored as uint and a float array in vec4 slots.
    let (_, block) = module
        .global_variables
        .iter()
        .find(|&(_, global)| global.name.as_deref() == Some("webgl_uniforms"))
        .unwrap();
    let TypeInner::Struct { ref members, span } = module.types[block.ty].inner else {
        panic!("the uniform block is a struct");
    };
    let layout: vec::Vec<_> = members
        .iter()
        .map(|member| (member.name.as_deref().unwrap(), member.offset))
        .collect();
    assert_eq!(
        layout,
        vec![("gain", 0), ("on", 4), ("tint", 16), ("kernel", 32)]
    );
    assert_eq!(span, 80);
    assert_eq!(
        module.types[members[1].ty].inner,
        TypeInner::Scalar(crate::Scalar::U32)
    );
    assert!(matches!(
        module.types[members[3].ty].inner,
        TypeInner::Array { stride: 16, .. }
    ));

    // A sampler parameter is a texture, its sampler and whether it is flipped.
    let (_, lookup) = module
        .functions
        .iter()
        .find(|&(_, function)| function.name.as_deref() == Some("lookup"))
        .unwrap();
    assert_eq!(lookup.arguments.len(), 4);
}

#[test]
fn webgl_reversed_depth_sampler() {
    use crate::Expression;

    let options = || super::WebGlOptions {
        reversed_depth_samplers: ["tDepth".to_owned()].into_iter().collect(),
        input_locations: [("vUv".to_owned(), 0)].into_iter().collect(),
        ..Default::default()
    };
    // A lookup loads the texel under its coordinates: a depth is never filtered.
    let (module, _) = webgl(
        ShaderStage::Fragment,
        options(),
        "uniform sampler2D tDepth; uniform sampler2D map; varying vec2 vUv;
        void main() { gl_FragColor = texture2D(map, vUv) * textureLod(tDepth, vUv, 0.0).x; }",
    )
    .unwrap();
    let mut loads = 0;
    for function in module
        .functions
        .iter()
        .map(|(_, function)| function)
        .chain(module.entry_points.iter().map(|entry| &entry.function))
    {
        let global = |image: crate::Handle<Expression>| match function.expressions[image] {
            Expression::GlobalVariable(handle) => module.global_variables[handle].name.clone(),
            _ => None,
        };
        for (_, expression) in function.expressions.iter() {
            match *expression {
                Expression::ImageLoad { image, .. } => {
                    assert_eq!(global(image).as_deref(), Some("tDepth"));
                    loads += 1;
                }
                Expression::ImageSample { image, .. } => {
                    assert_eq!(global(image).as_deref(), Some("map"));
                }
                _ => {}
            }
        }
    }
    assert_eq!(loads, 1);
    crate::valid::Validator::new(
        crate::valid::ValidationFlags::all(),
        crate::valid::Capabilities::empty(),
    )
    .validate(&module)
    .unwrap();
    // A callee would sample it as an ordinary texture.
    let errors = webgl(
        ShaderStage::Fragment,
        options(),
        "uniform sampler2D tDepth; float f(sampler2D s) { return texture2D(s, vec2(0.5)).x; }
        void main() { gl_FragColor = vec4(f(tDepth)); }",
    )
    .err()
    .unwrap();
    assert!(alloc::format!("{}", errors.errors[0].kind).contains("reversed depth"));
}

#[test]
fn webgl_host_uniforms() {
    let options = super::WebGlOptions {
        host_uniforms: ["modelMatrix".to_owned(), "normalMatrix".to_owned()]
            .into_iter()
            .collect(),
        input_locations: [("modelMatrix".to_owned(), 4), ("position".to_owned(), 0)]
            .into_iter()
            .collect(),
        ..Default::default()
    };
    // The prelude declares them; the program's own `uniform` reads the same storage.
    let (module, interface) = webgl(
        ShaderStage::Vertex,
        options.clone(),
        "in mat4 modelMatrix; mat3 normalMatrix;
        uniform mat4 modelMatrix; uniform mat3 normalMatrix; uniform mat4 projectionMatrix;
        attribute vec3 position;
        void main() { gl_Position = projectionMatrix * modelMatrix * vec4(normalMatrix * position, 1.0); }",
    )
    .unwrap();
    assert!(interface.contains(&("modelMatrix".to_owned(), 4, true)));
    let block = module
        .global_variables
        .iter()
        .find(|&(_, global)| global.space == crate::AddressSpace::Uniform)
        .map(|(_, global)| &module.types[global.ty].inner)
        .unwrap();
    let crate::TypeInner::Struct { ref members, .. } = *block else {
        panic!("uniform block")
    };
    let names: vec::Vec<_> = members.iter().filter_map(|m| m.name.as_deref()).collect();
    assert_eq!(names, ["projectionMatrix"]);
    // Without a prelude there is no value to read.
    let errors = webgl(
        ShaderStage::Fragment,
        options,
        "uniform mat4 modelMatrix; void main() { gl_FragColor = modelMatrix[0]; }",
    )
    .err()
    .unwrap();
    assert!(alloc::format!("{}", errors.errors[0].kind).contains("does not supply the uniform"));
}

#[test]
fn webgl_stage_linking_and_errors() {
    // Vertex outputs are located in declaration order; an array takes one per element.
    let (_, interface) = webgl(
        ShaderStage::Vertex,
        super::WebGlOptions {
            input_locations: [("position".to_owned(), 0), ("uv".to_owned(), 2)]
                .into_iter()
                .collect(),
            ..Default::default()
        },
        "#version 300 es
        in vec3 position; in vec2 uv;
        out vec4 vOffset[3]; out vec2 vUv;
        void main() { vUv = uv; vOffset[0] = vec4(uv, uv); gl_Position = vec4(position, 1.0); }",
    )
    .unwrap();
    assert_eq!(
        interface,
        vec![
            ("position".to_owned(), 0, true),
            ("uv".to_owned(), 2, true),
            ("vOffset".to_owned(), 0, false),
            ("vUv".to_owned(), 3, false),
        ]
    );

    let message = |result: Result<_, ParseErrors>| {
        let errors: ParseErrors = result.err().unwrap();
        alloc::format!("{}", errors.errors[0].kind)
    };
    // An input the caller did not place is an error, never location 0.
    assert!(message(webgl(
        ShaderStage::Fragment,
        Default::default(),
        "varying vec2 vUv; void main() { gl_FragColor = vec4(vUv, 0.0, 1.0); }",
    ))
    .contains("no location is known for the input \"vUv\""));
    // A sampler parameter flips its lookups when the caller's image is
    // flipped: the caller passes whether it is, through a hidden argument.
    let (module, _) = webgl(
        ShaderStage::Fragment,
        super::WebGlOptions {
            flipped_samplers: ["t".to_owned()].into_iter().collect(),
            ..Default::default()
        },
        "uniform sampler2D t; uniform sampler2D u;
        vec4 f(sampler2D s) { return texture2D(s, vec2(0.5)); }
        vec4 g(sampler2D s) { return f(s); }
        void main() { gl_FragColor = f(t) + g(u); }",
    )
    .unwrap();
    crate::valid::Validator::new(Default::default(), crate::valid::Capabilities::all())
        .validate(&module)
        .unwrap();
    let (_, f) = module
        .functions
        .iter()
        .find(|&(_, function)| function.name.as_deref() == Some("f"))
        .unwrap();
    assert_eq!(
        f.arguments
            .iter()
            .map(|a| a.name.as_deref())
            .collect::<vec::Vec<_>>(),
        [Some("s"), Some("s_sampler"), Some("s_flipped")]
    );
    assert!(f
        .expressions
        .iter()
        .any(|(_, e)| matches!(e, crate::Expression::Select { .. })));
    // `main` passes `true` for `t` and `false` for `u`.
    let (_, main) = module
        .functions
        .iter()
        .find(|&(_, function)| function.name.as_deref() == Some("main"))
        .unwrap();
    let bools: vec::Vec<bool> = main
        .expressions
        .iter()
        .filter_map(|(_, e)| match *e {
            crate::Expression::Literal(crate::Literal::Bool(b)) => Some(b),
            _ => None,
        })
        .collect();
    assert_eq!(bools, [true, false]);
    // A reversed depth is loaded, not sampled, and stays its caller's own.
    assert!(message(webgl(
        ShaderStage::Fragment,
        super::WebGlOptions {
            reversed_depth_samplers: ["t".to_owned()].into_iter().collect(),
            ..Default::default()
        },
        "uniform sampler2D t; vec4 f(sampler2D s) { return texture2D(s, vec2(0.5)); }
        void main() { gl_FragColor = f(t); }",
    ))
    .contains("reversed depth cannot be passed to a function"));
    // Outside the dialect these words keep their Vulkan GLSL meaning.
    let mut frontend = Frontend::default();
    assert!(frontend
        .parse(
            &Options::from(ShaderStage::Fragment),
            "#version 450\nuniform float loose; void main() {}",
        )
        .is_err());
}

#[test]
fn webgl_program_links_stages() {
    let options = super::WebGlOptions {
        group: 1,
        input_locations: [("position".to_owned(), 0), ("modelMatrix".to_owned(), 16)]
            .into_iter()
            .collect(),
        sampler_bindings: [("map".to_owned(), 1)].into_iter().collect(),
        sampler_first: true,
        vertex_function: Some("host_vertex".to_owned()),
        ..Default::default()
    };
    let vertex = "uniform mat4 viewProjection; uniform float time;
        attribute vec3 position; attribute mat4 modelMatrix;
        varying vec3 vLocal; varying vec2 vUv;
        float wave(float x) { return sin(x + time); }
        void main() { vLocal = position; vUv = position.xy;
            gl_Position = viewProjection * modelMatrix * vec4(position.x, wave(position.y), position.z, 1.0); }";
    let fragment = "uniform float time; uniform vec3 tint; uniform sampler2D map;
        varying vec2 vUv; varying vec3 vLocal;
        float wave(float x) { return cos(x - time); }
        void main() { gl_FragColor = texture2D(map, vUv) * vec4(tint * wave(vLocal.x), 1.0); }";
    let mut frontend = Frontend::default();
    let module = frontend
        .parse_webgl_program(&Default::default(), &options, vertex, fragment)
        .unwrap();

    // The host calls the vertex stage; only the fragment stage is an entry point.
    assert_eq!(module.entry_points.len(), 1);
    assert_eq!(module.entry_points[0].stage, ShaderStage::Fragment);
    let (_, host) = module
        .functions
        .iter()
        .find(|&(_, function)| function.name.as_deref() == Some("host_vertex"))
        .unwrap();
    assert_eq!(host.arguments.len(), 2);
    assert!(host
        .arguments
        .iter()
        .all(|argument| argument.binding.is_none()));
    let output = host.result.as_ref().unwrap().ty;
    assert_eq!(
        module.types[output].name.as_deref(),
        Some("host_vertexOutput")
    );

    // One uniform block holds both stages' uniforms; `time` is declared twice and stored once.
    let blocks: vec::Vec<_> = module
        .global_variables
        .iter()
        .filter(|&(_, global)| global.space == crate::AddressSpace::Uniform)
        .collect();
    assert_eq!(blocks.len(), 1);
    let crate::TypeInner::Struct { ref members, .. } = module.types[blocks[0].1.ty].inner else {
        panic!("uniform block")
    };
    let names: vec::Vec<_> = members
        .iter()
        .map(|member| member.name.as_deref().unwrap())
        .collect();
    assert_eq!(names, ["viewProjection", "time", "tint"]);

    // The sampler precedes its texture, as the options ask.
    let binding = |name: &str| {
        module
            .global_variables
            .iter()
            .find(|&(_, global)| global.name.as_deref() == Some(name))
            .and_then(|(_, global)| global.binding)
            .unwrap()
            .binding
    };
    assert_eq!((binding("map_sampler"), binding("map")), (1, 2));

    // The fragment stage reads each varying where the vertex stage wrote it.
    let locations: vec::Vec<_> = frontend
        .interface(&module)
        .filter(|&(_, _, _, input)| input)
        .map(|(name, _, location, _)| (name.to_owned(), location))
        .collect();
    assert_eq!(locations, [("vUv".to_owned(), 1), ("vLocal".to_owned(), 0)]);

    let info = crate::valid::Validator::new(
        crate::valid::ValidationFlags::all(),
        crate::valid::Capabilities::all(),
    )
    .validate(&module);
    assert!(info.is_ok(), "{info:?}");

    let message = |vertex: &str, fragment: &str| {
        let errors = Frontend::default()
            .parse_webgl_program(&Default::default(), &options, vertex, fragment)
            .err()
            .unwrap();
        alloc::format!("{}", errors.errors[0].kind)
    };
    let vertex = "uniform float k; attribute vec3 position; varying vec2 vUv;
        void main() { vUv = position.xy * k; gl_Position = vec4(position, 1.0); }";
    assert!(message(
        vertex,
        "uniform vec2 k; void main() { gl_FragColor = vec4(k, 0.0, 1.0); }"
    )
    .contains("uniform \"k\" has a different type in each stage"));
    assert!(message(
        vertex,
        "varying vec3 vUv; void main() { gl_FragColor = vec4(vUv, 1.0); }"
    )
    .contains("the fragment input \"vUv\" does not match a vertex output"));
    // A varying the vertex stage never writes links while nothing reads it, as in WebGL.
    if let Err(errors) = Frontend::default().parse_webgl_program(
        &Default::default(),
        &options,
        vertex,
        "varying vec3 vNormal; void main() { gl_FragColor = vec4(1.0); }",
    ) {
        panic!("{}", errors.errors[0].kind);
    }
    assert!(message(
        vertex,
        "varying vec3 vNormal; void main() { gl_FragColor = vec4(vNormal, 1.0); }"
    )
    .contains("the fragment input \"vNormal\" does not match a vertex output"));
    assert!(message(
        vertex,
        "varying vec2 vOther; void main() { gl_FragColor = vec4(vOther, 0.0, 1.0); }"
    )
    .contains("the fragment input \"vOther\" does not match a vertex output"));
}

#[test]
fn webgl_uniform_rows() {
    let options = super::WebGlOptions {
        group: 1,
        input_locations: [("position".to_owned(), 0)].into_iter().collect(),
        uniform_rows: Some(super::UniformRows {
            variable: "material".to_owned(),
            ty: "Material".to_owned(),
            prefix: "row".to_owned(),
            trailing: alloc::vec!["tail".to_owned()],
        }),
        ..Default::default()
    };
    // Rows: mat4 0..3, vec3 + float 4, int + bool 5, float[2] 6..7, mat3 8..10.
    let vertex = "uniform mat4 transform; uniform vec3 offset; uniform float scale;
        attribute vec3 position;
        void main() { gl_Position = transform * vec4(position * scale + offset, 1.0); }";
    let fragment = "uniform float scale; uniform int mode; uniform bool lit;
        uniform float weights[2]; uniform mat3 basis;
        void main() { vec3 c = basis * vec3(weights[0], weights[1], scale);
            gl_FragColor = vec4(lit ? c : vec3(float(mode)), 1.0); }";
    let mut frontend = Frontend::default();
    let module = frontend
        .parse_webgl_program(&Default::default(), &options, vertex, fragment)
        .unwrap();
    let info = crate::valid::Validator::new(
        crate::valid::ValidationFlags::all(),
        crate::valid::Capabilities::all(),
    )
    .validate(&module);
    assert!(info.is_ok(), "{info:?}");

    // The one bound buffer is the rows; the GLSL block is private.
    let (_, bound) = module
        .global_variables
        .iter()
        .find(|&(_, global)| global.space == crate::AddressSpace::Uniform)
        .unwrap();
    assert_eq!(bound.name.as_deref(), Some("material"));
    let crate::TypeInner::Struct { ref members, span } = module.types[bound.ty].inner else {
        panic!("rows")
    };
    assert_eq!(module.types[bound.ty].name.as_deref(), Some("Material"));
    let layout: vec::Vec<_> = members
        .iter()
        .map(|member| {
            let kind = match module.types[member.ty].inner {
                crate::TypeInner::Vector { .. } => "vec4",
                crate::TypeInner::Scalar(crate::Scalar::I32) => "i32",
                crate::TypeInner::Scalar(crate::Scalar::U32) => "u32",
                _ => "f32",
            };
            (member.name.as_deref().unwrap(), kind, member.offset)
        })
        .collect();
    assert_eq!(
        layout,
        [
            ("row0v", "vec4", 0),
            ("row1v", "vec4", 16),
            ("row2v", "vec4", 32),
            ("row3v", "vec4", 48),
            ("row4v", "vec4", 64),
            ("row5a", "i32", 80),
            ("row5b", "u32", 84),
            ("row5c", "f32", 88),
            ("row5d", "f32", 92),
            ("row6v", "vec4", 96),
            ("row7v", "vec4", 112),
            ("row8v", "vec4", 128),
            ("row9v", "vec4", 144),
            ("row10v", "vec4", 160),
            ("tail", "vec4", 176),
        ]
    );
    assert_eq!(span, 192);
    let block = module
        .global_variables
        .iter()
        .find(|&(_, global)| global.name.as_deref() == Some("webgl_uniforms"))
        .unwrap()
        .1;
    assert_eq!(block.space, crate::AddressSpace::Private);
    assert!(block.binding.is_none());
}

#[test]
fn webgl_program_stages_share_global_expressions() {
    // The fragment stage evaluates constants into the global expressions the
    // vertex stage already filled, as SMAA's layout qualifiers do.
    let mut frontend = Frontend::default();
    let options = super::WebGlOptions {
        input_locations: [("position".to_owned(), 0)].into_iter().collect(),
        ..Default::default()
    };
    let module = frontend
        .parse_webgl_program(
            &Default::default(),
            &options,
            "#version 300 es\nconst float k = 2.0; const vec2 o[2] = vec2[2](vec2(k), vec2(1.0));\nin vec3 position; out vec2 v;\nvoid main(){ v = o[0]; gl_Position = vec4(position * k, 1.0); }",
            "#version 300 es\nprecision highp float; const int n = 1 + 1; in vec2 v;\nlayout(location = 0) out vec4 c;\nvoid main(){ c = vec4(v, float(n), 1.0); }",
        )
        .unwrap();
    crate::valid::Validator::new(Default::default(), crate::valid::Capabilities::all())
        .validate(&module)
        .unwrap();
}
