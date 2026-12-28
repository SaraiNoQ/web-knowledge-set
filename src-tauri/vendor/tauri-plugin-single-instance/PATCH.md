# Zhiye security maintenance patch

Base: the official crates.io release `tauri-plugin-single-instance 2.5.4`,
SHA-256 `561cd99484561bc39c954768e7b41a66cebbe1ac3d9d081c34361f740c489e2c`
(upstream commit `44293a5722efcaf27060504e63b17aeba721b40f`). Source and
license files are retained under their original Apache-2.0/MIT terms.

Linux D-Bus only: migrate the backend from zbus 5 to zbus 6.9.0 or later,
fixing [RUSTSEC-2026-0724](https://rustsec.org/advisories/RUSTSEC-2026-0724.html).
Async bridging follows the upstream pending
[PR #3759](https://github.com/tauri-apps/plugins-workspace/pull/3759)
at `f88a7fdae2e6467803a5ac7fd5cc58f066b4eb58`; no unrelated upstream plugin,
Tauri, or Windows/macOS backend changes. Preserve the existing bus naming,
failed-delivery behavior, and cleanup, and enable unixexec for compatibility.
The vendored original D-Bus integration test is adapted to the zbus 6 API.
Remove this patch once an official single-instance release uses patched zbus.
