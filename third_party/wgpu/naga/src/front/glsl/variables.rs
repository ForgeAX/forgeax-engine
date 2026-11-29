use alloc::{format, string::String, vec::Vec};

use super::{
    ast::*,
    context::{Context, ExprPos},
    error::{Error, ErrorKind},
    offset, Frontend, Result, Span, WebGlOptions,
};
use crate::{
    proc::Alignment, AddressSpace, Binding, BuiltIn, Constant, Expression, FastHashMap,
    FastHashSet, GlobalVariable, Handle, LocalVariable, Override, ResourceBinding, Scalar,
    ShaderStage, StructMember, SwizzleComponent, Type, TypeInner, VectorSize,
};

/// What the frontend has resolved of a WebGL-dialect shader's loose interface.
#[derive(Debug)]
pub struct WebGlState {
    pub options: WebGlOptions,
    /// The block that collects bare uniforms, once one has been declared.
    pub block: Option<Handle<GlobalVariable>>,
    members: Vec<StructMember>,
    span: u32,
    align: Alignment,
    next_binding: u32,
    next_output: u32,
    /// A `uniform Name { .. }` block is being declared; it keeps explicit layouts.
    pub declaring_block: bool,
    /// Textures whose normalized lookups flip the vertical coordinate.
    pub flipped: FastHashSet<Handle<GlobalVariable>>,
    /// Textures read as a reversed depth attachment.
    pub reversed_depth: FastHashSet<Handle<GlobalVariable>>,
    /// The fragment stage of a linked program is being parsed.
    pub linking: bool,
    /// Fragment inputs no vertex output writes, declared as plain globals.
    pub unwritten: Vec<(String, Handle<GlobalVariable>)>,
    /// Block member holding the target height `gl_FragCoord` is measured against.
    pub frag_coord_height: Option<u32>,
    /// Uniforms by name, with their declared type. A program's stages share
    /// them: a later stage declaring one again reads the same storage.
    uniforms: FastHashMap<String, (Handle<Type>, GlobalLookup)>,
    /// What the vertex stage of a program writes, by name: the location and
    /// type its fragment stage reads.
    pub varyings: FastHashMap<String, (u32, Handle<Type>)>,
    /// With [`WebGlOptions::uniform_rows`], the function that loads the
    /// uniforms from their rows. It is declared with the block, ahead of
    /// every function that can read a uniform, and written once the block is
    /// complete.
    loader: Option<Handle<crate::Function>>,
}

impl WebGlState {
    pub fn new(options: WebGlOptions) -> Self {
        Self {
            next_binding: options.next_binding,
            options,
            block: None,
            members: Vec::new(),
            span: 0,
            align: Alignment::ONE,
            next_output: 0,
            declaring_block: false,
            flipped: FastHashSet::default(),
            reversed_depth: FastHashSet::default(),
            linking: false,
            unwritten: Vec::new(),
            frag_coord_height: None,
            uniforms: FastHashMap::default(),
            varyings: FastHashMap::default(),
            loader: None,
        }
    }
}

pub struct VarDeclaration<'a, 'key> {
    pub qualifiers: &'a mut TypeQualifiers<'key>,
    pub ty: Handle<Type>,
    pub name: Option<String>,
    pub init: Option<Handle<Expression>>,
    pub meta: Span,
}

/// Information about a builtin used in [`add_builtin`](Frontend::add_builtin).
struct BuiltInData {
    /// The type of the builtin.
    inner: TypeInner,
    /// The associated builtin class.
    builtin: BuiltIn,
    /// Whether the builtin can be written to or not.
    mutable: bool,
    /// The storage used for the builtin.
    storage: StorageQualifier,
}

pub enum GlobalOrConstant {
    Global(Handle<GlobalVariable>),
    Constant(Handle<Constant>),
    Override(Handle<Override>),
}

impl Frontend {
    /// Adds a builtin and returns a variable reference to it
    fn add_builtin(
        &mut self,
        ctx: &mut Context,
        name: &str,
        data: BuiltInData,
        meta: Span,
    ) -> Result<Option<VariableReference>> {
        let ty = ctx.module.types.insert(
            Type {
                name: None,
                inner: data.inner,
            },
            meta,
        );

        let handle = ctx.module.global_variables.append(
            GlobalVariable {
                name: Some(name.into()),
                space: AddressSpace::Private,
                binding: None,
                ty,
                init: None,
                memory_decorations: crate::MemoryDecorations::empty(),
            },
            meta,
        );

        let idx = self.entry_args.len();
        self.entry_args.push(EntryArg {
            name: Some(name.into()),
            binding: Binding::BuiltIn(data.builtin),
            handle,
            storage: data.storage,
        });

        self.global_variables.push((
            name.into(),
            GlobalLookup {
                kind: GlobalLookupKind::Variable(handle),
                entry_arg: Some(idx),
                mutable: data.mutable,
                sampler: None,
                as_bool: false,
                padded: None,
            },
        ));

        let expr = ctx.add_expression(Expression::GlobalVariable(handle), meta)?;

        let var = VariableReference {
            expr,
            load: true,
            mutable: data.mutable,
            constant: None,
            entry_arg: Some(idx),
        };

        ctx.symbol_table.add_root(name.into(), var.clone());

        Ok(Some(var))
    }

