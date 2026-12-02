import { mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ProjectFacts } from '../types.js';
import { tauriBuildScript, tauriLibrarySource, tauriSmokeScript } from './tauri-source.js';

const tauriStorageSource = `use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{ipc::{InvokeBody, Request, Response}, Manager, WebviewWindow};

#[derive(Default)]
pub struct StorageState { readers: Mutex<HashMap<String, ReadLease>> }
struct ReadLease { key: String, size: u64, file: Arc<Mutex<File>> }

const MAX_READERS: usize = 128;
const MAX_TRANSFER: usize = 32 * 1024 * 1024;
const MAX_RECORD_TOTAL: u64 = 128 * 1024 * 1024;
const MAX_RECORD_COUNT: usize = 128;
const MAX_SAFE_INTEGER: u64 = 9007199254740991;
static MUTATIONS: Mutex<()> = Mutex::new(());

fn map_io(error: std::io::Error) -> String {
    match error.kind() { ErrorKind::NotFound => "missing", ErrorKind::PermissionDenied => "unavailable", ErrorKind::StorageFull | ErrorKind::QuotaExceeded => "quota", _ => "io" }.into()
}
fn remove(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) { Ok(()) => Ok(()), Err(e) if e.kind() == ErrorKind::NotFound => Ok(()), Err(e) => Err(map_io(e)) }
}
fn hex_key(key: &str) -> bool { key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) }
fn slot_key(key: &str) -> bool { !key.is_empty() && key.len() <= 64 && key.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_') }
fn file_id(key: &str) -> bool { (24..=80).contains(&key.len()) && key.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase() || c == b'-') }

fn read_record(path: &Path) -> Result<Vec<u8>, String> {
    let file = File::open(path).map_err(map_io)?;
    if file.metadata().map_err(map_io)?.len() > MAX_TRANSFER as u64 { return Err("io".into()); }
    let mut bytes = Vec::new();
    file.take((MAX_TRANSFER + 1) as u64).read_to_end(&mut bytes).map_err(map_io)?;
    if bytes.len() > MAX_TRANSFER { return Err("io".into()); }
    Ok(bytes)
}

fn put_record(root: &Path, path: &Path, id: &str, body: &[u8], durable: bool) -> Result<(), String> {
    fs::create_dir_all(root).map_err(map_io)?;
    let staging = root.join(format!("{id}.record-tmp"));
    let mut file = OpenOptions::new().create_new(true).write(true).open(&staging).map_err(map_io)?;
    let written = (|| { file.write_all(body)?; if durable { file.sync_all()?; } Ok::<(), std::io::Error>(()) })();
    drop(file);
    let result = written.and_then(|()| fs::rename(&staging, path)).map_err(map_io);
    if result.is_err() { let _ = remove(&staging); }
    result
}

fn prune_cache(root: &Path, retained: &Path) -> std::io::Result<()> {
    let (mut items, mut total, mut count) = (Vec::new(), 0u64, 0usize);
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(key) = name.to_str().and_then(|n| n.strip_suffix(".bin")) else { continue };
        if !hex_key(key) { continue; }
        let metadata = entry.metadata()?;
        if !metadata.is_file() { continue; }
        total += metadata.len(); count += 1;
        if entry.path() != retained { items.push((metadata.modified()?, metadata.len(), entry.path())); }
    }
    items.sort_by_key(|item| item.0);
    for (_, bytes, path) in items {
        if total <= MAX_RECORD_TOTAL && count <= MAX_RECORD_COUNT { break; }
        fs::remove_file(path)?; total -= bytes; count -= 1;
    }
    Ok(())
}

fn record(root: &Path, kind: &str, op: &str, key: &str, nonce: &str, body: &[u8]) -> Result<Vec<u8>, String> {
    let durable = kind == "saves";
    if !(if durable { slot_key(key) } else { hex_key(key) }) { return Err("invalid-input".into()); }
    let path = root.join(format!("{key}.bin"));
    if op == "read" {
        let bytes = read_record(&path)?;
        if !durable { if let Ok(file) = File::open(&path) { let _ = file.set_modified(std::time::SystemTime::now()); } }
        return Ok(bytes);
    }
    let _lock = MUTATIONS.lock().map_err(|_| "io")?;
    match op {
        "replace" | "import" => {
            if !file_id(nonce) { return Err("invalid-input".into()); }
            if op == "import" { match read_record(&path) { Ok(b) => return Ok(b), Err(c) if c == "missing" => {} Err(c) => return Err(c) } }
            put_record(root, &path, nonce, body, durable)?;
            if !durable { let _ = prune_cache(root, &path); }
            Ok(if op == "import" { body.to_vec() } else { Vec::new() })
        }
        "remove" => { remove(&path)?; Ok(Vec::new()) }
        _ => Err("invalid-input".into()),
    }
}

fn open_read(state: &StorageState, path: &Path, key: &str, nonce: &str, size: u64) -> Result<(), String> {
    if !file_id(nonce) { return Err("invalid-input".into()); }
    let mut readers = state.readers.lock().map_err(|_| "io")?;
    if readers.contains_key(nonce) { return Err("invalid-input".into()); }
    if readers.len() >= MAX_READERS { return Err("quota".into()); }
    let file = File::open(path).map_err(map_io)?;
    if file.metadata().map_err(map_io)?.len() != size { return Err("io".into()); }
    readers.insert(nonce.to_owned(), ReadLease { key: key.to_owned(), size, file: Arc::new(Mutex::new(file)) });
    Ok(())
}

fn close_read(state: &StorageState, key: &str, nonce: &str) -> Result<(), String> {
    let mut readers = state.readers.lock().map_err(|_| "io")?;
    if readers.get(nonce).is_some_and(|l| l.key == key) { readers.remove(nonce); }
    Ok(())
}

fn read_file(state: &StorageState, key: &str, nonce: &str, size: u64, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    if offset > size || (length as u64) > size - offset { return Err("invalid-input".into()); }
    let file = {
        let readers = state.readers.lock().map_err(|_| "io")?;
        let lease = readers.get(nonce).ok_or("closed")?;
        if lease.key != key || lease.size != size { return Err("invalid-input".into()); }
        Arc::clone(&lease.file)
    };
    let mut file = file.lock().map_err(|_| "io")?;
    let mut bytes = vec![0; length];
    file.seek(SeekFrom::Start(offset)).map_err(map_io)?;
    file.read_exact(&mut bytes).map_err(map_io)?;
    Ok(bytes)
}

fn version_file(state: &StorageState, root: &Path, op: &str, key: &str, nonce: &str, size: u64, offset: u64, length: usize, body: &[u8]) -> Result<Vec<u8>, String> {
    if !file_id(key) || size > MAX_SAFE_INTEGER { return Err("invalid-input".into()); }
    let path = root.join(format!("{key}.bin"));
    match op {
        "open" => return open_read(state, &path, key, nonce, size).map(|()| Vec::new()),
        "read" => return read_file(state, key, nonce, size, offset, length),
        "close" => return close_read(state, key, nonce).map(|()| Vec::new()),
        _ => {}
    }
    let stage = root.join(format!("{key}.tmp"));
    let _lock = MUTATIONS.lock().map_err(|_| "io")?;
    match op {
        "begin" => { fs::create_dir_all(root).map_err(map_io)?; OpenOptions::new().create_new(true).write(true).open(&stage).map_err(map_io)?; }
        "append" => {
            let mut file = OpenOptions::new().append(true).open(&stage).map_err(map_io)?;
            let actual = file.metadata().map_err(map_io)?.len();
            if offset != actual || offset > size || (body.len() as u64) > size - offset { return Err("invalid-input".into()); }
            file.write_all(body).map_err(map_io)?;
        }
        "commit" => {
            let file = File::open(&stage).map_err(map_io)?;
            if file.metadata().map_err(map_io)?.len() != size { return Err("invalid-input".into()); }
            drop(file); fs::rename(&stage, &path).map_err(map_io)?;
        }
        "abort" => remove(&stage)?,
        "remove" => { if state.readers.lock().map_err(|_| "io")?.values().any(|l| l.key == key) { return Err("io".into()); } remove(&path)?; }
        _ => return Err("invalid-input".into()),
    }
    Ok(Vec::new())
}

fn header<'a>(request: &'a Request<'_>, key: &str) -> Result<&'a str, String> {
    request.headers().get(key).ok_or_else(|| "invalid-input".to_string())?.to_str().map_err(|_| "invalid-input".into())
}
fn number<T: std::str::FromStr>(request: &Request<'_>, key: &str) -> Result<T, String> {
    header(request, key)?.parse().map_err(|_| "invalid-input".into())
}
fn request_bytes(body: &InvokeBody) -> Result<Cow<'_, [u8]>, String> {
    match body {
        InvokeBody::Raw(bytes) if bytes.len() <= MAX_TRANSFER => Ok(Cow::Borrowed(bytes)),
        InvokeBody::Raw(_) => Err("quota".into()),
        InvokeBody::Json(serde_json::Value::Array(values)) if values.len() <= MAX_TRANSFER => Ok(Cow::Owned(values.iter().map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()).ok_or("invalid-input")).collect::<Result<Vec<_>, _>>()?)),
        InvokeBody::Json(serde_json::Value::Array(_)) => Err("quota".into()),
        _ => Err("invalid-input".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_raw_and_post_message_bytes() {
        let (raw, serialized) = (InvokeBody::Raw(vec![0, 128, 255]), InvokeBody::Json(serde_json::json!([0, 128, 255])));
        assert!(matches!(request_bytes(&raw), Ok(Cow::Borrowed(_))));
        assert_eq!(request_bytes(&raw).unwrap(), request_bytes(&serialized).unwrap());
        for v in [serde_json::json!([256]), serde_json::json!([-1]), serde_json::json!([1.5]), serde_json::json!({ "0": 1 })] { assert_eq!(request_bytes(&InvokeBody::Json(v)).unwrap_err(), "invalid-input"); }
    }
}

#[tauri::command(async)]
pub fn storage_io(window: WebviewWindow, request: Request<'_>) -> Result<Response, String> {
    if window.label() != "main" { return Err("unavailable".into()); }
    let (kind, op, key, body) = (header(&request, "x-forgeax-space")?, header(&request, "x-forgeax-operation")?, header(&request, "x-forgeax-key")?, request_bytes(request.body())?);
    let paths = window.app_handle().path();
    let root: PathBuf = match kind { "cache" => paths.app_cache_dir(), "saves" | "files" => paths.app_local_data_dir(), _ => return Err("invalid-input".into()) }.map_err(|_| "unavailable")?.join("forgeax-storage-v1").join(kind);
    let nonce = request.headers().get("x-forgeax-nonce").map(|v| v.to_str().map_err(|_| "invalid-input")).transpose()?.unwrap_or_default();
    if kind == "files" {
        let state = window.state::<StorageState>();
        let (size, offset, length) = (number(&request, "x-forgeax-size")?, number(&request, "x-forgeax-offset")?, number(&request, "x-forgeax-length")?);
        if length > MAX_TRANSFER { return Err("quota".into()); }
        return version_file(&state, &root, op, key, nonce, size, offset, length, &body).map(Response::new);
    }
    record(&root, kind, op, key, nonce, &body).map(Response::new)
}
`;

