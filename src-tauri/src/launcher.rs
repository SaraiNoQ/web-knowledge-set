use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(any(unix, test))]
use std::process::Command;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use tauri_plugin_dialog::{DialogExt, FilePath};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;

// Reject Windows junctions and other reparse points as well as symlinks.
// Migration must not follow a path into data it has not validated.
fn unsafe_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    if metadata.file_attributes() & 0x400 != 0 {
        return true;
    }
    metadata.file_type().is_symlink()
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct LauncherConfig {
    version: u8,
    data_dir: PathBuf,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PendingMigration {
    version: u8,
    source_dir: PathBuf,
    target_dir: PathBuf,
    phase: MigrationPhase,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct LockReservation {
    pid: u32,
    token: String,
}

struct SourceLockReservation {
    path: PathBuf,
    token: String,
}

impl SourceLockReservation {
    fn release(&self) -> Result<(), String> {
        let current = fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<LockReservation>(&bytes).ok());
        if current.as_ref().map(|value| value.token.as_str()) != Some(self.token.as_str()) {
            return Ok(());
        }
        match fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法释放源知识库迁移锁。".to_string()),
        }
    }
}

impl Drop for SourceLockReservation {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum MigrationPhase {
    Copying,
    Ready,
}

const LEGACY_IDENTIFIER: &str = "dev.local.zhiye";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DataDirectoryChoice {
    pub configured: bool,
}

fn launcher_path(app: &AppHandle) -> Result<PathBuf, String> {
    let app_config = app
        .path()
        .app_config_dir()
        .map_err(|_| "无法定位桌面启动配置。".to_string())?;
    let name = app_config
        .file_name()
        .ok_or_else(|| "桌面启动配置路径无效。".to_string())?
        .to_string_lossy();
    Ok(app_config
        .with_file_name(format!("{name}-launcher"))
        .join("launcher.json"))
}

fn legacy_launcher_path(app: &AppHandle) -> Result<PathBuf, String> {
    let app_config = app
        .path()
        .app_config_dir()
        .map_err(|_| "无法定位桌面启动配置。".to_string())?;
    Ok(app_config
        .with_file_name(format!("{LEGACY_IDENTIFIER}-launcher"))
        .join("launcher.json"))
}

fn migration_path(launcher: &Path) -> PathBuf {
    launcher.with_file_name(".migration.json")
}

// The same path spelling must be used for Windows directory and overlap checks;
// std::fs::canonicalize otherwise introduces a verbatim \\?\\ prefix.
fn canonicalize_directory(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(windows)]
    {
        dunce::canonicalize(path)
    }
    #[cfg(not(windows))]
    {
        fs::canonicalize(path)
    }
}

fn validate_directory(path: &Path, must_be_empty: bool) -> Result<PathBuf, String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "所选文件夹无法访问。".to_string())?;
    if unsafe_link(&metadata) || !metadata.is_dir() {
        return Err("请选择真实的本地文件夹。".to_string());
    }
    if must_be_empty
        && fs::read_dir(path)
            .map_err(|_| "所选文件夹无法读取。".to_string())?
            .next()
            .is_some()
    {
        return Err("请选择一个空文件夹。已有知识库请通过完整备份恢复迁移。".to_string());
    }
    canonicalize_directory(path).map_err(|_| "所选文件夹无法解析。".to_string())
}

fn companion_paths(data_dir: &Path) -> Vec<PathBuf> {
    let Some(name) = data_dir.file_name() else {
        return Vec::new();
    };
    let name = name.to_string_lossy();
    vec![
        data_dir.with_file_name(format!("{name}-backups")),
        data_dir.with_file_name(format!("{name}-diagnostics")),
        data_dir.with_file_name(format!(".{name}.zhiye.lock")),
    ]
}

fn related_paths(data_dir: &Path) -> Vec<PathBuf> {
    let mut paths = vec![data_dir.to_path_buf()];
    paths.extend(companion_paths(data_dir));
    paths
}

fn storage_paths(data_dir: &Path) -> Vec<PathBuf> {
    let companions = companion_paths(data_dir);
    if companions.len() < 2 {
        return vec![data_dir.to_path_buf()];
    }
    vec![
        data_dir.to_path_buf(),
        companions[0].clone(),
        companions[1].clone(),
    ]
}

fn overlaps(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        // Conservatively compare normalized Windows path components ignoring case.
        // This is intentional even on optional case-sensitive NTFS directories.
        let left = PathBuf::from(left.to_string_lossy().to_lowercase());
        let right = PathBuf::from(right.to_string_lossy().to_lowercase());
        left.starts_with(&right) || right.starts_with(&left)
    }
    #[cfg(not(windows))]
    {
        left.starts_with(right) || right.starts_with(left)
    }
}

#[derive(Clone, Copy)]
struct DataState {
    data: bool,
    companions: bool,
}

fn directory_has_entries(path: &Path) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("无法检查旧版或正式数据目录。".to_string()),
    };
    if unsafe_link(&metadata) || !metadata.is_dir() {
        return Err("旧版或正式数据路径不安全。".to_string());
    }
    fs::read_dir(path)
        .map_err(|_| "无法读取旧版或正式数据目录。".to_string())?
        .next()
        .transpose()
        .map(|entry| entry.is_some())
        .map_err(|_| "无法读取旧版或正式数据目录。".to_string())
}

fn regular_file_exists(path: &Path) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("无法检查旧版或正式数据锁。".to_string()),
    };
    if unsafe_link(&metadata) || !metadata.is_file() {
        return Err("旧版或正式数据锁路径不安全。".to_string());
    }
    Ok(true)
}

fn data_state(data_dir: &Path) -> Result<DataState, String> {
    let companions = companion_paths(data_dir);
    if companions.len() != 3 {
        return Err("数据目录路径无效。".to_string());
    }
    let backups = directory_has_entries(&companions[0])?;
    let diagnostics = directory_has_entries(&companions[1])?;
    let lock = regular_file_exists(&companions[2])?;
    Ok(DataState {
        data: directory_has_entries(data_dir)?,
        companions: backups || diagnostics || lock,
    })
}

fn process_exists(pid: u32) -> bool {
    #[cfg(unix)]
    {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(true)
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

        // Use native process handles: tasklist output and error messages depend
        // on the installed Windows language and do not reliably identify stale PIDs.
        // SYNCHRONIZE only permits observing termination; no elevated rights needed.
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const ERROR_INVALID_PARAMETER: i32 = 87;
        const WAIT_OBJECT_0: u32 = 0;
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
            fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        }

        // PID 0 is reserved; a malformed lock must not establish an absent owner.
        if pid == 0 {
            return true;
        }
        // SAFETY: OpenProcess takes only primitive values. The returned handle is
        // either null or transferable to OwnedHandle for automatic CloseHandle.
        let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            // Access denied or any unexpected OS error must retain the lock.
            return std::io::Error::last_os_error().raw_os_error() != Some(ERROR_INVALID_PARAMETER);
        }
        // SAFETY: OpenProcess transferred ownership of this valid process handle.
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        // SAFETY: The process handle remains live throughout this zero-time wait.
        // Only a signaled process is proven terminated; WAIT_FAILED is occupied.
        unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) != WAIT_OBJECT_0 }
    }
}