    /// Appends a bare WebGL uniform to the dialect's uniform block.
    ///
    /// The block's type grows with each declaration. Earlier members keep their
    /// index, type and offset, so the member lookups already handed out stay
    /// valid; superseded struct types are left for compaction.
    fn add_webgl_uniform(
        &mut self,
        ctx: &mut Context,
        name: Option<String>,
        ty: Handle<Type>,
        meta: Span,
    ) -> GlobalLookup {
        // A uniform block cannot hold `bool`; store its `uint` image instead.
        let stored = match ctx.module.types[ty].inner {
            TypeInner::Scalar(Scalar::BOOL) => Some(TypeInner::Scalar(Scalar::U32)),
            TypeInner::Vector {
                size,
                scalar: Scalar::BOOL,
            } => Some(TypeInner::Vector {
                size,
                scalar: Scalar::U32,
            }),
            _ => None,
        };
        let as_bool = stored.is_some();
        let mut ty = match stored {
            Some(inner) => ctx.module.types.insert(Type { name: None, inner }, meta),
            None => ty,
        };
        // A uniform array element must start on a 16-byte boundary. An array
        // of scalars or `vec2`s is stored as `vec4`s and narrowed at each access.
        let mut padded = None;
        if let TypeInner::Array { base, size, .. } = ctx.module.types[ty].inner {
            let element = match ctx.module.types[base].inner {
                TypeInner::Scalar(scalar) => Some((1, scalar)),
                TypeInner::Vector {
                    size: VectorSize::Bi,
                    scalar,
                } => Some((2, scalar)),
                _ => None,
            };
            if let Some((components, scalar)) = element {
                if scalar.kind == crate::ScalarKind::Bool {
                    self.errors.push(Error {
                        kind: ErrorKind::SemanticError(
                            "bool uniform arrays are not supported".into(),
                        ),
                        meta,
                    });
                }
                let slot = ctx.module.types.insert(
                    Type {
                        name: None,
                        inner: TypeInner::Vector {
                            size: VectorSize::Quad,
                            scalar,
                        },
                    },
                    meta,
                );
                ty = ctx.module.types.insert(
                    Type {
                        name: None,
                        inner: TypeInner::Array {
                            base: slot,
                            size,
                            stride: 16,
                        },
                    },
                    meta,
                );
                padded = Some(components);
            }
        }
        let info = offset::calculate_offset(
            ty,
            meta,
            StructLayout::Std140,
            &mut ctx.module.types,
            &mut self.errors,
        );
        let state = self.webgl.as_mut().expect("WebGL dialect state");
        state.span = info.align.round_up(state.span);
        state.align = info.align.max(state.align);
        let index = state.members.len() as u32;
        state.members.push(StructMember {
            name,
            ty: info.ty,
            binding: None,
            offset: state.span,
        });
        state.span += info.span;
        let ty = ctx.module.types.insert(
            Type {
                name: Some("WebGlUniforms".into()),
                inner: TypeInner::Struct {
                    members: state.members.clone(),
                    span: state.align.round_up(state.span),
                },
            },
            meta,
        );
        let handle = match state.block {
            Some(handle) => {
                ctx.module.global_variables.get_mut(handle).ty = ty;
                handle
            }
            None => {
                let rows = state.options.uniform_rows.is_some();
                if rows {
                    state.loader = Some(ctx.module.functions.append(
                        crate::Function {
                            name: Some("webgl_load_uniforms".into()),
                            ..Default::default()
                        },
                        meta,
                    ));
                }
                let handle = ctx.module.global_variables.append(
                    GlobalVariable {
                        name: Some("webgl_uniforms".into()),
                        // Bound as rows, the block stands for each function's loaded copy.
                        space: if rows {
                            AddressSpace::Private
                        } else {
                            AddressSpace::Uniform
                        },
                        binding: (!rows).then_some(ResourceBinding {
                            group: state.options.group,
                            binding: state.options.uniform_binding,
                        }),
                        ty,
                        init: None,
                        memory_decorations: crate::MemoryDecorations::empty(),
                    },
                    meta,
                );
                state.block = Some(handle);
                handle
            }
        };
        GlobalLookup {
            kind: GlobalLookupKind::BlockSelect(handle, index),
            entry_arg: None,
            mutable: false,
            sampler: None,
            as_bool,
            padded,
        }
    }

    /// The location of a WebGL interface variable that names none: inputs by
    /// name, vertex outputs in declaration order, the fragment output at 0.
    ///
    /// An array takes one location for each element.
    fn webgl_location(&mut self, name: Option<&str>, input: bool, count: u32, meta: Span) -> u32 {
        let stage = self.meta.stage;
        let Some(state) = self.webgl.as_mut() else {
            // TODO: glslang seems to use a counter for variables without
            // explicit location (even if that causes collisions)
            return 0;
        };
        if input && stage == ShaderStage::Fragment {
            if let Some(&(location, _)) = name.and_then(|name| state.varyings.get(name)) {
                return location;
            }
        }
        if !input {
            if stage == ShaderStage::Fragment {
                return 0;
            }
            state.next_output += count;
            return state.next_output - count;
        }
        match name.and_then(|name| state.options.input_locations.get(name)) {
            Some(&location) => location,
            None => {
                self.errors.push(Error {
                    kind: ErrorKind::SemanticError(
                        format!(
                            "no location is known for the input \"{}\"",
                            name.unwrap_or_default()
                        )
                        .into(),
                    ),
                    meta,
                });
                0
            }
        }
    }

    /// `gl_FragColor`: the single color output of a WebGL fragment shader.
    fn add_webgl_frag_color(
        &mut self,
        ctx: &mut Context,
        meta: Span,
    ) -> Result<Option<VariableReference>> {
        let name = "gl_FragColor";
        let ty = ctx.module.types.insert(
            Type {
                name: None,
                inner: TypeInner::Vector {
                    size: VectorSize::Quad,
                    scalar: Scalar::F32,
                },
            },
            meta,
        );
        let handle = ctx.module.global_variables.append(
            GlobalVariable {
                name: Some(name.into()),
                space: AddressSpace::Private,
                binding: None,
                ty,
                init: None,
                memory_decorations: crate::MemoryDecorations::empty(),
            },
            meta,
        );
        let idx = self.entry_args.len();
        self.entry_args.push(EntryArg {
            name: Some(name.into()),
            binding: Binding::Location {
                location: 0,
                interpolation: None,
                sampling: None,
                blend_src: None,
                per_primitive: false,
            },
            handle,
            storage: StorageQualifier::Output,
        });
        self.global_variables.push((
            name.into(),
            GlobalLookup {
                kind: GlobalLookupKind::Variable(handle),
                entry_arg: Some(idx),
                mutable: true,
                sampler: None,
                as_bool: false,
                padded: None,
            },
        ));
        let expr = ctx.add_expression(Expression::GlobalVariable(handle), meta)?;
        let var = VariableReference {
            expr,
            load: true,
            mutable: true,
            constant: None,
            entry_arg: Some(idx),
        };
        ctx.symbol_table.add_root(name.into(), var.clone());
        Ok(Some(var))
    }

