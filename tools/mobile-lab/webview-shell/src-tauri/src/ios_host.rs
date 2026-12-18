use crate::{emit_host_log, is_local_lab_host, LaunchConfig};
use block2::{Block, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{define_class, msg_send, sel, AnyThread, ClassType};
use objc2_foundation::{
    MainThreadMarker, NSData, NSError, NSNotification, NSNotificationCenter, NSObject,
    NSObjectProtocol, NSString, NSTimer, NSURLAuthenticationChallenge,
    NSURLAuthenticationMethodServerTrust, NSURLCredential, NSURLRequest, NSURLSession,
    NSURLSessionAuthChallengeDisposition, NSURLSessionConfiguration, NSURLSessionDelegate,
    NSURL,
};
use objc2_ui_kit::{
    UIApplication, UIApplicationDidBecomeActiveNotification,
    UIApplicationDidEnterBackgroundNotification,
    UIApplicationDidReceiveMemoryWarningNotification,
    UIApplicationWillEnterForegroundNotification, UIApplicationWillResignActiveNotification,
    UIDevice, UIScreen, UIView, UIWindow,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::ffi::{c_char, c_void, CString};
use std::sync::{OnceLock, RwLock};

#[link(name = "UIKit", kind = "framework")]
extern "C" {
    fn UIImagePNGRepresentation(image: *const AnyObject) -> *mut NSData;
}

#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecTrustCopyCertificateChain(trust: *const c_void) -> *const c_void;
    fn SecCertificateCopyData(certificate: *const c_void) -> *const c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFArrayGetCount(the_array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
    fn CFDataGetBytePtr(the_data: *const c_void) -> *const u8;
    fn CFDataGetLength(the_data: *const c_void) -> isize;
    fn CFRelease(cf: *const c_void);
}

extern "C" {
    fn class_addMethod(
        cls: *const AnyClass,
        name: Sel,
        imp: Imp,
        types: *const c_char,
    ) -> Bool;
}

#[derive(Default, Clone)]
struct GlobalIosLabState {
    run_id: Option<String>,
    ingest_url: Option<String>,
    allow_tls_host: Option<String>,
    allow_tls_sha256: Option<String>,
}

static IOS_STATE: OnceLock<RwLock<GlobalIosLabState>> = OnceLock::new();

fn state_lock() -> &'static RwLock<GlobalIosLabState> {
    IOS_STATE.get_or_init(|| RwLock::new(GlobalIosLabState::default()))
}

pub fn configure_global(cfg: &LaunchConfig) {
    if let Ok(mut guard) = state_lock().write() {
        guard.run_id = cfg.run_id.clone();
        guard.ingest_url = cfg.ingest_url.clone();
        guard.allow_tls_host = cfg.allow_tls_host.clone();
        guard.allow_tls_sha256 = cfg
            .allow_tls_sha256
            .as_ref()
            .map(|s| s.replace(':', "").to_ascii_lowercase());
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

unsafe fn extract_leaf_cert_sha256(server_trust: *const c_void) -> Option<String> {
    if server_trust.is_null() {
        return None;
    }
    let chain = SecTrustCopyCertificateChain(server_trust);
    if chain.is_null() {
        return None;
    }
    let count = CFArrayGetCount(chain);
    if count <= 0 {
        CFRelease(chain);
        return None;
    }
    let leaf = CFArrayGetValueAtIndex(chain, 0);
    if leaf.is_null() {
        CFRelease(chain);
        return None;
    }
    let der_data = SecCertificateCopyData(leaf);
    CFRelease(chain);
    if der_data.is_null() {
        return None;
    }
    let len = CFDataGetLength(der_data);
    let ptr = CFDataGetBytePtr(der_data);
    let digest = if !ptr.is_null() && len > 0 {
        let slice = std::slice::from_raw_parts(ptr, len as usize);
        let hash = Sha256::digest(slice);
        Some(hex_encode(&hash))
    } else {
        None
    };
    CFRelease(der_data);
    digest
}

unsafe fn evaluate_local_lab_challenge(
    challenge: &NSURLAuthenticationChallenge,
) -> Option<Retained<NSURLCredential>> {
    let space = challenge.protectionSpace();
    let method = space.authenticationMethod();
    if !method.isEqualToString(NSURLAuthenticationMethodServerTrust) {
        return None;
    }
    let host = space.host().to_string();
    let host_clean = host.trim().trim_matches(['[', ']']).to_string();
    if !is_local_lab_host(&host_clean) {
        return None;
    }

    let (allowed_host, expected_sha256) = {
        let guard = state_lock().read().ok()?;
        (guard.allow_tls_host.clone(), guard.allow_tls_sha256.clone())
    };

    if let Some(explicit_host) = allowed_host {
        let clean_explicit = explicit_host.trim().trim_matches(['[', ']']);
        if !clean_explicit.eq_ignore_ascii_case(&host_clean) {
            return None;
        }
    }

    let trust_ptr: *const c_void = msg_send![&*space, serverTrust];
    if trust_ptr.is_null() {
        return None;
    }

    if let Some(expected) = expected_sha256 {
        let actual = extract_leaf_cert_sha256(trust_ptr)?;
        if actual != expected {
            println!(
                "[FORGEAX_WEBVIEW_HOST] {{\"event\":\"tls_pin_mismatch\",\"host\":\"{host_clean}\",\"expected\":\"{expected}\",\"actual\":\"{actual}\"}}"
            );
            return None;
        }
    }

    let cred: Option<Retained<NSURLCredential>> =
        msg_send![NSURLCredential::class(), credentialForTrust: trust_ptr];
    cred
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "ForgeaxLabUrlSessionDelegate"]
    struct ForgeaxLabUrlSessionDelegate;

    unsafe impl NSObjectProtocol for ForgeaxLabUrlSessionDelegate {}

    unsafe impl NSURLSessionDelegate for ForgeaxLabUrlSessionDelegate {
        #[unsafe(method(URLSession:didReceiveChallenge:completionHandler:))]
        fn url_session_challenge(
            &self,
            _session: &NSURLSession,
            challenge: &NSURLAuthenticationChallenge,
            completion_handler: &Block<
                dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential),
            >,
        ) {
            unsafe {
                if let Some(cred) = evaluate_local_lab_challenge(challenge) {
                    let ptr = Retained::as_ptr(&cred) as *mut NSURLCredential;
                    completion_handler.call((
                        NSURLSessionAuthChallengeDisposition::UseCredential,
                        ptr,
                    ));
                } else {
                    completion_handler.call((
                        NSURLSessionAuthChallengeDisposition::PerformDefaultHandling,
                        std::ptr::null_mut(),
                    ));
                }
            }
        }
    }
);

impl ForgeaxLabUrlSessionDelegate {
    fn new() -> Retained<Self> {
        unsafe { msg_send![Self::alloc(), init] }
    }
}

fn ingest_session() -> &'static Retained<NSURLSession> {
    static SESSION: OnceLock<SendSession> = OnceLock::new();
    &SESSION
        .get_or_init(|| unsafe {
            let config = NSURLSessionConfiguration::ephemeralSessionConfiguration();
            let delegate = ForgeaxLabUrlSessionDelegate::new();
            let proto = objc2::runtime::ProtocolObject::from_retained(delegate);
            let session = NSURLSession::sessionWithConfiguration_delegate_delegateQueue(
                &config,
                Some(&proto),
                None,
            );
            SendSession(session)
        })
        .0
}

