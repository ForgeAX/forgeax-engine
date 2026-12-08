/*!
Frontend for [GLSL][glsl] (OpenGL Shading Language).

To begin, take a look at the documentation for the [`Frontend`].

# Supported versions
## Vulkan
- 440 (partial)
- 450
- 460

## WebGL
[`Frontend::parse_webgl`] accepts the GLSL ES 1.00 and 3.00 dialects of
WebGL: see [`WebGlOptions`].

[glsl]: https://www.khronos.org/registry/OpenGL/index_gl.php
*/

pub use ast::{Precision, Profile};
pub use error::{Error, ErrorKind, ExpectedToken, ParseErrors};
pub use token::TokenValue;

use alloc::{format, string::String, vec::Vec};

use crate::{
    proc::Layouter, Expression, FastHashMap, FastHashSet, Handle, Module, ShaderStage, Span, Type,
};
use ast::{EntryArg, FunctionDeclaration, GlobalLookup};
use parser::ParsingContext;

mod ast;
mod builtins;
mod context;
mod error;
mod functions;
mod lex;
mod offset;
mod parser;
#[cfg(test)]
mod parser_tests;
mod token;
mod types;
mod variables;

type Result<T> = core::result::Result<T, Error>;

/// Per-shader options passed to [`parse`](Frontend::parse).
///
/// The [`From`] trait is implemented for [`ShaderStage`] to provide a quick way
/// to create an `Options` instance.
///
/// ```rust
/// # use naga::ShaderStage;
/// # use naga::front::glsl::Options;
/// Options::from(ShaderStage::Vertex);
/// ```
#[derive(Debug)]
pub struct Options {
    /// The shader stage in the pipeline.
    pub stage: ShaderStage,
    /// Preprocessor definitions to be used, akin to having
    /// ```glsl
    /// #define key value
    /// ```
    /// for each key value pair in the map.
    pub defines: FastHashMap<String, String>,
}

impl From<ShaderStage> for Options {
    fn from(stage: ShaderStage) -> Self {
        Options {
            stage,
            defines: FastHashMap::default(),
        }
    }
}

/// The WebGL dialect: GLSL ES 1.00 and 3.00 as WebGL programs are written,
/// parsed by [`Frontend::parse_webgl`].
///
/// WebGL names its interface loosely where Vulkan GLSL requires explicit
/// layouts. With these options the frontend resolves that interface itself,
/// with its own scopes and types:
///
/// - `#version 100` and `#version 300 es`, `attribute` and `varying`,
///   `gl_FragColor`, and the GLSL ES 1.00 `texture2D` family of functions.
/// - Bare `uniform` values become members, in declaration order, of one
///   std140 uniform block at `group` / `uniform_binding`.
/// - A combined sampler such as `sampler2D` becomes a texture and a sampler
///   named `<name>_sampler` at the next binding.
/// - Interface variables without a `location` take one by name.
///
/// GLSL reads images and window coordinates from a bottom-left origin. A
/// target whose origin is the top-left corner is reconciled by
/// `flipped_samplers` and `render_height_uniform`.
#[derive(Debug, Clone, Default)]
pub struct WebGlOptions {
    /// Bind group of the uniform block and of every texture and sampler.
    pub group: u32,
    /// Binding of the uniform block that collects the bare uniforms.
    pub uniform_binding: u32,
    /// Texture binding of a sampler by name; its sampler takes the next binding.
    pub sampler_bindings: FastHashMap<String, u32>,
    /// First texture binding for samplers not named in `sampler_bindings`.
    pub next_binding: u32,
    /// Locations of stage inputs by name. An input named neither here nor by
    /// a `location` qualifier is an error.
    pub input_locations: FastHashMap<String, u32>,
    /// 2D samplers whose image has a top-left origin; their normalized lookups
    /// flip the vertical coordinate.
    pub flipped_samplers: FastHashSet<String>,
    /// Uniforms whose value a host computes per draw. A stage's source, behind
    /// a prelude that declares one as an input or a plain global, declares it
    /// again as a `uniform`: that declaration reads the prelude's, and joins
    /// no block. Declared where no prelude did, it is an error.
    pub host_uniforms: FastHashSet<String>,
    /// 2D samplers over a depth attachment stored reversed, 1 at the near
    /// plane, and bound without filtering. A lookup loads the texel under its
    /// coordinates and reads `(1 - depth, 0, 0, 1)`, the value WebGL samples.
    pub reversed_depth_samplers: FastHashSet<String>,
    /// When set, `gl_FragCoord` rises from the bottom row: a `float` member of
    /// this name joins the uniform block and must hold the target height.
    pub render_height_uniform: Option<String>,
    /// A sampler takes the binding before its texture instead of the one after.
    pub sampler_first: bool,
    /// Bind the uniform block as plain rows instead of as its GLSL members;
    /// see [`UniformRows`].
    pub uniform_rows: Option<UniformRows>,
    /// Emit the vertex stage as an ordinary function of this name, returning a
    /// struct named `<name>Output`, instead of an entry point. A host that
    /// owns the vertex entry point supplies every input as an argument, in
    /// the order [`Frontend::vertex_interface`] reports them.
    pub vertex_function: Option<String>,
    /// The same for the fragment stage: a function of this name, taking every
    /// input in the order [`Frontend::arguments`] reports them. An input the
    /// vertex stage does not write is the host's own and needs an entry in
    /// `input_locations`.
    pub fragment_function: Option<String>,
}