fn clear_or_reject_source_lock(data_dir: &Path) -> Result<(), String> {
    let companions = companion_paths(data_dir);
    let lock = companions
        .get(2)
        .ok_or_else(|| "数据目录路径无效。".to_string())?;
    let metadata = match fs::symlink_metadata(lock) {
        Ok(value) => Some(value),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err("无法确认源知识库是否仍被占用。".to_string()),
    };
    if let Some(metadata) = metadata {
        if unsafe_link(&metadata) || !metadata.is_file() || metadata.len() > 4 * 1024 {
            return Err("源知识库迁移锁不安全或已损坏。".to_string());
        }
        let lock_value = serde_json::from_slice::<LockReservation>(
            &fs::read(lock).map_err(|_| "无法读取源知识库迁移锁。".to_string())?,
        )
        .map_err(|_| "无法解析源知识库迁移锁。".to_string())?;
        if process_exists(lock_value.pid) {
            return Err(
                "源知识库仍被其他进程占用，请关闭其他织页或本地 Web 服务后重试。".to_string(),
            );
        }
        fs::remove_file(lock).map_err(|_| "无法清理已退出进程的源知识库迁移锁。".to_string())?;
    }
    Ok(())
}

fn reserve_source_lock(data_dir: &Path) -> Result<SourceLockReservation, String> {
    clear_or_reject_source_lock(data_dir)?;
    let path = companion_paths(data_dir)
        .get(2)
        .ok_or_else(|| "数据目录路径无效。".to_string())?
        .to_path_buf();
    let token = Uuid::new_v4().to_string();
    let bytes = serde_json::to_vec(&LockReservation {
        pid: std::process::id(),
        token: token.clone(),
    })
    .map_err(|_| "无法生成源知识库迁移锁。".to_string())?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&path).map_err(|_| {
        "源知识库仍被其他进程占用，请关闭其他织页或本地 Web 服务后重试。".to_string()
    })?;
    if file
        .write_all(&bytes)
        .and_then(|_| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err("无法保存源知识库迁移锁。".to_string());
    }
    Ok(SourceLockReservation { path, token })
}

fn ensure_complete_state(state: DataState) -> Result<(), String> {
    if !state.data && state.companions {
        return Err(
            "检测到没有主数据库的旧版或正式备份、诊断或锁文件；已停止启动以避免打开空知识库。"
                .to_string(),
        );
    }
    Ok(())
}

fn same_location(left: &Path, right: &Path) -> bool {
    canonicalize_directory(left).unwrap_or_else(|_| left.to_path_buf())
        == canonicalize_directory(right).unwrap_or_else(|_| right.to_path_buf())
}

fn validate_migration_target(
    target: &Path,
    default: &Path,
    launcher: &Path,
    legacy_launcher: &Path,
) -> Result<(), String> {
    if same_location(target, default) {
        return Ok(());
    }
    let launcher_root = launcher
        .parent()
        .ok_or_else(|| "桌面启动配置路径无效。".to_string())
        .map(|path| canonicalize_directory(path).unwrap_or_else(|_| path.to_path_buf()))?;
    let legacy_launcher_root = legacy_launcher
        .parent()
        .ok_or_else(|| "旧版桌面启动配置路径无效。".to_string())
        .map(|path| canonicalize_directory(path).unwrap_or_else(|_| path.to_path_buf()))?;
    let candidate = related_paths(target);
    let canonical_default =
        canonicalize_directory(default).unwrap_or_else(|_| default.to_path_buf());
    let protected = related_paths(&canonical_default);
    if candidate
        .iter()
        .any(|left| protected.iter().any(|right| overlaps(left, right)))
        || candidate
            .iter()
            .any(|path| overlaps(path, &launcher_root) || overlaps(path, &legacy_launcher_root))
    {
        return Err("旧版数据目录与正式数据或启动配置目录冲突。".to_string());
    }
    Ok(())
}

fn validate_change_target(
    target: &Path,
    current: &Path,
    default: &Path,
    launcher: &Path,
    legacy_launcher: &Path,
) -> Result<(), String> {
    if same_location(target, current) || same_location(target, default) {
        return Err("请选择不同于当前数据目录的文件夹。".to_string());
    }
    let launcher_root = launcher
        .parent()
        .ok_or_else(|| "桌面启动配置路径无效。".to_string())
        .map(|path| canonicalize_directory(path).unwrap_or_else(|_| path.to_path_buf()))?;
    let legacy_launcher_root = legacy_launcher
        .parent()
        .ok_or_else(|| "旧版桌面启动配置路径无效。".to_string())
        .map(|path| canonicalize_directory(path).unwrap_or_else(|_| path.to_path_buf()))?;
    let candidate = related_paths(target);
    let canonical_default =
        canonicalize_directory(default).unwrap_or_else(|_| default.to_path_buf());
    let canonical_current =
        canonicalize_directory(current).unwrap_or_else(|_| current.to_path_buf());
    let mut protected = related_paths(&canonical_default);
    protected.extend(related_paths(&canonical_current));
    if candidate
        .iter()
        .any(|left| protected.iter().any(|right| overlaps(left, right)))
        || candidate
            .iter()
            .any(|path| overlaps(path, &launcher_root) || overlaps(path, &legacy_launcher_root))
    {
        return Err("所选文件夹不能位于当前数据、备份或启动配置目录内。".to_string());
    }
    Ok(())
}

fn read_launcher(path: &Path) -> Result<Option<PathBuf>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("桌面启动配置无法读取。".to_string()),
    };
    if unsafe_link(&metadata) || !metadata.is_file() || metadata.len() > 16 * 1024 {
        return Err("桌面启动配置不安全或已损坏。".to_string());
    }
    let value: LauncherConfig =
        serde_json::from_slice(&fs::read(path).map_err(|_| "桌面启动配置无法读取。".to_string())?)
            .map_err(|_| "桌面启动配置已损坏。".to_string())?;
    if value.version != 1 || !value.data_dir.is_absolute() {
        return Err("桌面启动配置版本或路径无效。".to_string());
    }
    validate_directory(&value.data_dir, false).map(Some)
}

