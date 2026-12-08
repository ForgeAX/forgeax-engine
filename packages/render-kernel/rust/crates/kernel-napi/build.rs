fn main() {
    napi_build::setup();

    if std::env::var_os("CARGO_CFG_TARGET_OS").as_deref() == Some(std::ffi::OsStr::new("android")) {
        println!("cargo:rerun-if-env-changed=FORGEAX_ANDROID_LIBNODE");
        println!("cargo:rerun-if-env-changed=NODEJS_MOBILE_ANDROID_LIBNODE");
        let libnode = std::env::var_os("FORGEAX_ANDROID_LIBNODE")
            .or_else(|| std::env::var_os("NODEJS_MOBILE_ANDROID_LIBNODE"))
            .expect(
                "Set FORGEAX_ANDROID_LIBNODE (or legacy NODEJS_MOBILE_ANDROID_LIBNODE) to the APK's embedded Node 24 arm64 libnode.so",
            );
        let libnode = std::path::PathBuf::from(libnode)
            .canonicalize()
            .expect(
                "FORGEAX_ANDROID_LIBNODE / NODEJS_MOBILE_ANDROID_LIBNODE must point to the packaged embedded Node 24 libnode.so",
            );
        println!("cargo:rerun-if-changed={}", libnode.display());
        // Android resolves N-API symbols through the addon's explicit ELF dependency.
        println!("cargo:rustc-link-arg-cdylib={}", libnode.display());
    }
}
