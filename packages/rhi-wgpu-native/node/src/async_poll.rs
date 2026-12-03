//! Per-device background GPU poll driver for non-blocking `onSubmittedWorkDone` and `mapAsync`.
//!
//! One dedicated OS thread per `NativeDevice` (lazily spawned on first async wait) waits on the
//! earliest pending `wgpu::SubmissionIndex` using short bounded `PollType::Wait` intervals so the
//! JS thread never blocks on GPU completion and concurrent `destroy()` calls never stall behind
//! long-lived `snatchable_lock` read guards.

use crate::async_pipeline::PipelineOwner;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use std::cell::{Cell, RefCell};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

const BOUNDED_WAIT_SLICE: Duration = Duration::from_millis(2);

pub(crate) type CompletionSlot = Arc<Mutex<Option<Option<String>>>>;
type WakeFn = ThreadsafeFunction<(), (), (), Status, false, true>;

#[napi(object)]
pub struct CompletedWaiter {
    pub id: u32,
    pub error: Option<String>,
}

struct PendingWaiter {
    id: u32,
    submission: Option<(u64, wgpu::SubmissionIndex)>,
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
    state: Mutex<PollState>,
    condvar: Condvar,
}

pub(crate) struct AsyncPollDriver {
    shared: Arc<PollShared>,
    worker: RefCell<Option<JoinHandle<()>>>,
    next_id: Cell<u32>,
}

impl AsyncPollDriver {
    pub(crate) fn new(device: wgpu::Device, alive: PipelineOwner) -> Self {
        Self {
            shared: Arc::new(PollShared {
                device,
                alive,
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
                submission,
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
        let target = {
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
            if st.pending.iter().any(|w| w.submission.is_none()) {
                None
            } else {
                st.pending
                    .iter()
                    .filter_map(|w| w.submission.as_ref())
                    .min_by_key(|(seq, _)| *seq)
                    .map(|(_, idx)| idx.clone())
            }
        };

        // Fast non-blocking poll first: resolves already-completed work and unsubmitted MAP_WRITE
        // buffers immediately without waiting on any unrelated GPU submission.
        let _ = shared.device.poll(wgpu::PollType::Poll);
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
        }

        match target {
            Some(submission_index) => {
                let result = shared.device.poll(wgpu::PollType::Wait {
                    submission_index: Some(submission_index),
                    timeout: Some(BOUNDED_WAIT_SLICE),
                });
                if matches!(result, Err(wgpu::PollError::WrongSubmissionIndex(_, _))) {
                    let _ = shared.device.poll(wgpu::PollType::Poll);
                }
                if let Ok(mut st) = shared.state.lock() {
                    if drain_ready(&mut st) {
                        notify_wake(&st);
                    }
                }
            }
            None => {
                // Pending waiter had no tracked submission yet; yield briefly before re-polling.
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }
}