fn sync_parent(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        File::open(path).and_then(|directory| directory.sync_all())
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

fn write_json_file<T: Serialize>(path: &Path, value: &T, replace: bool) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if unsafe_link(&metadata) || !metadata.is_file() => {
            return Err("桌面启动配置路径不安全。".to_string());
        }
        Ok(_) if !replace => {
            return Err("桌面数据目录已经配置；已有知识库请通过完整备份恢复迁移。".to_string());
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err("桌面启动配置路径无法访问。".to_string());
        }
        _ => {}
    }
    let parent = path
        .parent()
        .ok_or_else(|| "桌面启动配置路径无效。".to_string())?;
    if parent.exists() {
        let metadata =
            fs::symlink_metadata(parent).map_err(|_| "桌面启动配置目录无法访问。".to_string())?;
        if unsafe_link(&metadata) || !metadata.is_dir() {
            return Err("桌面启动配置目录不安全。".to_string());
        }
    } else {
        fs::create_dir_all(parent).map_err(|_| "无法创建桌面启动配置目录。".to_string())?;
    }
    #[cfg(unix)]
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
        .map_err(|_| "无法保护桌面启动配置目录。".to_string())?;

    let temporary = parent.join(format!(".launcher-{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec(value).map_err(|_| "无法生成桌面启动配置。".to_string())?;
    let result = (|| -> Result<(), String> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options
            .open(&temporary)
            .map_err(|_| "无法创建桌面启动配置。".to_string())?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "无法保存桌面启动配置。".to_string())?;
        // Close before publishing on Windows; no open writer is needed after sync.
        drop(file);
        if replace {
            fs::rename(&temporary, path).map_err(|_| "无法发布桌面启动配置。".to_string())?;
        } else {
            fs::hard_link(&temporary, path).map_err(|_| "无法发布桌面启动配置。".to_string())?;
            if fs::remove_file(&temporary).is_err() {
                let _ = fs::remove_file(path);
                return Err("无法完成桌面启动配置。".to_string());
            }
        }
        if sync_parent(parent).is_err() {
            if !replace {
                let _ = fs::remove_file(path);
            }
            return Err("无法同步桌面启动配置。".to_string());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn write_launcher(path: &Path, data_dir: &Path) -> Result<(), String> {
    write_json_file(
        path,
        &LauncherConfig {
            version: 1,
            data_dir: data_dir.to_path_buf(),
        },
        false,
    )
}

fn replace_launcher(path: &Path, data_dir: &Path) -> Result<(), String> {
    write_json_file(
        path,
        &LauncherConfig {
            version: 1,
            data_dir: data_dir.to_path_buf(),
        },
        true,
    )
}

fn read_pending_migration(path: &Path) -> Result<Option<PendingMigration>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("数据目录迁移状态无法读取。".to_string()),
    };
    if unsafe_link(&metadata) || !metadata.is_file() || metadata.len() > 16 * 1024 {
        return Err("数据目录迁移状态不安全或已损坏。".to_string());
    }
    let value = serde_json::from_slice(
        &fs::read(path).map_err(|_| "数据目录迁移状态无法读取。".to_string())?,
    )
    .map_err(|_| "数据目录迁移状态已损坏。".to_string())?;
    Ok(Some(value))
}

fn write_pending_migration(path: &Path, migration: &PendingMigration) -> Result<(), String> {
    write_json_file(path, migration, true)
}

fn clear_pending_migration(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => {
            if let Some(parent) = path.parent() {
                sync_parent(parent).map_err(|_| "无法同步数据目录迁移状态。".to_string())?;
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法清理数据目录迁移状态。".to_string()),
    }
}

fn files_equal(left: &Path, right: &Path) -> Result<bool, String> {
    let mut left_file = File::open(left).map_err(|_| "无法校验迁移后的数据文件。".to_string())?;
    let mut right_file = File::open(right).map_err(|_| "无法校验迁移后的数据文件。".to_string())?;
    let mut left_buffer = [0_u8; 64 * 1024];
    let mut right_buffer = [0_u8; 64 * 1024];
    loop {
        let left_read = left_file
            .read(&mut left_buffer)
            .map_err(|_| "无法读取迁移源文件。".to_string())?;
        let right_read = right_file
            .read(&mut right_buffer)
            .map_err(|_| "无法读取迁移目标文件。".to_string())?;
        if left_read != right_read || left_buffer[..left_read] != right_buffer[..right_read] {
            return Ok(false);
        }
        if left_read == 0 {
            return Ok(true);
        }
    }
}

// Open the staged file for writing, not for reading after fs::copy.
// Windows FlushFileBuffers (File::sync_all) requires GENERIC_WRITE.
// Create the new file with the destination's inherited permissions so a read-only
// source cannot make a staged Windows file unflushable or prevent recovery cleanup.
fn copy_regular_file(source: &Path, target: &Path, metadata: &fs::Metadata) -> Result<(), String> {
    let mut input = File::open(source).map_err(|_| "无法读取迁移源文件。".to_string())?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)
        .map_err(|_| "无法创建迁移目标文件。".to_string())?;
    std::io::copy(&mut input, &mut output).map_err(|_| "无法复制知识库文件。".to_string())?;
    output
        .sync_all()
        .map_err(|error| format!("无法持久化迁移文件：{error}"))?;
    drop(output);
    if !files_equal(source, target)? {
        return Err("迁移后的知识库文件校验不一致。".to_string());
    }
    #[cfg(unix)]
    fs::set_permissions(target, metadata.permissions())
        .map_err(|_| "无法保存迁移文件权限。".to_string())?;
    #[cfg(not(unix))]
    let _ = metadata;
    Ok(())
}

fn copy_tree(source: &Path, target: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(source).map_err(|_| "无法读取迁移源目录。".to_string())?;
    if unsafe_link(&metadata) || !metadata.is_dir() {
        return Err("知识库中包含不安全的迁移路径。".to_string());
    }
    fs::create_dir_all(target).map_err(|_| "无法创建迁移目标目录。".to_string())?;
    for entry in fs::read_dir(source).map_err(|_| "无法读取迁移源目录。".to_string())? {
        let entry = entry.map_err(|_| "无法读取迁移源目录。".to_string())?;
        let source_entry = entry.path();
        let target_entry = target.join(entry.file_name());
        let entry_metadata = fs::symlink_metadata(&source_entry)
            .map_err(|_| "无法读取知识库中的迁移条目。".to_string())?;
        if unsafe_link(&entry_metadata) {
            return Err("知识库中包含不安全的符号链接，已停止迁移。".to_string());
        }
        if entry_metadata.is_dir() {
            copy_tree(&source_entry, &target_entry)?;
        } else if entry_metadata.is_file() {
            copy_regular_file(&source_entry, &target_entry, &entry_metadata)?;
        } else {
            return Err("知识库中包含不支持的迁移条目。".to_string());
        }
    }
    #[cfg(unix)]
    fs::set_permissions(target, metadata.permissions())
        .map_err(|_| "无法保存迁移目录权限。".to_string())?;
    Ok(())
}

fn copy_path(source: &Path, target: &Path) -> Result<bool, String> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("无法读取迁移源路径。".to_string()),
    };
    if unsafe_link(&metadata) {
        return Err("知识库中包含不安全的符号链接，已停止迁移。".to_string());
    }
    if metadata.is_dir() {
        copy_tree(source, target)?;
    } else if metadata.is_file() {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| "无法创建迁移目标目录。".to_string())?;
        }
        copy_regular_file(source, target, &metadata)?;
    } else {
        return Err("知识库中包含不支持的迁移条目。".to_string());
    }
    Ok(true)
}

