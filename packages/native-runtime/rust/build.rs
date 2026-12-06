fn main() {
    #[cfg(feature = "napi-binding")]
    {
        let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
        if target_os != "android" && target_os != "ios" {
            napi_build::setup();
        }
    }
}
