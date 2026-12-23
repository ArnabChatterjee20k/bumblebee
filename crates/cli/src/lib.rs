//! The bumblebee server: receives, keeps and hands out files, and introduces devices to each other.

mod auth;
mod discovery;
mod download;
mod error;
pub mod http;
mod introductions;
pub mod network;
mod web;
mod zip;
