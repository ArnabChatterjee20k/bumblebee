use std::io;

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
                    Error::Io(e) if e.kind() == io::ErrorKind::NotFound => {
                        (StatusCode::NOT_FOUND, "not_found")
                    }
                    Error::Invalid(_) => (StatusCode::BAD_REQUEST, "invalid"),
                    Error::ChecksumMismatch => {
                        (StatusCode::UNPROCESSABLE_ENTITY, "checksum_mismatch")
                    }
                    Error::DiskFull => (StatusCode::INSUFFICIENT_STORAGE, "disk_full"),
                    _ => {
                        eprintln!("Something went wrong: {error}");
                        (StatusCode::INTERNAL_SERVER_ERROR, "internal")
                    }
                };
                (status, code, error.to_string())
            }
        };
        let mut response =
            (status, Json(json!({"code": code, "message": message}))).into_response();
        if let ApiError::TooManyAttempts { retry_after } = self {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
        }
        response
    }
}
