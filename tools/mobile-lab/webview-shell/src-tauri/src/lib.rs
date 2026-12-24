use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri::webview::PageLoadEvent;

#[cfg(target_os = "ios")]
mod ios_host;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchConfig {
    #[serde(alias = "target_url")]
    pub target_url: Option<String>,
    #[serde(alias = "run_id")]
    pub run_id: Option<String>,
    #[serde(alias = "ingest_url")]
    pub ingest_url: Option<String>,
    #[serde(alias = "cmd_url")]
    pub cmd_url: Option<String>,
    #[serde(alias = "allow_tls_host")]
    pub allow_tls_host: Option<String>,
    #[serde(alias = "allow_tls_sha256")]
    pub allow_tls_sha256: Option<String>,
    #[serde(alias = "webview_package")]
    pub webview_package: Option<String>,
    #[serde(alias = "webview_version")]
    pub webview_version: Option<String>,
    #[serde(alias = "device_model")]
    pub device_model: Option<String>,
    #[serde(alias = "os_version")]
    pub os_version: Option<String>,
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn emit_host_log(event: &str, run_id: Option<&str>, payload: serde_json::Value) {
    let record = json!({
        "tsMs": now_epoch_ms(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "shellPackage": "com.forgeax.mobilelab.webview",
        "shellVersion": env!("CARGO_PKG_VERSION"),
        "runId": run_id,
        "event": event,
        "payload": payload,
    });
    println!("[FORGEAX_WEBVIEW_HOST] {record}");
    #[cfg(target_os = "ios")]
    ios_host::post_host_record(&record);
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|v| {
        let trimmed = v.trim().to_string();
        if trimmed.is_empty() { None } else { Some(trimmed) }
    })
}

fn parse_cli_and_env() -> LaunchConfig {
    let mut cfg = LaunchConfig {
        target_url: non_empty(std::env::var("FORGEAX_MOBILE_LAB_URL").ok()),
        run_id: non_empty(std::env::var("FORGEAX_MOBILE_LAB_RUN_ID").ok()),
        ingest_url: non_empty(std::env::var("FORGEAX_MOBILE_LAB_INGEST_URL").ok()),
        cmd_url: non_empty(std::env::var("FORGEAX_MOBILE_LAB_CMD_URL").ok()),
        allow_tls_host: non_empty(std::env::var("FORGEAX_MOBILE_LAB_ALLOW_TLS_HOST").ok()),
        allow_tls_sha256: non_empty(std::env::var("FORGEAX_MOBILE_LAB_ALLOW_TLS_SHA256").ok()),
        ..LaunchConfig::default()
    };

    let args: Vec<String> = std::env::args().collect();
    let mut idx = 1;
    while idx < args.len() {
        let key = args[idx].clone();
        if let Some(rest) = key.strip_prefix("--target-url=") {
            cfg.target_url = non_empty(Some(rest.to_string()));
        } else if key == "--target-url" && idx + 1 < args.len() {
            idx += 1;
            cfg.target_url = non_empty(Some(args[idx].clone()));
        } else if let Some(rest) = key.strip_prefix("--run-id=") {
            cfg.run_id = non_empty(Some(rest.to_string()));
        } else if key == "--run-id" && idx + 1 < args.len() {
            idx += 1;
            cfg.run_id = non_empty(Some(args[idx].clone()));
        } else if let Some(rest) = key.strip_prefix("--ingest-url=") {
            cfg.ingest_url = non_empty(Some(rest.to_string()));
        } else if key == "--ingest-url" && idx + 1 < args.len() {
            idx += 1;
            cfg.ingest_url = non_empty(Some(args[idx].clone()));
        } else if let Some(rest) = key.strip_prefix("--cmd-url=") {
            cfg.cmd_url = non_empty(Some(rest.to_string()));
        } else if key == "--cmd-url" && idx + 1 < args.len() {
            idx += 1;
            cfg.cmd_url = non_empty(Some(args[idx].clone()));
        } else if let Some(rest) = key.strip_prefix("--allow-tls-host=") {
            cfg.allow_tls_host = non_empty(Some(rest.to_string()));
        } else if key == "--allow-tls-host" && idx + 1 < args.len() {
            idx += 1;
            cfg.allow_tls_host = non_empty(Some(args[idx].clone()));
        } else if let Some(rest) = key.strip_prefix("--allow-tls-sha256=") {
            cfg.allow_tls_sha256 = non_empty(Some(rest.to_string()));
        } else if key == "--allow-tls-sha256" && idx + 1 < args.len() {
            idx += 1;
            cfg.allow_tls_sha256 = non_empty(Some(args[idx].clone()));
        }
        idx += 1;
    }
    cfg
}

fn load_launch_config(app: &tauri::AppHandle) -> LaunchConfig {
    let mut cfg = parse_cli_and_env();
    let mut candidate_paths: Vec<PathBuf> = Vec::new();
    if let Ok(dir) = app.path().app_data_dir() {
        candidate_paths.push(dir.join("mobile-lab-launch.json"));
    }
    candidate_paths.push(PathBuf::from(
        "/data/user/0/com.forgeax.mobilelab.webview/files/mobile-lab-launch.json",
    ));
    candidate_paths.push(PathBuf::from(
        "/data/data/com.forgeax.mobilelab.webview/files/mobile-lab-launch.json",
    ));

    for path in candidate_paths {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(file_cfg) = serde_json::from_str::<LaunchConfig>(&raw) {
                if cfg.target_url.is_none() {
                    cfg.target_url = non_empty(file_cfg.target_url);
                }
                if cfg.run_id.is_none() {
                    cfg.run_id = non_empty(file_cfg.run_id);
                }
                if cfg.ingest_url.is_none() {
                    cfg.ingest_url = non_empty(file_cfg.ingest_url);
                }
                if cfg.allow_tls_host.is_none() {
                    cfg.allow_tls_host = non_empty(file_cfg.allow_tls_host);
                }
                if cfg.allow_tls_sha256.is_none() {
                    cfg.allow_tls_sha256 = non_empty(file_cfg.allow_tls_sha256);
                }
                if cfg.webview_package.is_none() {
                    cfg.webview_package = non_empty(file_cfg.webview_package);
                }
                if cfg.webview_version.is_none() {
                    cfg.webview_version = non_empty(file_cfg.webview_version);
                }
                if cfg.device_model.is_none() {
                    cfg.device_model = non_empty(file_cfg.device_model);
                }
                if cfg.os_version.is_none() {
                    cfg.os_version = non_empty(file_cfg.os_version);
                }
                break;
            }
        }
    }

