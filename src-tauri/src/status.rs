use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellStatus {
    pub protocol_version: u8,
    pub runtime: &'static str,
    pub app_version: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
    pub diagnostics: &'static str,
}

pub fn shell_status() -> ShellStatus {
    ShellStatus {
        protocol_version: 1,
        runtime: "tauri",
        app_version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        diagnostics: "not-ported",
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn status_never_claims_diagnostics_are_implemented() {
        let result = super::shell_status();
        assert_eq!(result.protocol_version, 1);
        assert_eq!(result.runtime, "tauri");
        assert_eq!(result.diagnostics, "not-ported");
    }
}
