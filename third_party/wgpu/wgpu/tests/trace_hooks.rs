#![cfg(all(not(target_arch = "wasm32"), feature = "trace"))]

use core::{
    future::Future,
    num::NonZeroUsize,
    pin::pin,
    task::{Context, Poll, Waker},
};
use std::{
    sync::{Arc, Mutex},
    task::Wake,
    thread::{self, Thread},
};

use wgpu::wgc::{
    command::{Command, PointerReferences},
    device::trace::{Action, Data, DataKind, Trace},
    id::PointerId,
};

struct ThreadWaker(Thread);

impl Wake for ThreadWaker {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}

fn block_on<F: Future>(fut: F) -> F::Output {
    let waker = Waker::from(Arc::new(ThreadWaker(thread::current())));
    let mut cx = Context::from_waker(&waker);
    let mut fut = pin!(fut);
    loop {
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(val) => return val,
            Poll::Pending => thread::park(),
        }
    }
}

#[derive(Debug, Default)]
struct TraceSummary {
    created_buffers: Vec<(NonZeroUsize, u64)>,
    written_buffers: Vec<(NonZeroUsize, u64, Vec<u8>)>,
    dropped_buffers: Vec<NonZeroUsize>,
    created_textures: Vec<(NonZeroUsize, wgpu::Extent3d)>,
    written_textures: Vec<(NonZeroUsize, Vec<u8>)>,
    dropped_textures: Vec<NonZeroUsize>,
    submit_copy_counts: Vec<(usize, usize)>,
}

struct RecordingTrace {
    summary: Arc<Mutex<TraceSummary>>,
}

impl Trace for RecordingTrace {
    fn make_binary(&mut self, kind: DataKind, data: &[u8]) -> Data {
        Data::Binary(kind, data.to_vec())
    }

    fn make_string(&mut self, kind: DataKind, data: &str) -> Data {
        Data::String(kind, data.to_owned())
    }

    fn add(&mut self, action: Action<'_, PointerReferences>) {
        let mut summary = self.summary.lock().unwrap();
        match action {
            Action::CreateBuffer(PointerId::PointerId(id, _), desc) => {
                summary.created_buffers.push((id, desc.size));
            }
            Action::WriteBuffer {
                id: PointerId::PointerId(id, _),
                data: Data::Binary(_, bytes),
                offset,
                ..
            } => {
                summary.written_buffers.push((id, offset, bytes));
            }
            Action::DropBuffer(PointerId::PointerId(id, _)) => {
                summary.dropped_buffers.push(id);
            }
            Action::CreateTexture(PointerId::PointerId(id, _), desc) => {
                summary.created_textures.push((id, desc.size));
            }
            Action::WriteTexture {
                to,
                data: Data::Binary(_, bytes),
                ..
            } => {
                let PointerId::PointerId(id, _) = to.texture;
                summary.written_textures.push((id, bytes));
            }
            Action::DropTexture(PointerId::PointerId(id, _)) => {
                summary.dropped_textures.push(id);
            }
            Action::Submit(_, commands) => {
                let mut buf_copies = 0;
                let mut tex_copies = 0;
                for cmd in commands {
                    match cmd {
                        Command::CopyBufferToBuffer { .. } => buf_copies += 1,
                        Command::CopyTextureToBuffer { .. } => tex_copies += 1,
                        _ => {}
                    }
                }
                summary.submit_copy_counts.push((buf_copies, tex_copies));
            }
            _ => {}
        }
    }
}

fn read_back_buffer_slice(device: &wgpu::Device, staging: &wgpu::Buffer) -> Vec<u8> {
    let slice = staging.slice(..);
    let result = Arc::new(Mutex::new(None));
    let result_clone = Arc::clone(&result);
    slice.map_async(wgpu::MapMode::Read, move |res| {
        *result_clone.lock().unwrap() = Some(res);
    });
    device
        .poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: None,
        })
        .unwrap();
    result.lock().unwrap().take().unwrap().unwrap();
    let bytes = slice.get_mapped_range().unwrap().to_vec();
    staging.unmap();
    bytes
}