// Old v1.2.0 fs::copy staging may carry the Windows read-only attribute.
// Never clear source permissions: this walks only disposable staging or a
// target already verified as a subset of its source by reset_partial_target.
#[cfg(windows)]
fn clear_staged_readonly_files(path: &Path) -> Result<(), String> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| "无法读取待清理的数据路径。".to_string())?;
    if unsafe_link(&metadata) {
        return Err("待清理的数据路径包含符号链接。".to_string());
    }
    if metadata.is_dir() {
        for entry in fs::read_dir(path).map_err(|_| "无法读取待清理的数据目录。".to_string())?
        {
            let entry = entry.map_err(|_| "无法读取待清理的数据目录。".to_string())?;
            clear_staged_readonly_files(&entry.path())?;
        }
    } else if metadata.is_file() && metadata.permissions().readonly() {
        let mut permissions = metadata.permissions();
        permissions.set_readonly(false);
        fs::set_permissions(path, permissions)
            .map_err(|_| "无法清除迁移暂存文件的只读属性。".to_string())?;
    }
    Ok(())
}

fn remove_path(path: &Path) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("无法读取待清理的数据目录。".to_string()),
    };
    if unsafe_link(&metadata) {
        return Err("待清理的数据路径包含符号链接。".to_string());
    }
    if metadata.is_dir() {
        #[cfg(windows)]
        clear_staged_readonly_files(path)?;
        fs::remove_dir_all(path).map_err(|_| "无法清理旧知识库目录。".to_string())?;
    } else if metadata.is_file() {
        #[cfg(windows)]
        clear_staged_readonly_files(path)?;
        fs::remove_file(path).map_err(|_| "无法清理旧知识库文件。".to_string())?;
    } else {
        return Err("待清理的数据路径类型不受支持。".to_string());
    }
    Ok(())
}

fn migration_staging_path(path: &Path, id: &str) -> Result<PathBuf, String> {
    let name = path
        .file_name()
        .ok_or_else(|| "迁移路径无效。".to_string())?
        .to_string_lossy();
    Ok(path.with_file_name(format!(".{name}-zhiye-migration-{id}")))
}

fn pending_target_directory(path: &Path) -> Result<PathBuf, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if unsafe_link(&metadata) || !metadata.is_dir() {
                return Err("迁移目标路径不安全。".to_string());
            }
            canonicalize_directory(path).map_err(|_| "迁移目标目录无法解析。".to_string())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path
                .parent()
                .ok_or_else(|| "迁移目标路径无效。".to_string())?;
            let metadata = fs::symlink_metadata(parent)
                .map_err(|_| "迁移目标目录的父目录无法访问。".to_string())?;
            if unsafe_link(&metadata) || !metadata.is_dir() {
                return Err("迁移目标目录的父路径不安全。".to_string());
            }
            let parent = canonicalize_directory(parent)
                .map_err(|_| "迁移目标目录的父路径无法解析。".to_string())?;
            let name = path
                .file_name()
                .ok_or_else(|| "迁移目标路径无效。".to_string())?;
            Ok(parent.join(name))
        }
        Err(_) => Err("迁移目标目录无法访问。".to_string()),
    }
}

fn tree_is_subset(source: &Path, target: &Path) -> Result<bool, String> {
    let source_metadata =
        fs::symlink_metadata(source).map_err(|_| "迁移源路径无法访问。".to_string())?;
    let target_metadata =
        fs::symlink_metadata(target).map_err(|_| "迁移目标路径无法访问。".to_string())?;
    if unsafe_link(&source_metadata) || unsafe_link(&target_metadata) {
        return Ok(false);
    }
    if source_metadata.is_dir() && target_metadata.is_dir() {
        for entry in fs::read_dir(target).map_err(|_| "无法读取迁移目标目录。".to_string())?
        {
            let entry = entry.map_err(|_| "无法读取迁移目标目录。".to_string())?;
            if !tree_is_subset(&source.join(entry.file_name()), &entry.path())? {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    if source_metadata.is_file() && target_metadata.is_file() {
        return files_equal(source, target);
    }
    Ok(false)
}

fn cleanup_migration_staging(target: &Path) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "迁移目标路径无效。".to_string())?;
    let name = target
        .file_name()
        .ok_or_else(|| "迁移目标路径无效。".to_string())?
        .to_string_lossy();
    let prefix = format!(".{name}-zhiye-migration-");
    let entries = match fs::read_dir(parent) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("无法读取迁移目标父目录。".to_string()),
    };
    for entry in entries {
        let entry = entry.map_err(|_| "无法读取迁移目标父目录。".to_string())?;
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            remove_path(&entry.path())?;
        }
    }
    Ok(())
}

fn reset_partial_target(source: &Path, target: &Path) -> Result<(), String> {
    for (source_path, target_path) in storage_paths(source)
        .iter()
        .zip(storage_paths(target).iter())
    {
        let target_exists = fs::symlink_metadata(target_path).is_ok();
        if !target_exists {
            continue;
        }
        let source_exists = fs::symlink_metadata(source_path).is_ok();
        if !source_exists || !tree_is_subset(source_path, target_path)? {
            return Err("迁移目标包含无法确认来源的数据，已停止启动以保护数据。".to_string());
        }
        remove_path(target_path)?;
    }
    for target_path in storage_paths(target) {
        cleanup_migration_staging(&target_path)?;
    }
    if fs::symlink_metadata(target).is_err() {
        fs::create_dir_all(target).map_err(|_| "无法重建迁移目标目录。".to_string())?;
    }
    Ok(())
}