    pub(crate) fn lookup_variable(
        &mut self,
        ctx: &mut Context,
        name: &str,
        meta: Span,
    ) -> Result<Option<VariableReference>> {
        if let Some(var) = ctx.symbol_table.lookup(name).cloned() {
            return Ok(Some(var));
        }

        if self.webgl.is_some() && self.meta.stage == ShaderStage::Fragment {
            if name == "gl_FragColor" {
                return self.add_webgl_frag_color(ctx, meta);
            }
            // Reading window coordinates from the bottom row needs the target height.
            let height = self
                .webgl
                .as_ref()
                .filter(|state| name == "gl_FragCoord" && state.frag_coord_height.is_none())
                .and_then(|state| state.options.render_height_uniform.clone());
            if let Some(height) = height {
                let ty = ctx.module.types.insert(
                    Type {
                        name: None,
                        inner: TypeInner::Scalar(Scalar::F32),
                    },
                    meta,
                );
                let lookup = self.add_webgl_uniform(ctx, Some(height), ty, meta);
                if let GlobalLookupKind::BlockSelect(_, index) = lookup.kind {
                    self.webgl
                        .as_mut()
                        .expect("WebGL dialect state")
                        .frag_coord_height = Some(index);
                }
            }
        }

        let data = match name {
            "gl_Position" => BuiltInData {
                inner: TypeInner::Vector {
                    size: VectorSize::Quad,
                    scalar: Scalar::F32,
                },
                builtin: BuiltIn::Position { invariant: false },
                mutable: true,
                storage: StorageQualifier::Output,
            },
            "gl_FragCoord" => BuiltInData {
                inner: TypeInner::Vector {
                    size: VectorSize::Quad,
                    scalar: Scalar::F32,
                },
                builtin: BuiltIn::Position { invariant: false },
                mutable: false,
                storage: StorageQualifier::Input,
            },
            "gl_PointCoord" => BuiltInData {
                inner: TypeInner::Vector {
                    size: VectorSize::Bi,
                    scalar: Scalar::F32,
                },
                builtin: BuiltIn::PointCoord,
                mutable: false,
                storage: StorageQualifier::Input,
            },
            "gl_GlobalInvocationID"
            | "gl_NumWorkGroups"
            | "gl_WorkGroupSize"
            | "gl_WorkGroupID"
            | "gl_LocalInvocationID" => BuiltInData {
                inner: TypeInner::Vector {
                    size: VectorSize::Tri,
                    scalar: Scalar::U32,
                },
                builtin: match name {
                    "gl_GlobalInvocationID" => BuiltIn::GlobalInvocationId,
                    "gl_NumWorkGroups" => BuiltIn::NumWorkGroups,
                    "gl_WorkGroupSize" => BuiltIn::WorkGroupSize,
                    "gl_WorkGroupID" => BuiltIn::WorkGroupId,
                    "gl_LocalInvocationID" => BuiltIn::LocalInvocationId,
                    _ => unreachable!(),
                },
                mutable: false,
                storage: StorageQualifier::Input,
            },
            "gl_FrontFacing" => BuiltInData {
                inner: TypeInner::Scalar(Scalar::BOOL),
                builtin: BuiltIn::FrontFacing,
                mutable: false,
                storage: StorageQualifier::Input,
            },
            "gl_PointSize" | "gl_FragDepth" => BuiltInData {
                inner: TypeInner::Scalar(Scalar::F32),
                builtin: match name {
                    "gl_PointSize" => BuiltIn::PointSize,
                    "gl_FragDepth" => BuiltIn::FragDepth,
                    _ => unreachable!(),
                },
                mutable: true,
                storage: StorageQualifier::Output,
            },
            "gl_ClipDistance" | "gl_CullDistance" => {
                let base = ctx.module.types.insert(
                    Type {
                        name: None,
                        inner: TypeInner::Scalar(Scalar::F32),
                    },
                    meta,
                );

                BuiltInData {
                    inner: TypeInner::Array {
                        base,
                        size: crate::ArraySize::Dynamic,
                        stride: 4,
                    },
                    builtin: match name {
                        "gl_ClipDistance" => BuiltIn::ClipDistances,
                        "gl_CullDistance" => BuiltIn::CullDistance,
                        _ => unreachable!(),
                    },
                    mutable: self.meta.stage == ShaderStage::Vertex,
                    storage: StorageQualifier::Output,
                }
            }
            _ => {
                let builtin = match name {
                    "gl_BaseVertex" => BuiltIn::BaseVertex,
                    "gl_BaseInstance" => BuiltIn::BaseInstance,
                    "gl_PrimitiveID" => BuiltIn::PrimitiveIndex,
                    "gl_BaryCoordEXT" => BuiltIn::Barycentric { perspective: true },
                    "gl_BaryCoordNoPerspEXT" => BuiltIn::Barycentric { perspective: false },
                    "gl_InstanceIndex" => BuiltIn::InstanceIndex,
                    "gl_VertexIndex" => BuiltIn::VertexIndex,
                    "gl_SampleID" => BuiltIn::SampleIndex,
                    "gl_LocalInvocationIndex" => BuiltIn::LocalInvocationIndex,
                    "gl_DrawID" => BuiltIn::DrawIndex,
                    _ => return Ok(None),
                };

                BuiltInData {
                    inner: TypeInner::Scalar(Scalar::U32),
                    builtin,
                    mutable: false,
                    storage: StorageQualifier::Input,
                }
            }
        };

        self.add_builtin(ctx, name, data, meta)
    }

