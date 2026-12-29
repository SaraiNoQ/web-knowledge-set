//! Standalone fixture-only read-only sidecar experiment; not installed by Tauri.
use axum::{
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, BufReader};

const CSP: &str = "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'";

struct App {
    db: PathBuf,
    bootstrap: String,
    session: String,
    epoch: String,
    launch_available: AtomicBool,
}

fn token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}
fn equal(candidate: &str, expected: &str) -> bool {
    bool::from(candidate.as_bytes().ct_eq(expected.as_bytes()))
}
fn valid_host(headers: &HeaderMap) -> bool {
    let mut values = headers.get_all("host").iter();
    let Some(host) = values.next().and_then(|v| v.to_str().ok()) else { return false };
    if values.next().is_some() { return false; }
    let (name, port) = host.split_once(':').map_or((host,None), |(name,port)| (name,Some(port)));
    (name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1") &&
        port.is_none_or(|p| !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()) && p.parse::<u16>().is_ok_and(|n| n > 0))
}
fn cookie(headers: &HeaderMap) -> Option<String> {
    // Fail closed on malformed/ambiguous session cookies; generated tokens are URL-safe.
    let mut result = None;
    for h in headers.get_all("cookie").iter() {
        for item in h.to_str().ok()?.split(';') {
            if let Some((key,value)) = item.split_once('=') {
                if key.trim() == "zhiye_session" {
                    if result.is_some() { return None; }
                    result = Some(value.trim().to_owned());
                }
            }
        }
    }
    result
}
fn json_response(status: StatusCode, body: Value, epoch: Option<&str>) -> Response {
    let mut response = Response::builder().status(status)
        .header("content-type","application/json; charset=utf-8")
        .header("cache-control","no-store")
        .header("content-security-policy",CSP)
        .header("referrer-policy","no-referrer")
        .header("x-content-type-options","nosniff")
        .header("x-frame-options","DENY")
        .body(Body::from(body.to_string())).unwrap();
    if let Some(epoch) = epoch {
        response.headers_mut().insert("x-zhiye-data-epoch", HeaderValue::from_str(epoch).unwrap());
    }
    response
}
fn error(status: StatusCode, code: &str, message: &str, epoch: Option<&str>) -> Response {
    json_response(status,json!({"error":{"code":code,"message":message}}),epoch)
}
fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    db.pragma_update(None,"query_only",true)?;
    Ok(db)
}
fn settings(path: &Path, route: &str) -> Result<Value, Box<dyn std::error::Error>> {
    let db = open_db(path)?;
    if route == "/api/settings/desktop-theme" {
        let value: Option<String> = db.query_row("SELECT value FROM app_settings WHERE key = 'desktop-theme'",[],|r| r.get(0)).optional()?;
        return Ok(json!({"theme":if value.as_deref() == Some("\"paper-ink\"") {"paper-ink"} else {"default"}}));
    }
    let row: Option<(String,i64)> = db.query_row("SELECT value, revision FROM app_settings WHERE key = 'onboarding'",[],|r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    let Some((value,revision)) = row else { return Ok(json!({"completed":false,"revision":0})); };
    let value: Value = serde_json::from_str(&value)?;
    let completed = value.get("completed").and_then(Value::as_bool).ok_or("invalid onboarding")?;
    Ok(json!({"completed":completed,"revision":revision}))
}
fn document(path: &Path,id: &str) -> rusqlite::Result<Option<Value>> {
    let db = open_db(path)?;
    let fields = [
        ("id","id"),("kind","kind"),("title","title"),("sourceUrl","source_url"),
        ("finalUrl","final_url"),("canonicalUrl","canonical_url"),("author","author"),
        ("publishedAt","published_at"),("markdown","markdown"),("status","status"),
        ("warning","warning"),("errorCode","error_code"),("errorMessage","error_message"),
        ("captureMode","capture_mode"),("folderId","folder_id"),("archivedAt","archived_at"),
        ("deletedAt","deleted_at"),("createdAt","created_at"),("updatedAt","updated_at"),
        ("sourceNote","source_note")
    ];
    let result = db.query_row("SELECT * FROM documents WHERE id = ?",[id], |row| {
        let mut value = serde_json::Map::new();
        for (key,column) in fields {
            let text: Option<String> = row.get(column)?;
            value.insert(key.to_string(),json!(text));
        }
        value.insert("favorite".into(), json!(row.get::<_,i64>("favorite")? != 0));
        value.insert("revision".into(), json!(row.get::<_,i64>("revision")?));
        Ok(value)
    }).optional()?;
    let Some(mut value) = result else { return Ok(None) };
    let mut tags = db.prepare("SELECT t.name FROM tags t JOIN document_tags dt ON dt.tag_id=t.id WHERE dt.document_id=? ORDER BY lower(t.name),t.name")?;
    let tags = tags.query_map([id], |r| r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut collections = db.prepare("SELECT c.id,c.name FROM collections c JOIN document_collections dc ON dc.collection_id=c.id WHERE dc.document_id=? ORDER BY lower(c.name),c.name")?;
    let collections = collections.query_map([id], |r| Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    value.insert("tags".into(),json!(tags));
    value.insert("collections".into(),json!(collections));
    Ok(Some(Value::Object(value)))
}
async fn handle(State(app): State<Arc<App>>, request: Request) -> Response {
    let headers = request.headers();
    let path = request.uri().path();
    let query = request.uri().query();
    let epoch = path.starts_with("/api/").then_some(app.epoch.as_str());
    if !valid_host(headers) {
        return error(StatusCode::BAD_REQUEST,"INVALID_HOST","Only localhost requests are accepted",None);
    }
    if request.method() == Method::GET && path == "/health" {
        return json_response(StatusCode::OK,json!({"ok":true}),None);
    }
    if request.method() == Method::GET && path == "/launch" {
        let candidate = url::form_urlencoded::parse(query.unwrap_or("").as_bytes()).find(|(k,_)| k == "token").map(|(_,v)|v);
        if candidate.as_deref().is_some_and(|v| equal(v,&app.bootstrap)) &&
            app.launch_available.compare_exchange(true,false,Ordering::AcqRel,Ordering::Acquire).is_ok() {
            return Response::builder().status(StatusCode::FOUND).header("location","/")
                .header("set-cookie",format!("zhiye_session={}; HttpOnly; SameSite=Strict; Path=/",app.session))
                .header("cache-control","no-store").header("referrer-policy","no-referrer").body(Body::empty()).unwrap();
        }
        return Response::builder().status(StatusCode::UNAUTHORIZED).header("content-type","application/json; charset=utf-8")
            .header("cache-control","no-store").body(Body::from(json!({"error":{"code":"UNAUTHORIZED","message":"Invalid launch token"}}).to_string())).unwrap();
    }
    if epoch.is_some() {
        // In this fixture-only process no browser extensions are supported.
        if headers.get("origin").and_then(|v|v.to_str().ok()).is_some_and(|v| v.starts_with("chrome-extension://") || v.starts_with("moz-extension://")) {
            return error(StatusCode::FORBIDDEN,"EXTENSION_SCOPE_REJECTED","Browser extensions may only pair and create clips",epoch);
        }
        if !cookie(headers).is_some_and(|v|equal(&v,&app.session)) {
            return error(StatusCode::UNAUTHORIZED,"UNAUTHORIZED","Authentication required",epoch);
        }
    }
    if request.method() == Method::GET && matches!(path,"/api/settings/desktop-theme" | "/api/settings/onboarding") {
        if path == "/api/settings/onboarding" && query.is_some_and(|q| url::form_urlencoded::parse(q.as_bytes()).next().is_some()) {
            return error(StatusCode::BAD_REQUEST,"INVALID_ONBOARDING","Onboarding does not accept query parameters",epoch);
        }
        let db = app.db.clone();
        let route = path.to_owned();
        // SQLite work is blocking; isolate from async executor. No application DB writes.
        match tokio::task::spawn_blocking(move || settings(&db,&route).map_err(|_| ())).await {
            Ok(Ok(value)) => return json_response(StatusCode::OK,value,epoch),
            _ => return error(StatusCode::INTERNAL_SERVER_ERROR,"INTERNAL_ERROR","Internal server error",epoch),
        }
    }
    if request.method() == Method::GET {
        if let Some(id) = path.strip_prefix("/api/documents/") {
            // Only UUID-shaped identifiers supported in this experiment.
            if !id.is_empty() && !id.contains('/') && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                let db = app.db.clone();
                let id = id.to_owned();
                return match tokio::task::spawn_blocking(move || document(&db,&id)).await {
                    Ok(Ok(Some(value))) => json_response(StatusCode::OK,value,epoch),
                    Ok(Ok(None)) => error(StatusCode::NOT_FOUND,"NOT_FOUND","Document not found",epoch),
                    _ => error(StatusCode::INTERNAL_SERVER_ERROR,"INTERNAL_ERROR","Internal server error",epoch),
                };
            }
        }
    }
    error(StatusCode::NOT_FOUND,"NOT_FOUND", if epoch.is_some() {"API endpoint not found"} else {"Not found"},epoch)
}
#[tokio::main]
async fn main() -> Result<(),Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args_os().collect();
    if args.len() != 3 || args[1] != "--fixture-db" { return Err("usage: zhiye-rust-prototype --fixture-db <disposable fixture directory>".into()); }
    let root = PathBuf::from(&args[2]);
    if !root.is_absolute() || !root.file_name().and_then(|v|v.to_str()).is_some_and(|n| n.starts_with("zhiye-rust-fixture-")) { return Err("explicit disposable fixture root required".into()); }
    if std::fs::symlink_metadata(&root)?.file_type().is_symlink() || std::fs::read_to_string(root.join(".rust-prototype-fixture"))? != "fixture-only\n" { return Err("fixture marker missing".into()); }
    let db = root.join("zhiye.sqlite3");
    if !std::fs::symlink_metadata(&db)?.file_type().is_file() { return Err("regular fixture database required".into()); }
    // No migrations or journal changes. Failed startup remains fail closed.
    let conn = open_db(&db)?;
    let _: i64 = conn.query_row("SELECT COUNT(*) FROM app_settings",[],|r|r.get(0))?;
    drop(conn);
    let app = Arc::new(App {db,bootstrap:token(),session:token(),epoch:uuid::Uuid::new_v4().to_string(),launch_available:AtomicBool::new(true)});
    let listener = tokio::net::TcpListener::bind(("127.0.0.1",0)).await?;
    println!("ZHIYE_READY http://127.0.0.1:{}/launch?token={}",listener.local_addr()?.port(),app.bootstrap);
    axum::serve(listener,Router::new().fallback(handle).with_state(app)).with_graceful_shutdown(async {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await { if line == "ZHIYE_SHUTDOWN" { break; } }
    }).await?;
    Ok(())
}