fn copy_and_promote_bundle(source: &Path, target: &Path) -> Result<(), String> {
    let source_paths = storage_paths(source);
    let target_paths = storage_paths(target);
    let id = Uuid::new_v4().to_string();
    let mut staged = Vec::new();
    for (source_path, target_path) in source_paths.iter().zip(target_paths.iter()) {
        let staging_path = migration_staging_path(target_path, &id)?;
        match copy_path(source_path, &staging_path) {
            Ok(false) => continue,
            Ok(true) => staged.push((staging_path, target_path.to_path_buf())),
            Err(error) => {
                let _ = remove_path(&staging_path);
                for (path, _) in &staged {
                    let _ = remove_path(path);
                }
                return Err(error);
            }
        }
    }
    let mut promoted: Vec<PathBuf> = Vec::new();
    for (staging, target_path) in &staged {
        let target_metadata = fs::symlink_metadata(target_path);
        if let Ok(metadata) = target_metadata {
            if unsafe_link(&metadata)
                || !metadata.is_dir()
                || fs::read_dir(target_path)
                    .map_err(|_| "无法读取迁移目标目录。".to_string())?
                    .next()
                    .is_some()
            {
                for (path, _) in &staged {
                    let _ = remove_path(path);
                }
                return Err("迁移目标目录必须为空。".to_string());
            }
            fs::remove_dir(target_path).map_err(|_| "无法准备迁移目标目录。".to_string())?;
        }
        if let Err(error) = fs::rename(staging, target_path) {
            for path in &promoted {
                let _ = remove_path(path);
            }
            let _ = fs::create_dir(target);
            for (path, _) in &staged {
                let _ = remove_path(path);
            }
            return Err(format!("无法发布迁移后的知识库：{error}"));
        }
        promoted.push(target_path.to_path_buf());
    }
    Ok(())
}

fn apply_pending_migration(
    launcher: &Path,
    legacy_launcher: &Path,
    default: &Path,
) -> Result<(), String> {
    let marker = migration_path(launcher);
    let Some(mut migration) = read_pending_migration(&marker)? else {
        return Ok(());
    };
    if migration.version != 1
        || !migration.source_dir.is_absolute()
        || !migration.target_dir.is_absolute()
    {
        return Err("数据目录迁移状态版本或路径无效。".to_string());
    }
    let current = if let Some(configured) = read_launcher(launcher)? {
        configured
    } else if let Some(configured) = read_launcher(legacy_launcher)? {
        configured
    } else {
        default.to_path_buf()
    };
    let mut source_lock = None;
    if migration.phase == MigrationPhase::Copying {
        if !same_location(&current, &migration.source_dir) {
            return Err("数据目录迁移源与当前启动配置不一致。".to_string());
        }
        let source = validate_directory(&migration.source_dir, false)?;
        let target = pending_target_directory(&migration.target_dir)?;
        validate_change_target(&target, &source, default, launcher, legacy_launcher)?;
        source_lock = Some(reserve_source_lock(&source)?);
        reset_partial_target(&source, &target)?;
        let target = validate_directory(&target, true)?;
        ensure_complete_state(data_state(&source)?)?;
        copy_and_promote_bundle(&source, &target)?;
        migration.phase = MigrationPhase::Ready;
        // A marker replacement may succeed before a subsequent directory sync
        // fails. Keep the fully copied bundle: Copying can retry it, and Ready
        // must never point at a target we just removed.
        write_pending_migration(&marker, &migration)?;
    }

    let source = match fs::symlink_metadata(&migration.source_dir) {
        Ok(_) => validate_directory(&migration.source_dir, false)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => migration.source_dir.clone(),
        Err(_) => return Err("迁移源目录无法访问。".to_string()),
    };
    let target = validate_directory(&migration.target_dir, false)?;
    if !directory_has_entries(&target)? {
        return Err("迁移目标目录不完整，已停止启动以保护数据。".to_string());
    }
    ensure_complete_state(data_state(&target)?)?;
    let source_lock_path = companion_paths(&source)
        .get(2)
        .map(|path| fs::symlink_metadata(path).is_ok())
        .unwrap_or(false);
    if (source.exists() || source_lock_path) && source_lock.is_none() {
        source_lock = Some(reserve_source_lock(&source)?);
    }
    if !same_location(&current, &target) {
        if !same_location(&current, &source) {
            return Err("数据目录迁移状态与启动配置不一致。".to_string());
        }
        // Ready must identify a complete verified copy before switching. Do not
        // compare after the launcher already points to target (it is authoritative).
        if source.exists() {
            for (source_path, target_path) in storage_paths(&source)
                .iter()
                .zip(storage_paths(&target).iter())
            {
                let source_exists = fs::symlink_metadata(source_path).is_ok();
                let target_exists = fs::symlink_metadata(target_path).is_ok();
                if source_exists != target_exists
                    || (source_exists
                        && (!tree_is_subset(source_path, target_path)?
                            || !tree_is_subset(target_path, source_path)?))
                {
                    return Err("迁移目标目录不完整，已停止启动以保护数据。".to_string());
                }
            }
        }
        replace_launcher(launcher, &target)?;
    }
    clear_pending_migration(&marker)?;
    if let Some(reservation) = source_lock {
        reservation.release()?;
    }
    Ok(())
}

fn resolve_data_directory(
    launcher: &Path,
    legacy_launcher: &Path,
    default: &Path,
    legacy_default: &Path,
) -> Result<PathBuf, String> {
    apply_pending_migration(launcher, legacy_launcher, default)?;
    if let Some(configured) = read_launcher(launcher)? {
        return Ok(configured);
    }

    if let Some(configured) = read_launcher(legacy_launcher)? {
        ensure_complete_state(data_state(&configured)?)?;
        let current = data_state(default)?;
        ensure_complete_state(current)?;
        if current.data && !same_location(&configured, default) {
            return Err(
                "同时检测到旧版与正式知识库；已停止启动，请先用完整留档合并数据。".to_string(),
            );
        }
        validate_migration_target(&configured, default, launcher, legacy_launcher)?;
        write_launcher(launcher, &configured)?;
        return Ok(configured);
    }

    let current = data_state(default)?;
    let legacy = data_state(legacy_default)?;
    ensure_complete_state(current)?;
    ensure_complete_state(legacy)?;
    match (current.data, legacy.data) {
        (true, true) => {
            Err("同时检测到旧版与正式知识库；已停止启动，请先用完整留档合并数据。".to_string())
        }
        (false, true) => {
            let legacy_default = validate_directory(legacy_default, false)?;
            validate_migration_target(&legacy_default, default, launcher, legacy_launcher)?;
            write_launcher(launcher, &legacy_default)?;
            Ok(legacy_default)
        }
        _ => Ok(default.to_path_buf()),
    }
}