/// A uniform block bound as rows, for a host whose uniform buffer is a list
/// of scalar and vector parameters.
///
/// The bound variable is a struct with one `vec4<f32>` for each 16 bytes of
/// the std140 block, named `<prefix><row>v`. A row that holds an integer is
/// four scalars instead, named `<prefix><row>a` to `<prefix><row>d`, each
/// `f32`, `i32` or `u32` as the block stores that word. No name ends in a
/// digit, so a WGSL writer keeps each as written. The bytes are those of the block, so
/// the host writes them from the block's layout. The GLSL uniforms
/// themselves are a private variable that each entry loads from the rows.
#[derive(Debug, Clone, Default)]
pub struct UniformRows {
    /// Name of the bound variable.
    pub variable: String,
    /// Name of its struct type.
    pub ty: String,
    /// Prefix of each row member's name.
    pub prefix: String,
    /// `vec4<f32>` members the host appends after the block's rows.
    pub trailing: Vec<String>,
}

/// Additional information about the GLSL shader.
///
/// Stores additional information about the GLSL shader which might not be
/// stored in the shader [`Module`].
#[derive(Debug)]
pub struct ShaderMetadata {
    /// The GLSL version specified in the shader through the use of the
    /// `#version` preprocessor directive.
    pub version: u16,
    /// The GLSL profile specified in the shader through the use of the
    /// `#version` preprocessor directive.
    pub profile: Profile,
    /// The shader stage in the pipeline, passed to the [`parse`](Frontend::parse)
    /// method via the [`Options`] struct.
    pub stage: ShaderStage,

    /// The workgroup size for compute shaders, defaults to `[1; 3]` for
    /// compute shaders and `[0; 3]` for non compute shaders.
    pub workgroup_size: [u32; 3],
    /// Whether or not early fragment tests where requested by the shader.
    /// Defaults to `false`.
    pub early_fragment_tests: bool,

    /// The shader can request extensions via the
    /// `#extension` preprocessor directive, in the directive a behavior
    /// parameter is used to control whether the extension should be disabled,
    /// warn on usage, enabled if possible or required.
    ///
    /// This field only stores extensions which were required or requested to
    /// be enabled if possible and they are supported.
    pub extensions: FastHashSet<String>,
}

impl ShaderMetadata {
    fn reset(&mut self, stage: ShaderStage) {
        self.version = 0;
        self.profile = Profile::Core;
        self.stage = stage;
        self.workgroup_size = [u32::from(stage.compute_like()); 3];
        self.early_fragment_tests = false;
        self.extensions.clear();
    }
}

impl Default for ShaderMetadata {
    fn default() -> Self {
        ShaderMetadata {
            version: 0,
            profile: Profile::Core,
            stage: ShaderStage::Vertex,
            workgroup_size: [0; 3],
            early_fragment_tests: false,
            extensions: FastHashSet::default(),
        }
    }
}

/// The `Frontend` is the central structure of the GLSL frontend.
///
/// To instantiate a new `Frontend` the [`Default`] trait is used, so a
/// call to the associated function [`Frontend::default`](Frontend::default) will
/// return a new `Frontend` instance.
///
/// To parse a shader simply call the [`parse`](Frontend::parse) method with a
/// [`Options`] struct and a [`&str`](str) holding the glsl code.
///
/// The `Frontend` also provides the [`metadata`](Frontend::metadata) to get some
/// further information about the previously parsed shader, like version and
/// extensions used (see the documentation for
/// [`ShaderMetadata`] to see all the returned information)
///
/// # Example usage
/// ```rust
/// use naga::ShaderStage;
/// use naga::front::glsl::{Frontend, Options};
///
/// let glsl = r#"
///     #version 450 core
///
///     void main() {}
/// "#;
///
/// let mut frontend = Frontend::default();
/// let options = Options::from(ShaderStage::Vertex);
/// frontend.parse(&options, glsl);
/// ```
///
/// # Reusability
///
/// If there's a need to parse more than one shader reusing the same `Frontend`
/// instance may be beneficial since internal allocations will be reused.
///
/// Calling the [`parse`](Frontend::parse) method multiple times will reset the
/// `Frontend` so no extra care is needed when reusing.
#[derive(Debug, Default)]
pub struct Frontend {
    meta: ShaderMetadata,