    pub(crate) fn make_variable_invariant(
        &mut self,
        ctx: &mut Context,
        name: &str,
        meta: Span,
    ) -> Result<()> {
        if let Some(var) = self.lookup_variable(ctx, name, meta)? {
            if let Some(index) = var.entry_arg {
                if let Binding::BuiltIn(BuiltIn::Position { ref mut invariant }) =
                    self.entry_args[index].binding
                {
                    *invariant = true;
                }
            }
        }
        Ok(())
    }

    pub(crate) fn field_selection(
        &mut self,
        ctx: &mut Context,
        pos: ExprPos,
        expression: Handle<Expression>,
        name: &str,
        meta: Span,
    ) -> Result<Handle<Expression>> {
        let (ty, is_pointer) = match *ctx.resolve_type(expression, meta)? {
            TypeInner::Pointer { base, .. } => (&ctx.module.types[base].inner, true),
            ref ty => (ty, false),
        };
        match *ty {
            TypeInner::Struct { ref members, .. } => {
                let index = members
                    .iter()
                    .position(|m| m.name == Some(name.into()))
                    .ok_or_else(|| Error {
                        kind: ErrorKind::UnknownField(name.into()),
                        meta,
                    })?;
                let pointer = ctx.add_expression(
                    Expression::AccessIndex {
                        base: expression,
                        index: index as u32,
                    },
                    meta,
                )?;

                Ok(match pos {
                    ExprPos::Rhs if is_pointer => {
                        ctx.add_expression(Expression::Load { pointer }, meta)?
                    }
                    _ => pointer,
                })
            }
            // swizzles (xyzw, rgba, stpq)
            TypeInner::Vector { size, .. } => {
                let check_swizzle_components = |comps: &str| {
                    name.chars()
                        .map(|c| {
                            comps
                                .find(c)
                                .filter(|i| *i < size as usize)
                                .map(|i| SwizzleComponent::from_index(i as u32))
                        })
                        .collect::<Option<Vec<SwizzleComponent>>>()
                };

                let components = check_swizzle_components("xyzw")
                    .or_else(|| check_swizzle_components("rgba"))
                    .or_else(|| check_swizzle_components("stpq"));

                if let Some(components) = components {
                    if let ExprPos::Lhs = pos {
                        let not_unique = (1..components.len())
                            .any(|i| components[i..].contains(&components[i - 1]));
                        if not_unique {
                            self.errors.push(Error {
                                kind: ErrorKind::SemanticError(
                                    format!(
                                        concat!(
                                            "swizzle cannot have duplicate components in ",
                                            "left-hand-side expression for \"{:?}\""
                                        ),
                                        name
                                    )
                                    .into(),
                                ),
                                meta,
                            })
                        }
                    }

                    let mut pattern = [SwizzleComponent::X; 4];
                    for (pat, component) in pattern.iter_mut().zip(&components) {
                        *pat = *component;
                    }

                    // flatten nested swizzles (vec.zyx.xy.x => vec.z)
                    let mut expression = expression;
                    if let Expression::Swizzle {
                        size: _,
                        vector,
                        pattern: ref src_pattern,
                    } = ctx[expression]
                    {
                        expression = vector;
                        for pat in &mut pattern {
                            *pat = src_pattern[pat.index() as usize];
                        }
                    }

                    let size = match components.len() {
                        // Swizzles with just one component are accesses and not swizzles
                        1 => {
                            match pos {
                                // If the position is in the right hand side and the base
                                // vector is a pointer, load it, otherwise the swizzle would
                                // produce a pointer
                                ExprPos::Rhs if is_pointer => {
                                    expression = ctx.add_expression(
                                        Expression::Load {
                                            pointer: expression,
                                        },
                                        meta,
                                    )?;
                                }
                                _ => {}
                            };
                            return ctx.add_expression(
                                Expression::AccessIndex {
                                    base: expression,
                                    index: pattern[0].index(),
                                },
                                meta,
                            );
                        }
                        2 => VectorSize::Bi,
                        3 => VectorSize::Tri,
                        4 => VectorSize::Quad,
                        _ => {
                            self.errors.push(Error {
                                kind: ErrorKind::SemanticError(
                                    format!("Bad swizzle size for \"{name:?}\"").into(),
                                ),
                                meta,
                            });

                            VectorSize::Quad
                        }
                    };

                    if is_pointer {
                        // NOTE: for lhs expression, this extra load ends up as an unused expr, because the
                        // assignment will extract the pointer and use it directly anyway. Unfortunately we
                        // need it for validation to pass, as swizzles cannot operate on pointer values.
                        expression = ctx.add_expression(
                            Expression::Load {
                                pointer: expression,
                            },
                            meta,
                        )?;
                    }

                    Ok(ctx.add_expression(
                        Expression::Swizzle {
                            size,
                            vector: expression,
                            pattern,
                        },
                        meta,
                    )?)
                } else {
                    Err(Error {
                        kind: ErrorKind::SemanticError(
                            format!("Invalid swizzle for vector \"{name}\"").into(),
                        ),
                        meta,
                    })
                }
            }
            _ => Err(Error {
                kind: ErrorKind::SemanticError(
                    format!("Can't lookup field on this type \"{name}\"").into(),
                ),
                meta,
            }),
        }
    }