struct SendSession(Retained<NSURLSession>);
unsafe impl Send for SendSession {}
unsafe impl Sync for SendSession {}

pub fn post_host_record(record: &Value) {
    let ingest_url = state_lock()
        .read()
        .ok()
        .and_then(|g| g.ingest_url.clone());
    let Some(url_str) = ingest_url else {
        return;
    };
    let Ok(serialized) = serde_json::to_vec(record) else {
        return;
    };
    unsafe {
        let ns_url_str = NSString::from_str(&url_str);
        let Some(ns_url) = NSURL::URLWithString(&ns_url_str) else {
            return;
        };
        let req: Retained<AnyObject> =
            msg_send![objc2::class!(NSMutableURLRequest), requestWithURL: &*ns_url];
        let post_method = NSString::from_str("POST");
        let _: () = msg_send![&*req, setHTTPMethod: &*post_method];
        let header_val = NSString::from_str("application/json");
        let header_key = NSString::from_str("Content-Type");
        let _: () = msg_send![&*req, setValue: &*header_val, forHTTPHeaderField: &*header_key];
        let body = NSData::with_bytes(&serialized);
        let _: () = msg_send![&*req, setHTTPBody: &*body];

        let session = ingest_session();
        let completion = RcBlock::new(
            |_data: *mut NSData, _resp: *mut objc2_foundation::NSURLResponse, _err: *mut NSError| {},
        );
        let task: Retained<AnyObject> = msg_send![
            &**session,
            dataTaskWithRequest: &*req as *const AnyObject as *const NSURLRequest,
            completionHandler: &*completion
        ];
        let _: () = msg_send![&*task, resume];
    }
}

