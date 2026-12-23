use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::Json;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

/// Everything a request can fail with. See "Conventions" in docs/protocol.md.
#[derive(Debug)]
pub enum ApiError {
    Unauthorized,
    WrongPin,
    Forbidden(&'static str),
    TooManyAttempts {
        retry_after: u64,
    },
    Invalid(String),
    /// The rest of a request did not arrive in time. Trying again can help, unlike with `Invalid`.
    TooSlow,
    Store(bumblebee_core::Error),
}

impl ApiError {
    pub const NOT_FOUND: ApiError = ApiError::Store(bumblebee_core::Error::NotFound);
}

impl<E: Into<bumblebee_core::Error>> From<E> for ApiError {
    fn from(error: E) -> Self {
        ApiError::Store(error.into())
    }
}

fn answer(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({"code": code, "message": message}))).into_response()
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        use bumblebee_core::Error;
        let (status, code, message) = match &self {
            ApiError::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "Connect this device first.".to_string(),
            ),
            ApiError::WrongPin => (
                StatusCode::FORBIDDEN,
                "wrong_pin",
                "That PIN is not right.".to_string(),
            ),
            ApiError::Forbidden(why) => (StatusCode::FORBIDDEN, "forbidden", why.to_string()),
            ApiError::TooManyAttempts { .. } => (
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_attempts",
                "Too many tries. Wait a minute and try again.".to_string(),
            ),
            ApiError::Invalid(why) => (StatusCode::BAD_REQUEST, "invalid", why.clone()),
            ApiError::TooSlow => (
                StatusCode::SERVICE_UNAVAILABLE,
                "too_slow",
                "The connection stood still for too long. Try again.".to_string(),
            ),
            ApiError::Store(error) => {
                let (status, code) = match error {
                    Error::NotFound => (StatusCode::NOT_FOUND, "not_found"),
                    Error::Invalid(_) => (StatusCode::BAD_REQUEST, "invalid"),
                    Error::ChecksumMismatch => {
                        (StatusCode::UNPROCESSABLE_ENTITY, "checksum_mismatch")
                    }
                    Error::SaveFolderMissing(_) => {
                        (StatusCode::SERVICE_UNAVAILABLE, "save_folder_missing")
                    }
                    Error::SaveFolderLocked => {
                        (StatusCode::SERVICE_UNAVAILABLE, "save_folder_locked")
                    }
                    Error::DiskFull | Error::SettingsDiskFull => {
                        (StatusCode::INSUFFICIENT_STORAGE, "disk_full")
                    }
                    _ => {
                        // The details are for whoever runs it, not for other devices.
                        eprintln!("Something went wrong: {error}");
                        let message = "Something went wrong on the computer.";
                        return answer(StatusCode::INTERNAL_SERVER_ERROR, "internal", message);
                    }
                };
                // These have to be fixed on this computer.
                match error {
                    Error::DiskFull => {
                        tell("The disk with the save folder is full. Free some space.");
                    }
                    Error::SettingsDiskFull
                    | Error::SaveFolderMissing(_)
                    | Error::SaveFolderLocked => {
                        tell(&error.to_string());
                    }
                    _ => {}
                }
                (status, code, error.to_string())
            }
        };
        let mut response = answer(status, code, &message);
        if let ApiError::TooManyAttempts { retry_after } = self {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
        }
        response
    }
}

/// Shows it in the terminal, but not again and again while devices keep trying.
fn tell(problem: &str) {
    static LAST: Mutex<Option<(Instant, String)>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(PoisonError::into_inner);
    let known = last
        .as_ref()
        .is_some_and(|(at, known)| known == problem && at.elapsed() < Duration::from_secs(60));
    if !known {
        eprintln!("{problem}");
        *last = Some((Instant::now(), problem.to_string()));
    }
}