    pub(crate) fn add_global_var(
        &mut self,
        ctx: &mut Context,
        VarDeclaration {
            qualifiers,
            mut ty,
            name,
            init,
            meta,
        }: VarDeclaration,
    ) -> Result<GlobalOrConstant> {
        let storage = qualifiers.storage.0;
        let (ret, lookup) = match storage {
            // A linked program's fragment input that its vertex stage never
            // writes. WebGL links it as long as nothing reads it: it is an
            // ordinary global, checked for use once the stage is parsed.
            StorageQualifier::Input
                if self.meta.stage == ShaderStage::Fragment
                    && name.as_ref().is_some_and(|name| {
                        self.webgl.as_ref().is_some_and(|state| {
                            state.linking
                                && !state.varyings.contains_key(name)
                                && !state.options.input_locations.contains_key(name)
                        })
                    }) =>
            {
                let handle = ctx.module.global_variables.append(
                    GlobalVariable {
                        name: name.clone(),
                        space: AddressSpace::Private,
                        binding: None,
                        ty,
                        init: None,
                        memory_decorations: crate::MemoryDecorations::empty(),
                    },
                    meta,
                );
                let state = self.webgl.as_mut().expect("WebGL dialect state");
                state
                    .unwritten
                    .push((name.clone().unwrap_or_default(), handle));
                let lookup = GlobalLookup {
                    kind: GlobalLookupKind::Variable(handle),
                    entry_arg: None,
                    mutable: false,
                    sampler: None,
                    as_bool: false,
                    padded: None,
                };
                (GlobalOrConstant::Global(handle), lookup)
            }
            StorageQualifier::Input | StorageQualifier::Output => {
                let input = storage == StorageQualifier::Input;
                let location = match qualifiers.uint_layout_qualifier("location", &mut self.errors)
                {
                    Some(location) => location,
                    None => {
                        let count = match ctx.module.types[ty].inner {
                            TypeInner::Array {
                                size: crate::ArraySize::Constant(size),
                                ..
                            } => size.get(),
                            _ => 1,
                        };
                        self.webgl_location(name.as_deref(), input, count, meta)
                    }
                };

                let interpolation = qualifiers.interpolation.take().map(|(i, _)| i);
                let sampling = qualifiers.sampling.take().map(|(s, _)| s);

                let handle = ctx.module.global_variables.append(
                    GlobalVariable {
                        name: name.clone(),
                        space: AddressSpace::Private,
                        binding: None,
                        ty,
                        init,
                        memory_decorations: crate::MemoryDecorations::empty(),
                    },
                    meta,
                );

                let blend_src = qualifiers
                    .layout_qualifiers
                    .remove(&QualifierKey::Index)
                    .and_then(|(value, _span)| match value {
                        QualifierValue::Uint(index) => Some(index),
                        _ => None,
                    });

                let mut binding = Binding::Location {
                    location,
                    interpolation,
                    sampling,
                    blend_src,
                    per_primitive: false,
                };

                binding.apply_default_interpolation(&ctx.module.types[ty].inner);

                let idx = self.entry_args.len();
                self.entry_args.push(EntryArg {
                    name: name.clone(),
                    binding,
                    handle,
                    storage,
                });

                let lookup = GlobalLookup {
                    kind: GlobalLookupKind::Variable(handle),
                    entry_arg: Some(idx),
                    mutable: !input,
                    sampler: None,
                    as_bool: false,
                    padded: None,
                };

                (GlobalOrConstant::Global(handle), lookup)
            }
            StorageQualifier::Const => {
                // Check if this is a specialization constant with constant_id
                let constant_id = qualifiers.uint_layout_qualifier("constant_id", &mut self.errors);

                if let Some(id) = constant_id {
                    // This is a specialization constant - convert to Override
                    let id: Option<u16> = match id.try_into() {
                        Ok(v) => Some(v),
                        Err(_) => {
                            self.errors.push(Error {
                                kind: ErrorKind::SemanticError(
                                    format!(
                                        "constant_id value {id} is too high (maximum is {})",
                                        u16::MAX
                                    )
                                    .into(),
                                ),
                                meta,
                            });
                            None
                        }
                    };

                    let override_handle = ctx.module.overrides.append(
                        Override {
                            name: name.clone(),
                            id,
                            ty,
                            init,
                        },
                        meta,
                    );

                    let lookup = GlobalLookup {
                        kind: GlobalLookupKind::Override(override_handle, ty),
                        entry_arg: None,
                        mutable: false,
                        sampler: None,
                        as_bool: false,
                        padded: None,
                    };

                    (GlobalOrConstant::Override(override_handle), lookup)
                } else {
                    // Regular constant
                    let init = init.ok_or_else(|| Error {
                        kind: ErrorKind::SemanticError(
                            "const values must have an initializer".into(),
                        ),
                        meta,
                    })?;

                    let constant = Constant {
                        name: name.clone(),
                        ty,
                        init,
                    };
                    let handle = ctx.module.constants.append(constant, meta);

                    let lookup = GlobalLookup {
                        kind: GlobalLookupKind::Constant(handle, ty),
                        entry_arg: None,
                        mutable: false,
                        sampler: None,
                        as_bool: false,
                        padded: None,
                    };

                    (GlobalOrConstant::Constant(handle), lookup)
                }
            }
            StorageQualifier::AddressSpace(mut space) => {
                match space {
                    AddressSpace::Storage { ref mut access } => {
                        if let Some((allowed_access, _)) = qualifiers.storage_access.take() {
                            *access = allowed_access;
                        }
                    }
                    AddressSpace::Uniform => match ctx.module.types[ty].inner {
                        TypeInner::Image {
                            class,
                            dim,
                            arrayed,
                        } => {
                            if let crate::ImageClass::Storage {
                                mut access,
                                mut format,
                            } = class
                            {
                                if let Some((allowed_access, _)) = qualifiers.storage_access.take()
                                {
                                    access = allowed_access;
                                }

                                match qualifiers.layout_qualifiers.remove(&QualifierKey::Format) {
                                    Some((QualifierValue::Format(f), _)) => format = f,
                                    // TODO: glsl supports images without format qualifier
                                    // if they are `writeonly`
                                    None => self.errors.push(Error {
                                        kind: ErrorKind::SemanticError(
                                            "image types require a format layout qualifier".into(),
                                        ),
                                        meta,
                                    }),
                                    _ => unreachable!(),
                                }

                                ty = ctx.module.types.insert(
                                    Type {
                                        name: None,
                                        inner: TypeInner::Image {
                                            dim,
                                            arrayed,
                                            class: crate::ImageClass::Storage { format, access },
                                        },
                                    },
                                    meta,
                                );
                            }

                            space = AddressSpace::Handle
                        }
                        TypeInner::Sampler { .. } => space = AddressSpace::Handle,
                        _ => {
                            if qualifiers.none_layout_qualifier("push_constant", &mut self.errors) {
                                space = AddressSpace::Immediate
                            }
                        }
                    },
                    AddressSpace::Function => space = AddressSpace::Private,
                    _ => {}
                };

                // The WebGL dialect names neither bindings nor blocks for these.
                let webgl = self.webgl.as_ref().filter(|state| !state.declaring_block);
                let uniform = matches!(space, AddressSpace::Uniform | AddressSpace::Handle);
                // A host uniform is whatever the host's prelude declared under its name.
                if let Some(name) = name.as_ref().filter(|name| {
                    uniform
                        && webgl.is_some_and(|state| state.options.host_uniforms.contains(*name))
                }) {
                    let declared = self
                        .global_variables
                        .iter()
                        .rev()
                        .find(|&&(ref global, _)| global == name)
                        .and_then(|&(_, lookup)| match lookup.kind {
                            GlobalLookupKind::Variable(handle) => Some(handle),
                            _ => None,
                        })
                        .filter(|&handle| ctx.module.global_variables[handle].ty == ty);
                    return match declared {
                        Some(handle) => {
                            qualifiers.unused_errors(&mut self.errors);
                            Ok(GlobalOrConstant::Global(handle))
                        }
                        None => Err(Error {
                            kind: ErrorKind::SemanticError(
                                format!(
                                    "the host does not supply the uniform \"{name}\" of this type to this stage"
                                )
                                .into(),
                            ),
                            meta,
                        }),
                    };
                }
                let shared = webgl
                    .filter(|_| uniform)
                    .zip(name.as_ref())
                    .and_then(|(state, name)| state.uniforms.get(name).copied());
                if let (Some((declared, lookup)), Some(name)) = (shared, name.as_ref()) {
                    // The stages of a program name one uniform.
                    if declared != ty {
                        self.errors.push(Error {
                            kind: ErrorKind::SemanticError(
                                format!("uniform \"{name}\" has a different type in each stage")
                                    .into(),
                            ),
                            meta,
                        });
                    }
                    ctx.add_global(name, lookup)?;
                    self.global_variables.push((name.clone(), lookup));
                    qualifiers.unused_errors(&mut self.errors);
                    let (GlobalLookupKind::BlockSelect(handle, _)
                    | GlobalLookupKind::Variable(handle)) = lookup.kind
                    else {
                        unreachable!()
                    };
                    return Ok(GlobalOrConstant::Global(handle));
                }
                if webgl.is_some() && space == AddressSpace::Uniform {
                    let lookup = self.add_webgl_uniform(ctx, name.clone(), ty, meta);
                    if let Some(name) = name {
                        self.webgl
                            .as_mut()
                            .expect("WebGL dialect state")
                            .uniforms
                            .insert(name.clone(), (ty, lookup));
                        ctx.add_global(&name, lookup)?;
                        self.global_variables.push((name, lookup));
                    }
                    qualifiers.unused_errors(&mut self.errors);
                    let GlobalLookupKind::BlockSelect(handle, _) = lookup.kind else {
                        unreachable!()
                    };
                    return Ok(GlobalOrConstant::Global(handle));
                }
                let combined = match (webgl, &ctx.module.types[ty].inner) {
                    (
                        Some(state),
                        &TypeInner::Image {
                            class:
                                crate::ImageClass::Sampled { .. } | crate::ImageClass::Depth { .. },
                            ..
                        },
                    ) => Some(
                        name.as_ref()
                            .and_then(|name| state.options.sampler_bindings.get(name).copied()),
                    ),
                    _ => None,
                };
                let combined = combined.map(|named| {
                    let state = self.webgl.as_mut().expect("WebGL dialect state");
                    let binding = named.unwrap_or_else(|| {
                        state.next_binding += 2;
                        state.next_binding - 2
                    });
                    ResourceBinding {
                        group: state.options.group,
                        binding: binding + u32::from(state.options.sampler_first),
                    }
                });

                let binding = match space {
                    _ if combined.is_some() => combined,
                    AddressSpace::Uniform | AddressSpace::Storage { .. } | AddressSpace::Handle => {
                        let binding = qualifiers.uint_layout_qualifier("binding", &mut self.errors);
                        if binding.is_none() {
                            self.errors.push(Error {
                                kind: ErrorKind::SemanticError(
                                    "uniform/buffer blocks require layout(binding=X)".into(),
                                ),
                                meta,
                            });
                        }
                        let set = qualifiers.uint_layout_qualifier("set", &mut self.errors);
                        binding.map(|binding| ResourceBinding {
                            group: set.unwrap_or(0),
                            binding,
                        })
                    }
                    _ => None,
                };

                let handle = ctx.module.global_variables.append(
                    GlobalVariable {
                        name: name.clone(),
                        space,
                        binding,
                        ty,
                        init,
                        memory_decorations: crate::MemoryDecorations::empty(),
                    },
                    meta,
                );

                // A combined sampler is a texture read through a sampler of its own.
                let sampler = combined.map(|texture| {
                    let comparison = matches!(
                        ctx.module.types[ty].inner,
                        TypeInner::Image {
                            class: crate::ImageClass::Depth { .. },
                            ..
                        }
                    );
                    let sampler_ty = ctx.module.types.insert(
                        Type {
                            name: None,
                            inner: TypeInner::Sampler { comparison },
                        },
                        meta,
                    );
                    let state = self.webgl.as_mut().expect("WebGL dialect state");
                    if name
                        .as_ref()
                        .is_some_and(|name| state.options.flipped_samplers.contains(name))
                    {
                        state.flipped.insert(handle);
                    }
                    if name
                        .as_ref()
                        .is_some_and(|name| state.options.reversed_depth_samplers.contains(name))
                    {
                        state.reversed_depth.insert(handle);
                    }
                    ctx.module.global_variables.append(
                        GlobalVariable {
                            name: name.as_ref().map(|name| format!("{name}_sampler")),
                            space: AddressSpace::Handle,
                            binding: Some(ResourceBinding {
                                group: texture.group,
                                binding: if state.options.sampler_first {
                                    texture.binding - 1
                                } else {
                                    texture.binding + 1
                                },
                            }),
                            ty: sampler_ty,
                            init: None,
                            memory_decorations: crate::MemoryDecorations::empty(),
                        },
                        meta,
                    )
                });

                let lookup = GlobalLookup {
                    kind: GlobalLookupKind::Variable(handle),
                    entry_arg: None,
                    mutable: true,
                    sampler,
                    as_bool: false,
                    padded: None,
                };
                if let (Some(state), Some(name)) = (self.webgl.as_mut(), name.as_ref()) {
                    if sampler.is_some() {
                        state.uniforms.insert(name.clone(), (ty, lookup));
                    }
                }

                (GlobalOrConstant::Global(handle), lookup)
            }
        };

        if let Some(name) = name {
            ctx.add_global(&name, lookup)?;

            self.global_variables.push((name, lookup));
        }

        qualifiers.unused_errors(&mut self.errors);

        Ok(ret)
    }