extern "C" fn wk_did_receive_challenge(
    _this: *mut AnyObject,
    _cmd: Sel,
    _webview: *mut AnyObject,
    challenge: *mut NSURLAuthenticationChallenge,
    completion_handler: *mut Block<
        dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential),
    >,
) {
    unsafe {
        if challenge.is_null() || completion_handler.is_null() {
            return;
        }
        let challenge_ref = &*challenge;
        let handler_ref = &*completion_handler;
        let host = challenge_ref.protectionSpace().host().to_string();
        if let Some(cred) = evaluate_local_lab_challenge(challenge_ref) {
            let run_id = state_lock().read().ok().and_then(|g| g.run_id.clone());
            emit_host_log(
                "tls_challenge_trusted",
                run_id.as_deref(),
                json!({ "host": host }),
            );
            let ptr = Retained::as_ptr(&cred) as *mut NSURLCredential;
            handler_ref.call((NSURLSessionAuthChallengeDisposition::UseCredential, ptr));
        } else {
            handler_ref.call((
                NSURLSessionAuthChallengeDisposition::PerformDefaultHandling,
                std::ptr::null_mut(),
            ));
        }
    }
}

extern "C" fn wk_did_fail_provisional(
    _this: *mut AnyObject,
    _cmd: Sel,
    _webview: *mut AnyObject,
    _navigation: *mut AnyObject,
    error: *mut NSError,
) {
    unsafe {
        let desc = if error.is_null() {
            "unknown".to_string()
        } else {
            format!(
                "{} (code={})",
                (*error).localizedDescription(),
                (*error).code()
            )
        };
        let run_id = state_lock().read().ok().and_then(|g| g.run_id.clone());
        emit_host_log(
            "navigation_error",
            run_id.as_deref(),
            json!({ "phase": "provisional", "error": desc }),
        );
    }
}

extern "C" fn wk_did_fail_navigation(
    _this: *mut AnyObject,
    _cmd: Sel,
    _webview: *mut AnyObject,
    _navigation: *mut AnyObject,
    error: *mut NSError,
) {
    unsafe {
        let desc = if error.is_null() {
            "unknown".to_string()
        } else {
            format!(
                "{} (code={})",
                (*error).localizedDescription(),
                (*error).code()
            )
        };
        let run_id = state_lock().read().ok().and_then(|g| g.run_id.clone());
        emit_host_log(
            "navigation_error",
            run_id.as_deref(),
            json!({ "phase": "committed", "error": desc }),
        );
    }
}

