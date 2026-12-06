//! Per-device background GPU poll driver for non-blocking `onSubmittedWorkDone` and `mapAsync`.
//!
//! One dedicated OS thread per `NativeDevice` (lazily spawned on first async wait) drives
//! non-blocking `PollType::Poll` ticks under a per-device `poll_lock` and sleeps on the shared
//! condvar for short bounded slices while work is still in flight. Using `PollType::Poll` instead
//! of timed `PollType::Wait` avoids both long-lived `snatchable_lock` contention on `destroy()`
//! and the upstream `wgpu-core` `Device::maintain` assertion (`resource.rs:948`) when a timed
//! wait expires on slow software Vulkan (Lavapipe) while `life_tracker` is empty (e.g. after an
//! empty or failed queue submission).

use crate::async_pipeline::PipelineOwner;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use std::cell::{Cell, RefCell};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

const POLL_WAIT_SLICE: Duration = Duration::from_millis(1);

pub(crate) type CompletionSlot = Arc<Mutex<Option<Option<String>>>>;
type WakeFn = ThreadsafeFunction<(), (), (), Status, false, true>;

#[napi(object)]
pub struct CompletedWaiter {
    pub id: u32,
    pub error: Option<String>,
}

struct PendingWaiter {
    id: u32,
    _submission: Option<(u64, wgpu::SubmissionIndex)>,
    slot: CompletionSlot,
}

struct PollState {
    pending: Vec<PendingWaiter>,
    completed: Vec<CompletedWaiter>,
    wake: Option<WakeFn>,
    shutdown: bool,
}

struct PollShared {
    device: wgpu::Device,
    alive: PipelineOwner,
    poll_lock: Arc<Mutex<()>>,
    state: Mutex<PollState>,
    condvar: Condvar,
}

pub(crate) struct AsyncPollDriver {
    shared: Arc<PollShared>,
    worker: RefCell<Option<JoinHandle<()>>>,
    next_id: Cell<u32>,
}

impl AsyncPollDriver {
    pub(crate) fn new(
        device: wgpu::Device,
        alive: PipelineOwner,
        poll_lock: Arc<Mutex<()>>,
    ) -> Self {
        Self {
            shared: Arc::new(PollShared {
                device,
                alive,
                poll_lock,
                state: Mutex::new(PollState {
                    pending: Vec::new(),
                    completed: Vec::new(),
                    wake: None,
                    shutdown: false,
                }),
                condvar: Condvar::new(),
            }),
            worker: RefCell::new(None),
            next_id: Cell::new(1),
        }
    }

    pub(crate) fn set_wake(&self, callback: Function<'_, (), ()>) -> Result<()> {
        let tsfn: WakeFn = callback
            .build_threadsafe_function::<()>()
            .weak::<true>()
            .build()?;
        if let Ok(mut st) = self.shared.state.lock() {
            st.wake = Some(tsfn);
            if !st.completed.is_empty() {
                notify_wake(&st);
            }
        }
        Ok(())
    }

    pub(crate) fn register(
        &self,
        submission: Option<(u64, wgpu::SubmissionIndex)>,
        slot: CompletionSlot,
    ) -> u32 {
        let id = self.next_id.get();
        self.next_id.set(id.wrapping_add(1).max(1));

        let immediate = slot.lock().ok().and_then(|mut s| s.take());
        if let Ok(mut st) = self.shared.state.lock() {
            if let Some(err) = immediate {
                st.completed.push(CompletedWaiter { id, error: err });
                notify_wake(&st);
                return id;
            }
            if st.shutdown {
                st.completed.push(CompletedWaiter { id, error: None });
                notify_wake(&st);
                return id;
            }
            st.pending.push(PendingWaiter {
                id,
                _submission: submission,
                slot,
            });
            self.shared.condvar.notify_one();
        }
        self.ensure_worker();
        id
    }

    pub(crate) fn register_immediate(&self, error: Option<String>) -> u32 {
        let id = self.next_id.get();
        self.next_id.set(id.wrapping_add(1).max(1));
        if let Ok(mut st) = self.shared.state.lock() {
            st.completed.push(CompletedWaiter { id, error });
            notify_wake(&st);
        }
        id
    }

    pub(crate) fn drain_completed(&self) -> Vec<CompletedWaiter> {
        self.shared
            .state
            .lock()
            .map(|mut st| std::mem::take(&mut st.completed))
            .unwrap_or_default()
    }

    pub(crate) fn shutdown(&self) {
        if let Ok(mut guard) = self.shared.state.lock() {
            let st = &mut *guard;
            st.shutdown = true;
            for waiter in st.pending.drain(..) {
                let error = waiter
                    .slot
                    .lock()
                    .ok()
                    .and_then(|mut s| s.take())
                    .unwrap_or(None);
                st.completed.push(CompletedWaiter {
                    id: waiter.id,
                    error,
                });
            }
            notify_wake(st);
            st.wake = None;
        }
        self.shared.condvar.notify_all();
        if let Some(handle) = self.worker.borrow_mut().take() {
            let _ = handle.join();
        }
    }