    pub(crate) fn add_local_var(
        &mut self,
        ctx: &mut Context,
        decl: VarDeclaration,
    ) -> Result<Handle<Expression>> {
        let storage = decl.qualifiers.storage;
        let mutable = match storage.0 {
            StorageQualifier::AddressSpace(AddressSpace::Function) => true,
            StorageQualifier::Const => false,
            _ => {
                self.errors.push(Error {
                    kind: ErrorKind::SemanticError("Locals cannot have a storage qualifier".into()),
                    meta: storage.1,
                });
                true
            }
        };

        let handle = ctx.locals.append(
            LocalVariable {
                name: decl.name.clone(),
                ty: decl.ty,
                init: decl.init,
            },
            decl.meta,
        );
        let expr = ctx.add_expression(Expression::LocalVariable(handle), decl.meta)?;

        if let Some(name) = decl.name {
            let maybe_var = ctx.add_local_var(name.clone(), expr, mutable);

            if maybe_var.is_some() {
                self.errors.push(Error {
                    kind: ErrorKind::VariableAlreadyDeclared(name),
                    meta: decl.meta,
                })
            }
        }

        decl.qualifiers.unused_errors(&mut self.errors);

        Ok(expr)
    }
}

/// Marks the integer words of a uniform at `offset`: 1 signed, 2 unsigned.
fn mark_integer_words(module: &crate::Module, ty: Handle<Type>, offset: u32, kinds: &mut [u8]) {
    let mark = |scalar: Scalar, count: u32, kinds: &mut [u8]| {
        let kind = match scalar.kind {
            crate::ScalarKind::Sint => 1,
            crate::ScalarKind::Uint => 2,
            _ => return,
        };
        for word in 0..count {
            kinds[(offset / 4 + word) as usize] = kind;
        }
    };
    match module.types[ty].inner {
        TypeInner::Scalar(scalar) => mark(scalar, 1, kinds),
        TypeInner::Vector { size, scalar } => mark(scalar, size as u32, kinds),
        TypeInner::Array {
            base,
            size: crate::ArraySize::Constant(count),
            stride,
        } => {
            for index in 0..count.get() {
                mark_integer_words(module, base, offset + index * stride, kinds);
            }
        }
        TypeInner::Struct { ref members, .. } => {
            for member in members {
                mark_integer_words(module, member.ty, offset + member.offset, kinds);
            }
        }
        _ => {}
    }
}

