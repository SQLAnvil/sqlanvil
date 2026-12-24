load("//testing:index.bzl", "ts_test_suite")

ts_test_suite(
    name = "postgres_warehouse_tests",
    timeout = "eternal",
    srcs = [
        "helpers.ts",
        "known_failing.ts",
        "postgres.spec.ts",
    ],
    data = [
        "//:version.bzl",
        "//packages/@sqlanvil/cli:bundle",
        "//packages/@sqlanvil/cli:json",
        "//packages/@sqlanvil/cli:worker_bundle",
        "//packages/@sqlanvil/core:package_tar",
    ],
    include_npm = True,
    tags = ["integration"],
    deps = [
        "//:node_modules/@duckdb/node-api",
        "//:node_modules/@types/chai",
        "//:node_modules/@types/node",
        "//:node_modules/chai",
        "//cli:index_test_base",
        "//cli/api",
        "//protos:ts",
        "//testing",
        "//tools/postgres",
    ],
)