    if cfg.allow_tls_host.is_none() {
        if let Some(url_str) = cfg.target_url.as_deref() {
            if let Ok(parsed) = url::Url::parse(url_str) {
                if let Some(host) = parsed.host_str() {
                    if is_local_lab_host(host) {
                        cfg.allow_tls_host = Some(host.to_string());
                    }
                }
            }
        }
    }
    cfg
}

pub fn is_local_lab_host(host: &str) -> bool {
    let h = host.trim().trim_matches(['[', ']']);
    h == "127.0.0.1"
        || h == "localhost"
        || h == "::1"
        || h.starts_with("169.254.")
        || h.starts_with("192.168.")
        || h.starts_with("10.")
        || h.starts_with("30.")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Remote external origins are granted ZERO Tauri native command permissions.
        .setup(|app| {
            let cfg = load_launch_config(app.handle());
            #[cfg(target_os = "ios")]
            ios_host::configure_global(&cfg);

            let parsed_external = cfg.target_url.as_deref().and_then(|raw| {
                url::Url::parse(raw)
                    .ok()
                    .filter(|u| u.scheme() == "https" || u.scheme() == "http")
            });
            let resolved_target = parsed_external
                .as_ref()
                .map(|u| u.as_str().to_string())
                .unwrap_or_else(|| "tauri://localhost/index.html".to_string());

            #[cfg(target_os = "ios")]
            let initial_webview_url = WebviewUrl::App("index.html".into());
            #[cfg(not(target_os = "ios"))]
            let initial_webview_url = match parsed_external.clone() {
                Some(u) => WebviewUrl::External(u),
                None => WebviewUrl::App("index.html".into()),
            };

            emit_host_log(
                "shell_setup",
                cfg.run_id.as_deref(),
                json!({
                    "targetUrl": resolved_target,
                    "allowTlsHost": cfg.allow_tls_host,
                    "hasPinnedTlsSha256": cfg.allow_tls_sha256.is_some(),
                    "remoteNativePermissions": "none",
                    "webviewPackage": cfg.webview_package,
                    "webviewVersion": cfg.webview_version,
                    "deviceModel": cfg.device_model,
                    "osVersion": cfg.os_version,
                }),
            );

            let run_id_for_load = cfg.run_id.clone();
            let window = WebviewWindowBuilder::new(app, "main", initial_webview_url)
                .on_page_load(move |_window, payload| {
                    let stage = match payload.event() {
                        PageLoadEvent::Started => "started",
                        PageLoadEvent::Finished => "finished",
                    };
                    emit_host_log(
                        "page_load",
                        run_id_for_load.as_deref(),
                        json!({
                            "stage": stage,
                            "url": payload.url().as_str(),
                        }),
                    );
                })
                .build()?;

            #[cfg(target_os = "ios")]
            ios_host::install(&window, &cfg, parsed_external);

            let _ = window;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build ForgeAX Mobile Lab WebView shell");

    app.run(|_app_handle, event| match event {
        RunEvent::Resumed => {
            emit_host_log("runtime_resumed", None, json!({}));
        }
        RunEvent::WindowEvent { label, event, .. } => match event {
            WindowEvent::Focused(focused) => {
                emit_host_log(
                    "window_focused",
                    None,
                    json!({ "window": label, "focused": focused }),
                );
            }
            WindowEvent::Resized(size) => {
                emit_host_log(
                    "window_resized",
                    None,
                    json!({
                        "window": label,
                        "widthPhysical": size.width,
                        "heightPhysical": size.height,
                    }),
                );
            }
            _ => {}
        },
        _ => {}
    });
}
