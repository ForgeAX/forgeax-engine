//! Thread-safe generational typed `u64` handle table.
//!
//! Handle bit layout (64 bits):
//! - bits  0..32: slot index (`u32`)
//! - bits 32..56: 24-bit non-zero generation counter (wraps 1..=0xFF_FFFF)
//! - bits 56..64: 8-bit `tag` identifying the handle domain (Kernel / UiDoc / Canvas2D / Video)
//!
//! Zero raw pointers ever cross the C-ABI boundary; stale or wrong-domain handles are rejected
//! deterministically instead of causing Use-After-Free.

use parking_lot::Mutex;
use std::sync::Arc;

struct Slot<T> {
    generation: u32,
    value: Option<Arc<Mutex<T>>>,
}

pub struct HandleTable<T> {
    tag: u8,
    inner: Mutex<TableInner<T>>,
}

struct TableInner<T> {
    slots: Vec<Slot<T>>,
    free: Vec<u32>,
}

const GEN_MASK: u32 = 0x00FF_FFFF;

fn encode_handle(tag: u8, generation: u32, index: u32) -> u64 {
    ((u64::from(tag)) << 56) | ((u64::from(generation & GEN_MASK)) << 32) | u64::from(index)
}

fn decode_handle(handle: u64) -> (u8, u32, u32) {
    let tag = (handle >> 56) as u8;
    let generation = ((handle >> 32) as u32) & GEN_MASK;
    let index = (handle & 0xFFFF_FFFF) as u32;
    (tag, generation, index)
}

fn next_generation(current: u32) -> u32 {
    let next = (current + 1) & GEN_MASK;
    if next == 0 {
        1
    } else {
        next
    }
}

impl<T> HandleTable<T> {
    pub fn new(tag: u8) -> Self {
        Self {
            tag,
            inner: Mutex::new(TableInner {
                slots: Vec::new(),
                free: Vec::new(),
            }),
        }
    }

    pub fn insert(&self, value: T) -> u64 {
        let mut inner = self.inner.lock();
        let entry = Arc::new(Mutex::new(value));
        if let Some(index) = inner.free.pop() {
            let slot = &mut inner.slots[index as usize];
            slot.generation = next_generation(slot.generation);
            slot.value = Some(entry);
            encode_handle(self.tag, slot.generation, index)
        } else {
            let index = inner.slots.len() as u32;
            let generation = 1;
            inner.slots.push(Slot {
                generation,
                value: Some(entry),
            });
            encode_handle(self.tag, generation, index)
        }
    }

    pub fn get(&self, handle: u64) -> Result<Arc<Mutex<T>>, String> {
        let (tag, generation, index) = decode_handle(handle);
        if tag != self.tag || generation == 0 {
            return Err(format!(
                "invalid handle 0x{handle:016x} (expected tag {}, got tag {tag})",
                self.tag
            ));
        }
        let inner = self.inner.lock();
        let slot = inner
            .slots
            .get(index as usize)
            .ok_or_else(|| format!("out-of-range handle 0x{handle:016x}"))?;
        if slot.generation != generation {
            return Err(format!("stale handle 0x{handle:016x}"));
        }
        slot.value
            .as_ref()
            .cloned()
            .ok_or_else(|| format!("disposed handle 0x{handle:016x}"))
    }

    pub fn remove(&self, handle: u64) -> Result<Arc<Mutex<T>>, String> {
        let (tag, generation, index) = decode_handle(handle);
        if tag != self.tag || generation == 0 {
            return Err(format!(
                "invalid handle 0x{handle:016x} (expected tag {}, got tag {tag})",
                self.tag
            ));
        }
        let mut inner = self.inner.lock();
        let slot = inner
            .slots
            .get_mut(index as usize)
            .ok_or_else(|| format!("out-of-range handle 0x{handle:016x}"))?;
        if slot.generation != generation {
            return Err(format!("stale handle 0x{handle:016x}"));
        }
        let removed = slot
            .value
            .take()
            .ok_or_else(|| format!("disposed handle 0x{handle:016x}"))?;
        inner.free.push(index);
        Ok(removed)
    }

    pub fn len(&self) -> usize {
        let inner = self.inner.lock();
        inner.slots.iter().filter(|s| s.value.is_some()).count()
    }

    /// Snapshots all live entries without holding the table lock during caller invocation.
    pub fn snapshot_values(&self) -> Vec<Arc<Mutex<T>>> {
        let inner = self.inner.lock();
        inner.slots.iter().filter_map(|s| s.value.clone()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_stale_and_wrong_tag_handles() {
        let table = HandleTable::new(3);
        let h1 = table.insert(42_u32);
        assert_eq!(*table.get(h1).unwrap().lock(), 42);
        assert_eq!(table.len(), 1);

        // Wrong tag
        let bad_tag = (h1 & 0x00FF_FFFF_FFFF_FFFF) | (4_u64 << 56);
        assert!(table.get(bad_tag).is_err());

        // Remove and reuse slot -> old handle must fail, new handle must succeed
        let _ = table.remove(h1).unwrap();
        assert!(table.get(h1).is_err());
        let h2 = table.insert(99_u32);
        assert_ne!(h1, h2);
        assert!(table.get(h1).is_err());
        assert_eq!(*table.get(h2).unwrap().lock(), 99);
    }
}