unsafe fn read_safe_area_and_screen(webview_ptr: *mut AnyObject) -> Value {
    let Some(mtm) = MainThreadMarker::new() else {
        return json!({});
    };
    #[allow(deprecated)]
    let screen = UIScreen::mainScreen(mtm);
    let bounds = screen.bounds();
    let scale = screen.scale();
    let mut top = 0.0_f64;
    let mut right = 0.0_f64;
    let mut bottom = 0.0_f64;
    let mut left = 0.0_f64;

    if !webview_ptr.is_null() {
        let view = &*(webview_ptr as *const UIView);
        if let Some(win) = view.window() {
            let insets = win.safeAreaInsets();
            top = insets.top;
            right = insets.right;
            bottom = insets.bottom;
            left = insets.left;
        }
    }
    if top == 0.0 && bottom == 0.0 {
        let app = UIApplication::sharedApplication(mtm);
        #[allow(deprecated)]
        let windows = app.windows();
        if let Some(first_win) = windows.firstObject() {
            let win: &UIWindow = &first_win;
            let insets = win.safeAreaInsets();
            top = insets.top;
            right = insets.right;
            bottom = insets.bottom;
            left = insets.left;
        }
    }

    json!({
        "screenPoints": {
            "width": bounds.size.width,
            "height": bounds.size.height,
        },
        "screenScale": scale,
        "safeAreaInsetsPt": {
            "top": top,
            "right": right,
            "bottom": bottom,
            "left": left,
        }
    })
}


static LAST_CMD_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static POLL_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

unsafe fn post_binary_png(upload_url: &str, bytes: &[u8]) {
    let ns_url_str = NSString::from_str(upload_url);
    let Some(ns_url) = NSURL::URLWithString(&ns_url_str) else {
        return;
    };
    let req: Retained<AnyObject> =
        msg_send![objc2::class!(NSMutableURLRequest), requestWithURL: &*ns_url];
    let post_method = NSString::from_str("POST");
    let _: () = msg_send![&*req, setHTTPMethod: &*post_method];
    let header_val = NSString::from_str("image/png");
    let header_key = NSString::from_str("Content-Type");
    let _: () = msg_send![&*req, setValue: &*header_val, forHTTPHeaderField: &*header_key];
    let body = NSData::with_bytes(bytes);
    let _: () = msg_send![&*req, setHTTPBody: &*body];

    let session = ingest_session();
    let completion = RcBlock::new(
        |_data: *mut NSData, _resp: *mut objc2_foundation::NSURLResponse, _err: *mut NSError| {},
    );
    let task: Retained<AnyObject> = msg_send![
        &**session,
        dataTaskWithRequest: &*req as *const AnyObject as *const NSURLRequest,
        completionHandler: &*completion
    ];
    let _: () = msg_send![&*task, resume];
}

