# syntax=docker/dockerfile:1.7
FROM rust:1.97.1-bullseye@sha256:02d78ca3f928195c2a907543de778adfd728ad7e2a24fdc6aef582b7c77842e0 AS builder
COPY src/benchmarks/harbor/harbor_wait.c /src/harbor_wait.c
RUN --mount=type=cache,target=/usr/local/cargo/registry set -eu; \
    cd /usr/local/cargo/registry/src/*/libsqlite3-sys-0.39.1/sqlite3; \
    sha256sum sqlite3.c sqlite3.h; \
    cc -O2 -Wall -Wextra -Werror -I. -c /src/harbor_wait.c -o /tmp/wait.o; \
    cc -O2 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_ENABLE_DBSTAT_VTAB \
    -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_JSON1 sqlite3.c /tmp/wait.o -ldl -lpthread -lm -o /watcher
FROM scratch
COPY --from=builder /watcher /morphz-harbor-wait
