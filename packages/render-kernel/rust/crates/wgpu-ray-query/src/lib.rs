#![cfg(not(target_arch = "wasm32"))]

#[cfg(any(test, feature = "reference"))]
mod acceleration;
#[cfg(feature = "conformance")]
pub mod conformance;
pub mod conformance_registry;
#[cfg_attr(
    not(any(test, feature = "conformance", feature = "reference")),
    allow(dead_code)
)]
mod device;
#[cfg(feature = "reference")]
pub mod reference;
#[cfg(test)]
mod world_traversal_parity;

use serde::Serialize;
use thiserror::Error;

pub const WGPU_VERSION: &str = "30.0.1";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCapabilities {
    pub backend: String,
    pub ray_query: bool,
    pub adapter: AdapterFacts,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterFacts {
    pub name: String,
    pub vendor: u32,
    pub device: u32,
    pub device_type: String,
    pub driver: String,
    pub driver_info: String,
}

#[derive(Debug, Error)]
pub enum NativeError {
    #[error("native GPU backend unavailable: {detail}")]
    NativeBackendUnavailable { detail: String },
    #[error("native Ray Query unsupported: {detail}")]
    RayQueryUnsupported {
        detail: String,
        capabilities: Box<NativeCapabilities>,
    },
    #[error("native GPU initialization failed: {detail}")]
    GpuInitialization { detail: String },
    #[error("native render failed: {detail}")]
    Render { detail: String },
    #[error("native evidence failed: {detail}")]
    Evidence { detail: String },
}

impl NativeError {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::NativeBackendUnavailable { .. } => "native-backend-unavailable",
            Self::RayQueryUnsupported { .. } => "ray-query-unsupported",
            Self::GpuInitialization { .. } => "gpu-initialization-failed",
            Self::Render { .. } => "render-failed",
            Self::Evidence { .. } => "evidence-failed",
        }
    }

    pub fn capabilities(&self) -> Option<&NativeCapabilities> {
        match self {
            Self::RayQueryUnsupported { capabilities, .. } => Some(capabilities),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_codes_are_closed_and_unsupported_capabilities_are_preserved() {
        let unsupported = NativeError::RayQueryUnsupported {
            detail: "adapter lacks EXPERIMENTAL_RAY_QUERY".into(),
            capabilities: Box::new(NativeCapabilities {
                backend: "Metal".into(),
                ray_query: false,
                adapter: AdapterFacts {
                    name: "fixture".into(),
                    vendor: 0,
                    device: 0,
                    device_type: "Other".into(),
                    driver: String::new(),
                    driver_info: String::new(),
                },
            }),
        };
        assert_eq!(
            unsupported
                .capabilities()
                .map(|caps| (&*caps.backend, caps.ray_query)),
            Some(("Metal", false))
        );
        let errors = [
            NativeError::NativeBackendUnavailable { detail: "x".into() },
            unsupported,
            NativeError::GpuInitialization { detail: "x".into() },
            NativeError::Render { detail: "x".into() },
            NativeError::Evidence { detail: "x".into() },
        ];
        assert_eq!(
            errors.map(|error| error.code()),
            [
                "native-backend-unavailable",
                "ray-query-unsupported",
                "gpu-initialization-failed",
                "render-failed",
                "evidence-failed",
            ]
        );
    }
}
