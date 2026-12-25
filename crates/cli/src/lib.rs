//! The bumblebee server: receives, keeps and hands out files, and introduces devices to each other.

mod arriving;
pub mod auth;
pub mod control;
pub mod discovery;
mod download;
pub mod error;
pub mod event;
pub mod http;
mod introductions;
pub mod network;
mod ongoing;
mod reachable;
pub mod save_folder;
pub mod screen;
mod web;
mod zip;
