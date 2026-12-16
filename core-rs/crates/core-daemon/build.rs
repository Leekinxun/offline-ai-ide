use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=CROWNFORGE_WIN7_THUNKS_DIR");
    println!("cargo:rerun-if-env-changed=CROWNFORGE_WIN7_VC_LTL_LIB_DIR");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let is_win7 = env::var_os("CARGO_FEATURE_WIN7").is_some();

    if target_os == "windows" && is_win7 {
        // Set PE subsystem version to 6.01 (Windows 7) when linking with MSVC.
        let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
        if target_env == "msvc" {
            println!("cargo:rustc-link-arg=/SUBSYSTEM:CONSOLE,6.01");
            if let Ok(thunks_dir) = env::var("CROWNFORGE_WIN7_THUNKS_DIR") {
                let dir = PathBuf::from(&thunks_dir);
                println!("cargo:rustc-link-search=native={}", dir.display());
                // YY-Thunks official Win7 x64 object filename.
                let obj = dir.join("YY_Thunks_for_Win7.obj");
                if obj.exists() {
                    println!("cargo:rustc-link-arg={}", obj.display());
                }
            }
            if let Ok(vc_ltl_dir) = env::var("CROWNFORGE_WIN7_VC_LTL_LIB_DIR") {
                println!("cargo:rustc-link-search=native={}", vc_ltl_dir);
            }
        }
    }
}
