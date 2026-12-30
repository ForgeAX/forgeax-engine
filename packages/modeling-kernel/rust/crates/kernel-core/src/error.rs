//! Closed structured error vocabulary for the modeling kernel.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum KernelErrorCode {
    InvalidArgument = 1,
    InvalidHandle = 2,
    InvalidValue = 3,
    Precondition = 4,
    Degenerate = 5,
    SelectionEmpty = 6,
    SelectionCardinality = 7,
    WorkBudget = 8,
    Cancelled = 9,
    CapabilityUnavailable = 10,
    Internal = 11,
    OpNoEffect = 12,
    Partial = 13,
    SolverDiverged = 14,
}

impl KernelErrorCode {
    /// Single closed table mapping kernel error codes to public `ModelingErrorCode` strings.
    pub const fn to_modeling_code(self) -> &'static str {
        match self {
            Self::InvalidArgument | Self::InvalidValue => "model-invalid-argument",
            Self::InvalidHandle | Self::Precondition => "model-precondition",
            Self::Degenerate => "model-degenerate",
            Self::SelectionEmpty => "model-selection-empty",
            Self::SelectionCardinality => "model-selection-cardinality",
            Self::WorkBudget => "model-work-budget",
            Self::Cancelled => "model-cancelled",
            Self::CapabilityUnavailable => "model-capability-unavailable",
            Self::Partial => "model-partial",
            Self::SolverDiverged => "model-solver-diverged",
            Self::OpNoEffect => "model-op-no-effect",
            Self::Internal => "model-internal",
        }
    }

    /// Single closed reverse mapping from public `ModelingErrorCode` strings to `KernelErrorCode`.
    pub fn from_modeling_code(code: &str) -> Self {
        match code {
            "model-invalid-argument" => Self::InvalidArgument,
            "model-precondition" => Self::Precondition,
            "model-degenerate" => Self::Degenerate,
            "model-selection-empty" => Self::SelectionEmpty,
            "model-selection-cardinality" => Self::SelectionCardinality,
            "model-work-budget" => Self::WorkBudget,
            "model-cancelled" => Self::Cancelled,
            "model-capability-unavailable" => Self::CapabilityUnavailable,
            "model-partial" => Self::Partial,
            "model-solver-diverged" => Self::SolverDiverged,
            "model-op-no-effect" => Self::OpNoEffect,
            _ => Self::Internal,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KernelError {
    pub code: KernelErrorCode,
    pub field: String,
    pub reason: String,
}

impl KernelError {
    pub fn new(code: KernelErrorCode, field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self {
            code,
            field: field.into(),
            reason: reason.into(),
        }
    }

    pub fn invalid_value(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::InvalidValue, field, reason)
    }

    pub fn invalid_handle() -> Self {
        Self::new(
            KernelErrorCode::InvalidHandle,
            "handle",
            "handle is invalid or has been disposed",
        )
    }

    pub fn degenerate(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::Degenerate, field, reason)
    }

    pub fn precondition(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::Precondition, field, reason)
    }

    pub fn out_of_memory(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::WorkBudget, field, reason)
    }

    pub fn unsupported(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::CapabilityUnavailable, field, reason)
    }

    pub fn selection_empty(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::SelectionEmpty, field, reason)
    }

    pub fn selection_count(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::SelectionCardinality, field, reason)
    }

    pub fn work_budget(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::WorkBudget, field, reason)
    }

    pub fn no_effect(field: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::OpNoEffect, field, reason)
    }
}

/// Format a string as a JSON-quoted literal without pulling in an external JSON crate.
pub fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
