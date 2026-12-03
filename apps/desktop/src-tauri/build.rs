fn main() {
    // The frontend is embedded by tauri-build, but lives outside this Cargo
    // package. Without this dependency Cargo can reuse an executable that
    // contains stale web assets after a successful Vite build.
    println!("cargo:rerun-if-changed=../../web/dist");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // Reserve 8 MiB for the Windows MSVC UI thread so deep Win32/WebView2
        // synchronous callbacks cannot overflow the default 1 MiB PE reserve.
        println!("cargo:rustc-link-arg-bin=bibcode-desktop=/STACK:8388608");
    }
    tauri_build::build();
}
