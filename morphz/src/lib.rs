//! Morphz runtime library.
//!
//! [`sdk`] is the supported embedded application contract. The remaining
//! public modules are exposed for the Morphz binary, evaluation workspace and
//! integration tests; they are implementation surfaces and may change between
//! releases until they are moved behind a dedicated internal crate boundary.

pub mod activation_admission;
pub mod admission;
pub mod api_spec;
pub mod approval;
pub mod approval_authority;
pub mod artifact;
pub(crate) mod browser_edge;
pub(crate) mod browser_use;
pub mod build_info;
pub mod cli;
pub(crate) mod computer_use;
pub mod config;
/// Structured Context content, including caller-defined read-only Custom data.
pub mod context;
mod context_ast;
pub mod context_db;
pub(crate) mod context_db_fork;
pub(crate) mod context_db_postgres_runtime;
pub(crate) mod context_db_runtime;
pub mod context_economics;
pub mod context_state;
pub mod context_store;
pub mod context_tools;
pub mod controllers;
pub mod edge_app;
pub mod edge_cli;
pub mod edge_command_schema;
pub mod edge_node;
pub mod edge_update;
pub mod event;
pub mod execution;
pub mod execution_target;
pub mod experimental;
pub mod extension;
pub mod harness;
pub mod harness_authoring;
pub mod harness_package;
pub mod harness_tool;
pub mod host_tools;
pub mod http_transport;
pub mod i18n;
pub mod identity;
pub mod lane;
pub mod llm;
pub mod local_time;
pub mod memory;
pub mod model_input;
pub mod model_selection;
pub mod objective;
pub mod observability;
pub mod orchestrator;
pub mod permission;
pub mod plan_execution;
pub mod provider;
pub mod recovery;
pub mod response_annotations;
pub mod runtime;
pub mod sandbox;
pub mod scheduler;
pub mod sdk;
pub mod secret_store;
pub mod session_io;
pub mod setup;
pub mod sexpr;
pub mod sexpr_eval;
pub mod sexpr_vm_contract;
pub mod steering;
pub mod terminal;
#[cfg(test)]
#[path = "../tests/support/temp_sqlite.rs"]
pub(crate) mod test_sqlite;
mod thread_control;
pub mod timer;
pub mod tool;
pub mod trajectory;
pub mod tui;
pub mod update;
pub mod user_input;
pub mod web;

pub use yao_lang as yao;
