load("@aspect_rules_js//js:defs.bzl", "js_binary")
load("//tools:ts_library.bzl", "ts_library")

package(default_visibility = ["//visibility:public"])

ts_library(
    name = "proto_extractor",
    srcs = ["proto_extractor.ts"],
    deps = [
        "//:node_modules/@types/node",
        "//:node_modules/protobufjs",
    ],
)

ts_library(
    name = "ts_extractor",
    srcs = ["ts_extractor.ts"],
    deps = [
        "//:node_modules/@types/node",
        "//:node_modules/@typescript/typescript6",
    ],
)

ts_library(
    name = "reference_generator",
    srcs = [
        "api_reference_generator.ts",
        "configs_reference_generator.ts",
        "reference_pages.ts",
    ],
    deps = [
        ":proto_extractor",
        ":ts_extractor",
        "//:node_modules/@types/node",
        "//common/markdown_docs",
    ],
)

ts_library(
    name = "update_reference_bin",
    srcs = ["update_reference.ts"],
    visibility = ["//visibility:private"],
    deps = [
        ":reference_generator",
        "//:node_modules/@types/node",
    ],
)

# Regenerates the reference pages in the sqlanvil-com checkout: bazel run //docs:update_reference
js_binary(
    name = "update_reference",
    data = [
        ":update_reference_bin",
        "//:node_modules/source-map-support",
        "//testing:resolver-patch",
    ],
    entry_point = ":update_reference.js",
    node_options = [
        "--require=./testing/resolver-patch.js",
        "--require=source-map-support/register",
    ],
)