pub fn data_directory(app: &AppHandle, default: PathBuf) -> Result<PathBuf, String> {
    let legacy_default = default.with_file_name(LEGACY_IDENTIFIER);
    let launcher = launcher_path(app)?;
    let legacy_launcher = legacy_launcher_path(app)?;
    let resolved = resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default)?;
    if launcher.exists() || !same_location(&resolved, &default) || data_state(&default)?.data {
        return Ok(resolved);
    }
    let candidate = std::env::current_exe().ok().and_then(|path| {
        // Never put user data inside a signed macOS bundle, /usr/bin, or an
        // application resource directory. Protected installs use AppData.
        #[cfg(target_os = "macos")]
        let parent = path
            .ancestors()
            .find(|part| part.extension().is_some_and(|ext| ext == "app"))?
            .parent()?;
        #[cfg(not(target_os = "macos"))]
        let parent = path.parent()?;
        #[cfg(target_os = "linux")]
        if parent.starts_with("/usr") || parent.starts_with("/bin") || parent.starts_with("/opt") {
            return None;
        }
        let candidate = parent.join("DATA");
        if candidate.exists() || companion_paths(&candidate).iter().any(|path| path.exists()) {
            return None; // Never adopt a foreign/unknown directory implicitly.
        }
        if validate_migration_target(&candidate, &default, &launcher, &legacy_launcher).is_err() {
            return None;
        }
        fs::create_dir(&candidate).ok()?;
        let verified = match validate_directory(&candidate, true) {
            Ok(path) => path,
            Err(_) => {
                let _ = fs::remove_dir(&candidate);
                return None;
            }
        };
        if write_launcher(&launcher, &verified).is_err() {
            let _ = fs::remove_dir(&candidate);
            return None;
        }
        Some(verified)
    });
    Ok(candidate.unwrap_or(resolved))
}

#[tauri::command]
pub fn get_data_directory(app: AppHandle) -> Result<String, String> {
    let default = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位默认数据目录。".to_string())?;
    data_directory(&app, default).map(|path| path.to_string_lossy().into_owned())
}

fn pick_empty_directory(app: &AppHandle) -> Result<Option<PathBuf>, String> {
    let Some(selected) = app
        .dialog()
        .file()
        .set_title("选择织页知识库的空文件夹")
        .blocking_pick_folder()
    else {
        return Ok(None);
    };
    let FilePath::Path(path) = selected else {
        return Err("请选择本机文件夹。".to_string());
    };
    validate_directory(&path, true).map(Some)
}

pub fn stage_data_directory_change(app: &AppHandle) -> Result<DataDirectoryChoice, String> {
    let Some(data_dir) = pick_empty_directory(app)? else {
        return Ok(DataDirectoryChoice { configured: false });
    };
    let default = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法定位默认数据目录。".to_string())?;
    let launcher = launcher_path(app)?;
    let legacy_launcher = legacy_launcher_path(app)?;
    let marker = migration_path(&launcher);
    if marker.exists() {
        return Err("已有数据目录迁移正在等待安全重启。".to_string());
    }
    let current = if let Some(configured) = read_launcher(&launcher)? {
        configured
    } else if let Some(configured) = read_launcher(&legacy_launcher)? {
        configured
    } else {
        default.clone()
    };
    validate_change_target(&data_dir, &current, &default, &launcher, &legacy_launcher)?;
    if companion_paths(&data_dir)
        .iter()
        .any(|path| fs::symlink_metadata(path).is_ok())
    {
        return Err("所选文件夹不能位于当前数据、备份或启动配置目录内。".to_string());
    }
    ensure_complete_state(data_state(&current)?)?;
    write_pending_migration(
        &marker,
        &PendingMigration {
            version: 1,
            source_dir: current,
            target_dir: data_dir,
            phase: MigrationPhase::Copying,
        },
    )?;
    Ok(DataDirectoryChoice { configured: true })
}

