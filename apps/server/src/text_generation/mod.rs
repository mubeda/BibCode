pub mod antigravity;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TextGenerationError {
    pub operation: String,
    pub detail: String,
}

impl std::fmt::Display for TextGenerationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}", self.detail)
    }
}

/// Truncates `input` to at most `max_bytes` UTF-8 bytes without ever slicing inside a multi-byte
/// character.
#[must_use]
pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

#[must_use]
pub fn sanitize_commit_subject(raw: &str) -> String {
    let single_line = raw.trim().lines().next().unwrap_or("").trim();
    let without_period = single_line.trim_end_matches('.').trim();
    if without_period.is_empty() {
        return "Update project files".to_owned();
    }
    if without_period.len() <= 72 {
        return without_period.to_owned();
    }
    truncate_utf8_bytes(without_period, 72)
        .trim_end()
        .to_owned()
}

#[must_use]
pub fn sanitize_thread_title(raw: &str) -> String {
    let normalized = raw
        .trim()
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches(|character| matches!(character, '"' | '\'' | '`'))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if normalized.is_empty() {
        return "New thread".to_owned();
    }
    if normalized.len() <= 50 {
        return normalized;
    }
    format!("{}...", truncate_utf8_bytes(&normalized, 47).trim_end())
}

#[must_use]
pub fn sanitize_pr_title(raw: &str) -> String {
    let normalized = raw
        .trim()
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches(|character| matches!(character, '"' | '\'' | '`'))
        .trim_end_matches('.')
        .trim();
    if normalized.is_empty() {
        return "Update repository changes".to_owned();
    }
    if normalized.len() <= 120 {
        return normalized.to_owned();
    }
    truncate_utf8_bytes(normalized, 120).trim_end().to_owned()
}

/// Preserves Markdown line breaks in PR descriptions while normalizing CRLF, trimming leading and
/// trailing whitespace, and capping output on a valid UTF-8 character boundary.
#[must_use]
pub fn sanitize_pr_body(raw: &str) -> String {
    const MAX_PR_BODY_BYTES: usize = 16 * 1024;
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= MAX_PR_BODY_BYTES {
        return trimmed.to_owned();
    }
    truncate_utf8_bytes(trimmed, MAX_PR_BODY_BYTES)
        .trim_end()
        .to_owned()
}

#[must_use]
pub fn normalize_cli_error(
    cli_name: &str,
    operation: &str,
    error: &std::io::Error,
    fallback: &str,
) -> TextGenerationError {
    let lower = error.to_string().to_ascii_lowercase();
    let detail = if lower.contains(&format!("spawn {cli_name}")) || lower.contains("enoent") {
        format!(
            "{} CLI (`{}`) is required but not available on PATH.",
            capitalize(cli_name),
            cli_name
        )
    } else {
        fallback.to_owned()
    };
    TextGenerationError {
        operation: operation.to_owned(),
        detail,
    }
}

fn capitalize(input: &str) -> String {
    let mut chars = input.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_commit_subject_truncates_on_utf8_char_boundary() {
        // 71 ASCII bytes + 2-byte 'é' (bytes 71..73) straddles byte 72.
        let raw = format!("{}é", "a".repeat(71));
        assert_eq!(raw.len(), 73);
        let sanitized = sanitize_commit_subject(&raw);
        assert_eq!(sanitized, "a".repeat(71));
        assert!(sanitized.len() <= 72);
    }

    #[test]
    fn sanitize_thread_title_truncates_on_utf8_char_boundary() {
        // 46 ASCII bytes + 2-byte 'é' (bytes 46..48) + padding (>50 bytes) straddles byte 47.
        let raw = format!("{}é extra words", "b".repeat(46));
        assert!(raw.len() > 50);
        let sanitized = sanitize_thread_title(&raw);
        assert_eq!(sanitized, format!("{}...", "b".repeat(46)));
    }

    #[test]
    fn sanitize_pr_body_preserves_multiline_markdown_and_truncates_safely() {
        let raw =
            "  ## Summary\r\n- First change\r\n- Second change\r\n\r\n## Testing\n- Verified  \n";
        assert_eq!(
            sanitize_pr_body(raw),
            "## Summary\n- First change\n- Second change\n\n## Testing\n- Verified"
        );
        let huge = format!("{}é", "x".repeat(16 * 1024 - 1));
        let truncated = sanitize_pr_body(&huge);
        assert_eq!(truncated.len(), 16 * 1024 - 1);
    }
}
