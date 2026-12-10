#[tokio::main]
async fn main() -> Result<(), morphz::edge_cli::AppError> {
    morphz::edge_cli::run_standalone_main().await
}

#[cfg(test)]
mod tests {
    #[test]
    fn standalone_binary_delegates_to_shared_edge_cli() {
        morphz::edge_command_schema::standalone_edge_command().debug_assert();
    }
}