pub fn cancel_staged_data_directory_change(app: &AppHandle) -> Result<(), String> {
    clear_pending_migration(&migration_path(&launcher_path(app)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temporary_root() -> PathBuf {
        let path = std::env::temp_dir().join(format!("zhiye-launcher-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn launcher_config_round_trips_and_rejects_bad_or_nonempty_directories() {
        let root = temporary_root();
        let config = root.join("config/launcher.json");
        let selected = root.join("selected");
        fs::create_dir(&selected).unwrap();
        let canonical = validate_directory(&selected, true).unwrap();
        write_launcher(&config, &canonical).unwrap();
        assert_eq!(read_launcher(&config).unwrap(), Some(canonical));
        assert!(write_launcher(&config, &selected).is_err());
        assert!(!fs::read_dir(config.parent().unwrap())
            .unwrap()
            .any(|entry| entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".launcher-")));

        fs::write(selected.join("existing.txt"), "occupied").unwrap();
        assert!(validate_directory(&selected, true).is_err());
        assert!(overlaps(&selected.join("nested"), &selected));
        #[cfg(windows)]
        assert!(overlaps(&root.join("SELECTED/nested"), &selected));
        assert!(!overlaps(&root.join("other"), &selected));
        let candidate = root.join("archive");
        let old_data = root.join("archive-backups");
        assert!(related_paths(&candidate).iter().any(|left| {
            related_paths(&old_data)
                .iter()
                .any(|right| overlaps(left, right))
        }));
        fs::write(&config, br#"{"version":2,"data_dir":"relative"}"#).unwrap();
        assert!(read_launcher(&config).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn formal_identity_reuses_one_legacy_library_and_rejects_ambiguous_state() {
        let root = temporary_root();
        let launcher = root.join("io.github.sarainoq.zhiye-launcher/launcher.json");
        let legacy_launcher = root.join("dev.local.zhiye-launcher/launcher.json");
        let default = root.join("io.github.sarainoq.zhiye");
        let legacy_default = root.join("dev.local.zhiye");
        fs::create_dir(&legacy_default).unwrap();
        fs::write(legacy_default.join("zhiye.sqlite3"), "legacy").unwrap();

        let selected =
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default).unwrap();
        assert_eq!(selected, canonicalize_directory(&legacy_default).unwrap());
        assert_eq!(read_launcher(&launcher).unwrap(), Some(selected.clone()));

        fs::create_dir(&default).unwrap();
        fs::write(default.join("zhiye.sqlite3"), "formal").unwrap();
        assert_eq!(
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default,)
                .unwrap(),
            selected
        );

        let authoritative = root.join("authoritative-case");
        let authoritative_launcher = authoritative.join("formal-launcher/launcher.json");
        let authoritative_legacy_launcher = authoritative.join("legacy-launcher/launcher.json");
        let authoritative_default = authoritative.join("formal");
        let authoritative_legacy_default = authoritative.join("legacy");
        let authoritative_target = authoritative.join("chosen");
        fs::create_dir_all(&authoritative_target).unwrap();
        fs::write(authoritative_target.join("zhiye.sqlite3"), "chosen").unwrap();
        fs::create_dir(&authoritative_legacy_default).unwrap();
        fs::write(authoritative_legacy_default.join("zhiye.sqlite3"), "legacy").unwrap();
        write_launcher(&authoritative_launcher, &authoritative_target).unwrap();
        assert_eq!(
            resolve_data_directory(
                &authoritative_launcher,
                &authoritative_legacy_launcher,
                &authoritative_default,
                &authoritative_legacy_default,
            )
            .unwrap(),
            canonicalize_directory(&authoritative_target).unwrap()
        );

        let conflict = root.join("conflict");
        let conflict_launcher = conflict.join("formal-launcher/launcher.json");
        let conflict_legacy_launcher = conflict.join("legacy-launcher/launcher.json");
        let conflict_default = conflict.join("formal");
        let conflict_legacy_default = conflict.join("legacy");
        fs::create_dir_all(&conflict_default).unwrap();
        fs::create_dir(&conflict_legacy_default).unwrap();
        fs::write(conflict_default.join("zhiye.sqlite3"), "formal").unwrap();
        fs::write(conflict_legacy_default.join("zhiye.sqlite3"), "legacy").unwrap();
        assert!(resolve_data_directory(
            &conflict_launcher,
            &conflict_legacy_launcher,
            &conflict_default,
            &conflict_legacy_default,
        )
        .is_err());
        assert!(!conflict_launcher.exists());

        let custom = root.join("custom-case");
        let custom_launcher = custom.join("formal-launcher/launcher.json");
        let custom_legacy_launcher = custom.join("legacy-launcher/launcher.json");
        let custom_default = custom.join("formal");
        let custom_legacy_default = custom.join("legacy");
        let custom_data = custom.join("library");
        fs::create_dir_all(&custom_data).unwrap();
        fs::write(custom_data.join("zhiye.sqlite3"), "custom").unwrap();
        write_launcher(&custom_legacy_launcher, &custom_data).unwrap();
        assert_eq!(
            resolve_data_directory(
                &custom_launcher,
                &custom_legacy_launcher,
                &custom_default,
                &custom_legacy_default,
            )
            .unwrap(),
            canonicalize_directory(&custom_data).unwrap()
        );

        let unsafe_root = custom.join("unsafe-legacy");
        let unsafe_target = unsafe_root.join("nested-library");
        fs::create_dir_all(&unsafe_target).unwrap();
        fs::write(unsafe_target.join("zhiye.sqlite3"), "unsafe").unwrap();
        let unsafe_legacy_launcher = unsafe_root.join("launcher.json");
        fs::write(
            &unsafe_legacy_launcher,
            serde_json::to_vec(&LauncherConfig {
                version: 1,
                data_dir: unsafe_target,
            })
            .unwrap(),
        )
        .unwrap();
        assert!(resolve_data_directory(
            &custom.join("unsafe-formal/launcher.json"),
            &unsafe_legacy_launcher,
            &custom.join("unsafe-formal"),
            &custom.join("unsafe-legacy-default"),
        )
        .is_err());

        let incomplete = root.join("incomplete");
        let incomplete_default = incomplete.join("formal");
        let incomplete_legacy_default = incomplete.join("legacy");
        fs::create_dir_all(incomplete.join("legacy-backups")).unwrap();
        fs::write(incomplete.join("legacy-backups/manifest"), "backup").unwrap();
        assert!(resolve_data_directory(
            &incomplete.join("formal-launcher/launcher.json"),
            &incomplete.join("legacy-launcher/launcher.json"),
            &incomplete_default,
            &incomplete_legacy_default,
        )
        .is_err());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn migration_copy_uses_writable_handle_even_for_readonly_source() {
        let root = temporary_root();
        let source = root.join("source");
        let target = root.join("target");
        fs::write(&source, b"migration data").unwrap();
        let original_permissions = fs::metadata(&source).unwrap().permissions();
        let mut readonly_permissions = original_permissions.clone();
        readonly_permissions.set_readonly(true);
        fs::set_permissions(&source, readonly_permissions).unwrap();

        assert!(copy_path(&source, &target).unwrap());
        assert_eq!(fs::read(&source).unwrap(), b"migration data");
        assert_eq!(fs::read(&target).unwrap(), b"migration data");
        assert!(fs::metadata(&source).unwrap().permissions().readonly());
        #[cfg(windows)]
        assert!(!fs::metadata(&target).unwrap().permissions().readonly());
        assert!(copy_path(&source, &target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"migration data");

        fs::set_permissions(&source, original_permissions.clone()).unwrap();
        fs::set_permissions(&target, original_permissions).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pending_migration_copies_the_complete_bundle_before_switching_launcher() {
        let root = temporary_root();
        let launcher = root.join("formal-launcher/launcher.json");
        let legacy_launcher = root.join("legacy-launcher/launcher.json");
        let default = root.join("formal");
        let legacy_default = root.join("legacy");
        let source = root.join("library");
        let target = root.join("moved");
        fs::create_dir_all(source.join("snapshots/nested")).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(source.join("zhiye.sqlite3"), "database").unwrap();
        fs::write(source.join("snapshots/nested/page.html"), "snapshot").unwrap();
        fs::create_dir_all(source.join("assets")).unwrap();
        fs::write(source.join("assets/image.png"), "asset").unwrap();
        fs::create_dir_all(root.join("library-backups")).unwrap();
        fs::write(root.join("library-backups/manifest"), "backup").unwrap();
        fs::create_dir_all(root.join("library-diagnostics")).unwrap();
        fs::write(root.join("library-diagnostics/log"), "diagnostic").unwrap();
        write_launcher(&launcher, &canonicalize_directory(&source).unwrap()).unwrap();
        write_pending_migration(
            &migration_path(&launcher),
            &PendingMigration {
                version: 1,
                source_dir: canonicalize_directory(&source).unwrap(),
                target_dir: canonicalize_directory(&target).unwrap(),
                phase: MigrationPhase::Copying,
            },
        )
        .unwrap();

        let resolved =
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default).unwrap();
        assert_eq!(resolved, canonicalize_directory(&target).unwrap());
        assert_eq!(
            fs::read_to_string(target.join("zhiye.sqlite3")).unwrap(),
            "database"
        );
        assert_eq!(
            fs::read_to_string(target.join("snapshots/nested/page.html")).unwrap(),
            "snapshot"
        );
        assert_eq!(
            fs::read_to_string(root.join("moved-backups/manifest")).unwrap(),
            "backup"
        );
        assert_eq!(
            fs::read_to_string(root.join("moved-diagnostics/log")).unwrap(),
            "diagnostic"
        );
        assert!(source.exists());
        assert!(root.join("library-backups").exists());
        assert!(!migration_path(&launcher).exists());
        assert_eq!(
            read_launcher(&launcher).unwrap(),
            Some(canonicalize_directory(&target).unwrap())
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pending_migration_retries_a_partial_target_and_cleans_staging() {
        let root = temporary_root();
        let launcher = root.join("formal-launcher/launcher.json");
        let legacy_launcher = root.join("legacy-launcher/launcher.json");
        let default = root.join("formal");
        let legacy_default = root.join("legacy");
        let source = root.join("library");
        let target = root.join("moved");
        fs::create_dir_all(source.join("snapshots")).unwrap();
        fs::create_dir_all(source.join("assets")).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(source.join("zhiye.sqlite3"), "database").unwrap();
        fs::write(source.join("snapshots/page.html"), "snapshot").unwrap();
        fs::write(source.join("assets/image.png"), "asset").unwrap();
        fs::create_dir_all(root.join("library-backups")).unwrap();
        fs::write(root.join("library-backups/manifest"), "backup").unwrap();
        fs::write(target.join("zhiye.sqlite3"), "database").unwrap();
        fs::create_dir_all(root.join("moved-backups")).unwrap();
        fs::write(root.join("moved-backups/manifest"), "backup").unwrap();
        let stale = migration_staging_path(&target, "stale").unwrap();
        fs::create_dir_all(&stale).unwrap();
        fs::write(stale.join("partial"), "partial").unwrap();
        #[cfg(windows)]
        {
            let partial = stale.join("partial");
            let mut permissions = fs::metadata(&partial).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(partial, permissions).unwrap();
        }
        write_launcher(&launcher, &canonicalize_directory(&source).unwrap()).unwrap();
        write_pending_migration(
            &migration_path(&launcher),
            &PendingMigration {
                version: 1,
                source_dir: canonicalize_directory(&source).unwrap(),
                target_dir: canonicalize_directory(&target).unwrap(),
                phase: MigrationPhase::Copying,
            },
        )
        .unwrap();

        let resolved =
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default).unwrap();
        assert_eq!(resolved, canonicalize_directory(&target).unwrap());
        assert_eq!(
            fs::read_to_string(target.join("snapshots/page.html")).unwrap(),
            "snapshot"
        );
        assert!(!stale.exists());
        assert!(source.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ready_migration_does_not_switch_to_incomplete_copy() {
        let root = temporary_root();
        let launcher = root.join("formal-launcher/launcher.json");
        let legacy_launcher = root.join("legacy-launcher/launcher.json");
        let default = root.join("formal");
        let legacy_default = root.join("legacy");
        let source = root.join("library");
        let target = root.join("moved");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(source.join("zhiye.sqlite3"), "database").unwrap();
        fs::write(source.join("asset"), "asset").unwrap();
        fs::write(target.join("zhiye.sqlite3"), "database").unwrap();
        let source = canonicalize_directory(&source).unwrap();
        let target = canonicalize_directory(&target).unwrap();
        write_launcher(&launcher, &source).unwrap();
        write_pending_migration(
            &migration_path(&launcher),
            &PendingMigration {
                version: 1,
                source_dir: source.clone(),
                target_dir: target.clone(),
                phase: MigrationPhase::Ready,
            },
        )
        .unwrap();
        assert!(
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default).is_err()
        );
        assert_eq!(read_launcher(&launcher).unwrap(), Some(source.clone()));
        assert!(migration_path(&launcher).exists());
        assert!(!companion_paths(&source)[2].exists());

        fs::write(target.join("asset"), "asset").unwrap();
        assert_eq!(
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default).unwrap(),
            target
        );
        assert!(!migration_path(&launcher).exists());
        assert!(source.join("asset").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pending_migration_keeps_source_and_target_when_a_lock_remains() {
        let root = temporary_root();
        let launcher = root.join("formal-launcher/launcher.json");
        let legacy_launcher = root.join("legacy-launcher/launcher.json");
        let default = root.join("formal");
        let legacy_default = root.join("legacy");
        let source = root.join("library");
        let target = root.join("moved");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(source.join("zhiye.sqlite3"), "database").unwrap();
        fs::write(companion_paths(&source)[2].clone(), "locked").unwrap();
        write_launcher(&launcher, &canonicalize_directory(&source).unwrap()).unwrap();
        write_pending_migration(
            &migration_path(&launcher),
            &PendingMigration {
                version: 1,
                source_dir: canonicalize_directory(&source).unwrap(),
                target_dir: canonicalize_directory(&target).unwrap(),
                phase: MigrationPhase::Copying,
            },
        )
        .unwrap();

        assert!(
            resolve_data_directory(&launcher, &legacy_launcher, &default, &legacy_default).is_err()
        );
        assert_eq!(
            fs::read_to_string(source.join("zhiye.sqlite3")).unwrap(),
            "database"
        );
        assert!(target.read_dir().unwrap().next().is_none());
        assert!(migration_path(&launcher).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn source_lock_reservation_blocks_a_second_owner_until_release() {
        let root = temporary_root();
        let source = root.join("library");
        fs::create_dir(&source).unwrap();
        let reservation = reserve_source_lock(&source).unwrap();
        assert!(reserve_source_lock(&source).is_err());
        reservation.release().unwrap();
        let second = reserve_source_lock(&source).unwrap();
        second.release().unwrap();
        fs::write(
            companion_paths(&source)[2].clone(),
            serde_json::to_vec(&LockReservation {
                pid: u32::MAX,
                token: "stale".to_string(),
            })
            .unwrap(),
        )
        .unwrap();
        let recovered = reserve_source_lock(&source).unwrap();
        recovered.release().unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn process_liveness_uses_native_handles_and_releases_stale_owner() {
        assert!(process_exists(std::process::id()));
        assert!(process_exists(0));
        assert!(!process_exists(u32::MAX));

        // An actual child with a retained handle remains identifiable even
        // after it exits. A zero-time wait must recognize that it terminated.
        let mut child = Command::new("cmd.exe")
            .args(["/C", "exit", "0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        assert!(child.wait().unwrap().success());
        assert!(!process_exists(pid));
    }

    #[cfg(windows)]
    #[test]
    fn migration_rejects_windows_directory_junction() {
        let root = temporary_root();
        let source = root.join("source");
        let outside = root.join("outside");
        let target = root.join("target");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(outside.join("secret"), "secret").unwrap();
        let junction = source.join("junction");
        let status = Command::new("cmd.exe")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&outside)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(copy_and_promote_bundle(&source, &target).is_err());
        assert!(fs::read_dir(&target).unwrap().next().is_none());
        assert_eq!(fs::read(outside.join("secret")).unwrap(), b"secret");
        fs::remove_dir(junction).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn migration_rejects_symlinked_entries_without_touching_source() {
        use std::os::unix::fs::symlink;

        let root = temporary_root();
        let source = root.join("source");
        let target = root.join("target");
        let outside = root.join("outside");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir(&target).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret"), "secret").unwrap();
        symlink(&outside, source.join("snapshots")).unwrap();
        assert!(copy_and_promote_bundle(&source, &target).is_err());
        assert!(source.join("snapshots").exists());
        assert!(target.read_dir().unwrap().next().is_none());
        fs::remove_dir_all(root).unwrap();
    }
}