    fn ensure_worker(&self) {
        let mut slot = self.worker.borrow_mut();
        if slot.is_some() {
            return;
        }
        let shared = self.shared.clone();
        if let Ok(handle) = std::thread::Builder::new()
            .name("forgeax-wgpu-poll".into())
            .spawn(move || run_poller(shared))
        {
            *slot = Some(handle);
        }
    }
}

impl Drop for AsyncPollDriver {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn drain_ready(state: &mut PollState) -> bool {
    let before = state.completed.len();
    let completed = &mut state.completed;
    state.pending.retain(|waiter| {
        let ready = waiter.slot.lock().ok().and_then(|mut s| s.take());
        if let Some(error) = ready {
            completed.push(CompletedWaiter {
                id: waiter.id,
                error,
            });
            false
        } else {
            true
        }
    });
    state.completed.len() > before
}

fn notify_wake(state: &PollState) {
    if let Some(wake) = &state.wake {
        let _ = wake.call((), ThreadsafeFunctionCallMode::NonBlocking);
    }
}

fn run_poller(shared: Arc<PollShared>) {
    loop {
        {
            let Ok(mut st) = shared.state.lock() else {
                break;
            };
            if drain_ready(&mut st) {
                notify_wake(&st);
            }
            while st.pending.is_empty() && !st.shutdown {
                let Ok(next) = shared.condvar.wait(st) else {
                    return;
                };
                st = next;
                if drain_ready(&mut st) {
                    notify_wake(&st);
                }
            }
            if st.shutdown || !shared.alive.load(Ordering::Acquire) {
                let state = &mut *st;
                for waiter in state.pending.drain(..) {
                    let error = waiter
                        .slot
                        .lock()
                        .ok()
                        .and_then(|mut s| s.take())
                        .unwrap_or_else(|| {
                            if shared.alive.load(Ordering::Acquire) {
                                None
                            } else {
                                Some("GPUDevice was lost or destroyed".to_owned())
                            }
                        });
                    state.completed.push(CompletedWaiter {
                        id: waiter.id,
                        error,
                    });
                }
                notify_wake(state);
                break;
            }
        }

        // Non-blocking poll serialized per device: advances all completed submissions, buffer
        // mappings, and BLAS compaction callbacks without ever passing a timed
        // `wait_submission_index` into `wgpu-core::Device::maintain` (which can assert on
        // `current_finished_submission >= wait_submission_index` when a timed wait expires on
        // slow software Vulkan/Lavapipe after empty or failed submissions).
        {
            let _poll_guard = shared.poll_lock.lock();
            let _ = shared.device.poll(wgpu::PollType::Poll);
        }

        {
            let Ok(mut st) = shared.state.lock() else {
                break;
            };
            if drain_ready(&mut st) {
                notify_wake(&st);
            }
            if st.pending.is_empty() || st.shutdown {
                continue;
            }
            // Wait briefly on the condvar so shutdown or newly registered waiters wake immediately.
            let _ = shared.condvar.wait_timeout(st, POLL_WAIT_SLICE);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialized_concurrent_timed_wait_and_sync_poll_never_panics() {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        let Ok(adapter) =
            pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                compatible_surface: None,
                force_fallback_adapter: false,
                ..Default::default()
            }))
        else {
            return;
        };
        let Ok((device, queue)) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default()))
        else {
            return;
        };
        let poll_lock = Arc::new(Mutex::new(()));
        let dev_bg = device.clone();
        let lock_bg = poll_lock.clone();
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let done_bg = done.clone();
        let last_sub: Arc<Mutex<Option<wgpu::SubmissionIndex>>> = Arc::new(Mutex::new(None));
        let last_sub_bg = last_sub.clone();

        let poller = std::thread::spawn(move || {
            while !done_bg.load(Ordering::Acquire) {
                let _ = last_sub_bg.lock().ok().and_then(|g| g.clone());
                {
                    let _g = lock_bg.lock();
                    let _ = dev_bg.poll(wgpu::PollType::Poll);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        });

        for _ in 0..64 {
            let encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
            let sub = queue.submit(std::iter::once(encoder.finish()));
            if let Ok(mut slot) = last_sub.lock() {
                *slot = Some(sub);
            }
            let _g = poll_lock.lock();
            let _ = device.poll(wgpu::PollType::wait_indefinitely());
        }
        done.store(true, Ordering::Release);
        poller.join().expect("poll thread must not panic");
    }
}
