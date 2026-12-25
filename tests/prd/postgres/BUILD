load("//testing:index.bzl", "ts_test_suite")

ts_test_suite(
    name = "postgres_prd_tests",
    srcs = [
        "compile.spec.ts",
        "connect_child.ts",
        "connection.spec.ts",
        "generator.spec.ts",
        "helpers.ts",
        "incremental_partition.spec.ts",
        "known_failing.ts",
        "partition_quotes.spec.ts",
        "stubs.ts",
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
        "//:node_modules/@types/chai",
        "//:node_modules/@types/node",
        "//:node_modules/chai",
        "//cli:index_test_base",
        "//cli/api",
        "//cli/api/utils",
        "//protos:ts",
        "//testing",
    ],
)
