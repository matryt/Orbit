//! RFC 3339 dates sent to the frontend, always in UTC (`2026-01-31T12:00:00Z`).

use jiff::Timestamp;

/// Formats seconds since the epoch (empty when out of range, so the UI shows a placeholder).
pub fn rfc3339_from_secs(secs: i64) -> String {
    Timestamp::from_second(secs)
        .map(|ts| ts.to_string())
        .unwrap_or_default()
}

/// Formats milliseconds since the epoch (empty when out of range).
pub fn rfc3339_from_millis(millis: i64) -> String {
    Timestamp::from_millisecond(millis)
        .map(|ts| ts.to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_seconds_in_utc() {
        assert_eq!(rfc3339_from_secs(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339_from_secs(1_706_868_000), "2024-02-02T10:00:00Z");
    }

    #[test]
    fn formats_milliseconds_with_their_fraction() {
        assert_eq!(
            rfc3339_from_millis(1_706_868_000_000),
            "2024-02-02T10:00:00Z"
        );
        assert_eq!(
            rfc3339_from_millis(1_706_868_000_123),
            "2024-02-02T10:00:00.123Z"
        );
    }

    #[test]
    fn formats_dates_before_1970() {
        assert_eq!(rfc3339_from_secs(-1), "1969-12-31T23:59:59Z");
        assert_eq!(rfc3339_from_millis(-1), "1969-12-31T23:59:59.999Z");
    }

    #[test]
    fn out_of_range_dates_are_empty() {
        assert_eq!(rfc3339_from_secs(i64::MAX), "");
        assert_eq!(rfc3339_from_millis(i64::MIN), "");
    }

    #[test]
    fn log_formats_have_a_fixed_width() {
        let ts = Timestamp::from_millisecond(1_706_868_000_050).unwrap();
        assert_eq!(
            ts.strftime("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
            "2024-02-02T10:00:00.050Z"
        );
        assert_eq!(ts.strftime("%H:%M:%S%.3f").to_string(), "10:00:00.050");
        let whole = Timestamp::from_second(1_706_868_000).unwrap();
        assert_eq!(whole.strftime("%H:%M:%S%.3f").to_string(), "10:00:00.000");
    }
}