/// Builds the loader of a uniform block bound as rows.
struct RowLoader<'a> {
    module: &'a mut crate::Module,
    expressions: crate::Arena<Expression>,
    rows: Handle<Expression>,
    /// For each row, the index of its first member and whether it is one `vec4`.
    members: Vec<(u32, bool)>,
}

impl RowLoader<'_> {
    fn append(&mut self, expression: Expression) -> Handle<Expression> {
        self.expressions.append(expression, Span::default())
    }

    /// The value the block stores in one 4-byte word.
    fn word(&mut self, word: u32) -> Handle<Expression> {
        let (member, vector) = self.members[(word / 4) as usize];
        let index = if vector { member } else { member + word % 4 };
        let pointer = self.append(Expression::AccessIndex {
            base: self.rows,
            index,
        });
        let value = self.append(Expression::Load { pointer });
        if vector {
            self.append(Expression::AccessIndex {
                base: value,
                index: word % 4,
            })
        } else {
            value
        }
    }

    /// The value of a uniform of type `ty` stored at `offset`.
    fn value(&mut self, ty: Handle<Type>, offset: u32) -> Handle<Expression> {
        match self.module.types[ty].inner {
            TypeInner::Vector { size, .. } => {
                let components = (0..size as u32)
                    .map(|component| self.word(offset / 4 + component))
                    .collect();
                self.append(Expression::Compose { ty, components })
            }
            TypeInner::Matrix {
                columns,
                rows,
                scalar,
            } => {
                let column = self.module.types.insert(
                    Type {
                        name: None,
                        inner: TypeInner::Vector { size: rows, scalar },
                    },
                    Span::default(),
                );
                // A column starts on its vector's alignment.
                let stride = if rows == VectorSize::Bi { 8 } else { 16 };
                let components = (0..columns as u32)
                    .map(|index| self.value(column, offset + index * stride))
                    .collect();
                self.append(Expression::Compose { ty, components })
            }
            TypeInner::Array {
                base,
                size: crate::ArraySize::Constant(count),
                stride,
            } => {
                let components = (0..count.get())
                    .map(|index| self.value(base, offset + index * stride))
                    .collect();
                self.append(Expression::Compose { ty, components })
            }
            TypeInner::Struct { ref members, .. } => {
                let members: Vec<_> = members
                    .iter()
                    .map(|member| (member.ty, member.offset))
                    .collect();
                let components = members
                    .into_iter()
                    .map(|(ty, member)| self.value(ty, offset + member))
                    .collect();
                self.append(Expression::Compose { ty, components })
            }
            _ => self.word(offset / 4),
        }
    }
}