const tauriResourceProtocol = 'forgeax';
const tauriResourceServerSource = `use std::sync::{Arc, atomic::{AtomicBool, Ordering}};
use tauri::Manager;
use tiny_http::{Header, Method, Response, Server};

#[cfg(target_os = "android")]
pub const PROTOCOL: &str = "${tauriResourceProtocol}";

pub struct ResourceServer { server: Arc<Server>, stopped: Arc<AtomicBool> }
impl ResourceServer {
    pub fn stop(&self) { self.stopped.store(true, Ordering::Release); self.server.unblock(); }
}

#[cfg(target_os = "android")]
pub fn protocol_response<R: tauri::Runtime>(app: &tauri::AppHandle<R>, request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let Some(port) = app.try_state::<ResourceServer>().and_then(|s| s.server.server_addr().to_ip().map(|a| a.port())) else {
        return tauri::http::Response::builder().status(503).body(Vec::new()).unwrap();
    };
    if request.uri().scheme_str() != Some(PROTOCOL) || request.uri().host() != Some("localhost") || request.uri().port_u16() != Some(port)
        || !matches!(*request.method(), tauri::http::Method::GET | tauri::http::Method::HEAD) {
        return tauri::http::Response::builder().status(403).body(Vec::new()).unwrap();
    }
    let Some(asset) = app.asset_resolver().get_for_scheme(request.uri().path().into(), false) else {
        return tauri::http::Response::builder().status(404).body(Vec::new()).unwrap();
    };
    let mut response = tauri::http::Response::builder().header("Content-Type", asset.mime_type).header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
    if let Some(csp) = asset.csp_header { response = response.header("Content-Security-Policy", csp); }
    response.body(if request.method() == tauri::http::Method::HEAD { Vec::new() } else { asset.bytes }).unwrap()
}

pub fn start(app: &tauri::App) -> Result<tauri::WebviewUrl, Box<dyn std::error::Error>> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))?;
    let address = listener.local_addr()?;
    #[cfg(target_os = "android")]
    let authority = format!("{PROTOCOL}.localhost:{}", address.port());
    #[cfg(not(target_os = "android"))]
    let authority = address.to_string();
    let origin = format!("http://{authority}");
    let server = Arc::new(Server::from_listener(listener, None).map_err(|e| std::io::Error::other(e.to_string()))?);
    let mut capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/main.json"))?;
    capability["identifier"] = "main-loopback-host".into();
    capability["local"] = false.into();
    capability["remote"] = serde_json::json!({ "urls": [format!("{origin}/*")] });
    app.add_capability(serde_json::to_string(&capability)?)?;
    let stopped = Arc::new(AtomicBool::new(false));
    app.manage(ResourceServer { server: server.clone(), stopped: stopped.clone() });
    let assets = app.asset_resolver();
    std::thread::Builder::new().name("forgeax-assets".into()).spawn(move || {
        while !stopped.load(Ordering::Acquire) {
            let request = match server.recv_timeout(std::time::Duration::from_millis(200)) { Ok(Some(r)) => r, Ok(None) => continue, Err(_) => break };
            let host_matches = request.headers().iter().any(|h| h.field.equiv("Host") && h.value.as_str() == authority);
            if !host_matches || !matches!(request.method(), Method::Get | Method::Head) { let _ = request.respond(Response::empty(403)); continue; }
            let path = request.url().split('?').next().unwrap_or("/").to_owned();
            if let Some(asset) = assets.get_for_scheme(path, false) {
                let mut response = Response::from_data(asset.bytes);
                let mut headers = vec![("Content-Type", asset.mime_type), ("Cache-Control", "no-store".into()), ("X-Content-Type-Options", "nosniff".into())];
                if let Some(csp) = asset.csp_header { headers.push(("Content-Security-Policy", csp)); }
                for (name, value) in headers { if let Ok(h) = Header::from_bytes(name, value) { response.add_header(h); } }
                let _ = request.respond(response);
            } else { let _ = request.respond(Response::empty(404)); }
        }
    })?;
    Ok(tauri::WebviewUrl::External(format!("{origin}/").parse()?))
}
`;

