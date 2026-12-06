use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

const LOGIN_WINDOW: &str = "cloud-login";
const CLOUD_ORIGIN: &str = "https://zhiye.sarainoq.cn";

fn secure_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some()
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

#[tauri::command]
pub async fn cloud_login(app: AppHandle, request_id: String) -> Result<(), String> {
    if request_id.len() != 36
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        return Err("云端拉取请求无效。".into());
    }
    if app.get_webview_window(LOGIN_WINDOW).is_some() {
        return Err("云端登录窗口已打开。".into());
    }
    let site = Url::parse(CLOUD_ORIGIN).expect("fixed cloud origin");
    let pull = site.join("/api/data-safety/pull").expect("fixed pull path");
    let window = WebviewWindowBuilder::new(&app, LOGIN_WINDOW, WebviewUrl::External(site))
        .title("登录织页云端")
        .inner_size(900.0, 720.0)
        .incognito(true)
        .on_navigation(secure_url)
        .on_new_window(|url, _| {
            if secure_url(&url) {
                tauri::webview::NewWindowResponse::Allow
            } else {
                tauri::webview::NewWindowResponse::Deny
            }
        })
        .build()
        .map_err(|_| "无法打开云端登录窗口。".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(180);
        let result = loop {
            if app.get_webview_window(LOGIN_WINDOW).is_none() {
                break Err("已取消云端登录。".into());
            }
            if Instant::now() >= deadline {
                break Err("云端登录超时，请重试。".into());
            }
            if let Ok(cookies) = window.cookies_for_url(pull.clone()) {
                let auth = cookies
                    .iter()
                    .find(|cookie| cookie.name() == "CF_Authorization");
                if let Some(auth) = auth {
                    let mut header = format!("CF_Authorization={}", auth.value());
                    if let Some(binding) =
                        cookies.iter().find(|cookie| cookie.name() == "CF_Binding")
                    {
                        header.push_str("; CF_Binding=");
                        header.push_str(binding.value());
                    }
                    if header.len() > 12_000 || header.bytes().any(|byte| byte.is_ascii_control()) {
                        break Err("云端登录会话无效。".into());
                    }
                    break (|| {
                        let service = app.state::<crate::LocalService>();
                        let mut child = service
                            .child
                            .lock()
                            .map_err(|_| "本地服务暂不可用。".to_string())?;
                        child
                            .as_mut()
                            .ok_or_else(|| "本地服务暂不可用。".to_string())?
                            .write(
                                format!("ZHIYE_CLOUD_SESSION {request_id} {header}\n").as_bytes(),
                            )
                            .map_err(|_| "本地服务暂不可用。".into())
                    })();
                }
            }
            std::thread::sleep(Duration::from_millis(400));
        };
        let _ = window.close();
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
        }
        result
    })
    .await
    .map_err(|_| "云端登录未完成，请重试。".to_string())?
}