unsafe fn execute_host_command(wk_ptr: *mut AnyObject, cmd: &Value) {
    if wk_ptr.is_null() {
        return;
    }
    let action = cmd.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let run_id = state_lock().read().ok().and_then(|g| g.run_id.clone());
    match action {
        "snapshot" => {
            let tag = cmd
                .get("tag")
                .and_then(|v| v.as_str())
                .unwrap_or("snapshot")
                .to_string();
            let upload_url = cmd
                .get("uploadUrl")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let flush_script = format!(
                "(function(){{ void (globalThis.__forgeaxMobileLab && globalThis.__forgeaxMobileLab.flush({:?})); return 1; }})()",
                tag
            );
            let ns_flush = NSString::from_str(&flush_script);
            let noop = RcBlock::new(|_res: *mut AnyObject, _err: *mut NSError| {});
            let _: () = msg_send![wk_ptr, evaluateJavaScript: &*ns_flush, completionHandler: &*noop];

            let run_id_snap = run_id.clone();
            let snap_block = RcBlock::new(move |image: *mut AnyObject, err: *mut NSError| {
                if !err.is_null() || image.is_null() {
                    let msg = if err.is_null() {
                        "null UIImage".to_string()
                    } else {
                        (*err).localizedDescription().to_string()
                    };
                    emit_host_log(
                        "ios_snapshot_failed",
                        run_id_snap.as_deref(),
                        json!({ "tag": tag, "error": msg }),
                    );
                    return;
                }
                let png_data = UIImagePNGRepresentation(image);
                if png_data.is_null() {
                    emit_host_log(
                        "ios_snapshot_failed",
                        run_id_snap.as_deref(),
                        json!({ "tag": tag, "error": "UIImagePNGRepresentation returned null" }),
                    );
                    return;
                }
                let bytes = (*png_data).as_bytes_unchecked();
                let byte_len = bytes.len();
                if !upload_url.is_empty() && byte_len > 0 {
                    post_binary_png(&upload_url, bytes);
                }
                emit_host_log(
                    "ios_snapshot_captured",
                    run_id_snap.as_deref(),
                    json!({ "tag": tag, "bytes": byte_len }),
                );
            });
            let nil_cfg: *const AnyObject = std::ptr::null();
            let _: () = msg_send![
                wk_ptr,
                takeSnapshotWithConfiguration: nil_cfg,
                completionHandler: &*snap_block
            ];
        }
        "eval" => {
            let tag = cmd
                .get("tag")
                .and_then(|v| v.as_str())
                .unwrap_or("eval")
                .to_string();
            let script = cmd.get("script").and_then(|v| v.as_str()).unwrap_or("");
            if !script.is_empty() {
                let ns_script = NSString::from_str(script);
                let run_id_eval = run_id.clone();
                let eval_block = RcBlock::new(move |res: *mut AnyObject, err: *mut NSError| {
                    if !err.is_null() {
                        let msg = (*err).localizedDescription().to_string();
                        emit_host_log(
                            "ios_eval_error",
                            run_id_eval.as_deref(),
                            json!({ "tag": tag, "error": msg }),
                        );
                    } else {
                        let out = if res.is_null() {
                            Value::Null
                        } else {
                            let desc: Retained<NSString> = msg_send![res, description];
                            Value::String(desc.to_string())
                        };
                        emit_host_log(
                            "ios_eval_done",
                            run_id_eval.as_deref(),
                            json!({ "tag": tag, "result": out }),
                        );
                    }
                });
                let _: () = msg_send![
                    wk_ptr,
                    evaluateJavaScript: &*ns_script,
                    completionHandler: &*eval_block
                ];
            }
        }
        _ => {}
    }
}