    lookup_function: FastHashMap<String, FunctionDeclaration>,
    lookup_type: FastHashMap<String, Handle<Type>>,

    global_variables: Vec<(String, GlobalLookup)>,

    entry_args: Vec<EntryArg>,

    layouter: Layouter,

    /// Present while parsing the WebGL dialect.
    webgl: Option<variables::WebGlState>,

    /// The located interface of a program's vertex stage.
    vertex_interface: Vec<(String, Handle<Type>, u32, bool)>,
    vertex_arguments: Vec<(String, Handle<Type>, Option<u32>)>,

    errors: Vec<Error>,
}

impl Frontend {
    fn reset(&mut self, stage: ShaderStage) {
        self.meta.reset(stage);
        self.webgl = None;
        self.vertex_interface.clear();
        self.vertex_arguments.clear();

        self.lookup_function.clear();
        self.lookup_type.clear();
        self.global_variables.clear();
        self.entry_args.clear();
        self.layouter.clear();
    }

    /// Parses a shader either outputting a shader [`Module`] or a list of
    /// [`Error`]s.
    ///
    /// Multiple calls using the same `Frontend` and different shaders are supported.
    pub fn parse(
        &mut self,
        options: &Options,
        source: &str,
    ) -> core::result::Result<Module, ParseErrors> {
        self.parse_dialect(options, None, source)
    }

    /// Parses a shader written in the WebGL dialect; see [`WebGlOptions`].
    ///
    /// [`interface`](Self::interface) then reports where the frontend located
    /// the shader's inputs and outputs.
    pub fn parse_webgl(
        &mut self,
        options: &Options,
        webgl: &WebGlOptions,
        source: &str,
    ) -> core::result::Result<Module, ParseErrors> {
        self.parse_dialect(options, Some(webgl), source)
    }

    /// Parses the two stages of a WebGL program into one module.
    ///
    /// As in a linked WebGL program, the stages share their uniforms by name,
    /// and the fragment stage reads what the vertex stage writes by name. The
    /// vertex stage is the entry point `main`, or the function
    /// [`WebGlOptions::vertex_function`] names; the fragment entry point is
    /// `main` as well and follows it.
    pub fn parse_webgl_program(
        &mut self,
        defines: &FastHashMap<String, String>,
        webgl: &WebGlOptions,
        vertex: &str,
        fragment: &str,
    ) -> core::result::Result<Module, ParseErrors> {
        self.reset(ShaderStage::Vertex);
        self.webgl = Some(variables::WebGlState::new(webgl.clone()));
        let mut module = Module::default();

        let lexer = lex::Lexer::new(vertex, defines, Some(ShaderStage::Vertex));
        let mut result = ParsingContext::new(lexer).parse_stage(self, &mut module);
        if result.is_ok() && self.errors.is_empty() {
            self.vertex_interface = self
                .interface(&module)
                .map(|(name, ty, location, input)| (String::from(name), ty, location, input))
                .collect();
            self.vertex_arguments = self
                .arguments(&module)
                .map(|(name, ty, location)| (String::from(name), ty, location))
                .collect();
            let state = self.webgl.as_mut().expect("WebGL dialect state");
            for &(ref name, ty, location, input) in self.vertex_interface.iter() {
                if !input {
                    state.varyings.insert(name.clone(), (location, ty));
                }
            }
            // Functions, types and globals are a stage's own; uniforms are the program's.
            self.meta.reset(ShaderStage::Fragment);
            self.lookup_function.clear();
            self.lookup_type.clear();
            self.global_variables.clear();
            self.entry_args.clear();
            self.webgl.as_mut().expect("WebGL dialect state").linking = true;
            let lexer = lex::Lexer::new(fragment, defines, Some(ShaderStage::Fragment));
            result = ParsingContext::new(lexer).parse_stage(self, &mut module);
            if result.is_ok() {
                self.finish_webgl_rows(&mut module);
                // A fragment input must be something the vertex stage writes.
                let state = self.webgl.as_ref().expect("WebGL dialect state");
                let unlinked = self
                    .entry_args
                    .iter()
                    .filter(|arg| arg.storage == ast::StorageQualifier::Input)
                    .filter(|arg| matches!(arg.binding, crate::Binding::Location { .. }))
                    .filter_map(|arg| arg.name.as_deref().map(|name| (name, arg.handle)))
                    // An input the options place is the host's own.
                    .filter(|&(name, _)| !state.options.input_locations.contains_key(name))
                    .find(|&(name, handle)| {
                        state.varyings.get(name).map(|&(_, ty)| ty)
                            != Some(module.global_variables[handle].ty)
                    });
                // One no vertex output writes links only while nothing reads it.
                let read = state.unwritten.iter().find(|&&(_, handle)| {
                    module
                        .functions
                        .iter()
                        .map(|(_, function)| function)
                        .chain(module.entry_points.iter().map(|entry| &entry.function))
                        .any(|function| {
                            // Every function names every global; a read loads through that name.
                            let named = |pointer: Handle<Expression>| {
                                matches!(function.expressions[pointer], Expression::GlobalVariable(global) if global == handle)
                            };
                            function.expressions.iter().any(|(_, expression)| match *expression {
                                Expression::Load { pointer } => named(pointer),
                                Expression::Access { base, .. }
                                | Expression::AccessIndex { base, .. } => named(base),
                                _ => false,
                            })
                        })
                });
                if let Some((name, _)) =
                    unlinked.or(read.map(|&(ref name, handle)| (name.as_str(), handle)))
                {
                    self.errors.push(Error {
                        kind: ErrorKind::SemanticError(
                            format!("the fragment input \"{name}\" does not match a vertex output")
                                .into(),
                        ),
                        meta: Span::default(),
                    });
                }
            }
        }
        if let Err(error) = result {
            self.errors.push(error);
        }
        if self.errors.is_empty() {
            Ok(module)
        } else {
            Err(core::mem::take(&mut self.errors).into())
        }
    }

