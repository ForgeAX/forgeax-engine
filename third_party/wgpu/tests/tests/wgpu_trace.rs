//! Tests of [`wgpu::Buffer`] and related.

use std::any::Any;

use wgpu_core as wgc;
use wgpu_types as wgt;

use wgc::{command::Command, device::trace::Action};

#[derive(Eq, PartialEq)]
enum TestType {
    Normal,
    FailedCommands,
    FailedSubmit,
}

fn trace_test(test_type: TestType) {
    let global = wgc::global::Global::new(
        "test",
        wgt::instance::InstanceDescriptor {
            backends: wgt::Backends::NOOP,
            backend_options: wgt::BackendOptions {
                noop: wgt::NoopBackendOptions::enabled(),
                ..Default::default()
            },
            ..wgt::instance::InstanceDescriptor::new_without_display_handle()
        },
        None,
    );
    let adapter_id = global
        .request_adapter(
            &wgt::RequestAdapterOptions::default(),
            wgt::Backends::NOOP,
            None,
        )
        .unwrap();
    let (device_id, queue_id) = global
        .adapter_request_device(
            adapter_id,
            &wgt::DeviceDescriptor {
                trace: wgt::Trace::Memory,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();

    let (buffer_id, error) = global.device_create_buffer(
        device_id,
        &wgt::BufferDescriptor {
            label: None,
            size: 1024,
            usage: wgt::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        },
        None,
    );
    assert!(error.is_none());

    let (encoder_id, error) = global.device_create_command_encoder(
        device_id,
        &wgt::CommandEncoderDescriptor::default(),
        None,
    );
    assert!(error.is_none());

    match test_type {
        TestType::Normal => {
            global
                .command_encoder_clear_buffer(encoder_id, buffer_id, 0, None)
                .unwrap();
            let (cmdbuf_id, error) = global.command_encoder_finish(
                encoder_id,
                &wgt::CommandBufferDescriptor::default(),
                None,
            );
            assert!(error.is_none());
            global.queue_submit(queue_id, &[cmdbuf_id]).unwrap();
        }
        TestType::FailedCommands => {
            // Try to clear past the end of the buffer.
            global
                .command_encoder_clear_buffer(encoder_id, buffer_id, 0, Some(2048))
                .unwrap();
            let (_cmdbuf_id, error) = global.command_encoder_finish(
                encoder_id,
                &wgt::CommandBufferDescriptor::default(),
                None,
            );
            assert!(error.is_some());
        }
        TestType::FailedSubmit => {
            // Destroy the buffer after encoding the clear command, before submitting it.
            global
                .command_encoder_clear_buffer(encoder_id, buffer_id, 0, None)
                .unwrap();
            let (cmdbuf_id, error) = global.command_encoder_finish(
                encoder_id,
                &wgt::CommandBufferDescriptor::default(),
                None,
            );
            assert!(error.is_none());
            global.buffer_destroy(buffer_id);
            global.queue_submit(queue_id, &[cmdbuf_id]).unwrap_err();
        }
    }

    let trace = global.device_take_trace(device_id).unwrap();
    let trace = (trace.as_ref() as &dyn Any)
        .downcast_ref::<wgc::device::trace::MemoryTrace>()
        .unwrap();
    let actions = trace.actions();

    match test_type {
        TestType::Normal => {
            let Some(Action::Submit(_, commands)) = actions.last() else {
                panic!("expected last action to be Submit");
            };
            assert_eq!(commands.len(), 1);
            assert!(matches!(
                commands[0],
                Command::ClearBuffer {
                    dst: _,
                    offset: 0,
                    size: None,
                },
            ));
        }
        TestType::FailedCommands => {
            let Some(Action::FailedCommands {
                commands: Some(commands),
                failed_at_submit: None,
                error,
            }) = actions.last()
            else {
                panic!("expected last action to be FailedCommands");
            };
            assert_eq!(
                error,
                "Clear of 0..2048 would end up overrunning the bounds of the buffer of size 1024"
            );
            assert_eq!(commands.len(), 1);
            assert!(matches!(
                commands[0],
                Command::ClearBuffer {
                    dst: _,
                    offset: 0,
                    size: Some(2048),
                },
            ));
        }
        TestType::FailedSubmit => {
            let Some(Action::FailedCommands {
                commands: Some(commands),
                failed_at_submit: Some(_),
                error,
            }) = actions.last()
            else {
                panic!("expected last action to be FailedCommands");
            };
            assert_eq!(error, "Buffer with '' label has been destroyed");
            assert_eq!(commands.len(), 1);
            assert!(matches!(
                commands[0],
                Command::ClearBuffer {
                    dst: _,
                    offset: 0,
                    size: None,
                },
            ));
        }
    }
}

#[test]
fn trace_clear_buffer() {
    trace_test(TestType::Normal);
}

#[test]
fn trace_failed_commands() {
    trace_test(TestType::FailedCommands);
}

#[test]
fn trace_failed_submit() {
    trace_test(TestType::FailedSubmit);
}

#[test]
fn trace_texture_test() {
    let global = wgc::global::Global::new(
        "test",
        wgt::instance::InstanceDescriptor {
            backends: wgt::Backends::NOOP,
            backend_options: wgt::BackendOptions {
                noop: wgt::NoopBackendOptions::enabled(),
                ..Default::default()
            },
            ..wgt::instance::InstanceDescriptor::new_without_display_handle()
        },
        None,
    );
    let adapter_id = global
        .request_adapter(
            &wgt::RequestAdapterOptions::default(),
            wgt::Backends::NOOP,
            None,
        )
        .unwrap();
    let (device_id, _) = global
        .adapter_request_device(
            adapter_id,
            &wgt::DeviceDescriptor {
                trace: wgt::Trace::Memory,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();

    let desc = wgt::TextureDescriptor {
        label: None,
        size: wgt::Extent3d {
            width: 1024,
            height: 1024,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgt::TextureDimension::D2,
        format: wgt::TextureFormat::Rgba8Unorm,
        usage: wgt::TextureUsages::COPY_DST | wgt::TextureUsages::TEXTURE_BINDING,
        view_formats: Vec::new(),
    };

    let (texture_id, error) = global.device_create_texture(device_id, &desc, None);

    assert!(error.is_none());

    let texture_error_id = global.create_texture_error(device_id, None, &desc);

    global.texture_drop(texture_id);
    global.texture_drop(texture_error_id);

    let trace = global.device_take_trace(device_id).unwrap();
    let trace = (trace.as_ref() as &dyn Any)
        .downcast_ref::<wgc::device::trace::MemoryTrace>()
        .unwrap();
    let actions = trace.actions();
    // first one is init
    let actions = &actions[1..];

    assert_eq!(actions.len(), 4);

    let Action::CreateTexture(texture, ..) = actions[0] else {
        panic!("expected first action to be CreateTexture");
    };
    let Action::CreateTextureError(texture_error, ..) = actions[1] else {
        panic!("expected second action to be CreateTextureError");
    };
    let Action::DropTexture(texture_drop) = actions[2] else {
        panic!("expected third action to be DropTexture");
    };
    assert_eq!(texture, texture_drop);
    let Action::DropTexture(texture_error_drop) = actions[3] else {
        panic!("expected fourth action to be DropTexture");
    };
    assert_eq!(texture_error, texture_error_drop);
}

#[test]
fn trace_custom_sink_and_live_enumeration() {
    use core::num::NonZeroUsize;
    use std::sync::{Arc, Mutex};

    #[derive(Debug, Default)]
    struct RecordedEvents {
        created_buffers: Vec<NonZeroUsize>,
        dropped_buffers: Vec<NonZeroUsize>,
        created_textures: Vec<NonZeroUsize>,
        dropped_textures: Vec<NonZeroUsize>,
    }

    struct CustomTrace {
        events: Arc<Mutex<RecordedEvents>>,
    }

    impl wgc::device::trace::Trace for CustomTrace {
        fn make_binary(
            &mut self,
            kind: wgc::device::trace::DataKind,
            data: &[u8],
        ) -> wgc::device::trace::Data {
            wgc::device::trace::Data::Binary(kind, data.to_vec())
        }

        fn make_string(
            &mut self,
            kind: wgc::device::trace::DataKind,
            data: &str,
        ) -> wgc::device::trace::Data {
            wgc::device::trace::Data::String(kind, data.to_owned())
        }

        fn add(&mut self, action: Action<'_, wgc::command::PointerReferences>) {
            let mut events = self.events.lock().unwrap();
            match action {
                Action::CreateBuffer(wgc::id::PointerId::PointerId(id, _), _) => {
                    events.created_buffers.push(id);
                }
                Action::DropBuffer(wgc::id::PointerId::PointerId(id, _)) => {
                    events.dropped_buffers.push(id);
                }
                Action::CreateTexture(wgc::id::PointerId::PointerId(id, _), _) => {
                    events.created_textures.push(id);
                }
                Action::DropTexture(wgc::id::PointerId::PointerId(id, _)) => {
                    events.dropped_textures.push(id);
                }
                _ => {}
            }
        }
    }

    let global = wgc::global::Global::new(
        "test",
        wgt::instance::InstanceDescriptor {
            backends: wgt::Backends::NOOP,
            backend_options: wgt::BackendOptions {
                noop: wgt::NoopBackendOptions::enabled(),
                ..Default::default()
            },
            ..wgt::instance::InstanceDescriptor::new_without_display_handle()
        },
        None,
    );
    let adapter_id = global
        .request_adapter(
            &wgt::RequestAdapterOptions::default(),
            wgt::Backends::NOOP,
            None,
        )
        .unwrap();
    let (device_id, _queue_id) = global
        .adapter_request_device(
            adapter_id,
            &wgt::DeviceDescriptor {
                trace: wgt::Trace::Off,
                ..Default::default()
            },
            None,
            None,
        )
        .unwrap();

    let events = Arc::new(Mutex::new(RecordedEvents::default()));
    assert!(global
        .device_set_trace(
            device_id,
            Some(Box::new(CustomTrace {
                events: Arc::clone(&events),
            })),
        )
        .is_none());

    let (live_buf_id, err) = global.device_create_buffer(
        device_id,
        &wgt::BufferDescriptor {
            label: None,
            size: 256,
            usage: wgt::BufferUsages::COPY_SRC | wgt::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        },
        None,
    );
    assert!(err.is_none());

    let (destroyed_buf_id, err) = global.device_create_buffer(
        device_id,
        &wgt::BufferDescriptor {
            label: None,
            size: 128,
            usage: wgt::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        },
        None,
    );
    assert!(err.is_none());
    global.buffer_destroy(destroyed_buf_id);

    let tex_desc = wgt::TextureDescriptor {
        label: None,
        size: wgt::Extent3d {
            width: 8,
            height: 8,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgt::TextureDimension::D2,
        format: wgt::TextureFormat::Rgba8Unorm,
        usage: wgt::TextureUsages::COPY_SRC | wgt::TextureUsages::COPY_DST,
        view_formats: Vec::new(),
    };
    let (live_tex_id, err) = global.device_create_texture(device_id, &tex_desc, None);
    assert!(err.is_none());
    let (destroyed_tex_id, err) = global.device_create_texture(device_id, &tex_desc, None);
    assert!(err.is_none());
    global.texture_destroy(destroyed_tex_id);

    let live_buffers = global.device_live_buffers_for_trace(device_id);
    assert_eq!(live_buffers.len(), 1);
    let (buf_ptr_id, enumerated_buf_id, ref arc_buf) = live_buffers[0];
    assert_eq!(enumerated_buf_id, live_buf_id);
    assert_eq!(arc_buf.size(), 256);

    let alias_buf_id = global.buffer_create_trace_alias(arc_buf);
    assert_ne!(alias_buf_id, live_buf_id);
    // Deduplication ensures an active alias does not produce duplicate entries.
    assert_eq!(global.device_live_buffers_for_trace(device_id).len(), 1);
    global.buffer_drop_trace_alias(alias_buf_id);
    assert!(events.lock().unwrap().dropped_buffers.is_empty());

    let live_textures = global.device_live_textures_for_trace(device_id);
    assert_eq!(live_textures.len(), 1);
    let (tex_ptr_id, enumerated_tex_id, ref arc_tex) = live_textures[0];
    assert_eq!(enumerated_tex_id, live_tex_id);
    assert_eq!(arc_tex.desc().size.width, 8);

    let alias_tex_id = global.texture_create_trace_alias(arc_tex);
    assert_ne!(alias_tex_id, live_tex_id);
    assert_eq!(global.device_live_textures_for_trace(device_id).len(), 1);
    global.texture_drop(alias_tex_id);
    assert!(events.lock().unwrap().dropped_textures.is_empty());

    drop(live_buffers);
    drop(live_textures);

    {
        let recorded = events.lock().unwrap();
        assert_eq!(recorded.created_buffers[0], buf_ptr_id);
        assert_eq!(recorded.created_textures[0], tex_ptr_id);
    }

    global.buffer_drop(live_buf_id);
    global.buffer_drop(destroyed_buf_id);
    global.texture_drop(live_tex_id);
    global.texture_drop(destroyed_tex_id);
    assert!(global.device_set_trace(device_id, None).is_some());
}
