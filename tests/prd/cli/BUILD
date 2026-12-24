load("//testing:index.bzl", "ts_test_suite")

package(default_visibility = ["//visibility:public"])

ts_test_suite(
    name = "tests",
    timeout = "eternal",
    srcs = [
        "compile.spec.ts",
        "core_worker.spec.ts",
        "format.spec.ts",
        "helpers.ts",
        "init.spec.ts",
        "init_creds.spec.ts",
        "install_migrate.spec.ts",
        "known_failing.ts",
        "readme.spec.ts",
        "run_graph.spec.ts",
        "top_level.spec.ts",
    ],
    data = [
        "pty_run.py",
        "//:version.bzl",
        "//cli:update_readme",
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
        "//:node_modules/js-yaml",
        "//cli:index_test_base",
        "//cli/api",
        "//testing",
    ],
)