#[test]
fn custom_trace_and_live_resource_aliases_survive_drop_on_gpu() {
    let primary_instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::PRIMARY,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let (adapter, is_real_gpu) =
        match block_on(primary_instance.request_adapter(&wgpu::RequestAdapterOptions::default())) {
            Ok(adapter) => (adapter, true),
            Err(_) => {
                #[cfg(target_os = "macos")]
                panic!("expected Metal hardware/software adapter on macOS");

                #[cfg(not(target_os = "macos"))]
                {
                    let noop_instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
                        backends: wgpu::Backends::NOOP,
                        backend_options: wgpu::BackendOptions {
                            noop: wgpu::NoopBackendOptions::enabled(),
                            ..Default::default()
                        },
                        ..wgpu::InstanceDescriptor::new_without_display_handle()
                    });
                    (
                        block_on(
                            noop_instance.request_adapter(&wgpu::RequestAdapterOptions::default()),
                        )
                        .unwrap(),
                        false,
                    )
                }
            }
        };

    #[cfg(target_os = "macos")]
    assert_eq!(adapter.get_info().backend, wgpu::Backend::Metal);

    let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
        .expect("request_device failed");

    let summary = Arc::new(Mutex::new(TraceSummary::default()));
    let prev = device.set_trace(Some(Box::new(RecordingTrace {
        summary: Arc::clone(&summary),
    })));
    assert!(prev.is_none());

    // 1. Create a live buffer, a destroyed buffer, and a currently-mapped buffer.
    let initial_buf_bytes: [u8; 16] = [
        0x10, 0x21, 0x32, 0x43, 0x54, 0x65, 0x76, 0x87, 0x98, 0xa9, 0xba, 0xcb, 0xdc, 0xed, 0xfe,
        0x0f,
    ];
    let live_buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("live-buffer"),
        size: initial_buf_bytes.len() as u64,
        usage: wgpu::BufferUsages::COPY_SRC | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    queue.write_buffer(&live_buffer, 0, &initial_buf_bytes);

    let destroyed_buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("destroyed-buffer"),
        size: 32,
        usage: wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    destroyed_buffer.destroy();

    let mapped_buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("mapped-buffer"),
        size: 64,
        usage: wgpu::BufferUsages::COPY_SRC,
        mapped_at_creation: true,
    });

    // 2. Create a live 2x2 RGBA8 texture (row padded to 256 bytes for copy_texture_to_buffer)
    // and a destroyed texture.
    let tex_extent = wgpu::Extent3d {
        width: 2,
        height: 2,
        depth_or_array_layers: 1,
    };
    let live_texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("live-texture"),
        size: tex_extent,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::COPY_SRC
            | wgpu::TextureUsages::COPY_DST
            | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let initial_texels: [u8; 16] = [
        11, 22, 33, 255, 44, 55, 66, 255, // row 0
        77, 88, 99, 255, 111, 122, 133, 255, // row 1
    ];
    queue.write_texture(
        live_texture.as_image_copy(),
        &initial_texels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(8),
            rows_per_image: Some(2),
        },
        tex_extent,
    );

    let destroyed_texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("destroyed-texture"),
        size: tex_extent,
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    destroyed_texture.destroy();

    let (live_buf_ptr_id, live_tex_ptr_id) = {
        let s = summary.lock().unwrap();
        assert_eq!(s.created_buffers.len(), 3);
        assert_eq!(s.written_buffers.len(), 1);
        assert_eq!(s.written_buffers[0].0, s.created_buffers[0].0);
        assert_eq!(s.written_buffers[0].2, initial_buf_bytes);
        assert_eq!(s.created_textures.len(), 2);
        assert_eq!(s.written_textures.len(), 1);
        assert_eq!(s.written_textures[0].0, s.created_textures[0].0);
        (s.created_buffers[0].0, s.created_textures[0].0)
    };

    // 3. Enumerate live buffers & textures, stage readback through the returned alias handles,
    // and then drop EVERY returned alias handle in an inner scope.
    let buf_readback_staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("buf-readback-staging"),
        size: 16,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });
    let tex_readback_staging = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("tex-readback-staging"),
        size: 512,
        usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
        mapped_at_creation: false,
    });

    {
        let enumerated_buffers = device.live_buffers_for_trace();
        // Live buffers: live_buffer (16), mapped_buffer (64), buf_readback_staging (16), tex_readback_staging (512).
        // destroyed_buffer (32) must NOT appear.
        assert!(enumerated_buffers.iter().all(|(_, b)| b.size() != 32));
        let (_, alias_live_buf) = enumerated_buffers
            .iter()
            .find(|(id, _)| *id == live_buf_ptr_id)
            .expect("live_buffer PointerId missing from live_buffers_for_trace");

        let enumerated_textures = device.live_textures_for_trace();
        assert_eq!(enumerated_textures.len(), 1);
        assert_eq!(enumerated_textures[0].0, live_tex_ptr_id);
        let alias_live_tex = &enumerated_textures[0].1;

        // Ensure create_view and staging copies work on the alias handles.
        let _alias_view = alias_live_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let mut encoder =
            device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
        encoder.copy_buffer_to_buffer(alias_live_buf, 0, &buf_readback_staging, 0, 16);
        encoder.copy_texture_to_buffer(
            alias_live_tex.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &tex_readback_staging,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(256),
                    rows_per_image: Some(2),
                },
            },
            tex_extent,
        );
        queue.submit([encoder.finish()]);
        // All alias handles drop here at scope exit!
    }

    // 4. Verify dropping alias handles emitted ZERO spurious DropBuffer / DropTexture actions
    // and did NOT unmap `mapped_buffer`.
    {
        let s = summary.lock().unwrap();
        assert!(
            s.dropped_buffers.is_empty(),
            "dropping trace-alias buffers must not emit Action::DropBuffer: {:?}",
            s.dropped_buffers
        );
        assert!(
            s.dropped_textures.is_empty(),
            "dropping trace-alias textures must not emit Action::DropTexture: {:?}",
            s.dropped_textures
        );
        assert_eq!(s.submit_copy_counts, vec![(1, 1)]);
    }

    // `mapped_buffer` must still be mapped and writable after its trace-alias handle dropped.
    mapped_buffer
        .slice(..4)
        .get_mapped_range_mut()
        .unwrap()
        .copy_from_slice(&[1, 2, 3, 4]);
    mapped_buffer.unmap();

    if is_real_gpu {
        let read_buf = read_back_buffer_slice(&device, &buf_readback_staging);
        assert_eq!(read_buf.as_slice(), &initial_buf_bytes);

        let read_tex = read_back_buffer_slice(&device, &tex_readback_staging);
        assert_eq!(&read_tex[0..8], &initial_texels[0..8]);
        assert_eq!(&read_tex[256..264], &initial_texels[8..16]);
    }

    // 5. Mutate and copy from the ORIGINAL `live_buffer` and `live_texture` in a second submit
    // AFTER all alias handles were dropped, proving the original handles remain 100% live.
    let updated_buf_bytes: [u8; 16] = [
        0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x42,
        0x99,
    ];
    queue.write_buffer(&live_buffer, 0, &updated_buf_bytes);

    let updated_texels: [u8; 16] = [
        201, 202, 203, 255, 204, 205, 206, 255, // row 0
        207, 208, 209, 255, 210, 211, 212, 255, // row 1
    ];
    queue.write_texture(
        live_texture.as_image_copy(),
        &updated_texels,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(8),
            rows_per_image: Some(2),
        },
        tex_extent,
    );

    let _orig_view = live_texture.create_view(&wgpu::TextureViewDescriptor::default());
    let mut encoder2 =
        device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: None });
    encoder2.copy_buffer_to_buffer(&live_buffer, 0, &buf_readback_staging, 0, 16);
    encoder2.copy_texture_to_buffer(
        live_texture.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &tex_readback_staging,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(256),
                rows_per_image: Some(2),
            },
        },
        tex_extent,
    );
    queue.submit([encoder2.finish()]);

    if is_real_gpu {
        let read_buf2 = read_back_buffer_slice(&device, &buf_readback_staging);
        assert_eq!(read_buf2.as_slice(), &updated_buf_bytes);

        let read_tex2 = read_back_buffer_slice(&device, &tex_readback_staging);
        assert_eq!(&read_tex2[0..8], &updated_texels[0..8]);
        assert_eq!(&read_tex2[256..264], &updated_texels[8..16]);
    }

    assert_eq!(
        summary.lock().unwrap().submit_copy_counts,
        vec![(1, 1), (1, 1)]
    );
    assert!(device.set_trace(None).is_some());
}