/** Tauri embeds the ordinary browser closure; it owns no second runtime or renderer. */
export async function writeTauriProject(facts: ProjectFacts, outDir: string): Promise<void> {
  // Android requires a nonzero application version.
  const version = '0.0.1';
  const files = await readdir(outDir);
  await mkdir(resolve(outDir, 'web'));
  for (const name of files) await rename(resolve(outDir, name), resolve(outDir, 'web', name));
  const identifier = facts.id
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '');
  const config = {
    $schema: 'https://schema.tauri.app/config/2',
    productName: facts.name,
    version,
    identifier: `com.forgeax.game.g${identifier.replace(/-/g, '') || 'game'}`,
    build: { frontendDist: '../web' },
    app: {
      windows: [],
      withGlobalTauri: true,
      security: {
        // A static style nonce would override unsafe-inline and reject runtime UiAsset CSS.
        dangerousDisableAssetCspModification: ['style-src'],
        csp: "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' data: ipc: http://ipc.localhost; worker-src 'self' blob:",
      },
    },
    bundle: {
      active: true,
      targets: 'all',
      icon: ['icons/icon.icns', 'icons/icon.ico', 'icons/32x32.png', 'icons/128x128.png'],
      windows: { wix: { language: { 'en-US': { localePath: 'locales/en-US.wxl' } } } },
    },
  };
  const manifest = {
    name: `forgeax-tauri-${identifier || 'game'}`,
    version,
    private: true,
    type: 'module',
    scripts: {
      tauri: 'tauri',
      build: 'node scripts/build.mjs',
      'build:windows': 'node scripts/build.mjs --platform windows',
      'build:macos': 'node scripts/build.mjs --platform macos',
      'build:linux': 'node scripts/build.mjs --platform linux',
      'build:android': 'node scripts/build.mjs --platform android',
      'build:ios': 'node scripts/build.mjs --platform ios',
      smoke: 'node scripts/smoke.mjs',
    },
    devDependencies: { '@tauri-apps/cli': '2.11.4' },
  };
  const sources: Record<string, string> = {
    'src-tauri/locales/en-US.wxl':
      '<?xml version="1.0" encoding="utf-8"?>\n<WixLocalization Culture="en-US" Codepage="65001" xmlns="http://schemas.microsoft.com/wix/2006/localization"><String Id="TauriLanguage">1033</String><String Id="TauriCodepage">1252</String><String Id="InstallAppFeature">Install application</String><String Id="PathEnvVarFeature">Add the application to PATH</String><String Id="LaunchApp">Launch application</String></WixLocalization>\n',
    'package.json': `${JSON.stringify(manifest, null, 2)}\n`,
    'src-tauri/tauri.conf.json': `${JSON.stringify(config, null, 2)}\n`,
    'src-tauri/Cargo.toml': `[package]\nname = "forgeax-game"\nversion = "${version}"\nedition = "2021"\nrust-version = "1.87"\npublish = false\n\n[lib]\nname = "forgeax_game_lib"\ncrate-type = ["staticlib", "cdylib", "rlib"]\n\n[build-dependencies]\ntauri-build = { version = "=2.6.3", features = [] }\n\n[dependencies]\ntauri = { version = "=2.11.5", features = [] }\ntauri-runtime = "=2.11.3"\ntauri-runtime-wry = { version = "=2.11.4", default-features = false }\ntauri-macros = "=2.6.3"\ntauri-utils = "=2.9.3"\nserde_json = "1"\n\n[target.'cfg(any(target_os = "windows", target_os = "android"))'.dependencies]\ntiny_http = "=0.12.0"\n\n[target.'cfg(target_os = "macos")'.dependencies]\nobjc2 = "=0.6.5"\nobjc2-app-kit = "=0.3.2"\nobjc2-foundation = "=0.3.2"\nobjc2-web-kit = "=0.3.2"\nblock2 = "=0.6.2"\n\n[features]\ncustom-protocol = ["tauri/custom-protocol"]\n`,
    'src-tauri/build.rs': `fn main() {\n    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") { println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384"); println!("cargo:rustc-link-arg=-Wl,-z,common-page-size=16384"); }\n    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["smoke_report", "finish_close", "request_close", "storage_io"]))).expect("Tauri application permissions could not be built");\n}\n`,
    'src-tauri/capabilities/main.json': `${JSON.stringify(
      {
        identifier: 'main-host',
        description:
          'Only the packaged main WebView may finish Host cleanup and publish opt-in smoke evidence.',
        windows: ['main'],
        permissions: [
          'allow-smoke-report',
          'allow-finish-close',
          'allow-request-close',
          'allow-storage-io',
        ],
      },
      null,
      2,
    )}\n`,
    'src-tauri/src/main.rs':
      '#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]\nfn main() { forgeax_game_lib::run(); }\n',
    'src-tauri/src/lib.rs': tauriLibrarySource,
    'src-tauri/src/storage.rs': tauriStorageSource,
    'src-tauri/src/asset_server.rs': tauriResourceServerSource,
    'src-tauri/android/loopback-network.xml': `<?xml version="1.0" encoding="utf-8"?>\n<network-security-config><base-config cleartextTrafficPermitted="false" /><domain-config cleartextTrafficPermitted="true"><domain includeSubdomains="false">127.0.0.1</domain><domain includeSubdomains="false">${tauriResourceProtocol}.localhost</domain></domain-config></network-security-config>\n`,
    'scripts/build.mjs': tauriBuildScript,
    'scripts/smoke.mjs': tauriSmokeScript,
    'icon.svg':
      '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#10151d"/><path d="M108 360 256 88l148 272h-78l-70-132-70 132z" fill="#81d4fa"/></svg>\n',
    '.gitignore': 'node_modules/\nsrc-tauri/target/\nsrc-tauri/icons/\nsrc-tauri/gen/\nreport/\n',
    'README.md': `# ${facts.name}

This application embeds the ordinary ForgeAX browser distribution in a Tauri WebView (WebGPU or WebGL2 fallback).
Install Node.js, pnpm, Rust and [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), run \`pnpm install\`, then build:

| Platform | Command | Build host and tools | Output |
|:--|:--|:--|:--|
| Windows | \`pnpm build:windows\` | Windows, MSVC, WebView2 | NSIS EXE, MSI |
| macOS | \`pnpm build:macos\` | macOS, Xcode tools | APP, DMG |
| Linux | \`pnpm build:linux\` | Linux, WebKitGTK 4.1 | AppImage, DEB, RPM |
| Android | \`pnpm build:android\` | JDK 17+, Android SDK/NDK | APK, AAB |
| iOS | \`pnpm build:ios\` | macOS, Xcode, XcodeGen, Apple team | IPA |

\`pnpm build\` selects the current desktop OS. Forward Tauri CLI flags after the command (e.g. \`pnpm build:android --target aarch64\`).
Configure Android release keystores in Gradle and Apple signing via \`APPLE_DEVELOPMENT_TEAM\` and Xcode provisioning; signing keys remain external.
Packaged installers live in \`artifacts/\`; direct outputs in \`src-tauri/target/release/bundle/\` or \`src-tauri/gen/{android,apple}/\`.
\`--prepare-only\` exports source and web resources without running native tools.
\`pnpm smoke\` launches the packaged macOS APP (or \`FORGEAX_TAURI_EXECUTABLE\` on Windows/Linux) and verifies 60 completed frames, permission rejection, and Host cleanup.
`,
  };
  for (const [path, source] of Object.entries(sources)) {
    await mkdir(resolve(outDir, path, '..'), { recursive: true });
    await writeFile(resolve(outDir, path), source);
  }
}
