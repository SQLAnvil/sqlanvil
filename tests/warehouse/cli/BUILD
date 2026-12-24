load("//testing:index.bzl", "ts_test_suite")

package(default_visibility = ["//visibility:public"])

ts_test_suite(
    name = "tests",
    timeout = "eternal",
    srcs = [
        "bigquery.spec.ts",
        "postgres.spec.ts",
    ],
    data = [
        "//:version.bzl",
        "//packages/@sqlanvil/cli:bundle",
        "//packages/@sqlanvil/cli:json",
        "//packages/@sqlanvil/cli:worker_bundle",
        "//packages/@sqlanvil/core:package_tar",
        "//test_credentials:bigquery.json",
    ],
    include_npm = True,
    tags = ["integration"],
    deps = [
        "//:node_modules/@duckdb/node-api",
        "//:node_modules/@google-cloud/bigquery",
        "//:node_modules/@types/chai",
        "//:node_modules/@types/node",
        "//:node_modules/chai",
        "//cli/api",
        "//protos:ts",
        "//testing",
        "//tests/prd/cli:tests",
        "//tools/postgres",
    ],
)
