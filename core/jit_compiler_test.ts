import { expect } from "chai";
import Long from "long";

import { jitCompile, jitCompiler } from "sa/core/jit_compiler";
import { sqlanvil } from "sa/protos/ts";
import { suite, test } from "sa/testing";

suite("jit_compiler", () => {
  const rpcCallback: (
    method: string,
    request: Uint8Array,
    callback: (error: Error | null, response: Uint8Array) => void,
  ) => void = (method, request, callback) => {
    callback(null, new Uint8Array());
  };

  const target = sqlanvil.Target.create({
    database: "db",
    schema: "schema",
    name: "name",
  });

  suite("jitCompiler", () => {
    function isStandalone(bytes: Uint8Array): boolean {
      return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
    }

    test("returns the encoded response as a standalone Uint8Array", async () => {
      const request = sqlanvil.JitCompilationRequest.encode({
        jitCode: `async (ctx) => "SELECT 1"`,
        target,
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      }).finish();

      const response = await jitCompiler(rpcCallback).compile(request);

      expect(isStandalone(response)).to.equal(true);
      expect(sqlanvil.JitCompilationResponse.decode(response).operation.queries).to.deep.equal([
        "SELECT 1",
      ]);
    });

    test("passes RPC requests to the callback as standalone Uint8Arrays", async () => {
      const rpcRequests: Uint8Array[] = [];
      const request = sqlanvil.JitCompilationRequest.encode({
        jitCode: `async (ctx) => {
          await ctx.adapter.execute({ statement: "SELECT 1" });
          return "SELECT 2";
        }`,
        target,
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      }).finish();

      await jitCompiler((method, rpcRequest, callback) => {
        rpcRequests.push(rpcRequest);
        callback(null, new Uint8Array());
      }).compile(request);

      expect(rpcRequests).to.have.lengthOf(1);
      expect(isStandalone(rpcRequests[0])).to.equal(true);
      expect(sqlanvil.ExecuteRequest.decode(rpcRequests[0]).statement).to.equal("SELECT 1");
    });
  });

  suite("jitCompileOperation", () => {
    test("compiles operation returning string", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => "SELECT 1"`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(["SELECT 1"]);
    });

    test("compiles operation returning array", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => ["SELECT 1", "SELECT 2"]`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(["SELECT 1", "SELECT 2"]);
    });

    test("compiles operation returning object", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => ({ queries: ["SELECT 1"] })`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(["SELECT 1"]);
    });

    test("compiles operation using context", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => ({ queries: [\`SELECT "\${ctx.name()}"\`] })`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(['SELECT "name"']);
    });

    test("compiles operation with arrow function returning promise", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `(ctx) => Promise.resolve("SELECT 1")`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(["SELECT 1"]);
    });

    test("compiles operation with async function", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async function(ctx) { return "SELECT 1"; }`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(["SELECT 1"]);
    });

    test("compiles operation with regular function returning promise", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `function(ctx) { return Promise.resolve("SELECT 1"); }`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_OPERATION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.operation.queries).to.deep.equal(["SELECT 1"]);
    });
  });

  suite("jitCompileTable", () => {
    test("compiles table returning string", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => "SELECT 1"`,
        target,
        jitData: {},
        compilationTargetType: sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_TABLE,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.table.query).to.equal("SELECT 1");
    });

    test("compiles table returning object", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => ({ query: "SELECT 1", preOps: ["PRE"], postOps: ["POST"] })`,
        target,
        jitData: {},
        compilationTargetType: sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_TABLE,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.table.query).to.equal("SELECT 1");
      expect(result.table.preOps).to.deep.equal(["PRE"]);
      expect(result.table.postOps).to.deep.equal(["POST"]);
    });
  });

  suite("jitCompileAssertion", () => {
    test("compiles assertion returning string", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => "SELECT * FROM t WHERE invalid"`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_ASSERTION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.assertion.query).to.equal("SELECT * FROM t WHERE invalid");
    });

    test("compiles assertion using context", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => \`SELECT * FROM \${ctx.ref('other')} WHERE invalid\``,
        target,
        jitData: {},
        dependencies: [
          sqlanvil.Target.create({
            database: "db",
            schema: "schema",
            name: "other",
          }),
        ],
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_ASSERTION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.assertion.query).to.equal("SELECT * FROM `db.schema.other` WHERE invalid");
    });

    test("compiles assertion returning bare object", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => ({ query: "SELECT * FROM t WHERE invalid" })`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_ASSERTION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.assertion.query).to.equal("SELECT * FROM t WHERE invalid");
    });

    test("compiles assertion returning object with extra fields", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => ({ query: "SELECT * FROM t WHERE invalid", preOps: [], postOps: [] })`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_ASSERTION,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.assertion.query).to.equal("SELECT * FROM t WHERE invalid");
    });
  });

  suite("jitCompileIncrementalTable", () => {
    test("compiles incremental table", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (ctx) => {
          if (ctx.incremental()) {
            return { query: "SELECT INC" };
          }
          return { query: "SELECT REG" };
        }`,
        target,
        jitData: {},
        compilationTargetType:
          sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_INCREMENTAL_TABLE,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.incrementalTable.incremental?.query).to.equal("SELECT INC");
      expect(result.incrementalTable.regular?.query).to.equal("SELECT REG");
    });
  });

  suite("jitCompileContext", () => {
    test("can reference self and other tables", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (jctx) => \`$\{jctx.self()\}\n$\{jctx.ref('other')\}\``,
        target,
        jitData: {},
        dependencies: [
          sqlanvil.Target.create({
            database: "db",
            schema: "schema",
            name: "other",
          }),
        ],
        compilationTargetType: sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_TABLE,
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.table.query).to.equal("`db.schema.name`\n`db.schema.other`");
    });

    test("can reference execution info data", async () => {
      const request = sqlanvil.JitCompilationRequest.create({
        jitCode: `async (jctx) => \`$\{jctx.executionData.executionStartTime.seconds\}\n$\{jctx.executionData.executionId\}\``,
        target,
        jitData: {},
        compilationTargetType: sqlanvil.JitCompilationTargetType.JIT_COMPILATION_TARGET_TYPE_TABLE,
        executionData: {
          executionId: "test-id",
          executionStartTime: { seconds: Long.fromNumber(1774974514), nanos: 481 },
        },
      });
      const result = await jitCompile(request, rpcCallback);
      expect(result.table.query).to.equal("1774974514\ntest-id");
    });
  });
});