impl Frontend {
    /// Binds the uniform block as rows and writes the function that loads the
    /// GLSL uniforms from them; see [`UniformRows`](super::UniformRows).
    pub(crate) fn finish_webgl_rows(&mut self, module: &mut crate::Module) {
        let Some(state) = self.webgl.as_ref() else {
            return;
        };
        let (Some(options), Some(block), Some(loader)) = (
            state.options.uniform_rows.as_ref(),
            state.block,
            state.loader,
        ) else {
            return;
        };
        let count = state.align.round_up(state.span).div_ceil(16);
        let mut kinds = alloc::vec![0u8; (count * 4) as usize];
        for member in state.members.iter() {
            mark_integer_words(module, member.ty, member.offset, &mut kinds);
        }

        let mut scalar = |scalar: Scalar, size: Option<VectorSize>| {
            module.types.insert(
                Type {
                    name: None,
                    inner: match size {
                        Some(size) => TypeInner::Vector { size, scalar },
                        None => TypeInner::Scalar(scalar),
                    },
                },
                Span::default(),
            )
        };
        let vec4 = scalar(Scalar::F32, Some(VectorSize::Quad));
        let words = [
            scalar(Scalar::F32, None),
            scalar(Scalar::I32, None),
            scalar(Scalar::U32, None),
        ];
        let mut members = Vec::new();
        let mut rows = Vec::new();
        for row in 0..count {
            let kinds = &kinds[(row * 4) as usize..(row * 4 + 4) as usize];
            let vector = kinds.iter().all(|&kind| kind == 0);
            rows.push((members.len() as u32, vector));
            if vector {
                members.push(StructMember {
                    name: Some(alloc::format!("{}{row}v", options.prefix)),
                    ty: vec4,
                    binding: None,
                    offset: row * 16,
                });
                continue;
            }
            for (word, &kind) in kinds.iter().enumerate() {
                members.push(StructMember {
                    name: Some(alloc::format!(
                        "{}{row}{}",
                        options.prefix,
                        ["a", "b", "c", "d"][word]
                    )),
                    ty: words[kind as usize],
                    binding: None,
                    offset: row * 16 + word as u32 * 4,
                });
            }
        }
        for (index, name) in options.trailing.iter().enumerate() {
            members.push(StructMember {
                name: Some(name.clone()),
                ty: vec4,
                binding: None,
                offset: (count + index as u32) * 16,
            });
        }
        let ty = module.types.insert(
            Type {
                name: Some(options.ty.clone()),
                inner: TypeInner::Struct {
                    members,
                    span: (count + options.trailing.len() as u32) * 16,
                },
            },
            Span::default(),
        );
        let bound = module.global_variables.append(
            GlobalVariable {
                name: Some(options.variable.clone()),
                space: AddressSpace::Uniform,
                binding: Some(ResourceBinding {
                    group: state.options.group,
                    binding: state.options.uniform_binding,
                }),
                ty,
                init: None,
                memory_decorations: crate::MemoryDecorations::empty(),
            },
            Span::default(),
        );

        // The global is in scope from the start; everything after it is emitted.
        let block_ty = module.global_variables[block].ty;
        let mut expressions = crate::Arena::new();
        let rows_pointer = expressions.append(Expression::GlobalVariable(bound), Span::default());
        let start = expressions.len();
        let mut builder = RowLoader {
            module,
            expressions,
            rows: rows_pointer,
            members: rows,
        };
        let components = state
            .members
            .iter()
            .map(|member| builder.value(member.ty, member.offset))
            .collect();
        let value = builder.append(Expression::Compose {
            ty: block_ty,
            components,
        });
        let RowLoader {
            module,
            expressions,
            ..
        } = builder;
        let mut body = crate::Block::new();
        body.push(
            crate::Statement::Emit(expressions.range_from(start)),
            Span::default(),
        );
        body.push(
            crate::Statement::Return { value: Some(value) },
            Span::default(),
        );
        let function = module.functions.get_mut(loader);
        function.result = Some(crate::FunctionResult {
            ty: block_ty,
            binding: None,
        });
        function.expressions = expressions;
        function.body = body;
        let readers: Vec<_> = module
            .functions
            .iter()
            .map(|(handle, _)| handle)
            .filter(|&handle| handle != loader)
            .collect();

        // Each function that reads a uniform loads them once into a local of
        // its own. A module-scope copy would make every read of a uniform
        // count as non-uniform control flow.
        let load = |function: &mut crate::Function| {
            let mut pointer = None;
            for (handle, expression) in function.expressions.iter_mut() {
                if matches!(*expression, Expression::GlobalVariable(global) if global == block) {
                    pointer = Some(handle);
                }
            }
            let Some(pointer) = pointer else {
                return;
            };
            let local = function.local_variables.append(
                LocalVariable {
                    name: Some("webgl_uniforms".into()),
                    ty: block_ty,
                    init: None,
                },
                Span::default(),
            );
            for (_, expression) in function.expressions.iter_mut() {
                if matches!(*expression, Expression::GlobalVariable(global) if global == block) {
                    *expression = Expression::LocalVariable(local);
                }
            }
            let value = function
                .expressions
                .append(Expression::CallResult(loader), Span::default());
            let mut body = crate::Block::new();
            body.push(
                crate::Statement::Call {
                    function: loader,
                    arguments: Vec::new(),
                    result: Some(value),
                },
                Span::default(),
            );
            body.push(crate::Statement::Store { pointer, value }, Span::default());
            body.extend_block(core::mem::take(&mut function.body));
            function.body = body;
        };
        for handle in readers {
            load(module.functions.get_mut(handle));
        }
        for entry in module.entry_points.iter_mut() {
            load(&mut entry.function);
        }
    }
}