unsafe fn start_host_command_poller(wk_ptr: *mut AnyObject, cmd_url: String) {
    use std::sync::atomic::Ordering;
    let wk_addr = wk_ptr as usize;
    let timer_block = RcBlock::new(move |_timer: std::ptr::NonNull<NSTimer>| {
        if POLL_IN_FLIGHT
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let after = LAST_CMD_SEQ.load(Ordering::SeqCst);
        let sep = if cmd_url.contains('?') { '&' } else { '?' };
        let poll_url = format!("{cmd_url}{sep}after={after}");
        let ns_url_str = NSString::from_str(&poll_url);
        let Some(ns_url) = NSURL::URLWithString(&ns_url_str) else {
            POLL_IN_FLIGHT.store(false, Ordering::SeqCst);
            return;
        };
        let req = NSURLRequest::requestWithURL(&ns_url);
        let session = ingest_session();
        let completion = RcBlock::new(
            move |data: *mut NSData,
                  _resp: *mut objc2_foundation::NSURLResponse,
                  err: *mut NSError| {
                POLL_IN_FLIGHT.store(false, Ordering::SeqCst);
                if !err.is_null() || data.is_null() {
                    return;
                }
                let bytes = (*data).as_bytes_unchecked();
                let Ok(parsed) = serde_json::from_slice::<Value>(bytes) else {
                    return;
                };
                let Some(items) = parsed.get("commands").and_then(|v| v.as_array()) else {
                    return;
                };
                if items.is_empty() {
                    return;
                }
                let items_cloned = items.clone();
                // Dispatch execution onto the main queue because WKWebView APIs require main thread.
                let main_queue: *mut AnyObject =
                    msg_send![objc2::class!(NSOperationQueue), mainQueue];
                let op_block = RcBlock::new(move || {
                    for item in &items_cloned {
                        if let Some(seq) = item.get("seq").and_then(|v| v.as_u64()) {
                            let prev = LAST_CMD_SEQ.load(Ordering::SeqCst);
                            if seq <= prev {
                                continue;
                            }
                            LAST_CMD_SEQ.store(seq, Ordering::SeqCst);
                        }
                        execute_host_command(wk_addr as *mut AnyObject, item);
                    }
                });
                let _: () = msg_send![main_queue, addOperationWithBlock: &*op_block];
            },
        );
        let task: Retained<AnyObject> = msg_send![
            &**session,
            dataTaskWithRequest: &*req,
            completionHandler: &*completion
        ];
        let _: () = msg_send![&*task, resume];
    });
    let timer = NSTimer::scheduledTimerWithTimeInterval_repeats_block(0.45, true, &timer_block);
    std::mem::forget(timer);
}

