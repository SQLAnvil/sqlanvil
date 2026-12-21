load("//:version.bzl", "DF_VERSION", "SQLANVIL_VERSION")
load("//testing:index.bzl", "ts_test_suite")
load("//tools:expand_template.bzl", "expand_template")
load("//tools:node_modules.bzl", "node_modules")
load("//tools:ts_library.bzl", "ts_library")

package(default_visibility = ["//visibility:public"])

expand_template(
    name = "version",
    out = "version.ts",
    substitutions = {
        "$DF_VERSION": DF_VERSION,
        "$SQLANVIL_VERSION": SQLANVIL_VERSION,
    },
    template = "version.ts.tmpl",
)

ts_library(
    name = "core",
    srcs = [
        "actions/assertion.ts",
        "actions/data_preparation.ts",
        "actions/declaration.ts",
        "actions/export.ts",
        "actions/extract.ts",
        "actions/import.ts",
        "actions/incremental_table.ts",
        "actions/index.ts",
        "actions/notebook.ts",
        "actions/operation.ts",
        "actions/script.ts",
        "actions/table.ts",
        "actions/test.ts",
        "actions/view.ts",
        "actions/rls_policy.ts",
        "actions/realtime_publication.ts",
        "actions/wrapper.ts",
        "actions/foreign_table.ts",
        "actions/vector_index.ts",
        "actions/base.ts",
        "column_descriptors.ts",
        "compilers.ts",
        "contextables.ts",
        "extension.ts",
        "index.ts",
        "jit_compiler.ts",
        "jit_context.ts",
        "main.ts",
        "path.ts",
        "project_files.ts",
        "session.ts",
        "targets.ts",
        "text_decoder_fallback.ts",
        "utils.ts",
        "workflow_settings.ts",
        ":version.ts",
    ],
    deps = [
        "//common/protos",
        "//common/strings",
        "//core/compilation_sql",
        "//protos:ts",
        "//sqlx:lexer",
        "//:node_modules/@types/js-yaml",
        "//:node_modules/@types/node",
        "//:node_modules/js-yaml",
        "//:node_modules/protobufjs",
        "//:node_modules/tarjan-graph",
    ],
)

ts_test_suite(
    name = "tests",
    srcs = [
        "actions/assertion_test.ts",
        "actions/data_preparation_test.ts",
        "actions/declaration_test.ts",
        "actions/filename_override_test.ts",
        "actions/incremental_table_test.ts",
        "actions/index_test.ts",
        "actions/notebook_test.ts",
        "actions/export_test.ts",
        "actions/import_test.ts",
        "actions/operation_test.ts",
        "actions/script_test.ts",
        "actions/table_test.ts",
        "actions/test_test.ts",
        "actions/view_test.ts",
        "actions/warehouse_options_test.ts",
        "actions/supabase_actions_test.ts",
        "compilers_test.ts",
        "jit_compiler_test.ts",
        "jit_context_test.ts",
        "main_test.ts",
        "main_sqlx_placeholders_test.ts",
        "package_test.ts",
        "path_test.ts",
        "project_files_test.ts",
        "project_files_vm_test.ts",
        "targets_test.ts",
        "text_decoder_fallback_test.ts",
        "utils_test.ts",
    ],
    data = [
        ":node_modules",
    ],
    deps = [
        ":core",
        "//common/protos",
        "//protos:ts",
        "//testing",
        "//testing:run_core",
        "//:node_modules/@types/chai",
        "//:node_modules/@types/fs-extra",
        "//:node_modules/@types/js-yaml",
        "//:node_modules/@types/long",
        "//:node_modules/@types/node",
        "//:node_modules/chai",
        "//:node_modules/fs-extra",
        "//:node_modules/js-yaml",
        "//:node_modules/long",
    ],
)

node_modules(
    name = "node_modules",
    deps = [
        "//packages/@sqlanvil/core:package_tar",
        "//packages/sample-extension:package_tar",
    ],
)
