//! 32-bit renderer handles (`tag:1 | generation:11 | slot:20`, `0` = invalid).

pub const INVALID_HANDLE: u32 = 0;
pub const SLOT_BITS: u32 = 20;
pub const SLOT_MASK: u32 = (1 << SLOT_BITS) - 1;
// The high bit is reserved for frame-local texture handles in command streams.
pub const TEMP_TEXTURE_TAG_BIT: u32 = 0x8000_0000;
pub const GEN_MASK: u32 = (TEMP_TEXTURE_TAG_BIT - 1) >> SLOT_BITS;

#[inline]
pub const fn pack_handle(slot: u32, generation: u32) -> u32 {
    ((generation & GEN_MASK) << SLOT_BITS) | (slot & SLOT_MASK)
}

#[inline]
pub const fn handle_slot(handle: u32) -> usize {
    (handle & SLOT_MASK) as usize
}

#[inline]
pub const fn handle_generation(handle: u32) -> u32 {
    (handle >> SLOT_BITS) & GEN_MASK
}

#[inline]
pub const fn next_generation(gen: u32) -> u32 {
    let n = (gen + 1) & GEN_MASK;
    if n == 0 { 1 } else { n }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandleError {
    Invalid,
    StaleGeneration,
    AlreadyDestroyed,
    CapacityExceeded,
}

struct SlotEntry<T> {
    generation: u32,
    value: Option<T>,
}

/// Contiguous generational slot table with O(1) lookup, insert, and remove.
pub struct SlotTable<T> {
    entries: Vec<SlotEntry<T>>,
    free_list: Vec<u32>,
    live_count: usize,
}

impl<T> Default for SlotTable<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> SlotTable<T> {
    pub fn new() -> Self {
        Self {
            entries: Vec::new(),
            free_list: Vec::new(),
            live_count: 0,
        }
    }

    pub fn with_capacity(cap: usize) -> Self {
        Self {
            entries: Vec::with_capacity(cap),
            free_list: Vec::new(),
            live_count: 0,
        }
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.live_count
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.live_count == 0
    }

    pub fn insert(&mut self, value: T) -> Result<u32, HandleError> {
        if let Some(slot) = self.free_list.pop() {
            let entry = &mut self.entries[slot as usize];
            entry.value = Some(value);
            self.live_count += 1;
            return Ok(pack_handle(slot, entry.generation));
        }
        if self.entries.len() > SLOT_MASK as usize {
            return Err(HandleError::CapacityExceeded);
        }
        let slot = self.entries.len() as u32;
        self.entries.push(SlotEntry {
            generation: 1,
            value: Some(value),
        });
        self.live_count += 1;
        Ok(pack_handle(slot, 1))
    }

    /// Inserts a value at a caller-reserved generational handle (allocated by `HandlePool`).
    /// Fails if the handle is invalid/zero-generation or the slot is already occupied.
    pub fn insert_at(&mut self, handle: u32, value: T) -> Result<(), HandleError> {
        if handle == INVALID_HANDLE || handle & TEMP_TEXTURE_TAG_BIT != 0 {
            return Err(HandleError::Invalid);
        }
        let slot = handle_slot(handle);
        let gen = handle_generation(handle);
        if gen == 0 {
            return Err(HandleError::Invalid);
        }
        if slot > SLOT_MASK as usize {
            return Err(HandleError::CapacityExceeded);
        }
        if slot >= self.entries.len() {
            self.entries.resize_with(slot + 1, || SlotEntry {
                generation: 1,
                value: None,
            });
        }
        let entry = &mut self.entries[slot];
        if entry.value.is_some() {
            return Err(HandleError::Invalid);
        }
        entry.generation = gen;
        entry.value = Some(value);
        self.live_count += 1;
        Ok(())
    }

    pub fn get(&self, handle: u32) -> Result<&T, HandleError> {
        if handle == INVALID_HANDLE || handle & TEMP_TEXTURE_TAG_BIT != 0 {
            return Err(HandleError::Invalid);
        }
        let slot = handle_slot(handle);
        let gen = handle_generation(handle);
        let entry = self.entries.get(slot).ok_or(HandleError::Invalid)?;
        if entry.generation != gen {
            return Err(HandleError::StaleGeneration);
        }
        entry.value.as_ref().ok_or(HandleError::AlreadyDestroyed)
    }

    pub fn get_mut(&mut self, handle: u32) -> Result<&mut T, HandleError> {
        if handle == INVALID_HANDLE || handle & TEMP_TEXTURE_TAG_BIT != 0 {
            return Err(HandleError::Invalid);
        }
        let slot = handle_slot(handle);
        let gen = handle_generation(handle);
        let entry = self.entries.get_mut(slot).ok_or(HandleError::Invalid)?;
        if entry.generation != gen {
            return Err(HandleError::StaleGeneration);
        }
        entry.value.as_mut().ok_or(HandleError::AlreadyDestroyed)
    }

    pub fn remove(&mut self, handle: u32) -> Result<T, HandleError> {
        let val = self.remove_reserved(handle)?;
        self.free_list.push(handle_slot(handle) as u32);
        Ok(val)
    }

    /// Removes a handle without pushing to the internal free list (for tables paired with `HandlePool`).
    pub fn remove_reserved(&mut self, handle: u32) -> Result<T, HandleError> {
        if handle == INVALID_HANDLE || handle & TEMP_TEXTURE_TAG_BIT != 0 {
            return Err(HandleError::Invalid);
        }
        let slot = handle_slot(handle);
        let gen = handle_generation(handle);
        let entry = self.entries.get_mut(slot).ok_or(HandleError::Invalid)?;
        if entry.generation != gen {
            return Err(HandleError::StaleGeneration);
        }
        let val = entry.value.take().ok_or(HandleError::AlreadyDestroyed)?;
        entry.generation = next_generation(entry.generation);
        self.live_count -= 1;
        Ok(val)
    }

    pub fn iter(&self) -> impl Iterator<Item = (u32, &T)> {
        self.entries.iter().enumerate().filter_map(|(i, e)| {
            e.value
                .as_ref()
                .map(|v| (pack_handle(i as u32, e.generation), v))
        })
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.free_list.clear();
        self.live_count = 0;
    }

    pub fn for_each_live_mut(&mut self, mut f: impl FnMut(u32, &mut T)) {
        for (slot, entry) in self.entries.iter_mut().enumerate() {
            if let Some(val) = entry.value.as_mut() {
                f(pack_handle(slot as u32, entry.generation), val);
            }
        }
    }
}

struct PoolSlot {
    generation: u32,
    allocated: bool,
}

/// Lightweight generational handle allocator decoupled from resource storage so caller threads can
/// reserve handles without stalling on the render thread, while the render thread recycles slots
/// strictly after completing destroy.
#[derive(Default)]
pub struct HandlePool {
    slots: Vec<PoolSlot>,
    free_list: Vec<u32>,
    live_count: usize,
}

impl HandlePool {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub fn live_count(&self) -> usize {
        self.live_count
    }

    pub fn allocate(&mut self) -> Result<u32, HandleError> {
        if let Some(slot) = self.free_list.pop() {
            let entry = &mut self.slots[slot as usize];
            entry.allocated = true;
            self.live_count += 1;
            return Ok(pack_handle(slot, entry.generation));
        }
        if self.slots.len() > SLOT_MASK as usize {
            return Err(HandleError::CapacityExceeded);
        }
        let slot = self.slots.len() as u32;
        self.slots.push(PoolSlot {
            generation: 1,
            allocated: true,
        });
        self.live_count += 1;
        Ok(pack_handle(slot, 1))
    }

    /// Releases a handle back into the free list with an incremented generation.
    /// Returns `false` (no-op) for invalid, stale-generation, or already-released handles.
    pub fn release(&mut self, handle: u32) -> bool {
        if handle == INVALID_HANDLE || handle & TEMP_TEXTURE_TAG_BIT != 0 {
            return false;
        }
        let slot = handle_slot(handle);
        let gen = handle_generation(handle);
        let Some(entry) = self.slots.get_mut(slot) else {
            return false;
        };
        if !entry.allocated || entry.generation != gen {
            return false;
        }
        entry.allocated = false;
        entry.generation = next_generation(entry.generation);
        self.free_list.push(slot as u32);
        self.live_count -= 1;
        true
    }

    /// Resets all slots after device recovery while advancing every slot's generation so any stale
    /// pre-recovery `release(old_handle)` calls are safely ignored.
    pub fn reset(&mut self) {
        self.free_list.clear();
        self.live_count = 0;
        for (slot, entry) in self.slots.iter_mut().enumerate().rev() {
            entry.allocated = false;
            entry.generation = next_generation(entry.generation);
            self.free_list.push(slot as u32);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tagged_ids_cannot_alias_persistent_slots() {
        let mut table = SlotTable::new();
        let mut pool = HandlePool::new();
        let id = table.insert(42).unwrap();
        let reserved = pool.allocate().unwrap();
        let transient = id | TEMP_TEXTURE_TAG_BIT;
        let transient_reserved = reserved | TEMP_TEXTURE_TAG_BIT;
        assert_eq!(table.get(transient), Err(HandleError::Invalid));
        assert_eq!(table.get_mut(transient), Err(HandleError::Invalid));
        assert_eq!(table.remove(transient), Err(HandleError::Invalid));
        assert!(!pool.release(transient_reserved));
        assert_eq!(table.remove(id), Ok(42));
        assert!(pool.release(reserved));
        assert_eq!(table.insert_at(transient, 3), Err(HandleError::Invalid));
    }

    #[test]
    fn recycled_assets_never_enter_the_transient_texture_namespace() {
        let mut table = SlotTable::new();
        let mut pool = HandlePool::new();
        let mut previous_table = INVALID_HANDLE;
        let mut previous_pool = INVALID_HANDLE;
        for frame in 0..6144 {
            let table_id = table.insert(frame).unwrap();
            let pool_id = pool.allocate().unwrap();
            assert_eq!(table_id & TEMP_TEXTURE_TAG_BIT, 0, "slot table at {frame}");
            assert_eq!(pool_id & TEMP_TEXTURE_TAG_BIT, 0, "handle pool at {frame}");
            assert!(table.get(previous_table).is_err());
            assert!(!pool.release(previous_pool));
            assert_eq!(table.remove(table_id).unwrap(), frame);
            assert!(pool.release(pool_id));
            previous_table = table_id;
            previous_pool = pool_id;
        }
    }
}