pub fn install<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, cfg: &LaunchConfig, external_url: Option<url::Url>) {
    let run_id = cfg.run_id.clone();
    let cmd_url = cfg.cmd_url.clone();
    let _ = window.with_webview(move |platform_webview| unsafe {
        let wk_ptr = platform_webview.inner() as *mut AnyObject;
        if wk_ptr.is_null() {
            return;
        }

        // Allow inline WebAudio / media without fullscreen modal takeover.
        let configuration: *mut AnyObject = msg_send![wk_ptr, configuration];
        if !configuration.is_null() {
            let _: () = msg_send![configuration, setAllowsInlineMediaPlayback: Bool::YES];
        }

        // Attach host-scoped local-lab TLS trust & diagnostic failure hooks onto WryNavigationDelegate.
        let nav_delegate: *mut AnyObject = msg_send![wk_ptr, navigationDelegate];
        if !nav_delegate.is_null() {
            let cls: *const AnyClass = msg_send![nav_delegate, class];
            if !cls.is_null() {
                let challenge_types = CString::new("v@:@@@?").unwrap();
                let _ = class_addMethod(
                    cls,
                    sel!(webView:didReceiveAuthenticationChallenge:completionHandler:),
                    std::mem::transmute::<
                        extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut NSURLAuthenticationChallenge,
                            *mut Block<
                                dyn Fn(
                                    NSURLSessionAuthChallengeDisposition,
                                    *mut NSURLCredential,
                                ),
                            >,
                        ),
                        Imp,
                    >(wk_did_receive_challenge),
                    challenge_types.as_ptr(),
                );

                let fail_types = CString::new("v@:@@@").unwrap();
                let _ = class_addMethod(
                    cls,
                    sel!(webView:didFailProvisionalNavigation:withError:),
                    std::mem::transmute::<
                        extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut NSError,
                        ),
                        Imp,
                    >(wk_did_fail_provisional),
                    fail_types.as_ptr(),
                );
                let _ = class_addMethod(
                    cls,
                    sel!(webView:didFailNavigation:withError:),
                    std::mem::transmute::<
                        extern "C" fn(
                            *mut AnyObject,
                            Sel,
                            *mut AnyObject,
                            *mut AnyObject,
                            *mut NSError,
                        ),
                        Imp,
                    >(wk_did_fail_navigation),
                    fail_types.as_ptr(),
                );
            }
        }
        // CRITICAL: WKWebView caches delegate respondsToSelector flags inside WebKit::NavigationState
        // at setNavigationDelegate: time. Re-assigning navigationDelegate after class_addMethod forces
        // WebKit to re-query respondsToSelector and activate our TLS & error selectors.
        if !nav_delegate.is_null() {
            let retained_delegate: *mut AnyObject = msg_send![nav_delegate, retain];
            let nil_delegate: *const AnyObject = std::ptr::null();
            let _: () = msg_send![wk_ptr, setNavigationDelegate: nil_delegate];
            let _: () = msg_send![wk_ptr, setNavigationDelegate: retained_delegate];
            let _: () = msg_send![retained_delegate, release];
        }

        let mtm = MainThreadMarker::new_unchecked();
        let device = UIDevice::currentDevice(mtm);
        let system_name = device.systemName().to_string();
        let system_version = device.systemVersion().to_string();
        let model = device.model().to_string();
        let metrics = read_safe_area_and_screen(wk_ptr);

        // Query WKWebView userAgent asynchronously.
        let run_id_ua = run_id.clone();
        let ua_script = NSString::from_str("navigator.userAgent");
        let ua_block = RcBlock::new(move |result: *mut AnyObject, err: *mut NSError| {
            let ua = if !err.is_null() || result.is_null() {
                None
            } else {
                let desc: Retained<NSString> = msg_send![result, description];
                Some(desc.to_string())
            };
            emit_host_log(
                "host_metadata",
                run_id_ua.as_deref(),
                json!({
                    "webviewProvider": "com.apple.WebKit.WKWebView",
                    "systemName": system_name,
                    "systemVersion": system_version,
                    "deviceModel": model,
                    "userAgent": ua,
                    "metrics": metrics,
                }),
            );
        });
        let _: () = msg_send![
            wk_ptr,
            evaluateJavaScript: &*ua_script,
            completionHandler: &*ua_block
        ];

        // Register UIApplication lifecycle observers.
        let center = NSNotificationCenter::defaultCenter();
        let notifications = [
            (
                UIApplicationDidEnterBackgroundNotification,
                "did_enter_background",
            ),
            (
                UIApplicationWillEnterForegroundNotification,
                "will_enter_foreground",
            ),
            (
                UIApplicationDidBecomeActiveNotification,
                "did_become_active",
            ),
            (
                UIApplicationWillResignActiveNotification,
                "will_resign_active",
            ),
            (
                UIApplicationDidReceiveMemoryWarningNotification,
                "memory_warning",
            ),
        ];

        let wk_addr = wk_ptr as usize;
        for (notif_name, label) in notifications {
            let run_id_cb = run_id.clone();
            let label_owned = label.to_string();
            let block = RcBlock::new(move |_notif: std::ptr::NonNull<NSNotification>| {
                let current_metrics = read_safe_area_and_screen(wk_addr as *mut AnyObject);
                emit_host_log(
                    "ios_lifecycle",
                    run_id_cb.as_deref(),
                    json!({
                        "transition": label_owned,
                        "metrics": current_metrics,
                    }),
                );
            });
            let observer = center.addObserverForName_object_queue_usingBlock(
                Some(notif_name),
                None,
                None,
                &block,
            );
            // Keep observer alive for the lifetime of the test shell process.
            std::mem::forget(observer);
        }

        if let Some(poll_endpoint) = cmd_url {
            start_host_command_poller(wk_ptr, poll_endpoint);
        }

        // Navigate to external HTTPS target only AFTER WryNavigationDelegate TLS hook is active.
        if let Some(target) = external_url {
            let ns_str = NSString::from_str(target.as_str());
            if let Some(ns_url) = NSURL::URLWithString(&ns_str) {
                let request = NSURLRequest::requestWithURL(&ns_url);
                let _: *mut AnyObject = msg_send![wk_ptr, loadRequest: &*request];
            }
        }
    });
}