    /// The located interface of the vertex stage last parsed by
    /// [`parse_webgl_program`](Self::parse_webgl_program), as
    /// [`interface`](Self::interface) reports a single stage.
    pub fn vertex_interface(&self) -> &[(String, Handle<Type>, u32, bool)] {
        &self.vertex_interface
    }

    /// Every input of the last parsed stage as `(name, type, location)`, in
    /// the order a hosted stage function takes them as arguments. A built-in
    /// has no location; its name says which one it is.
    pub fn arguments<'a>(
        &'a self,
        module: &'a Module,
    ) -> impl Iterator<Item = (&'a str, Handle<Type>, Option<u32>)> {
        self.entry_args
            .iter()
            .filter(|arg| arg.storage == ast::StorageQualifier::Input)
            .filter_map(|arg| {
                Some((
                    arg.name.as_deref()?,
                    module.global_variables[arg.handle].ty,
                    match arg.binding {
                        crate::Binding::Location { location, .. } => Some(location),
                        crate::Binding::BuiltIn(_) => None,
                    },
                ))
            })
    }

    /// [`arguments`](Self::arguments) of the vertex stage last parsed by
    /// [`parse_webgl_program`](Self::parse_webgl_program).
    pub fn vertex_arguments(&self) -> &[(String, Handle<Type>, Option<u32>)] {
        &self.vertex_arguments
    }

    fn parse_dialect(
        &mut self,
        options: &Options,
        webgl: Option<&WebGlOptions>,
        source: &str,
    ) -> core::result::Result<Module, ParseErrors> {
        self.reset(options.stage);
        self.webgl = webgl.cloned().map(variables::WebGlState::new);

        let lexer = lex::Lexer::new(source, &options.defines, webgl.map(|_| options.stage));
        let mut ctx = ParsingContext::new(lexer);

        match ctx.parse(self) {
            Ok(module) => {
                if self.errors.is_empty() {
                    Ok(module)
                } else {
                    Err(core::mem::take(&mut self.errors).into())
                }
            }
            Err(e) => {
                self.errors.push(e);
                Err(core::mem::take(&mut self.errors).into())
            }
        }
    }

    /// Returns additional information about the parsed shader which might not
    /// be stored in the [`Module`], see the documentation for
    /// [`ShaderMetadata`] for more information about the returned data.
    ///
    /// # Notes
    ///
    /// Following an unsuccessful parsing the state of the returned information
    /// is undefined, it might contain only partial information about the
    /// current shader, the previous shader or both.
    pub const fn metadata(&self) -> &ShaderMetadata {
        &self.meta
    }

    /// The located interface variables of the last parsed shader as
    /// `(name, type, location, is_input)`; the type is that of the module's
    /// global of that name. A vertex stage's outputs are the
    /// `input_locations` of the fragment stage that follows it.
    pub fn interface<'a>(
        &'a self,
        module: &'a Module,
    ) -> impl Iterator<Item = (&'a str, Handle<Type>, u32, bool)> {
        self.entry_args.iter().filter_map(|arg| match arg.binding {
            crate::Binding::Location { location, .. } => Some((
                arg.name.as_deref()?,
                module.global_variables[arg.handle].ty,
                location,
                arg.storage == ast::StorageQualifier::Input,
            )),
            crate::Binding::BuiltIn(_) => None,
        })
    }
}
